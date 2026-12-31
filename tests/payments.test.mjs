/**
 * node --test tests/payments.test.mjs
 *
 * Runs the real modules against the real migrations in an in-memory SQLite,
 * with fetch stubbed. Nothing here can reach Stripe.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { makeDb, R } from './d1.mjs';
import { fakeStripe } from './fake-stripe.mjs';
import * as S from '../functions/_shared/stripe.js';
import * as P from '../functions/_shared/payments.js';
import { orderView, orderSettings, loadOrder } from '../functions/_shared/orders.js';
import { onRequestPost as webhook } from '../functions/api/stripe/webhook.js';
import * as method from '../functions/api/payments/method.js';
import { onRequestPost as setupIntent } from '../functions/api/payments/setup-intent.js';
import { onRequestGet as config } from '../functions/api/payments/config.js';

console.warn = () => {};
console.error = () => {};

/* --- a database with one customer, one order, one membership ---------------- */

// Joined up here so nothing in the repo looks like a key to a scanner.
const RANDOM = 'a1B2c3D4e5F6g7H8i9J0k1L2';
const SECRET = `whsec_${RANDOM}`;
const KEYS = {
  STRIPE_SECRET_KEY: `sk_${'test'}_${RANDOM}`, STRIPE_PUBLISHABLE_KEY: `pk_${'test'}_${RANDOM}`,
  STRIPE_WEBHOOK_SECRET: SECRET,
};

function setup(keys = KEYS) {
  const DB = makeDb();
  DB.raw.exec(`
    INSERT INTO users (id, first_name, last_name, phone, stripe_customer_id, stripe_payment_method_id, card_brand, card_last4)
      VALUES ('u1','Ana','Diaz','+18055550001','cus_1','pm_1','visa','4242'),
             ('u2','Bo','Lee','+18055550002',NULL,NULL,NULL,NULL);
    INSERT INTO sessions (id, user_id, expires_at) VALUES ('s1','u1',datetime('now','+1 day')),('s2','u2',datetime('now','+1 day'));
    INSERT INTO locations (id,user_id,label,address_line1,city,zip,zone_id) VALUES ('l1','u1','Home','1 A St','Thousand Oaks','91360',2);
    INSERT INTO orders (id,user_id,location_id,zone_id,delivery_date,window_start,window_end,address_snapshot,tip_cents,booking_total_cents)
      VALUES ('o1','u1','l1',2,'2026-12-30','09:00','13:00','{}',500,2999);
    INSERT INTO memberships (id,user_id,plan_id,zone_id,price_cents,visits_included,status,cycle_start,cycle_end)
      VALUES ('m1','u1',1,2,5999,4,'paused','2026-01-31','2026-02-27');`);
  return { DB, ...keys };
}
const deliver = (env, cents = 6000, how = 'card') => env.DB.raw.exec(
  `UPDATE orders SET status='delivered', fuel_total_cents=${cents}, settlement_method='${how}' WHERE id='o1'`);
const order = (env) => env.DB.raw.prepare("SELECT * FROM orders WHERE id='o1'").get();
const member = (env) => env.DB.raw.prepare("SELECT * FROM memberships WHERE id='m1'").get();
const ledger = (env) => env.DB.raw.prepare('SELECT * FROM payments ORDER BY rowid').all();

/* --- fetch ------------------------------------------------------------------ */

let calls = [];
/** Each reply is [status, body], an Error to throw, or a function of the call. */
function stub(...replies) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const call = {
      url, method: init.method, key: init.headers['idempotency-key'],
      auth: init.headers.authorization, version: init.headers['stripe-version'],
      form: Object.fromEntries(new URLSearchParams(init.body ?? '')),
    };
    calls.push(call);
    const next = replies.shift();
    if (!next) throw new Error(`unexpected call to ${url}`);
    if (next instanceof Error) throw next;
    const [status, body] = typeof next === 'function' ? next(call) : next;
    return new Response(JSON.stringify(body), { status });
  };
}
const pi = (o = {}) => ({ id: 'pi_1', status: 'succeeded', amount: 2999, amount_received: 2999, client_secret: 'cs', ...o });
const API = 'https://api.stripe.com/v1';

/* ------------------------------------------------------------- signature --- */

