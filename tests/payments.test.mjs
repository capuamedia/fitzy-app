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
      S.detachPaymentMethod(env, 'pm_1'), S.createIntent(env, args), S.confirmCharge(env, 'pi_1', args),
      S.readIntent(env, 'pi_1'), S.findSubscription(env, { customerId: 'cus_1', membershipId: 'm1' }), S.listRefunds(env, 'pi_1'),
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
  // Made without `confirm`, so making one charges nobody.
  await one(pi(), () => S.createIntent(env, { ...args, kind: 'fuel' }), {
    path: '/payment_intents', key: 'K', form: {
      amount: '2999', currency: 'usd', customer: 'cus_1', 'allowed_payment_method_types[0]': 'card',
      'metadata[order_id]': 'o1', 'metadata[kind]': 'fuel',
    },
  });
  await one(pi(), () => S.confirmCharge(env, 'pi_1', args),
    { path: '/payment_intents/pi_1/confirm', key: 'K', form: { payment_method: 'pm_1', off_session: 'true' } });
  await one(pi(), () => S.confirmCharge(env, 'pi_1', { ...args, offSession: false }),
    { path: '/payment_intents/pi_1/confirm', key: 'K', form: { payment_method: 'pm_1', use_stripe_sdk: 'true' } });
  await one(pi(), () => S.readIntent(env, 'pi_1'), { method: 'GET', path: '/payment_intents/pi_1' });
  await one({ data: [], has_more: false }, () => S.findSubscription(env, { customerId: 'cus_1', membershipId: 'm1' }),
    { method: 'GET', path: '/subscriptions?customer=cus_1&status=all&limit=100' });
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
    assert.equal((await S.createIntent(env, { ...args, amountCents: bad })).error, 'invalid_amount');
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
/** What ops would see, leaving out the booking and membership a test never touched. */
const stuck = async (env, olderThanSeconds = 0) => (await P.paymentsNeedingAttention(env.DB, { olderThanSeconds }))
  .filter((r) => ledger(env).some((l) => l.kind === { booking_unpaid: 'booking', join_failed: 'subscription' }[r.reason])
    || !['booking_unpaid', 'join_failed'].includes(r.reason))
  .map((r) => [r.reason, r.amount_cents]);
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
  assert.deepEqual(f.lines(), ['POST /payment_intents', 'POST /payment_intents/pi_1/confirm']);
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

test('fuel: no answer is neither paid nor failed, and asking again charges once', async () => {
  // which of the two requests was lost, and how
  for (const at of [0, 1]) for (const lost of ['before', 'after', 401, 429, 500, '500 done']) for (const ago of ['-10 minutes', '-3 days']) {
    const env = setup(); const f = fakeStripe(); deliver(env);
    f.next = [...Array(at).fill(null), lost];
    const r = await P.chargeFuelForOrder(env, 'o1');
    const name = `${at} ${lost} ${ago}`;
    assert.deepEqual([r.ok, r.error, r.outcome_unknown, pay(env)[1]], [false, 'outcome_unknown', true, 'processing'], name);
    // the customer changes their card before anybody asks again
    x(env, "UPDATE users SET stripe_payment_method_id='pm_2' WHERE id='u1'");
    later(env, ago);
    if (ago === '-3 days') f.keys.clear();
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true, name);
    assert.deepEqual([f.held('o1'), pay(env)[1]], [6000, 'paid'], name);
    assert.equal(ledger(env).filter((l) => l.status === 'succeeded').length, 1, name);
  }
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
  f.next = [null, null, 'after'];     // reads the dead one, makes a new one, loses the charge
  assert.equal((await charge()).outcome_unknown, true);
  assert.equal((await charge()).ok, true);
  assert.equal(f.held('o1'), 6000);

  // or its event gets here first
  const b = await deadIntent('fuel');
  b.f.behaviour.pm_1 = null; b.f.next = [null, null, 'after'];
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
    assert.equal(title, s === 'failed' ? 'Booking payment did not go through' : 'Booking payment not confirmed');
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
  f.next = [null, async () => {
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
  f.next = [null, () => cancelOrder(env, 2999), 'before'];
  await P.chargeBookingForOrder(env, 'o1');
  assert.deepEqual([order(env).refund_status, f.held('o1')], ['due', 2999]);
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
  assert.deepEqual([order(env).refund_status, f.held('o1')], ['issued', 0]);
});

test('3b: a success arriving by webhook for a cancelled order is refunded', async () => {
  for (const [stored, left] of [[2499, 500], [null, 0]]) {
    const env = setup(); const f = fakeStripe(); f.next = [null, 'after'];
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
      const env = setup(); const f = fakeStripe(); f.next = [null, lost];
      await P.chargeBookingForOrder(env, 'o1');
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
  const r = await P.refundBookingForCancellation(y.env, 'o1');
  assert.deepEqual([r.error, r.amount_cents, r.left_cents, y.f.held('o1')], ['exceeds_refundable', 2999, 1, 0]);
  assert.deepEqual(reviews(y.env).map((v) => v.reason), ['refund_blocked']);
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
  const env = setup(); const f = fakeStripe(); deliver(env, cents); f.next = [null, 'after'];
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
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env); f.next = [null, 'after'];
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
    const env = setup(); const f = fakeStripe(); deliver(env); f.next = [null, lost];
    await P.chargeFuelForOrder(env, 'o1');
    deliver(env, 1500);
    // charged at the old amount, or known not to have been and charged at the new one
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, lost === 'after' ? 'amount_changed' : null);
    assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
    assert.deepEqual([f.held('o1'), pay(env)[1]], [1500, 'paid']);
  }
});

test('6: an event for the old amount records the money, and the excess is seen to', async () => {
  const { env, f } = await lostFuel();
  deliver(env, 1500);
  await send(env, paid(f, 'pi_1'));
  assert.deepEqual(await stuck(env), [['fuel_overpaid', 4500]]);
  await P.reconcilePending(env);
  assert.deepEqual(await stuck(env), []);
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
  for (const m of ['0004_payments', '0006_cancellation_refunds', '0007_payments_integrity']) file(`migrations/${m}.sql`);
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
  // not after this cycle, but on that day; and Stripe is only asked, not nagged
  assert.deepEqual([member(env).cancel_at_period_end, member(env).ends_on, member(env).cancel_wanted], [0, '2026-12-30', null]);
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

const addM2 = (env) => x(env, `INSERT INTO memberships (id,user_id,plan_id,zone_id,price_cents,visits_included,status,cycle_start,cycle_end)
  VALUES ('m2','u1',1,2,5999,4,'paused','2026-01-31','2026-02-27')`);
const subs = (f) => [...f.subs.values()].map((v) => v.status);

test('8: a lost join is looked up at Stripe, whenever it is asked about', async () => {
  for (const lost of ['before', 'after', 401, '500 done']) for (const ago of ['-10 minutes', '-3 days']) for (const next of ['m1', 'm2', 'job']) {
    const name = `${lost} ${ago} ${next}`;
    const landed = ['after', '500 done'].includes(lost);
    const { env, f } = joining(); f.next = [null, null, lost];
    assert.equal((await P.startMembership(env, 'm1')).outcome_unknown, true);
    later(env, ago); if (ago === '-3 days') f.keys.clear();
    addM2(env);
    if (next === 'job') {
      await P.reconcilePending(env);
      assert.equal(member(env).status, landed ? 'active' : ago === '-3 days' ? 'cancelled' : 'paused', name);
    } else {
      const r = await P.startMembership(env, next);
      const want = next === 'm1' ? null : landed ? 'already_member' : ago === '-3 days' ? null : 'needs_reconciling';
      assert.equal(r.error, want, name);
    }
    assert.ok(f.subs.size <= 1, name);
  }
});

test('8: cancelled while joining ends the subscription', async () => {
  const { env, f } = joining();
  f.next = [null, null, () => x(env, "UPDATE memberships SET status='cancelled'")];
  assert.equal((await P.startMembership(env, 'm1')).error, 'membership_cancelled');
  assert.deepEqual([...f.subs.values()].map((s) => s.status), ['canceled']);
  assert.deepEqual((await P.paymentsToReview(env.DB)).map((r) => [r.reason, r.actual_cents]), [['membership_cancelled_after_payment', 5999]]);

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
  assert.deepEqual(await P.paymentsToReview(env.DB), []);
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

/* ===========================================================================
   Found by the second review. R1 to R9 are its numbers. tests/payments-fuzz
   goes looking for more of the same.
   =========================================================================== */

const newCard = (env) => x(env, "UPDATE users SET stripe_payment_method_id='pm_2' WHERE id='u1'");
const cash = (env, cents = 6000) => deliver(env, cents, 'mixed');
const handRefund = async (env, f, id, amount) => {
  f.byHand(id, amount);
  await send(env, event('charge.refunded', { payment_intent: id }));
};

/** Declined, card replaced, retried on the same PaymentIntent, and the success event beats our own response. */
async function eventFirst(kind) {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline';
  if (kind === 'fuel') deliver(env);
  const charge = () => (kind === 'fuel' ? P.chargeFuelForOrder : P.chargeBookingForOrder)(env, 'o1');
  await charge();
  newCard(env);
  f.next = [null, async () => { assert.equal((await send(env, paid(f, 'pi_1'))).status, 200); }];
  assert.equal((await charge()).ok, true);
  return { env, f, charge };
}

test('R1: one payment is counted once when its event arrives first', async () => {
  let { env, f, charge } = await eventFirst('fuel');
  assert.deepEqual(rows(env), [['fuel', 1, 'failed', 6000], ['fuel', 2, 'succeeded', 6000]]);
  assert.equal((await charge()).already, true);
  assert.equal((await P.settleFuelDifference(env, 'o1')).status, 'settled');
  assert.deepEqual([f.held('o1'), pay(env)[1], f.refunds.length, reviews(env).length], [6000, 'paid', 0, 0]);

  // and everything that can follow it
  for (const [next, left, status] of [[() => deliver(env, 7000), 7000, 'paid'], [() => deliver(env, 2000), 2000, 'paid'], [() => cash(env), 0, 'refunded']]) {
    ({ env, f, charge } = await eventFirst('fuel'));
    next();
    assert.equal((await charge()).error, 'amount_changed');
    await P.settleFuelDifference(env, 'o1'); await P.settleFuelDifference(env, 'o1');
    assert.deepEqual([f.held('o1'), pay(env)[1]], [left, status]);
  }
  for (const [due, left] of [[2999, 0], [499, 2500]]) {
    ({ env, f } = await eventFirst('booking'));
    cancelOrder(env, due);
    await P.refundBookingForCancellation(env, 'o1'); await P.refundBookingForCancellation(env, 'o1');
    assert.deepEqual([f.held('o1'), order(env).refund_status], [left, 'issued']);
  }
});

test('R1: the intent is written down before it is charged, and the database refuses a second claim to it', async () => {
  const env = setup(); const f = fakeStripe(); deliver(env); let then;
  f.next = [null, () => { then = ledger(env)[0]; }];
  await P.chargeFuelForOrder(env, 'o1');
  assert.deepEqual([then.stripe_id, then.status], ['pi_1', 'pending']);
  assert.throws(() => x(env, `INSERT INTO payments (id,user_id,order_id,kind,attempt,amount_cents,status,stripe_id,idempotency_key)
    VALUES ('p','u1','o1','fuel_adjustment',9,1,'succeeded','pi_1','k')`), /UNIQUE/);
  assert.throws(() => x(env, `INSERT INTO payments (id,user_id,order_id,kind,attempt,amount_cents,status,idempotency_key)
    VALUES ('p','u1','o1','fuel',9,1,'pending','k'),('q','u1','o1','fuel_refund',9,1,'unknown','l')`), /UNIQUE/);
});

test('R2: an error about the request does not close what it was asking about', async () => {
  for (const code of [401, 403, 429, 500, 'before']) {
    // a charge that landed and was not heard
    const a = await lostFuel();
    a.f.next = [code];
    assert.equal((await P.chargeFuelForOrder(a.env, 'o1')).error, 'outcome_unknown', String(code));
    assert.equal(ledger(a.env)[0].status, 'unknown');
    assert.equal((await P.chargeFuelForOrder(a.env, 'o1')).ok, true);
    assert.deepEqual([a.f.intents.size, a.f.held('o1')], [1, 6000]);

    // a refund, whether the look or the repeat is what goes wrong
    for (const landed of ['after', 'before']) for (const at of [0, 1]) {
      const { env, f } = await bookedAndCancelled(499);
      f.next = [null, landed];
      await P.refundBookingForCancellation(env, 'o1');
      f.next = [...Array(at).fill(null), code];
      await P.refundBookingForCancellation(env, 'o1');
      await P.refundBookingForCancellation(env, 'o1');
      f.keys.forEach((v, k) => { if (v.answer[0] >= 500) f.keys.delete(k); });
      await P.refundBookingForCancellation(env, 'o1');
      assert.deepEqual([f.refunded('pi_1'), f.refunds.length, order(env).refund_status], [499, 1, 'issued'], `${code} ${landed} ${at}`);
      assert.equal(new Set(f.calls.filter((c) => c.path === '/refunds' && c.method === 'POST').map((c) => c.key)).size, 1);
    }
    // a join
    const j = joining(); j.f.next = [null, null, 'after'];
    await P.startMembership(j.env, 'm1');
    j.f.next = [code];
    assert.equal((await P.startMembership(j.env, 'm1')).outcome_unknown, true);
    assert.equal((await P.startMembership(j.env, 'm1')).ok, true);
    assert.equal(j.f.subs.size, 1);
  }
  // Stripe's other two ways of saying "not that request"
  for (const [status, error] of [[409, {}], [400, { type: 'idempotency_error' }]]) {
    stub([status, { error }]);
    assert.equal((await S.confirmCharge({ ...KEYS }, 'pi_1', { paymentMethodId: 'pm', idempotencyKey: 'k' })).outcome_unknown, true);
  }
});

test('R2: a paid invoice with nowhere to go is for a person', async () => {
  const { env, f } = joining();
  await P.startMembership(env, 'm1');
  for (const [sub, membership] of [['sub_9', 'm1'], ['sub_8', 'gone'], ['sub_7', null]]) {
    const i = invoice(`in_${sub}`, '2026-01-31T20:00Z', '2026-02-28T20:00Z');
    i.parent.subscription_details = { subscription: sub, metadata: { membership_id: membership } };
    assert.equal((await send(env, event('invoice.paid', i))).status, 200);
  }
  assert.deepEqual(reviews(env).map((r) => [r.reason, r.stripe_id, r.membership_id]),
    [['unexpected_subscription', 'sub_9', 'm1'], ['unexpected_subscription', 'sub_8', null], ['unexpected_subscription', 'sub_7', null]]);
  assert.equal(member(env).stripe_subscription_id, [...f.subs.keys()][0]);
});

/** Paid by card, switched to cash and refunded, then switched back. */
async function cardCashCard() {
  const env = setup(); const f = fakeStripe(); deliver(env);
  await P.chargeFuelForOrder(env, 'o1');
  cash(env); await P.settleFuelDifference(env, 'o1');
  assert.equal(f.held('o1'), 0);
  deliver(env);
  return { env, f };
}

test('R3: an old refunded payment does not pay for a new charge', async () => {
  for (const lost of [['before'], ['after'], [null, 'before'], [null, 'after']]) for (const hook of [false, true]) {
    const { env, f } = await cardCashCard();
    f.next = [null, ...lost];                          // the first is the look at earlier refunds
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).outcome_unknown, true);
    assert.notEqual(pay(env)[1], 'paid');
    assert.notEqual(order(env).stripe_fuel_pi, 'pi_1');
    // the first payment's event, again, changes nothing
    await send(env, paid(f, 'pi_1'));
    assert.notEqual(pay(env)[1], 'paid');
    if (hook && f.intents.get('pi_2')?.status === 'succeeded') await send(env, paid(f, 'pi_2'));
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
    assert.deepEqual([f.held('o1'), pay(env)[1], reviews(env).length], [6000, 'paid', 0], `${lost} ${hook}`);
  }
});

test('R4: a refund is taken from every charge that has something left', async () => {
  const a = await cardCashCard();
  await P.chargeFuelForOrder(a.env, 'o1');
  deliver(a.env, 4000); await P.settleFuelDifference(a.env, 'o1');
  assert.deepEqual([a.f.held('o1'), a.f.refunded('pi_1'), a.f.refunded('pi_2'), pay(a.env)[1]], [4000, 6000, 2000, 'paid']);

  for (const [totals, how, left] of [[[1000, 10000, 5000], 'card', 5000], [[6000, 7000, 7000], 'mixed', 0], [[1000, 2000, 3000, 500], 'card', 500]]) {
    const env = setup(); const f = fakeStripe();
    for (const [i, cents] of totals.entries()) {
      deliver(env, cents, i === totals.length - 1 ? how : 'card');
      assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
    }
    assert.deepEqual([f.held('o1'), pay(env)[1], (await stuck(env)).length], [left, left ? 'paid' : 'refunded', 0]);
    for (const pi of f.intents.values()) assert.ok(f.refunded(pi.id) <= pi.amount_received);
  }
});

test('R4: a refund Stripe will not make is on the list until it is made', async () => {
  const env = setup(); const f = fakeStripe(); deliver(env); await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 4000); f.refundFails = 400;
  const r = await P.settleFuelDifference(env, 'o1');
  assert.deepEqual([r.ok, r.error, r.left_cents], [false, 'refund_refused', 2000]);
  assert.deepEqual((await stuck(env)).sort(), [['fuel_overpaid', 2000], ['refund_blocked', 0]]);
  // the job does not keep asking for what was refused
  const asked = f.calls.length;
  await P.reconcilePending(env);
  assert.equal(f.calls.length, asked);
  assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
  assert.deepEqual([f.held('o1'), await stuck(env)], [4000, []]);

  // refused on one charge, given back from the other
  const two = setup(); const g = fakeStripe();
  for (const cents of [6000, 12000]) { deliver(two, cents); await P.settleFuelDifference(two, 'o1'); }
  deliver(two, 9000); g.refundFails = 400;
  assert.equal((await P.settleFuelDifference(two, 'o1')).ok, true);
  assert.deepEqual([g.held('o1'), reviews(two).length], [9000, 0]);
});

test('R5: a refund made by hand counts', async () => {
  for (const heard of [true, false]) {
    let env = setup(); let f = fakeStripe(); deliver(env);
    await P.chargeFuelForOrder(env, 'o1');
    if (heard) await handRefund(env, f, 'pi_1', 1000); else f.byHand('pi_1', 1000);
    if (heard) assert.deepEqual([pay(env)[1], order(env).fuel_refunded_cents, await stuck(env)], ['partially_refunded', 1000, []]);
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
    assert.equal(f.held('o1'), 5000, 'it is not asked for again');
    deliver(env, 5000);
    assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
    assert.equal(f.held('o1'), 5000);
    deliver(env, 4000); await P.settleFuelDifference(env, 'o1');
    assert.deepEqual([f.held('o1'), pay(env)[1]], [4000, 'paid']);

    env = setup(); f = fakeStripe(); await P.chargeBookingForOrder(env, 'o1');
    if (heard) await handRefund(env, f, 'pi_1', 1000); else f.byHand('pi_1', 1000);
    cancelOrder(env, 2999);
    assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
    assert.deepEqual([f.held('o1'), order(env).booking_refunded_cents, order(env).refund_status], [0, 2999, 'issued']);
  }
  // of a fuel correction and of a late fee, which no order column names
  const env = setup(); const f = fakeStripe(); deliver(env); await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 8000); await P.settleFuelDifference(env, 'o1');
  await handRefund(env, f, 'pi_2', 500); await handRefund(env, f, 'pi_2', 300);
  assert.deepEqual([order(env).fuel_refunded_cents, rows(env).slice(-2)], [800, [['fuel_refund', 1, 'succeeded', 500], ['fuel_refund', 2, 'succeeded', 300]]]);
  // it bounced
  f.refunds[0].status = 'failed';
  await send(env, event('refund.failed', { ...f.refunds[0] }));
  assert.equal(order(env).fuel_refunded_cents, 300);
});