const sign = (body, secret = SECRET, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

test('signature', async () => {
  const body = '{"id":"evt_1","name":"Zoë"}';
  const t = 1798765432;
  const good = sign(body, SECRET, t);
  const v = (b, h, now = t, s = SECRET) => S.verifyStripeSignature(b, h, s, { now });

  assert.deepEqual(await v(body, good), { ok: true });
  assert.deepEqual(await v(new TextEncoder().encode(body).buffer, good), { ok: true });
  // unknown entries, a fake v0, and a rolled secret's extra v1
  assert.equal((await v(body, `payload=a2,${good.replace(',v1=', `,v0=${'0'.repeat(64)},v1=${'0'.repeat(64)},v1=`)},secret=x`)).ok, true);

  assert.equal((await v(body, good, t, 'whsec_other')).reason, 'no_match');
  assert.equal((await v(body.replace('evt_1', 'evt_2'), good)).reason, 'no_match');
  assert.equal((await v(body, good.replace(`t=${t}`, `t=${t + 1}`))).reason, 'no_match');
  assert.equal((await v(body, good, t + 300)).ok, true);
  assert.equal((await v(body, good, t + 301)).reason, 'stale');
  assert.equal((await v(body, good, t - 301)).reason, 'stale');
  assert.equal((await v(body, null)).reason, 'missing_header');
  for (const bad of ['garbage', 't=1', 'v1=abc', `t=x,v1=${'a'.repeat(64)}`, `t=${t},v1=zz`, good.replace('v1=', 'v0=')]) {
    assert.equal((await v(body, bad)).reason, 'malformed_header', bad);
  }
});

/* -------------------------------------------------------------- disabled --- */

test('disabled: nothing is called and nothing is written', async () => {
  for (const key of [undefined, '', 'sk_test_xxx', 'sk_test_your_key_here', `pk_test_${RANDOM}`]) {
    const env = setup({ ...KEYS, STRIPE_SECRET_KEY: key });
    deliver(env);
    const before = JSON.stringify([order(env), member(env), ledger(env)]);
    stub();
    const user = { id: 'u1', stripe_customer_id: 'cus_1', stripe_payment_method_id: 'pm_1' };
    const args = { customerId: 'cus_1', paymentMethodId: 'pm_1', amountCents: 100, orderId: 'o1', idempotencyKey: 'k' };
    const results = await Promise.all([
      S.ensureCustomer(env, user), S.ensureCustomer(env, { id: 'u2' }),
      S.createSetupIntent(env, { customerId: 'cus_1', userId: 'u1' }), S.retrieveSetupIntent(env, 'seti_1'),
      S.retrievePaymentMethod(env, 'pm_1'), S.attachPaymentMethod(env, args), S.setDefaultPaymentMethod(env, args),
      S.detachPaymentMethod(env, 'pm_1'), S.createCharge(env, args), S.confirmCharge(env, 'pi_1', args),
      S.readIntent(env, 'pi_1'), S.findIntent(env, args), S.listRefunds(env, 'pi_1'),
      S.cancelPaymentIntent(env, 'pi_1'), S.refund(env, { paymentIntentId: 'pi_1', amountCents: 1, idempotencyKey: 'k' }),
      S.ensurePlanProduct(env, { slug: 'vip', name: 'V' }),
      S.createSubscription(env, { customerId: 'cus_1', priceCents: 1, productId: 'p', membershipId: 'm1', idempotencyKey: 'k' }),
      S.retrieveSubscription(env, 'sub_1'), S.endSubscription(env, 'sub_1'),
      S.cancelSubscriptionAtPeriodEnd(env, 'sub_1'), S.resumeSubscription(env, 'sub_1'),
      P.chargeBookingForOrder(env, 'o1'), P.chargeFuelForOrder(env, 'o1'), P.chargeCancellationFee(env, 'o1'),
      P.refundBookingForCancellation(env, 'o1'), P.abandonBooking(env, 'o1'), P.settleFuelDifference(env, 'o1'),
      P.customerFor(env, user), P.adoptCard(env, user, 'pm_1', 1),
      P.removeCard(env, user), P.startMembership(env, 'm1'), P.cancelMembershipAtPeriodEnd(env, 'm1'), P.resumeMembership(env, 'm1'),
    ]);
    for (const r of results) { assert.equal(r.ok, false); assert.equal(r.disabled, true); }
    assert.equal(calls.length, 0);
    assert.equal(JSON.stringify([order(env), member(env), ledger(env)]), before);
  }
});

/* ------------------------------------------------------------- stripe.js --- */

test('request shape of each operation', async () => {
  const env = { ...KEYS };
  const one = async (reply, run, expected) => {
    stub([200, reply]);
    const r = await run();
    assert.equal(r.ok, true);
    const c = calls[0];
    assert.equal(c.auth, `Bearer ${KEYS.STRIPE_SECRET_KEY}`);
    assert.equal(c.version, S.STRIPE_API_VERSION);
    assert.equal(c.method, expected.method ?? 'POST');
    assert.equal(c.url, API + expected.path);
    assert.deepEqual(c.form, expected.form ?? {});
    if (expected.key instanceof RegExp) assert.match(c.key, expected.key);
    else assert.equal(c.key, expected.key);
    return r;
  };
  const args = { customerId: 'cus_1', paymentMethodId: 'pm_1', amountCents: 2999, orderId: 'o1', idempotencyKey: 'K' };
  const card = { id: 'pm_1', type: 'card', customer: 'cus_1', card: { brand: 'visa', last4: '4242' } };
  const sub = { id: 'sub_1', status: 'active', cancel_at_period_end: false, items: { data: [{ current_period_start: 1, current_period_end: 2 }] } };

  await one({ id: 'seti_1', client_secret: 'x' }, () => S.createSetupIntent(env, { customerId: 'cus_1', userId: 'u1' }),
    { path: '/setup_intents', key: /^fitzy:setup:/, form: { customer: 'cus_1', usage: 'off_session', 'allowed_payment_method_types[0]': 'card', 'metadata[user_id]': 'u1' } });
  await one({ id: 'seti_1' }, () => S.retrieveSetupIntent(env, 'seti_1'), { method: 'GET', path: '/setup_intents/seti_1' });
  await one(card, () => S.retrievePaymentMethod(env, 'pm_1'), { method: 'GET', path: '/payment_methods/pm_1' });
  await one(card, () => S.attachPaymentMethod(env, args), { path: '/payment_methods/pm_1/attach', key: /^fitzy:attach:/, form: { customer: 'cus_1' } });
  await one({}, () => S.setDefaultPaymentMethod(env, args),
    { path: '/customers/cus_1', key: /^fitzy:default:/, form: { 'invoice_settings[default_payment_method]': 'pm_1' } });
  await one({ ...card, customer: null }, () => S.detachPaymentMethod(env, 'pm_1'), { path: '/payment_methods/pm_1/detach', key: /^fitzy:detach:/ });
  const chargeForm = {
    amount: '2999', currency: 'usd', customer: 'cus_1', payment_method: 'pm_1', 'allowed_payment_method_types[0]': 'card',
    confirm: 'true', 'metadata[order_id]': 'o1',
  };
  await one(pi(), () => S.createCharge(env, { ...args, kind: 'booking', offSession: false }),
    { path: '/payment_intents', key: 'K', form: { ...chargeForm, use_stripe_sdk: 'true', 'metadata[kind]': 'booking' } });
  await one(pi(), () => S.createCharge(env, { ...args, kind: 'fuel' }),
    { path: '/payment_intents', key: 'K', form: { ...chargeForm, off_session: 'true', 'metadata[kind]': 'fuel' } });
  await one(pi(), () => S.confirmCharge(env, 'pi_1', args),
    { path: '/payment_intents/pi_1/confirm', key: 'K', form: { payment_method: 'pm_1', off_session: 'true' } });
  await one(pi(), () => S.readIntent(env, 'pi_1'), { method: 'GET', path: '/payment_intents/pi_1' });
  await one({ data: [], has_more: false }, () => S.findIntent(env, { customerId: 'cus_1', orderId: 'o1', kind: 'fuel', since: 5 }),
    { method: 'GET', path: '/payment_intents?customer=cus_1&created%5Bgte%5D=5&limit=100' });
  await one({ id: 'pi_1', status: 'canceled' }, () => S.cancelPaymentIntent(env, 'pi_1'),
    { path: '/payment_intents/pi_1/cancel', key: /^fitzy:cancel-pi:/, form: { cancellation_reason: 'requested_by_customer' } });
  await one({ id: 're_1', status: 'succeeded' }, () => S.refund(env, { paymentIntentId: 'pi_1', amountCents: 499, orderId: 'o1', paymentId: 'p1', idempotencyKey: 'R' }), {
    path: '/refunds', key: 'R', form: {
      payment_intent: 'pi_1', amount: '499', reason: 'requested_by_customer', 'metadata[order_id]': 'o1', 'metadata[payment_id]': 'p1',
    },
  });
  await one({ data: [] }, () => S.listRefunds(env, 'pi_1'), { method: 'GET', path: '/refunds?payment_intent=pi_1&limit=100' });
  await one(sub, () => S.createSubscription(env, { customerId: 'cus_1', priceCents: 5999, productId: 'prod', membershipId: 'm1', idempotencyKey: 'S' }), {
    path: '/subscriptions', key: 'S', form: {
      customer: 'cus_1', 'items[0][price_data][currency]': 'usd', 'items[0][price_data][product]': 'prod',
      'items[0][price_data][unit_amount]': '5999', 'items[0][price_data][recurring][interval]': 'month',
      payment_behavior: 'error_if_incomplete', 'metadata[membership_id]': 'm1',
    },
  });
  await one({ ...sub, status: 'canceled' }, () => S.endSubscription(env, 'sub_1'), { method: 'DELETE', path: '/subscriptions/sub_1' });
  await one(sub, () => S.retrieveSubscription(env, 'sub_1'), { method: 'GET', path: '/subscriptions/sub_1' });
  await one(sub, () => S.cancelSubscriptionAtPeriodEnd(env, 'sub_1'), { path: '/subscriptions/sub_1', key: /^fitzy:sub-cancel:/, form: { cancel_at_period_end: 'true' } });
  await one(sub, () => S.resumeSubscription(env, 'sub_1'), { path: '/subscriptions/sub_1', key: /^fitzy:sub-cancel:/, form: { cancel_at_period_end: 'false' } });

  stub([404, { error: { type: 'invalid_request_error', code: 'resource_missing' } }], [200, {}]);
  assert.equal((await S.ensurePlanProduct(env, { slug: 'vip', name: 'Fitzy VIP' })).id, 'fitzy_plan_vip');
  assert.deepEqual([calls[0].method, calls[0].url], ['GET', `${API}/products/fitzy_plan_vip`]);
  assert.deepEqual(calls[1].form, { id: 'fitzy_plan_vip', name: 'Fitzy VIP' });
  assert.match(calls[1].key, /^fitzy:product:/);

  await assert.rejects(S.stripeRequest(env, 'POST', '/refunds', {}), /idempotency key/);
  stub();
  for (const bad of [0, -5, 10.5, NaN, '100']) {
    assert.equal((await S.createCharge(env, { ...args, amountCents: bad })).error, 'invalid_amount');
    assert.equal((await S.refund(env, { paymentIntentId: 'p', amountCents: bad, idempotencyKey: 'k' })).error, 'invalid_amount');
  }
  assert.equal(calls.length, 0);
});

/* ===========================================================================
   From here on, against a fake Stripe that keeps state. `held` is the money
   it has for the order, which is what every one of these is really about.
   =========================================================================== */

const x = (env, sql) => env.DB.raw.exec(sql);
const cancelOrder = (env, refund = null, owed = null) => x(env,
  `UPDATE orders SET status='cancelled', cancellation_refund_cents=${refund}, cancellation_owed_cents=${owed},
     refund_status=${refund > 0 ? "'due'" : 'NULL'} WHERE id='o1'`);
/** Pretend the last attempt was long enough ago that it is not still running. */
const later = (env, ago = '-10 minutes') => x(env,
  `UPDATE payments SET updated_at=datetime('now','${ago}'), created_at=datetime('now','${ago}')`);
const reviews = (env) => env.DB.raw.prepare('SELECT * FROM payment_reviews ORDER BY id').all();
const rows = (env) => ledger(env).map((l) => [l.kind, l.attempt, l.status, l.amount_cents]);
const pay = (env) => { const o = order(env); return [o.booking_payment_status, o.fuel_payment_status]; };
const receipt = async (env) => orderView(env.DB, await loadOrder(env.DB, 'u1', 'o1'), await orderSettings(env.DB));

let n = 0;
const event = (type, object, id = `evt_${n += 1}`) => ({ id, type, livemode: false, data: { object } });
async function send(env, ev, header) {
  const body = JSON.stringify(ev);
  const res = await webhook({
    env, request: new Request('https://x/api/stripe/webhook', { method: 'POST', body, headers: { 'stripe-signature': header ?? sign(body) } }),
  });
  return { status: res.status, ...(await res.json()) };
}
const paid = (fake, id) => event('payment_intent.succeeded', { ...fake.intents.get(id) });

/* --------------------------------------------------------------- charges --- */

test('booking: charged once, however often it is asked, or at once', async () => {
  const env = setup(); const f = fakeStripe();
  const both = await Promise.all([P.chargeBookingForOrder(env, 'o1'), P.chargeBookingForOrder(env, 'o1')]);
  assert.deepEqual(both.map((r) => r.error).sort(), ['in_flight', null].sort());
  assert.equal((await P.chargeBookingForOrder(env, 'o1')).already, true);
  assert.equal(f.held('o1'), 2999);
  assert.equal(f.calls.length, 1);
  assert.equal(order(env).booking_payment_status, 'paid');
});

test('booking: asking again about a pending approval returns the same one', async () => {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'approve';
  const a = await P.chargeBookingForOrder(env, 'o1');
  const b = await P.chargeBookingForOrder(env, 'o1');
  assert.deepEqual([a.ok, a.requires_action, a.client_secret, b.id, b.client_secret], [false, true, 'cs', a.id, 'cs']);
  assert.equal(order(env).booking_payment_status, 'requires_action');
  assert.equal(f.intents.size, 1);
});

test('fuel: a decline stays visible, and the retry reuses the same intent', async () => {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'approve';
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, 'not_settled');
  deliver(env);
  const r = await P.chargeFuelForOrder(env, 'o1');
  assert.deepEqual([r.ok, r.error, r.requires_action], [false, 'authentication_required', true]);
  assert.deepEqual([order(env).fuel_payment_status, order(env).fuel_payment_error], ['failed', 'authentication_required']);
  assert.equal((await P.unpaidFuel(env.DB))[0].owed, '$60.00');
  x(env, "UPDATE users SET stripe_payment_method_id='pm_2' WHERE id='u1'");
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
  assert.equal(f.intents.size, 1);
  assert.equal((await P.unpaidFuel(env.DB)).length, 0);
  assert.deepEqual(rows(env), [['fuel', 1, 'failed', 6000], ['fuel', 2, 'succeeded', 6000]]);
});