/** Run `fn` once, just before the next write that matches. */
function justBefore(env, matching, fn) {
  const { prepare } = env.DB;
  let waiting = true;
  const wrapStatement = (q, st) => ({
    ...st, bind: (...b) => wrapStatement(q, st.bind(...b)),
    run: async () => {
      if (waiting) { waiting = false; await fn(); }
      return st.run();
    },
  });
  env.DB.prepare = (q) => (waiting && matching.test(q) ? wrapStatement(q, prepare(q)) : prepare(q));
}
const REFUND_CLAIM = /INSERT INTO payments[^]*refund_of\)\s+SELECT/;

test('R6: two at once send one refund and one charge', async () => {
  // the success event finishes a late cancel's refund while the cancel is about to claim its own
  let env = setup(); let f = fakeStripe(); f.next = [null, 'after'];
  await P.chargeBookingForOrder(env, 'o1');
  cancelOrder(env, 499);
  let other;
  justBefore(env, REFUND_CLAIM, async () => { other = await send(env, paid(f, 'pi_1')); });
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
  assert.deepEqual([other.status, f.refunds.length, f.held('o1'), order(env).refund_status], [200, 1, 2500, 'issued']);

  // a correction down, settled twice
  env = setup(); f = fakeStripe(); deliver(env); await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 5000); other = null;
  justBefore(env, REFUND_CLAIM, async () => { other = await P.settleFuelDifference(env, 'o1'); });
  assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
  assert.deepEqual([other.ok, f.refunds.length, f.held('o1')], [true, 1, 5000]);

  // the total moving in the same instant: the refund for the old one is not sent
  env = setup(); f = fakeStripe(); deliver(env); await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 1000);
  justBefore(env, REFUND_CLAIM, () => deliver(env, 5000));
  await P.settleFuelDifference(env, 'o1');
  assert.deepEqual([f.refunds.map((r) => r.amount), f.held('o1')], [[1000], 5000]);

  // a correction up, settled twice; the claim goes in by batch
  env = setup(); f = fakeStripe(); deliver(env); await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 7000); other = null;
  const { batch, prepare } = env.DB; let claiming = false;
  env.DB.prepare = (q) => { claiming ||= /INSERT INTO payments[^]*payment_method_id, stripe_id/.test(q); return prepare(q); };
  env.DB.batch = async (list) => {
    if (claiming) { Object.assign(env.DB, { batch, prepare }); other = await P.settleFuelDifference(env, 'o1'); }
    return batch(list);
  };
  assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
  assert.deepEqual([other?.ok, f.intents.size, f.held('o1')], [true, 2, 7000]);
});

test('R7: nothing without an answer is missing from the list, and the job answers it', async () => {
  const cases = {
    'booking on a live order': async (env, f, lost) => { f.next = [null, lost]; await P.chargeBookingForOrder(env, 'o1'); },
    fuel: async (env, f, lost) => { deliver(env); f.next = [null, lost]; await P.chargeFuelForOrder(env, 'o1'); },
    'late fee': async (env, f, lost) => { cancelOrder(env, 0, 2500); f.next = [null, lost]; await P.chargeCancellationFee(env, 'o1'); },
    refund: async (env, f, lost) => { await P.chargeBookingForOrder(env, 'o1'); cancelOrder(env, 499); f.next = [null, lost]; await P.refundBookingForCancellation(env, 'o1'); },
    'fuel refund': async (env, f, lost) => {
      deliver(env); await P.chargeFuelForOrder(env, 'o1'); deliver(env, 5000); f.next = [null, lost]; await P.settleFuelDifference(env, 'o1');
    },
    join: async (env, f, lost) => { f.next = [null, null, lost]; await P.startMembership(env, 'm1'); },
  };
  for (const [name, start] of Object.entries(cases)) for (const lost of ['before', 'after']) {
    const { env, f } = joining(); f.period = [Date.now() / 1000, Date.now() / 1000 + 30 * 86400].map(Math.floor);
    await start(env, f, lost);
    const has = async (s) => (await stuck(env, s)).some(([r]) => r === 'no_answer');
    assert.deepEqual([await has(0), await has(3600)], [true, false], name);
    later(env, '-2 days');
    assert.equal(await has(3600), true, name);
    const charges = f.lines().filter((l) => l.endsWith('/confirm') || l === 'POST /subscriptions').length;
    const report = await P.reconcilePending(env);
    assert.deepEqual([report.waiting, report.errors], [0, 0], name);
    assert.equal(ledger(env).filter((l) => ['pending', 'unknown'].includes(l.status)).length, 0, name);
    assert.equal(f.lines().filter((l) => l.endsWith('/confirm') || l === 'POST /subscriptions').length, charges, 'the job never charges');
    if (/refund|join/.test(name) || lost === 'after') assert.deepEqual(await stuck(env), [], `${name} ${lost}`);
    else assert.equal((await stuck(env)).length, 1, `${name}: known not to be paid, so still listed`);
    // it has nothing left to do
    assert.equal((await P.reconcilePending(env)).checked, 0, name);
  }
  assert.equal((await P.reconcilePending(setup({}))).disabled, true);
});

test('R7: what the list has on it', async () => {
  const about = async (sql, f = null) => { const env = setup(); fakeStripe(); if (f) await f(env); x(env, sql); return (await stuck(env)); };
  const charged = (env) => P.chargeBookingForOrder(env, 'o1');
  // cancelled by ops and the refund never started: no status says so
  assert.deepEqual(await about("UPDATE orders SET status='cancelled'", charged), [['refund_due', 2999]]);
  assert.deepEqual(await about("UPDATE orders SET status='cancelled', cancellation_refund_cents=499, refund_status='due'", charged), [['refund_due', 499]]);
  assert.deepEqual(await about("UPDATE orders SET status='cancelled', cancellation_refund_cents=0", charged), []);
  assert.deepEqual(await about("UPDATE orders SET status='cancelled', cancellation_refund_cents=0, cancellation_owed_cents=2500"), [['late_fee_undecided', 2500]]);
  assert.deepEqual(await about("UPDATE orders SET status='delivered', fuel_total_cents=6000, settlement_method='card'"), [['fuel_unpaid', 6000]]);
  assert.deepEqual(await about("UPDATE orders SET status='delivered', fuel_total_cents=6000, settlement_method='mixed'"), []);
  assert.deepEqual(await about("UPDATE memberships SET status='cancelled', stripe_subscription_id='sub_x'"), [['subscription_not_ended', 5999]]);
  assert.deepEqual(await about('UPDATE orders SET booking_total_cents=3999', charged), [['booking_amount', -1000]]);
  assert.deepEqual(await about("UPDATE orders SET status='en_route', fuel_total_cents=NULL, settlement_method=NULL",
    (env) => { deliver(env); return P.chargeFuelForOrder(env, 'o1'); }), [['fuel_reopened', 6000]]);
  // an unpaid booking still on the calendar, tried or not
  const env = setup(); fakeStripe();
  assert.ok((await P.paymentsNeedingAttention(env.DB, { olderThanSeconds: 0 })).some((r) => r.reason === 'booking_unpaid'));

  // the job deals with the refund, and hears about an approval nobody told us of
  const f = fakeStripe(); await charged(env); x(env, "UPDATE orders SET status='cancelled'");
  await P.reconcilePending(env);
  assert.deepEqual([f.held('o1'), await stuck(env)], [0, []]);
  const b = setup(); const g = fakeStripe(); g.behaviour.pm_1 = 'approve'; await charged(b);
  Object.assign(g.intents.get('pi_1'), { status: 'succeeded', amount_received: 2999 });
  await P.reconcilePending(b);
  assert.equal(pay(b)[0], 'paid');
});

test('R7: one that breaks does not stop the job', async () => {
  const { env, f } = await bookedAndCancelled(2999);
  x(env, `INSERT INTO orders (id,user_id,location_id,zone_id,delivery_date,window_start,window_end,address_snapshot,booking_total_cents,status,refund_status)
    VALUES ('o2','u1','l1',2,'2026-12-30','09:00','13:00','{}',2999,'cancelled','due')`);
  const { prepare } = env.DB;
  env.DB.prepare = (q) => { const st = prepare(q); return { ...st, bind: (...b) => { if (b[0] === 'o2') throw new Error('D1 hiccup'); return st.bind(...b); } }; };
  const r = await P.reconcilePending(env);
  assert.deepEqual([r.errors, f.held('o1')], [1, 0]);
});

test('R8: a subscription nobody wants is remembered until it is ended', async () => {
  const { env, f } = joining();
  f.next = [null, null, () => x(env, "UPDATE memberships SET status='cancelled'"), 'before'];
  assert.equal((await P.startMembership(env, 'm1')).error, 'membership_cancelled');
  assert.deepEqual([subs(f), await stuck(env)], [['active'], [['subscription_not_ended', 5999]]]);
  f.next = ['before'];
  assert.equal((await P.reconcilePending(env)).waiting, 1);
  await P.reconcilePending(env);
  assert.deepEqual([subs(f), await stuck(env)], [['canceled'], [['membership_cancelled_after_payment', 5999]]]);

  // Stripe saying it is over is enough
  const b = joining(); await P.startMembership(b.env, 'm1');
  x(b.env, "UPDATE memberships SET status='cancelled'");
  await send(b.env, event('customer.subscription.deleted', { ...b.f.subs.get('sub_1'), status: 'canceled' }));
  assert.deepEqual([await stuck(b.env), (await P.reconcilePending(b.env)).checked], [[], 0]);
});