test('fuel: no answer is neither paid nor failed, and the retry repeats the same request', async () => {
  for (const lost of ['before', 'after', 500]) {
    const env = setup(); const f = fakeStripe(); deliver(env);
    f.next = [lost];
    const r = await P.chargeFuelForOrder(env, 'o1');
    assert.deepEqual([r.ok, r.outcome_unknown, order(env).fuel_payment_status], [false, true, 'processing']);
    // the card on file changing in between does not change the repeated request
    x(env, "UPDATE users SET stripe_payment_method_id='pm_2' WHERE id='u1'");
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
    assert.deepEqual([f.calls[0].key, f.calls[0].form], [f.calls[1].key, f.calls[1].form]);
    assert.equal(f.held('o1'), 6000);
    assert.equal(ledger(env).length, 1);
  }
  const env = setup(); const f = fakeStripe(); deliver(env); f.next = ['before'];
  await P.chargeFuelForOrder(env, 'o1');
  later(env, '-24 hours');
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, 'needs_reconciling');
  assert.equal(f.calls.length, 1);
});

test('fuel: cash, zero, and no card never reach Stripe', async () => {
  for (const how of ['cash', 'mixed']) {
    const env = setup(); const f = fakeStripe(); deliver(env, 6000, how);
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).status, 'not_required');
    assert.equal(order(env).fuel_payment_status, 'not_required');
    assert.equal(f.calls.length, 0);
  }
  const env = setup(); const f = fakeStripe(); deliver(env);
  x(env, "UPDATE users SET stripe_payment_method_id=NULL WHERE id='u1'");
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, 'no_card');
  assert.deepEqual([order(env).fuel_payment_status, order(env).fuel_payment_error], ['failed', 'no_card']);
  assert.equal((await P.unpaidFuel(env.DB)).length, 1);
  assert.equal(f.calls.length, 0);
});

/* ------------------------------------------- 1. replacement PaymentIntents --- */

/** An unpaid charge whose intent Stripe has since cancelled. */
async function deadIntent(kind) {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline';
  if (kind === 'fuel') deliver(env);
  const charge = () => (kind === 'fuel' ? P.chargeFuelForOrder : P.chargeBookingForOrder)(env, 'o1');
  const old = (await charge()).id;
  f.intents.get(old).status = 'canceled';
  return { env, f, old, charge };
}

test('1: a replacement that is declined is recorded, and is the one retried', async () => {
  const { env, f, old, charge } = await deadIntent('fuel');
  const r = await charge();
  assert.equal(r.ok, false);
  assert.notEqual(r.id, old);
  assert.equal(order(env).stripe_fuel_pi, r.id);
  assert.deepEqual(ledger(env).map((l) => [l.status, l.stripe_id]), [['failed', old], ['failed', r.id]]);
  f.behaviour.pm_1 = null;
  const again = await charge();
  assert.deepEqual([again.ok, again.id, f.held('o1')], [true, r.id, 6000]);
});

test('1: a replacement awaiting approval is the one called off', async () => {
  const { env, f, charge } = await deadIntent('booking');
  f.behaviour.pm_1 = 'approve';
  const r = await charge();
  assert.deepEqual([r.requires_action, order(env).stripe_booking_pi], [true, r.id]);
  cancelOrder(env, 2999);
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).status, 'nothing_charged');
  assert.equal(f.intents.get(r.id).status, 'canceled');
  assert.deepEqual([order(env).booking_payment_status, order(env).refund_status], ['cancelled', 'not_applicable']);
});

test('1: a replacement that succeeds settles its ledger row', async () => {
  const { env, f, charge } = await deadIntent('fuel');
  f.behaviour.pm_1 = null;
  const r = await charge();
  assert.equal(r.ok, true);
  assert.deepEqual(ledger(env).map((l) => l.status), ['failed', 'succeeded']);
  assert.deepEqual([ledger(env)[1].stripe_id, order(env).stripe_fuel_pi, pay(env)[1]], [r.id, r.id, 'paid']);
});