test('R9: the receipt says how much was paid and how much was not', async () => {
  const env = setup(); const f = fakeStripe(); deliver(env);
  const note = async () => (await receipt(env)).charges.fuel.note;
  await P.chargeFuelForOrder(env, 'o1');
  assert.equal(await note(), 'Fuel paid by card.');
  deliver(env, 9000);
  assert.equal(await note(), '$60.00 was paid by card. The other $30.00 is still to be charged.');
  f.behaviour.pm_1 = 'decline'; await P.settleFuelDifference(env, 'o1');
  assert.equal(await note(), '$60.00 was paid by card. The other $30.00 did not go through. Please check your card or call us.');
  f.behaviour.pm_1 = null; await P.settleFuelDifference(env, 'o1');
  assert.equal(await note(), 'Fuel paid by card.');
  deliver(env, 5000);
  assert.equal(await note(), '$90.00 was paid by card. $40.00 of it is due back to you.');
  cash(env, 5000);
  assert.equal(await note(), 'Fuel: cash at delivery. The $90.00 charged to your card is due back to you.');
  await P.settleFuelDifference(env, 'o1');
  assert.equal(await note(), 'Fuel: cash at delivery.');

  const h = setup(); const g = fakeStripe(); deliver(h); await P.chargeFuelForOrder(h, 'o1'); await handRefund(h, g, 'pi_1', 1000);
  assert.equal((await receipt(h)).charges.fuel.note, 'Fuel paid by card. $10.00 was refunded to you.');

  const c = setup(); const k = fakeStripe(); cancelOrder(c, 0, 2500);
  const outcome = async () => { const o = (await receipt(c)).cancelled.outcome; return [o.label, o.amount]; };
  assert.deepEqual(await outcome(), ['Balance due', '$25.00']);
  await P.chargeCancellationFee(c, 'o1');
  assert.deepEqual(await outcome(), ['Late fee paid', '$25.00']);
  await handRefund(c, k, 'pi_1', 2500);
  assert.deepEqual([await outcome(), (await P.chargeCancellationFee(c, 'o1')).already], [['Late fee refunded', '$25.00'], true]);
});

/* --- two guards the review found nothing was testing --- */

test('guard: no second PaymentIntent until the first is known to be dead', async () => {
  for (const lost of ['before', 'after', 500, 401]) for (const at of [0, 1]) {
    const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env);
    await P.chargeFuelForOrder(env, 'o1');
    deliver(env, 6100); f.behaviour.pm_1 = null;
    f.next = [...Array(at).fill(null), lost];          // the look, then the calling off
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).outcome_unknown, true);
    assert.equal(f.intents.size, 1, `${lost} ${at}`);
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
    assert.deepEqual([f.held('o1'), f.intents.get('pi_1').status], [6100, 'canceled']);
  }
  // it was paid after all, between the look and the calling off
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env);
  await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 6100); f.behaviour.pm_1 = null;
  f.next = [() => Object.assign(f.intents.get('pi_1'), { status: 'succeeded', amount_received: 6000 })];
  await P.chargeFuelForOrder(env, 'o1');
  assert.equal(f.intents.size, 1);
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, 'amount_changed');
  assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
  assert.equal(f.held('o1'), 6100);
});

test('guard: a refund older than a day is looked up before anything is sent, because its key has expired', async () => {
  for (const landed of ['after', 'before']) {
    const { env, f } = await bookedAndCancelled(499);
    f.next = [null, landed];
    await P.refundBookingForCancellation(env, 'o1');
    later(env, '-2 days'); f.keys.clear();
    const from = f.calls.length;
    // it cannot be looked up: nothing may be sent
    f.next = ['before'];
    assert.equal((await P.refundBookingForCancellation(env, 'o1')).outcome_unknown, true);
    assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
    assert.deepEqual([f.refunds.length, f.refunded('pi_1'), order(env).refund_status], [1, 499, 'issued'], landed);
    assert.equal(f.lines()[from + 1], 'GET /refunds');
  }
});

test('abandoning a booking that was paid for is refused', async () => {
  const env = setup(); const f = fakeStripe();
  await P.chargeBookingForOrder(env, 'o1');
  cancelOrder(env, 499);
  assert.equal((await P.abandonBooking(env, 'o1')).error, 'already_paid');
  assert.deepEqual([f.held('o1'), order(env).cancellation_refund_cents], [2999, 499]);
  // but asking twice about one that was not is fine
  const b = setup(); const g = fakeStripe(); g.next = [null, 'after'];
  await P.chargeBookingForOrder(b, 'o1'); cancelOrder(b);
  assert.equal((await P.abandonBooking(b, 'o1')).ok, true);
  assert.equal((await P.abandonBooking(b, 'o1')).ok, true);
  assert.equal(g.held('o1'), 0);
});

test('an order that changes between making a charge and sending it is not charged the old amount', async () => {
  for (const [change, left, error] of [[(e) => cancelOrder(e, 2999), 0, 'order_cancelled'],
    [(e) => deliver(e, 4000), 4000, null], [(e) => cash(e), 0, null]]) {
    const env = setup(); const f = fakeStripe(); deliver(env);
    f.next = [() => change(env)];
    const r = await P.chargeFuelForOrder(env, 'o1');
    assert.deepEqual([r.error, f.held('o1'), f.refunds.length], [error, left, 0]);
  }
});

test('a refund that never got through is dropped if it is no longer due', async () => {
  const env = setup(); const f = fakeStripe(); deliver(env); await P.chargeFuelForOrder(env, 'o1');
  deliver(env, 1000); f.next = [null, 'before'];
  assert.equal((await P.settleFuelDifference(env, 'o1')).outcome_unknown, true);
  deliver(env, 6000);
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).outcome_unknown, true);
  later(env);
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
  assert.deepEqual([f.held('o1'), f.refunds.length, pay(env)[1]], [6000, 0, 'paid']);
});

test('8: a membership given away before payments is not billed', async () => {
  const { env, f } = joining();
  x(env, "UPDATE memberships SET status='active'");
  assert.equal((await P.startMembership(env, 'm1')).error, 'not_waiting');
  assert.equal(f.calls.length, 0);
});

test('an old failure turning up after a retry does not close the retry', async () => {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env);
  await P.chargeFuelForOrder(env, 'o1');
  const old = event('payment_intent.payment_failed', { ...f.intents.get('pi_1') });
  f.behaviour.pm_1 = null; f.next = [null, 'after'];
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).outcome_unknown, true);
  assert.equal((await send(env, old)).status, 200);
  assert.deepEqual([pay(env)[1], rows(env).at(-1)[2]], ['paid', 'succeeded']);
});

test('a booking from before payments that was let go stays let go', async () => {
  const env = setup(); const f = fakeStripe();
  x(env, "UPDATE orders SET booking_payment_status='not_required'");
  assert.equal((await P.chargeBookingForOrder(env, 'o1')).status, 'not_required');
  deliver(env); await P.chargeFuelForOrder(env, 'o1');
  assert.deepEqual([pay(env), f.held('o1'), await stuck(env)], [['not_required', 'paid'], 6000, []]);
  const b = setup(); fakeStripe(); x(b, "UPDATE orders SET booking_payment_status='not_required'"); cancelOrder(b, 2999);
  assert.equal((await P.refundBookingForCancellation(b, 'o1')).status, 'nothing_charged');
  const view = await orderView(b.DB, await loadOrder(b.DB, 'u1', 'o1'), await orderSettings(b.DB), new Date(), { payments: true });
  assert.match(view.cancelled.note, /wasn't charged through the app/);
});

test('a declined charge cannot come back once the fuel is paid in cash', async () => {
  for (const close of [(e) => cash(e), (e) => x(e, "UPDATE orders SET status='no_access', fuel_total_cents=NULL, settlement_method=NULL")]) {
    const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env);
    await P.chargeFuelForOrder(env, 'o1');
    close(env);
    assert.equal((await P.settleFuelDifference(env, 'o1')).ok, true);
    assert.deepEqual([f.intents.get('pi_1').status, pay(env)[1]], ['canceled', 'not_required']);
  }
});

test('a charge Stripe answered with a stored 500 can be tried again the same day', async () => {
  const env = setup(); const f = fakeStripe(); f.next = [500];
  assert.equal((await P.chargeBookingForOrder(env, 'o1')).outcome_unknown, true);
  assert.equal((await P.chargeBookingForOrder(env, 'o1')).ok, true);
  assert.equal(f.held('o1'), 2999);
});

test('a lost refund is not repeated on top of one made by hand', async () => {
  for (const [ago, unknown] of [['-10 minutes', false], ['-1 minutes', true]]) {
    const env = setup(); const f = fakeStripe(); deliver(env); await P.chargeFuelForOrder(env, 'o1');
    deliver(env, 4000); f.next = [null, 'before'];
    await P.settleFuelDifference(env, 'o1');
    f.byHand('pi_1', 200); later(env, ago);
    assert.equal(Boolean((await P.settleFuelDifference(env, 'o1')).outcome_unknown), unknown);
    later(env); await P.reconcilePending(env);
    assert.deepEqual([f.held('o1'), pay(env)[1]], [4000, 'paid']);
  }
});

/* ===========================================================================
   Third review: memberships. tests/membership-fuzz.test.mjs looks for more.
   =========================================================================== */

const day = 86400;
/** A member whose subscription began `ago` days ago, by the real clock. */
async function joined(ago = 0) {
  const j = joining(); const start = Math.floor(Date.now() / 1000) - ago * day;
  j.f.period = [start, start + 30 * day];
  assert.equal((await P.startMembership(j.env, 'm1')).ok, true);
  j.sub = j.f.subs.get('sub_1');
  return j;
}
const flag = (env) => member(env).cancel_at_period_end;
const leaseOver = (env) => x(env, "UPDATE memberships SET change_lease_at=datetime('now','-5 minutes') WHERE change_lease IS NOT NULL");