test('1: a replacement whose response is lost is not made twice', async () => {
  const { env, f, charge } = await deadIntent('fuel');
  f.behaviour.pm_1 = null;
  f.next = [null, 'after'];           // reads the dead one, then loses the new one
  assert.equal((await charge()).outcome_unknown, true);
  assert.equal((await charge()).ok, true);
  assert.equal(f.held('o1'), 6000);

  // or its event gets here first
  const b = await deadIntent('fuel');
  b.f.behaviour.pm_1 = null; b.f.next = [null, 'after'];
  await b.charge();
  await send(b.env, paid(b.f, 'pi_2'));
  assert.deepEqual([pay(b.env)[1], order(b.env).stripe_fuel_pi, reviews(b.env).length], ['paid', 'pi_2', 0]);
});

/* ------------------------------------------------- 2. what the receipt says --- */

test('2: the receipt says paid only when it is', async () => {
  const env = setup(); fakeStripe(); deliver(env);
  x(env, "UPDATE orders SET stripe_fuel_pi='pi_x', stripe_booking_pi='pi_y'");
  const says = async (b, f) => {
    x(env, `UPDATE orders SET booking_payment_status='${b}', fuel_payment_status='${f}'`);
    const c = (await receipt(env)).charges;
    return [c.booking.title, c.fuel.note];
  };
  for (const s of ['failed', 'requires_action']) {
    const [title, note] = await says(s, s);
    assert.equal(title, 'Booking payment did not go through');
    assert.match(note, /did not go through/);
  }
  for (const s of ['not_charged', 'processing']) assert.deepEqual(await says(s, s), ['Booking charges', 'Fuel: card. Charge pending.']);
  assert.deepEqual(await says('paid', 'paid'), ['Charged at booking', 'Fuel paid by card.']);
  assert.deepEqual(await says('settled_outside', 'settled_outside'), ['Booking charges', null]);
  assert.equal((await says('refunded', 'refunded'))[1], 'Fuel refunded to your card.');
});

test('2: a real declined charge, end to end', async () => {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env);
  await P.chargeFuelForOrder(env, 'o1');
  assert.ok(order(env).stripe_fuel_pi);
  assert.doesNotMatch((await receipt(env)).charges.fuel.note, /paid/i);
});

/* ------------------------------------------------- 3. cancelled and charged --- */

test('3a: a cancel that lands before the claim stops the charge', async () => {
  const env = setup(); const f = fakeStripe();
  const batch = env.DB.batch; let cancelled = null;
  env.DB.batch = async (list) => {
    env.DB.batch = batch;
    cancelOrder(env, 2999);
    cancelled = await P.refundBookingForCancellation(env, 'o1');
    return batch(list);
  };
  const r = await P.chargeBookingForOrder(env, 'o1');
  assert.deepEqual([cancelled.status, r.error, f.calls.length, f.held('o1')], ['nothing_charged', 'order_cancelled', 0, 0]);
  assert.equal(ledger(env).length, 0);
});

test('3a: a cancel that lands while Stripe is charging is refunded', async () => {
  const env = setup(); const f = fakeStripe(); let seen;
  f.next = [async () => {
    cancelOrder(env, 2499);
    seen = await P.refundBookingForCancellation(env, 'o1');
  }];
  const r = await P.chargeBookingForOrder(env, 'o1');
  assert.equal(seen.outcome_unknown, true);
  assert.equal(r.error, 'order_cancelled');
  assert.deepEqual([f.held('o1'), order(env).refund_status, pay(env)[0]], [500, 'issued', 'partially_refunded']);
});

test('3a: and if that refund cannot be sent, it stays due and is sent later', async () => {
  const env = setup(); const f = fakeStripe();
  f.next = [() => cancelOrder(env, 2999), 'before'];
  await P.chargeBookingForOrder(env, 'o1');
  assert.deepEqual([order(env).refund_status, f.held('o1')], ['due', 2999]);
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
  assert.deepEqual([order(env).refund_status, f.held('o1')], ['issued', 0]);
});

test('3b: a success arriving by webhook for a cancelled order is refunded', async () => {
  for (const [stored, left] of [[2499, 500], [null, 0]]) {
    const env = setup(); const f = fakeStripe(); f.next = ['after'];
    await P.chargeBookingForOrder(env, 'o1');
    cancelOrder(env, stored);
    const ev = paid(f, [...f.intents.keys()][0]);
    // the refund does not get through at first, so Stripe is asked to deliver again
    f.next = ['before'];
    assert.equal((await send(env, ev)).status, 500);
    assert.deepEqual([order(env).refund_status, order(env).cancellation_refund_cents], ['due', stored ?? 2999]);
    assert.deepEqual(await send(env, ev), { status: 200, received: true, duplicate: true });
    assert.deepEqual([f.held('o1'), order(env).refund_status], [left, 'issued']);
    await send(env, ev);
    assert.equal(f.held('o1'), left);
  }
});

test('3b: a lost charge on a cancelled order is looked up, never repeated', async () => {
  for (const [lost, status, state] of [['before', 'nothing_charged', 'cancelled'], ['after', 'succeeded', 'refunded']]) {
    for (const ago of ['-10 minutes', '-3 days']) {
      const env = setup(); const f = fakeStripe(); f.next = [lost];
      await P.chargeBookingForOrder(env, 'o1');
      if (f.intents.size) f.intents.get('pi_1').created -= ago === '-3 days' ? 3 * 86400 : 600;
      cancelOrder(env, 2999); later(env, ago);
      const r = await P.refundBookingForCancellation(env, 'o1');
      assert.deepEqual([r.ok, r.status, pay(env)[0], f.held('o1')], [true, status, state, 0]);
      assert.equal(f.lines().filter((l) => l === 'POST /payment_intents').length, 1);
    }
  }
});

test('3c: abandoning a booking calls off the charge, or returns all of it', async () => {
  let env = setup(); let f = fakeStripe(); f.behaviour.pm_1 = 'approve';
  await P.chargeBookingForOrder(env, 'o1');
  assert.equal((await P.abandonBooking(env, 'o1')).error, 'order_not_cancelled');
  cancelOrder(env);
  assert.equal((await P.abandonBooking(env, 'o1')).status, 'nothing_charged');
  assert.equal(f.intents.get('pi_1').status, 'canceled');

  // the customer approved it in the same moment
  env = setup(); f = fakeStripe(); f.behaviour.pm_1 = 'approve';
  await P.chargeBookingForOrder(env, 'o1');
  Object.assign(f.intents.get('pi_1'), { status: 'succeeded', amount_received: 2999 });
  cancelOrder(env, 499);              // a stored policy amount does not apply here
  assert.equal((await P.abandonBooking(env, 'o1')).ok, true);
  assert.deepEqual([f.held('o1'), pay(env)[0], order(env).refund_status], [0, 'refunded', 'issued']);
});

/* --------------------------------------------------------------- 4. refunds --- */

async function bookedAndCancelled(refund) {
  const env = setup(); const f = fakeStripe();
  await P.chargeBookingForOrder(env, 'o1');
  cancelOrder(env, refund);
  return { env, f };
}

test('4: the stored amount, once', async () => {
  const { env, f } = await bookedAndCancelled(499);
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).already, true);
  assert.deepEqual([f.refunded('pi_1'), order(env).booking_refunded_cents, pay(env)[0]], [499, 499, 'partially_refunded']);
  const z = await bookedAndCancelled(0);
  assert.equal((await P.refundBookingForCancellation(z.env, 'o1')).status, 'nothing_due');
  const y = await bookedAndCancelled(3000);
  assert.equal((await P.refundBookingForCancellation(y.env, 'o1')).error, 'exceeds_refundable');
  assert.equal(y.f.refunds.length, 0);
});