test('M1: a cancel pressed while a join has no answer reaches Stripe', async () => {
  for (const how of ['cancel', 'own flag']) for (const news of ['job', 'invoice', 'update']) {
    const { env, f } = joining(); const now = Math.floor(Date.now() / 1000); f.period = [now, now + 30 * day];
    f.next = [null, null, 'after'];
    await P.startMembership(env, 'm1');
    if (how === 'cancel') {
      f.next = ['before'];
      const r = await P.cancelMembershipAtPeriodEnd(env, 'm1');
      assert.deepEqual([r.ok, r.error, r.outcome_unknown, flag(env)], [false, 'not_done_yet', true, 0]);
      assert.match(r.message, /isn't done yet/);
    } else x(env, "UPDATE memberships SET cancel_at_period_end=1");
    later(env);
    if (news === 'job') await P.reconcilePending(env);
    if (news === 'invoice') {
      const i = invoice('in_1', '2026-01-31T20:00Z', '2026-02-28T20:00Z'); i.lines.data[0].period = { start: now, end: now + 30 * day };
      assert.equal((await send(env, event('invoice.paid', i))).status, 200);
    }
    if (news === 'update') assert.equal((await send(env, event('customer.subscription.updated', { ...f.subs.get('sub_1') }))).status, 200);
    assert.deepEqual([f.subs.get('sub_1').cancel_at_period_end, flag(env), member(env).cancel_wanted], [true, 1, null], `${how} ${news}`);
    if (news !== 'update') assert.equal(member(env).status, 'active');
  }
  // or closes it, if there never was one
  const { env, f } = joining(); f.next = [null, null, 'before'];
  await P.startMembership(env, 'm1'); later(env);
  assert.equal((await P.cancelMembershipAtPeriodEnd(env, 'm1')).status, 'ended');
  assert.deepEqual([member(env).status, f.subs.size, await stuck(env)], ['cancelled', 0, []]);
});

test('M1: our own flag is not proof that Stripe will stop', async () => {
  const { env, f } = await joined(31);
  // closed here with the flag set, and never told to Stripe
  x(env, "UPDATE memberships SET cancel_at_period_end=1, status='cancelled'");
  assert.deepEqual((await stuck(env)).map((r) => r[0]), ['subscription_ending']);
  x(env, "UPDATE memberships SET cycle_end=date('now','-9 days')");
  assert.deepEqual((await stuck(env)).map((r) => r[0]), ['subscription_not_ended']);
  // no second one meanwhile
  addM2(env); f.next = ['before'];
  assert.equal((await P.startMembership(env, 'm2')).error, 'needs_reconciling');
  await P.reconcilePending(env);
  assert.deepEqual([subs(f), (await stuck(env)).filter((r) => r[0] !== 'join_failed')], [['canceled'], [['membership_cancelled_after_payment', 5999]]]);
  assert.equal((await P.startMembership(env, 'm2')).ok, true);
  assert.deepEqual(subs(f), ['canceled', 'active']);
});

test('M1: one on its last day is left for Stripe to end, and is ended at once for somebody joining again', async () => {
  const { env, f, sub } = await joined(29.5);
  assert.equal((await P.cancelMembershipAtPeriodEnd(env, 'm1')).status, 'ending');
  x(env, "UPDATE memberships SET status='cancelled'");
  await P.reconcilePending(env);
  assert.deepEqual([sub.status, (await stuck(env)).map((r) => r[0])], ['active', ['subscription_ending']]);
  addM2(env);
  assert.equal((await P.startMembership(env, 'm2')).ok, true);
  assert.deepEqual([subs(f), await stuck(env)], [['canceled', 'active'], []]);
});

test('M2: an end date from the dashboard is kept, and closes nothing early', async () => {
  const { env, sub } = await joined(5);
  sub.cancel_at = sub.items.data[0].current_period_end + 40 * day;
  await send(env, event('customer.subscription.updated', { ...sub }));
  const far = member(env);
  assert.deepEqual([far.cancel_at_period_end, far.status, far.ends_on > far.cycle_end], [0, 'active', true]);
  // it renews, and that is its last cycle
  const [p] = sub.items.data; p.current_period_start = p.current_period_end; p.current_period_end = sub.cancel_at;
  const i = invoice('in_2', '2026-01-31T20:00Z', '2026-02-28T20:00Z');
  i.lines.data[0].period = { start: p.current_period_start, end: p.current_period_end };
  await send(env, event('invoice.paid', i));
  const last = member(env);
  assert.deepEqual([last.cancel_at_period_end, last.status, last.ends_on], [1, 'active', last.cycle_end]);
});

test('M2: a resume Stripe did and we did not hear is read back', async () => {
  for (const news of ['job', 'event']) {
    const { env, f, sub } = await joined();
    await P.cancelMembershipAtPeriodEnd(env, 'm1');
    f.next = [null, 'after'];
    assert.equal((await P.resumeMembership(env, 'm1')).error, 'not_done_yet');
    assert.deepEqual([flag(env), (await stuck(env)).map((r) => r[0])], [1, ['resume_unconfirmed']]);
    const update = event('customer.subscription.updated', { ...sub });
    // too soon: that request could still be on its way
    assert.equal((await send(env, update)).status, 500);
    leaseOver(env);
    if (news === 'job') await P.reconcilePending(env); else assert.equal((await send(env, update)).status, 200);
    assert.deepEqual([flag(env), sub.cancel_at_period_end, await stuck(env)], [0, false, []]);
  }
});

test('M3: a cancel that did not get through is sent by the job; a resume is not', async () => {
  for (const lost of ['before', 'after', 401, 409, 500]) for (const at of [0, 1, 2]) {
    const { env, f, sub } = await joined();
    f.next = [...Array(at).fill(null), lost];          // the look, the write, the look after it
    const r = await P.cancelMembershipAtPeriodEnd(env, 'm1');
    assert.deepEqual([r.ok, r.error, r.outcome_unknown, flag(env)], [false, 'not_done_yet', true, 0], `${lost} ${at}`);
    leaseOver(env); f.next = [];
    assert.equal((await P.reconcilePending(env)).waiting, 0);
    assert.deepEqual([sub.cancel_at_period_end, flag(env), await stuck(env)], [true, 1, []], `${lost} ${at}`);
  }
  const { env, f, sub } = await joined();
  await P.cancelMembershipAtPeriodEnd(env, 'm1');
  f.next = [null, 'before']; await P.resumeMembership(env, 'm1');
  leaseOver(env); await P.reconcilePending(env);
  assert.deepEqual([sub.cancel_at_period_end, flag(env), await stuck(env)], [true, 1, []]);
});

test('M3: what is returned is what Stripe says afterwards, not what it was told', async () => {
  const { env, f, sub } = await joined();
  // somebody in the dashboard, between the write and the look
  f.next = [null, () => { sub.cancel_at_period_end = false; }];
  const r = await P.cancelMembershipAtPeriodEnd(env, 'm1');
  assert.deepEqual([r.ok, flag(env)], [false, 0]);
  assert.equal(member(env).cancel_wanted, 1);
});

test('6a: a join that got no further than looking up the plan is on the ledger', async () => {
  for (const lost of ['before', 500, 401]) {
    const { env, f } = joining(); f.next = [lost];
    const r = await P.startMembership(env, 'm1');
    assert.deepEqual([r.ok, r.error, Boolean(r.outcome_unknown)], [false, 'not_started', false]);
    assert.deepEqual(rows(env), [['subscription', 1, 'failed', 5999]]);
    assert.equal((await P.startMembership(env, 'm1')).ok, true);
    assert.equal(f.subs.size, 1);
  }
  // when an earlier try may have gone through, this one says nothing about it
  const { env, f } = joining(); f.next = [null, null, 'before'];
  await P.startMembership(env, 'm1');
  f.next = [null, 'before'];
  assert.equal((await P.startMembership(env, 'm1')).outcome_unknown, true);
  assert.equal(ledger(env)[0].status, 'unknown');
});

test('6b: abandoning is only for a charge that was tried and failed', async () => {
  const env = setup(); fakeStripe();
  x(env, 'UPDATE orders SET booking_total_cents=0, tip_cents=0'); cancelOrder(env, 0, 2500);
  assert.equal((await P.abandonBooking(env, 'o1')).error, 'not_abandonable');
  assert.equal(order(env).cancellation_owed_cents, 2500);
  // declined, kept, and then cancelled late by the customer
  const b = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline';
  await P.chargeBookingForOrder(b, 'o1'); cancelOrder(b, 499); x(b, 'UPDATE orders SET cancellation_fee_cents=2500');
  assert.equal((await P.abandonBooking(b, 'o1')).error, 'not_abandonable');
  // never tried
  const c = setup(); fakeStripe(); cancelOrder(c);
  assert.equal((await P.abandonBooking(c, 'o1')).error, 'not_abandonable');
  // no card to try
  const d = setup(); fakeStripe(); x(d, 'UPDATE users SET stripe_payment_method_id=NULL');
  assert.equal((await P.chargeBookingForOrder(d, 'o1')).error, 'no_card'); cancelOrder(d);
  assert.equal((await P.abandonBooking(d, 'o1')).status, 'nothing_charged');
});

test('5: settleIfCancelled answers like everything else', async () => {
  const off = setup({}); cancelOrder(off, 2999);
  assert.deepEqual(await P.settleIfCancelled(off, 'o1'), { ...S.DISABLED, booking: null, fuel: null });
  const { env, f } = await bookedAndCancelled(2999);
  f.next = ['before'];
  let r = await P.settleIfCancelled(env, 'o1');
  assert.deepEqual([r.ok, r.error, r.outcome_unknown, r.booking.error], [false, 'outcome_unknown', true, 'outcome_unknown']);
  f.refundFails = 400;
  r = await P.settleIfCancelled(env, 'o1');
  assert.deepEqual([r.ok, r.error, Boolean(r.outcome_unknown), typeof r.message], [false, 'refund_refused', false, 'string']);
  r = await P.settleIfCancelled(env, 'o1');
  assert.deepEqual([r.ok, r.status, r.booking.ok, r.fuel], [true, 'settled', true, null]);
  assert.equal(await P.settleIfCancelled(setup(), 'o1'), null);
});

test('6c: fuelState is worked out from the money, not the last status', async () => {
  const env = setup(); const f = fakeStripe();
  const at_ = async () => { const s = await P.fuelState(env.DB, 'o1'); return [s.state, s.total_cents, s.held_cents, s.owed_cents, s.over_cents]; };
  assert.deepEqual(await at_(), ['not_settled', null, 0, 0, 0]);
  deliver(env); assert.deepEqual(await at_(), ['owed', 6000, 0, 6000, 0]);
  f.behaviour.pm_1 = 'decline'; await P.chargeFuelForOrder(env, 'o1');
  assert.deepEqual(await at_(), ['failed', 6000, 0, 6000, 0]);
  f.behaviour.pm_1 = null; await P.chargeFuelForOrder(env, 'o1');
  assert.deepEqual(await at_(), ['paid', 6000, 6000, 0, 0]);
  deliver(env, 9000);
  assert.equal(pay(env)[1], 'paid', 'the status alone is out of date');
  assert.deepEqual(await at_(), ['owed', 9000, 6000, 3000, 0]);
  deliver(env, 5000); assert.deepEqual(await at_(), ['over', 5000, 6000, 0, 1000]);
  f.next = [null, 'before']; await P.settleFuelDifference(env, 'o1');
  assert.equal((await at_())[0], 'processing');
  later(env); await P.settleFuelDifference(env, 'o1'); await P.settleFuelDifference(env, 'o1');
  cash(env); await P.settleFuelDifference(env, 'o1');
  assert.deepEqual(await at_(), ['nothing_due', 0, 0, 0, 0]);
  x(env, "UPDATE orders SET fuel_payment_status='settled_outside'"); assert.equal((await at_())[0], 'settled_outside');
  assert.equal(await P.fuelState(env.DB, 'nope'), null);
});

test('a pending refund counts as sent', async () => {
  const { env, f } = await bookedAndCancelled(2999); f.refundsPend = true;
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).ok, true);
  assert.equal((await P.refundBookingForCancellation(env, 'o1')).already, true);
  assert.deepEqual([f.refunds.length, order(env).refund_status], [1, 'issued']);
});