test('4: a lost refund, partial or full, is counted once', async () => {
  for (const amount of [499, 2999]) for (const heard of [false, true]) {
    const { env, f } = await bookedAndCancelled(amount);
    f.next = ['after'];
    assert.equal((await P.refundBookingForCancellation(env, 'o1')).outcome_unknown, true);
    assert.equal(order(env).refund_status, 'due');
    if (heard) await send(env, event('charge.refunded', { id: 'ch', payment_intent: 'pi_1', amount_refunded: amount }));
    assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
    assert.deepEqual([f.refunded('pi_1'), order(env).booking_refunded_cents, order(env).refund_status], [amount, amount, 'issued']);
    assert.deepEqual(rows(env)[1], ['refund', 1, 'succeeded', amount]);
  }
});

test('4: the event arriving before our own response is counted once', async () => {
  const { env, f } = await bookedAndCancelled(499);
  f.next = [() => send(env, event('charge.refunded', { payment_intent: 'pi_1', amount_refunded: 499 }))];
  await P.refundBookingForCancellation(env, 'o1');
  assert.deepEqual([order(env).booking_refunded_cents, order(env).refund_status], [499, 'issued']);
});

test('4: a refund lost for over a day is looked up', async () => {
  for (const lost of ['before', 'after']) {
    const { env, f } = await bookedAndCancelled(499);
    f.next = [lost];
    await P.refundBookingForCancellation(env, 'o1');
    later(env, '-2 days');
    assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
    assert.deepEqual([f.refunded('pi_1'), order(env).booking_refunded_cents], [499, 499]);
  }
});

/* --------------------------------------------------------------- 5. webhook --- */

const lostFuel = async (cents = 6000) => {
  const env = setup(); const f = fakeStripe(); deliver(env, cents); f.next = ['after'];
  await P.chargeFuelForOrder(env, 'o1');
  return { env, f };
};

test('5: refused without usable keys, a good signature, or the right mode', async () => {
  const ev = event('payment_intent.succeeded', { id: 'pi_1', amount_received: 2999, metadata: { order_id: 'o1', kind: 'booking' } });
  const live = (k) => k.replace('_test_', '_live_');
  for (const over of [{ STRIPE_SECRET_KEY: undefined }, { STRIPE_PUBLISHABLE_KEY: undefined },
    { STRIPE_WEBHOOK_SECRET: 'whsec_xxx' }, { STRIPE_WEBHOOK_SECRET: undefined },
    { STRIPE_SECRET_KEY: live(KEYS.STRIPE_SECRET_KEY) }]) {
    assert.equal((await send({ ...setup(), ...over }, ev)).status, 503);
  }
  const env = setup(); const f = fakeStripe();
  assert.equal((await send(env, ev, sign(JSON.stringify(ev), 'whsec_wrong'))).status, 400);
  assert.equal((await send(env, ev, sign(JSON.stringify(ev), SECRET, 1000))).status, 400);
  for (const livemode of [true, undefined]) assert.equal((await send(env, { ...ev, livemode })).status, 400);
  const liveEnv = { ...setup(), STRIPE_SECRET_KEY: live(KEYS.STRIPE_SECRET_KEY), STRIPE_PUBLISHABLE_KEY: live(KEYS.STRIPE_PUBLISHABLE_KEY) };
  assert.equal((await send(liveEnv, ev)).status, 400);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) n FROM stripe_events').get().n, 0);
  assert.deepEqual([pay(env)[0], f.calls.length], ['not_charged', 0]);
});

test('5: a payment we did not ask for is flagged, not believed', async () => {
  // never charged at all
  let env = setup(); fakeStripe();
  const pi = (o) => ({ id: 'pi_z', amount_received: 2999, metadata: { order_id: 'o1', kind: 'booking' }, ...o });
  const ev = event('payment_intent.succeeded', pi());
  assert.equal((await send(env, ev)).status, 200);
  await send(env, { ...ev, id: 'evt_other' });
  assert.deepEqual([pay(env)[0], order(env).stripe_booking_pi], ['not_charged', null]);
  assert.deepEqual(reviews(env).map((r) => [r.reason, r.order_id, r.stripe_id]), [['unexpected_payment', 'o1', 'pi_z']]);

  // a second intent for an order already paid
  env = setup(); fakeStripe();
  const mine = (await P.chargeBookingForOrder(env, 'o1')).id;
  await send(env, ev);
  assert.equal(order(env).stripe_booking_pi, mine);
  assert.equal(reviews(env).length, 1);

  // the right intent for one cent, and an order that does not exist
  const l = await lostFuel();
  const one = paid(l.f, 'pi_1'); one.data.object.amount_received = 1;
  await send(l.env, one);
  await send(l.env, event('payment_intent.succeeded', pi({ id: 'pi_n', metadata: { order_id: 'nope', kind: 'booking' } })));
  assert.deepEqual([pay(l.env)[1], ledger(l.env)[0].status], ['processing', 'unknown']);
  assert.deepEqual((await P.paymentsToReview(l.env.DB)).map((r) => [r.reason, r.expected_cents, r.actual_cents]),
    [['amount_mismatch', 6000, 1], ['unexpected_payment', null, 2999]]);
});

test('5: a lost charge is settled by its event, once', async () => {
  const { env, f } = await lostFuel();
  const ev = paid(f, 'pi_1');
  const rs = await Promise.all([send(env, ev), send(env, ev)]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200]);
  assert.equal((await send(env, ev)).duplicate, true);
  assert.deepEqual([pay(env)[1], ledger(env)[0].status, ledger(env)[0].stripe_id], ['paid', 'succeeded', 'pi_1']);
  assert.equal(reviews(env).length, 0);
  // an older failure turning up late does not undo it
  await send(env, event('payment_intent.payment_failed', { ...f.intents.get('pi_1'), last_payment_error: { code: 'card_declined' } }));
  assert.equal(pay(env)[1], 'paid');
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).already, true);
});

test('5: a failure event settles a lost decline, and other events are ignored', async () => {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env); f.next = ['after'];
  await P.chargeFuelForOrder(env, 'o1');
  await send(env, event('payment_intent.payment_failed', { ...f.intents.get('pi_1'), last_payment_error: { code: 'card_declined' } }));
  assert.deepEqual([pay(env)[1], order(env).fuel_payment_error, order(env).stripe_fuel_pi], ['failed', 'card_declined', 'pi_1']);
  for (const [type, object] of [['customer.created', {}], ['constructor', {}], ['__proto__', {}],
    ['payment_intent.succeeded', { id: 'pi_s', metadata: {} }], ['payment_intent.succeeded', { id: 'pi_s', metadata: { order_id: 'o1', kind: 'constructor' } }]]) {
    assert.equal((await send(env, event(type, object))).status, 200);
  }
  assert.equal(reviews(env).length, 0);
});

test('5: a failed handler is not recorded, so the retry works', async () => {
  const { env, f } = await lostFuel();
  const batch = env.DB.batch;
  env.DB.batch = async () => { throw new Error('D1 down'); };
  const ev = paid(f, 'pi_1');
  assert.equal((await send(env, ev)).status, 500);
  env.DB.batch = batch;
  assert.equal((await send(env, ev)).duplicate, undefined);
  assert.equal(pay(env)[1], 'paid');
});

/* ------------------------------------------------------ 6. corrected gallons --- */

test('6: a paid delivery corrected down or up is refused, then settled', async () => {
  for (const [now, kind, moved] of [[1500, 'fuel_refund', 4500], [6500, 'fuel_adjustment', 500]]) {
    const env = setup(); const f = fakeStripe(); deliver(env);
    await P.chargeFuelForOrder(env, 'o1');
    deliver(env, now);
    const r = await P.chargeFuelForOrder(env, 'o1');
    assert.deepEqual([r.ok, r.error, r.charged_cents, r.total_cents], [false, 'amount_changed', 6000, now]);
    assert.equal(f.held('o1'), 6000);
    assert.equal((await P.unpaidFuel(env.DB)).length, now > 6000 ? 1 : 0);
    assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
    assert.equal((await P.settleFuelDifference(env, 'o1')).status, 'settled');
    assert.deepEqual([f.held('o1'), pay(env)[1]], [now, 'paid']);
    assert.deepEqual(rows(env).at(-1), [kind, 1, 'succeeded', moved]);
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).already, true);
    assert.equal((await P.unpaidFuel(env.DB)).length, 0);
    // and corrected again
    deliver(env, 5000);
    await P.settleFuelDifference(env, 'o1');
    assert.equal(f.held('o1'), 5000);
  }
});

test('6: a lost charge is not repeated at the old amount', async () => {
  for (const lost of ['before', 'after']) {
    const env = setup(); const f = fakeStripe(); deliver(env); f.next = [lost];
    await P.chargeFuelForOrder(env, 'o1');
    deliver(env, 1500);
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, 'amount_changed');
    assert.equal(f.calls.length, 1);
    later(env);
    assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
    assert.deepEqual([f.held('o1'), pay(env)[1]], [1500, 'paid']);
  }
});

test('6: an event for the old amount records the money and leaves the order unpaid', async () => {
  const { env, f } = await lostFuel();
  deliver(env, 1500);
  await send(env, paid(f, 'pi_1'));
  assert.equal(pay(env)[1], 'processing');
  assert.deepEqual([reviews(env)[0].reason, reviews(env)[0].expected_cents, reviews(env)[0].actual_cents], ['amount_mismatch', 1500, 6000]);
  await P.settleFuelDifference(env, 'o1');
  assert.deepEqual([f.held('o1'), pay(env)[1]], [1500, 'paid']);
});

test('6: an unpaid charge for the wrong amount is replaced, never edited', async () => {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env);
  await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 6100); f.behaviour.pm_1 = null;
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
  assert.deepEqual([f.intents.get('pi_1').status, f.held('o1'), pay(env)[1]], ['canceled', 6100, 'paid']);
});

test('6: reopened and never delivered, or switched to cash, gives it all back', async () => {
  for (const sql of ["status='no_access', fuel_total_cents=NULL, settlement_method=NULL", "status='cancelled'", "settlement_method='mixed'"]) {
    const env = setup(); const f = fakeStripe(); deliver(env);
    await P.chargeFuelForOrder(env, 'o1');
    x(env, `UPDATE orders SET ${sql}`);
    assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true, sql);
    assert.deepEqual([f.held('o1'), pay(env)[1]], [0, 'refunded']);
  }
});

test('6: a declined shortfall stays owed and holds the card', async () => {
  const env = setup(); const f = fakeStripe(); deliver(env);
  await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 6500); f.behaviour.pm_1 = 'decline';
  assert.equal((await P.settleFuelDifference(env, 'o1')).error, 'card_declined');
  assert.equal((await P.unpaidFuel(env.DB))[0].owed_cents, 500);
  assert.match(await P.cardInUse(env.DB, 'u1'), /still to be paid/);
  f.behaviour.pm_1 = null;
  assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
  assert.equal(f.held('o1'), 6500);
});

/* ------------------------------------------- 7. deliveries from before this --- */

test('7: deliveries made before the migration are nobody\'s debt', async () => {
  const raw = new DatabaseSync(':memory:');
  const file = (p) => raw.exec(readFileSync(`${R}/${p}`, 'utf8'));
  for (const m of ['0001_init', '0002_owner', '0003_test_accounts']) file(`migrations/${m}.sql`);
  file('schema/002_seed_config.sql');
  raw.exec(`INSERT INTO users(id,first_name,last_name,phone) VALUES('u1','a','b','1');
    INSERT INTO locations(id,user_id,label,address_line1,city,zip,zone_id) VALUES('l','u1','H','1','T','91360',2);
    INSERT INTO orders(id,user_id,location_id,zone_id,delivery_date,window_start,window_end,address_snapshot,status,booking_total_cents,fuel_total_cents,settlement_method)
      VALUES('o1','u1','l',2,'2026-01-01','09:00','10:00','{}','delivered',2999,6000,'card'),
            ('o2','u1','l',2,'2027-01-01','09:00','10:00','{}','scheduled',2999,NULL,NULL);`);
  file('migrations/0004_payments.sql'); file('migrations/0006_cancellation_refunds.sql');
  assert.deepEqual(raw.prepare('SELECT booking_payment_status b, fuel_payment_status f FROM orders ORDER BY id').all().map((r) => [r.b, r.f]),
    [['settled_outside', 'settled_outside'], ['not_charged', 'not_charged']]);
  assert.equal(raw.prepare('PRAGMA foreign_key_check').all().length, 0);

  const f = fakeStripe();
  const real = { ...KEYS, DB: { prepare: (q) => wrap(raw, q) } };
  raw.exec("UPDATE users SET stripe_customer_id='cus_1', stripe_payment_method_id='pm_1' WHERE id='u1'; UPDATE orders SET status='cancelled' WHERE id='o2'");
  assert.deepEqual(await P.unpaidFuel(real.DB), []);
  assert.equal(await P.cardInUse(real.DB, 'u1'), null);
  for (const fn of [P.chargeFuelForOrder, P.chargeBookingForOrder, P.settleFuelDifference]) {
    assert.equal((await fn(real, 'o1')).status, 'settled_outside');
  }
  assert.equal(f.calls.length, 0);
});
const wrap = (raw, q, a = []) => ({
  bind: (...b) => wrap(raw, q, b), first: async () => raw.prepare(q).get(...a) ?? null,
  all: async () => ({ results: raw.prepare(q).all(...a) }),
});

/* ------------------------------------------------------------ 8. membership --- */

const at = (iso) => Date.parse(iso) / 1000;
const joining = () => {
  const env = setup(); const f = fakeStripe(); f.defaults.set('cus_1', 'pm_1');
  return { env, f };
};
const invoice = (id, start, end, o = {}) => ({
  id, customer: 'cus_1', amount_paid: 5999, amount_due: 5999,
  parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1', metadata: { membership_id: 'm1' } } },
  lines: { data: [{ period: { start: at(start), end: at(end) } }] }, ...o,
});

test('8: join, then cancel, resume, cancel', async () => {
  const { env, f } = joining();
  assert.equal((await P.startMembership(env, 'm1')).ok, true);
  const m = member(env);
  assert.deepEqual([m.status, m.cycle_start, m.cycle_end], ['active', '2026-01-31', '2026-02-27']);
  assert.equal((await P.startMembership(env, 'm1')).already, true);
  assert.equal(f.subs.size, 1);
  for (const [fn, flag] of [[P.cancelMembershipAtPeriodEnd, 1], [P.resumeMembership, 0], [P.cancelMembershipAtPeriodEnd, 1]]) {
    await fn(env, 'm1');
    assert.equal(member(env).cancel_at_period_end, flag);
    assert.equal(f.subs.get(m.stripe_subscription_id).cancel_at_period_end, Boolean(flag));
  }
});

test('8: resuming is not claimed while an end date remains', async () => {
  const { env, f } = joining();
  await P.startMembership(env, 'm1');
  await P.cancelMembershipAtPeriodEnd(env, 'm1');
  f.subs.get(member(env).stripe_subscription_id).cancel_at = 1798765432;
  assert.equal((await P.resumeMembership(env, 'm1')).error, 'still_ending');
  assert.equal(member(env).cancel_at_period_end, 1);
});

test('8: a card that cannot be charged leaves nothing behind and says why', async () => {
  for (const [how, error, message] of [['decline', 'card_declined', /declined/], ['approve', 'card_needs_approval', /another card/],
    ['authentication_required', 'card_needs_approval', /another card/]]) {
    const { env, f } = joining(); f.behaviour.pm_1 = how;
    const r = await P.startMembership(env, 'm1');
    assert.deepEqual([r.ok, r.error, r.requires_action], [false, error, false]);
    assert.match(r.message, message);
    assert.deepEqual([member(env).status, member(env).stripe_subscription_id, f.subs.size], ['paused', null, 0]);
    // the next try is a new request, not a replay of the decline
    f.behaviour.pm_1 = null;
    assert.equal((await P.startMembership(env, 'm1')).ok, true);
    assert.deepEqual(rows(env).map((l) => l.slice(0, 3)), [['subscription', 1, 'failed'], ['subscription', 2, 'succeeded']]);
  }
});