test('M3: overlapping cancels and resumes leave our flag as Stripe has it', async () => {
  const { env, sub, f } = await joined();
  // resumed from another tab while the cancel is at Stripe: told to wait, and not forgotten
  let second;
  f.next = [null, async () => { second = await P.resumeMembership(env, 'm1'); }];
  const first = await P.cancelMembershipAtPeriodEnd(env, 'm1');
  assert.deepEqual([second.error, first.ok, first.error], ['not_done_yet', false, 'membership_changed']);
  assert.deepEqual([sub.cancel_at_period_end, flag(env), member(env).cancel_wanted], [false, 0, null]);
  for (let k = 0; k < 20; k += 1) {
    await Promise.all([P.cancelMembershipAtPeriodEnd(env, 'm1'), P.resumeMembership(env, 'm1'), P.cancelMembershipAtPeriodEnd(env, 'm1')]);
    assert.equal(Boolean(flag(env)), sub.cancel_at_period_end);
  }
});

test('M1: two sign-ups at once make one subscription', async () => {
  const { env, f } = joining(); addM2(env);
  const both = await Promise.all([P.startMembership(env, 'm1'), P.startMembership(env, 'm2')]);
  assert.deepEqual([both.filter((r) => r.ok).length, f.subs.size], [1, 1]);
});

test('M3: a renewal nobody told us about is found by the job', async () => {
  const { env, sub } = await joined(35);
  assert.ok(member(env).cycle_end < new Date().toISOString().slice(0, 10));
  const [p] = sub.items.data; p.current_period_start += 30 * day; p.current_period_end += 30 * day;
  await P.reconcilePending(env);
  assert.ok(member(env).cycle_end > new Date().toISOString().slice(0, 10));
  assert.equal((await P.reconcilePending(env)).checked, 0);
});

/* ------------------------------------- found by the review of the wiring --- */

test('A: a cancelled order whose charge could still be paid is listed, whatever refund_status says', async () => {
  for (const how of ['approve', 'decline']) for (const refund_status of ['NULL', "'not_applicable'"]) {
    const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = how;
    await P.chargeBookingForOrder(env, 'o1');
    x(env, `UPDATE orders SET status='cancelled', refund_status=${refund_status}`);
    if (how === 'decline') { f.next = ['before']; assert.equal((await P.abandonBooking(env, 'o1')).outcome_unknown, true); }
    assert.deepEqual(await stuck(env), [['cancelled_not_called_off', 2999]], `${how} ${refund_status}`);
    await P.reconcilePending(env);
    assert.deepEqual([f.intents.get('pi_1').status, await stuck(env)], ['canceled', []]);
  }
});

test('B: a cancel that lands at any point of a charge is settled before the charge returns', async () => {
  // which request it lands on: making the intent, or charging it; first time, or a retry on the same intent
  for (const retry of [false, true]) for (const at of [0, 1]) for (const lost of [false, true]) {
    const env = setup(); const f = fakeStripe();
    if (retry) { f.behaviour.pm_1 = 'decline'; await P.chargeBookingForOrder(env, 'o1'); f.behaviour.pm_1 = null; }
    f.next = [...Array(at).fill(null), async () => { cancelOrder(env, 2499); if (lost) throw new Error('socket'); }];
    const r = await P.chargeBookingForOrder(env, 'o1');
    const name = `${retry} ${at} ${lost}`;
    if (r.outcome_unknown) {
      assert.ok((await stuck(env)).length, name);
      later(env); await P.reconcilePending(env);
    } else assert.deepEqual([r.error, typeof r.settled], ['order_cancelled', 'object'], name);
    const paid_ = f.intents.get('pi_1').amount_received > 0;
    assert.equal(f.held('o1'), paid_ ? 500 : 0, name);
    assert.ok(paid_ || f.intents.get('pi_1').status === 'canceled' || !f.lines().includes('POST /payment_intents/pi_1/confirm'), name);
  }
  // paid already, on an attempt we thought had failed, and cancelled as we find out
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'approve';
  await P.chargeBookingForOrder(env, 'o1');
  f.next = [() => cancelOrder(env, 2499)];
  Object.assign(f.intents.get('pi_1'), { status: 'succeeded', amount_received: 2999 });
  const r = await P.chargeBookingForOrder(env, 'o1');
  assert.deepEqual([r.error, r.settled.ok, f.held('o1'), order(env).refund_status], ['order_cancelled', true, 500, 'issued']);
  // and if the refund cannot be sent there and then, it is listed
  const b = setup(); const g = fakeStripe(); g.behaviour.pm_1 = 'approve';
  await P.chargeBookingForOrder(b, 'o1');
  Object.assign(g.intents.get('pi_1'), { status: 'succeeded', amount_received: 2999 });
  g.next = [() => cancelOrder(b, 2499), 'before'];
  const q = await P.chargeBookingForOrder(b, 'o1');
  assert.deepEqual([q.error, q.settled.outcome_unknown, await stuck(b)], ['order_cancelled', true, [['refund_due', 2499]]]);
});

test('C: a late fee on a booking that was never paid is not listed as a debt', async () => {
  const fee = async (total, owed, sql = '', pm = null) => {
    const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = pm;
    x(env, `UPDATE orders SET booking_total_cents=${total}, tip_cents=0`);
    if (total) await P.chargeBookingForOrder(env, 'o1');
    cancelOrder(env, 0, owed); x(env, `UPDATE orders SET cancellation_fee_cents=2500 ${sql}`);
    await P.refundBookingForCancellation(env, 'o1');
    return stuck(env);
  };
  assert.deepEqual(await fee(1000, 1500, '', 'decline'), [['late_fee_undecided', 2500]]);
  assert.deepEqual(await fee(2999, 0, '', 'approve'), [['late_fee_undecided', 2500]]);
  assert.deepEqual(await fee(1000, 1500), [['late_fee_unpaid', 1500]]);
  assert.deepEqual(await fee(0, 2500), [['late_fee_unpaid', 2500]]);
  assert.deepEqual(await fee(2999, 0), []);
});

test('D: one order can be asked about without reading the others', async () => {
  const env = setup(); const f = fakeStripe(); f.behaviour.pm_1 = 'decline'; deliver(env); await P.chargeFuelForOrder(env, 'o1');
  x(env, `INSERT INTO orders (id,user_id,location_id,zone_id,delivery_date,window_start,window_end,address_snapshot,booking_total_cents,status,fuel_total_cents,settlement_method)
    VALUES ('o2','u1','l1',2,'2026-12-30','09:00','13:00','{}',2999,'delivered',4000,'card')`);
  const seen = []; const { batch, prepare } = env.DB;
  env.DB.prepare = (q) => { seen.push(q); return prepare(q); };
  const ask = async (orderId) => (await P.paymentsNeedingAttention(env.DB, { olderThanSeconds: 0, orderId })).map((r) => [r.reason, r.order_id, r.amount_cents]).sort();
  assert.deepEqual(await ask('o1'), [['booking_unpaid', 'o1', 2999], ['fuel_unpaid', 'o1', 6000]]);
  assert.deepEqual(await ask('o2'), [['booking_unpaid', 'o2', 2999], ['fuel_unpaid', 'o2', 4000]]);
  assert.ok(batch);
  for (const q of seen) {
    const plan = env.DB.raw.prepare(`EXPLAIN QUERY PLAN ${q}`).all('o1', 200).map((p) => p.detail).join('; ');
    assert.doesNotMatch(plan, /SCAN (o|b|orders|payments|c)\b/, `${q}\n${plan}`);
  }
});