test('8: a lost join is repeated within the day and not after', async () => {
  for (const ago of ['-10 minutes', '-24 hours']) {
    const { env, f } = joining(); f.next = [null, null, 'after'];
    assert.equal((await P.startMembership(env, 'm1')).outcome_unknown, true);
    later(env, ago);
    // a second membership cannot be started around it
    x(env, `INSERT INTO memberships (id,user_id,plan_id,zone_id,price_cents,visits_included,status,cycle_start,cycle_end)
      VALUES ('m2','u1',1,2,5999,4,'paused','2026-01-31','2026-02-27')`);
    assert.equal((await P.startMembership(env, 'm2')).error, 'needs_reconciling');
    const r = await P.startMembership(env, 'm1');
    assert.equal(ago === '-24 hours' ? r.error : r.ok, ago === '-24 hours' ? 'needs_reconciling' : true);
    assert.equal(f.subs.size, 1);
    // the invoice settles it either way
    await send(env, event('invoice.paid', invoice('in_1', '2026-01-31T20:00Z', '2026-02-28T20:00Z')));
    assert.deepEqual([member(env).status, ledger(env)[0].status], ['active', 'succeeded']);
  }
});

test('8: cancelled while joining ends the subscription', async () => {
  const { env, f } = joining();
  f.next = [null, null, () => x(env, "UPDATE memberships SET status='cancelled'")];
  assert.equal((await P.startMembership(env, 'm1')).error, 'membership_cancelled');
  assert.deepEqual([...f.subs.values()].map((s) => s.status), ['canceled']);
  assert.deepEqual(reviews(env).map((r) => [r.reason, r.actual_cents]), [['membership_cancelled_after_payment', 5999]]);

  // the same, but found out from the invoice because our response was lost
  const b = joining(); b.f.next = [null, null, 'after'];
  await P.startMembership(b.env, 'm1');
  x(b.env, "UPDATE memberships SET status='cancelled'");
  const ev = event('invoice.paid', invoice('in_1', '2026-01-31T20:00Z', '2026-02-28T20:00Z'));
  b.f.next = ['before'];
  assert.equal((await send(b.env, ev)).status, 500);
  assert.equal((await send(b.env, ev)).status, 200);
  assert.deepEqual([b.f.subs.get('sub_1').status, member(b.env).status], ['canceled', 'cancelled']);
});

test('8: renewals, failures and the end, by webhook', async () => {
  const { env, f } = joining();
  await P.startMembership(env, 'm1');
  const id = member(env).stripe_subscription_id;
  const inv = (...a) => { const i = invoice(...a); i.parent.subscription_details.subscription = id; return i; };
  const first = event('invoice.paid', inv('in_1', '2026-01-31T20:00Z', '2026-02-28T20:00Z'));
  await send(env, first);
  const due = inv('in_2', '2026-02-28T20:00Z', '2026-03-31T19:00Z');
  await send(env, event('invoice.payment_failed', due));
  assert.deepEqual([member(env).status, member(env).cycle_start], ['past_due', '2026-01-31']);
  await send(env, event('invoice.paid', due));
  assert.deepEqual([member(env).status, member(env).cycle_start, member(env).cycle_end], ['active', '2026-02-28', '2026-03-30']);
  await send(env, event('invoice.payment_failed', due));
  await send(env, { ...first, id: 'evt_again' });
  assert.deepEqual([member(env).status, member(env).cycle_start], ['active', '2026-02-28']);

  // the payload is stale; Stripe's current answer is the one used
  f.subs.get(id).cancel_at_period_end = true;
  await send(env, event('customer.subscription.updated', { id, status: 'past_due' }));
  assert.deepEqual([member(env).status, member(env).cancel_at_period_end], ['active', 1]);
  f.next = ['before'];
  assert.equal((await send(env, event('customer.subscription.updated', { id }))).status, 500);
  await send(env, event('customer.subscription.deleted', { id, status: 'canceled', ended_at: at('2026-03-31T19:00Z') }));
  assert.equal(member(env).status, 'cancelled');
  assert.equal(reviews(env).length, 0);
});

/* ------------------------------------------------------- 9. card on file --- */

const u = (env, id = 'u1') => env.DB.raw.prepare('SELECT * FROM users WHERE id=?').get(id);
const req = (env, fn, sid, body, verb = 'POST') => fn({
  env, request: new Request('https://x/', {
    method: verb, headers: sid ? { cookie: `fitzy_session=${sid}` } : {}, body: body && JSON.stringify(body),
  }),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

test('9: a late event about an older card does not replace a newer one', async () => {
  const env = setup(); const f = fakeStripe();
  f.card('pm_old', 'cus_1', '1111'); f.card('pm_new', 'cus_1', '9999');
  f.setups.set('seti_new', { id: 'seti_new', status: 'succeeded', customer: 'cus_1', payment_method: 'pm_new', created: 2000 });
  await req(env, method.onRequestPost, 's1', { setup_intent_id: 'seti_new' });
  assert.deepEqual([u(env).card_last4, u(env).card_set_at], ['9999', 2000]);

  const late = { id: 'seti_old', customer: 'cus_1', payment_method: 'pm_old', created: 1000 };
  assert.equal((await send(env, event('setup_intent.succeeded', late))).status, 200);
  assert.deepEqual([u(env).stripe_payment_method_id, f.defaults.get('cus_1'), f.cards.get('pm_old').customer], ['pm_new', 'pm_new', null]);

  // both looked up at once, the older one finishing last
  f.card('pm_old', 'cus_1', '1111'); x(env, 'UPDATE users SET card_set_at=NULL');
  const stale = u(env); x(env, 'UPDATE users SET card_set_at=2000');
  assert.equal((await P.adoptCard(env, stale, 'pm_old', 1000)).error, 'superseded');
  assert.deepEqual([u(env).stripe_payment_method_id, f.defaults.get('cus_1')], ['pm_new', 'pm_new']);

  // nor does it bring a card back after the customer removed theirs
  x(env, "UPDATE orders SET status='cancelled'");
  assert.equal((await req(env, method.onRequestDelete, 's1', null, 'DELETE')).status, 200);
  f.card('pm_old', 'cus_1', '1111');
  await send(env, event('setup_intent.succeeded', late));
  assert.equal(u(env).stripe_payment_method_id, null);
});

test('cards: add, replace, remove, and only your own', async () => {
  const env = setup(); const f = fakeStripe();
  assert.equal((await req(env, setupIntent, 's2')).body.client_secret, 'secret');
  assert.ok(u(env, 'u2').stripe_customer_id);
  f.card('pm_1'); f.card('pm_3', 'cus_1', '0005');
  f.setups.set('seti_a', { id: 'seti_a', status: 'succeeded', customer: 'cus_1', payment_method: 'pm_3', created: 5 });
  assert.equal((await req(env, method.onRequestPost, 's2', { setup_intent_id: 'seti_a' })).status, 404);
  assert.equal((await req(env, method.onRequestPost, 's1', { setup_intent_id: '../customers' })).status, 400);
  assert.deepEqual((await req(env, method.onRequestPost, 's1', { setup_intent_id: 'seti_a' })).body, { ok: true, card: { brand: 'visa', last4: '0005' } });
  assert.equal(f.cards.get('pm_1').customer, null);
  // the tab was closed: only the event says so
  f.card('pm_4', u(env, 'u2').stripe_customer_id, '7777');
  await send(env, event('setup_intent.succeeded', { id: 'seti_b', customer: u(env, 'u2').stripe_customer_id, payment_method: 'pm_4', created: 9 }));
  assert.equal(u(env, 'u2').card_last4, '7777');

  const remove = () => req(env, method.onRequestDelete, 's1', null, 'DELETE');
  assert.match((await remove()).body.error, /2026-12-30 delivery/);
  deliver(env);
  assert.match((await remove()).body.error, /still to be paid/);
  await P.chargeFuelForOrder(env, 'o1');
  x(env, "UPDATE memberships SET status='active'");
  assert.match((await remove()).body.error, /membership renews/);
  x(env, "UPDATE memberships SET status='cancelled'");
  assert.equal((await remove()).status, 200);
  assert.deepEqual((await req(env, method.onRequestGet, 's1', null, 'GET')).body, { card: null });
});

/* --------------------------------------------------------------- 10. smaller --- */

test('10: one answer to "are payments on", everywhere', async () => {
  const sk = (r, mode = 'test') => `sk_${mode}_${r}`; const pk = (r, mode = 'test') => `pk_${mode}_${r}`;
  const cases = [
    [sk(RANDOM), pk(RANDOM), true], [sk(RANDOM, 'live'), pk(RANDOM, 'live'), true],
    [sk(RANDOM), pk(RANDOM, 'live'), false], [sk(RANDOM), undefined, false], [undefined, pk(RANDOM), false],
    [sk('xxx'), pk(RANDOM), false], [sk('your_key_here'), pk(RANDOM), false], [sk('abc123'), pk(RANDOM), false],
    [sk('0'.repeat(24)), pk(RANDOM), false], [sk('x'.repeat(24)), pk(RANDOM), false], [sk(RANDOM), sk(RANDOM), false], [pk(RANDOM), pk(RANDOM), false],
  ];
  for (const [secret, pub, on] of cases) {
    const env = setup({ ...KEYS, STRIPE_SECRET_KEY: secret, STRIPE_PUBLISHABLE_KEY: pub }); const f = fakeStripe();
    const name = `${secret} ${pub}`;
    assert.equal(S.paymentsReady(env), on, name);
    const c = (await req(env, config, 's1', null, 'GET')).body;
    assert.deepEqual([c.enabled, c.publishable_key], [on, on ? pub : null], name);
    assert.equal((await req(env, setupIntent, 's1')).status, on ? 201 : 503, name);
    assert.equal((await req(env, method.onRequestDelete, 's1', null, 'DELETE')).status, on ? 409 : 503, name);
    assert.equal(Boolean((await P.chargeBookingForOrder(env, 'o1')).disabled), !on, name);
    if (!on) assert.equal(f.calls.length, 0, name);
  }
  const env = setup({}); fakeStripe();
  for (const [fn, verb] of [[config, 'GET'], [setupIntent], [method.onRequestGet, 'GET'], [method.onRequestPost], [method.onRequestDelete, 'DELETE']]) {
    assert.equal((await req(env, fn, null, null, verb)).status, 401);
  }
});

test('10: a bounced refund is not marked refunded by an older event', async () => {
  for (const order_ of [['refund.failed', 'charge.refunded'], ['charge.refunded', 'refund.failed']]) {
    const { env, f } = await bookedAndCancelled(499);
    await P.refundBookingForCancellation(env, 'o1');
    f.refunds[0].status = 'failed';
    const evs = {
      'refund.failed': event('refund.failed', { ...f.refunds[0] }),
      'charge.refunded': event('charge.refunded', { id: 'ch', payment_intent: 'pi_1', amount_refunded: 499 }),
    };
    for (const t of order_) assert.equal((await send(env, evs[t])).status, 200);
    assert.deepEqual([pay(env)[0], order(env).booking_refunded_cents, order(env).refund_status], ['paid', 0, 'failed']);
    assert.equal(reviews(env)[0].reason, 'refund_failed');
    // and it can be sent again
    assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
    assert.deepEqual([f.refunded('pi_1'), order(env).refund_status], [499, 'issued']);
  }
});

test('10: a refund by hand is taken from Stripe, and read again if Stripe is away', async () => {
  const env = setup(); const f = fakeStripe();
  await P.chargeBookingForOrder(env, 'o1');
  f.refunds.push({ id: 're_hand', status: 'succeeded', amount: 1000, payment_intent: 'pi_1', metadata: {} });
  const ev = event('charge.refunded', { payment_intent: 'pi_1' });
  f.next = ['before'];
  assert.equal((await send(env, ev)).status, 500);
  assert.equal((await send(env, ev)).status, 200);
  assert.deepEqual([pay(env)[0], order(env).booking_refunded_cents], ['partially_refunded', 1000]);
});

test('10: a customer can be created again after their details change', async () => {
  const env = setup(); const f = fakeStripe(); f.next = ['after'];
  const user = { id: 'u2', first_name: 'Bo', last_name: 'Lee', phone: '1' };
  assert.equal((await S.ensureCustomer(env, user)).ok, false);
  const r = await S.ensureCustomer(env, { ...user, email: 'x@y.z' });
  assert.equal(r.ok, true);
  assert.deepEqual([f.calls[0].key, f.calls[0].form], [f.calls[1].key, { 'metadata[user_id]': 'u2' }]);
  assert.equal(f.calls[2].form.email, 'x@y.z');
});

test('10: calling off a charge again is a new request', async () => {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'approve';
  await P.chargeBookingForOrder(env, 'o1');
  cancelOrder(env, 2999);
  f.next = [null, 500];
  f.keys.clear();
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).outcome_unknown, true);
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).status, 'nothing_charged');
  const keys = f.calls.filter((c) => c.path.endsWith('/cancel')).map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length);
});

/* ----------------------------------------------- 11. what the customer sees --- */

test('11: the refund line follows the refund', async () => {
  const { env, f } = await bookedAndCancelled(2999);
  const line = async () => (await receipt(env)).cancelled.outcome.label;
  assert.equal(await line(), 'Refund due');
  f.refundFails = 400;
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, false);
  assert.deepEqual([order(env).refund_status, await line()], ['failed', 'Refund delayed']);
  await P.refundBookingForCancellation(env, 'o1');
  assert.deepEqual([order(env).refund_status, await line()], ['issued', 'Refunded']);

  // with the amounts stored, and cancelled from the ops dashboard without them
  for (const stored of [2999, null]) {
    const free = setup(); fakeStripe(); cancelOrder(free, stored);
    await P.refundBookingForCancellation(free, 'o1');
    assert.equal((await receipt(free)).cancelled.outcome.label, 'Nothing was charged');
  }
  const ops = await bookedAndCancelled(null);
  await P.refundBookingForCancellation(ops.env, 'o1');
  assert.equal((await receipt(ops.env)).cancelled.outcome.label, 'Refunded');
});

test('11: a late fee the booking did not cover is its own charge', async () => {
  const env = setup(); const f = fakeStripe();
  assert.equal((await P.chargeCancellationFee(env, 'o1')).error, 'order_not_cancelled');
  cancelOrder(env, 0, 2500);
  f.behaviour.pm_1 = 'decline';
  assert.equal((await P.chargeCancellationFee(env, 'o1')).error, 'card_declined');
  f.behaviour.pm_1 = null;
  assert.equal((await P.chargeCancellationFee(env, 'o1')).ok, true);
  assert.equal((await P.chargeCancellationFee(env, 'o1')).already, true);
  assert.deepEqual([f.held('o1'), rows(env).at(-1)], [2500, ['cancellation_fee', 2, 'succeeded', 2500]]);
  // news of it does not get it refunded as a charge on a cancelled order
  await send(env, paid(f, 'pi_1'));
  assert.deepEqual([f.held('o1'), reviews(env).length], [2500, 0]);
  const small = setup(); fakeStripe(); cancelOrder(small, 0, 1);
  assert.equal((await P.chargeCancellationFee(small, 'o1')).status, 'below_minimum');
});
