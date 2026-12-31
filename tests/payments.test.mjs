/**
 * node --test tests/payments.test.mjs
 *
 * Runs the real modules against the real migrations in an in-memory SQLite,
 * with fetch stubbed. Nothing here can reach Stripe.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

import * as S from '../functions/_shared/stripe.js';
import * as P from '../functions/_shared/payments.js';
import { onRequestPost as webhook } from '../functions/api/stripe/webhook.js';
import * as method from '../functions/api/payments/method.js';
import { onRequestPost as setupIntent } from '../functions/api/payments/setup-intent.js';
import { onRequestGet as config } from '../functions/api/payments/config.js';

console.warn = () => {};
console.error = () => {};

/* --- D1 on top of node:sqlite ---------------------------------------------- */

const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

function d1() {
  const raw = new DatabaseSync(':memory:');
  for (const f of readdirSync(new URL('migrations', root)).filter((n) => n.endsWith('.sql')).sort()) {
    raw.exec(read(`migrations/${f}`));
  }
  raw.exec(read('schema/002_seed_config.sql'));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => raw.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }),
    exec: () => raw.prepare(sql).run(...args),
  });
  return {
    raw,
    prepare: (sql) => stmt(sql),
    batch: async (list) => {
      raw.exec('BEGIN');
      try { list.forEach((s) => s.exec()); raw.exec('COMMIT'); } catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
  };
}

const SECRET = 'whsec_testsecret';
const KEYS = { STRIPE_SECRET_KEY: 'sk_test_abc123', STRIPE_PUBLISHABLE_KEY: 'pk_test_abc123', STRIPE_WEBHOOK_SECRET: SECRET };

function setup(keys = KEYS) {
  const DB = d1();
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
const declined = (code = 'card_declined', o = {}) => [402, {
  error: {
    type: 'card_error', code, message: 'Your card was declined.',
    payment_intent: pi({ status: 'requires_payment_method', amount_received: 0, ...o }),
  },
}];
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
  for (const key of [undefined, '', 'sk_test_xxx', 'pk_test_abc']) {
    const env = setup({ STRIPE_SECRET_KEY: key });
    deliver(env);
    const before = JSON.stringify([order(env), member(env), ledger(env)]);
    stub();
    const user = { id: 'u1', stripe_customer_id: 'cus_1', stripe_payment_method_id: 'pm_1' };
    const args = { customerId: 'cus_1', paymentMethodId: 'pm_1', amountCents: 100, orderId: 'o1', idempotencyKey: 'k' };
    const results = await Promise.all([
      S.ensureCustomer(env, user), S.ensureCustomer(env, { id: 'u2' }),
      S.createSetupIntent(env, { customerId: 'cus_1', userId: 'u1' }), S.retrieveSetupIntent(env, 'seti_1'),
      S.retrievePaymentMethod(env, 'pm_1'), S.attachPaymentMethod(env, args), S.setDefaultPaymentMethod(env, args),
      S.detachPaymentMethod(env, 'pm_1'), S.chargeBooking(env, args), S.chargeFuelOffSession(env, args),
      S.cancelPaymentIntent(env, 'pi_1'), S.refund(env, { paymentIntentId: 'pi_1', amountCents: 1, idempotencyKey: 'k' }),
      S.ensurePlanProduct(env, { slug: 'vip', name: 'V' }),
      S.createSubscription(env, { customerId: 'cus_1', priceCents: 1, productId: 'p', membershipId: 'm1' }),
      S.retrieveSubscription(env, 'sub_1'), S.cancelSubscriptionAtPeriodEnd(env, 'sub_1'), S.resumeSubscription(env, 'sub_1'),
      P.chargeBookingForOrder(env, 'o1'), P.chargeFuelForOrder(env, 'o1'),
      P.refundBookingForCancellation(env, 'o1', 100), P.customerFor(env, user), P.adoptCard(env, user, 'pm_1'),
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
    assert.equal(c.auth, 'Bearer sk_test_abc123');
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

  await one({ id: 'cus_9' }, () => S.ensureCustomer(env, { id: 'u9', first_name: 'A', last_name: 'B', phone: '+1', email: null }),
    { path: '/customers', key: 'fitzy:customer:u9', form: { name: 'A B', phone: '+1', 'metadata[user_id]': 'u9' } });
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
  await one(pi(), () => S.chargeBooking(env, args),
    { path: '/payment_intents', key: 'K', form: { ...chargeForm, use_stripe_sdk: 'true', 'metadata[kind]': 'booking' } });
  await one(pi(), () => S.chargeFuelOffSession(env, args),
    { path: '/payment_intents', key: 'K', form: { ...chargeForm, off_session: 'true', 'metadata[kind]': 'fuel' } });
  await one({ id: 'pi_1', status: 'canceled' }, () => S.cancelPaymentIntent(env, 'pi_1'),
    { path: '/payment_intents/pi_1/cancel', key: 'fitzy:cancel-pi:pi_1', form: { cancellation_reason: 'requested_by_customer' } });
  await one({ id: 're_1', status: 'succeeded' }, () => S.refund(env, { paymentIntentId: 'pi_1', amountCents: 499, orderId: 'o1', idempotencyKey: 'R' }),
    { path: '/refunds', key: 'R', form: { payment_intent: 'pi_1', amount: '499', reason: 'requested_by_customer', 'metadata[order_id]': 'o1' } });
  await one(sub, () => S.createSubscription(env, { customerId: 'cus_1', priceCents: 5999, productId: 'prod', membershipId: 'm1' }), {
    path: '/subscriptions', key: 'fitzy:sub:m1', form: {
      customer: 'cus_1', 'items[0][price_data][currency]': 'usd', 'items[0][price_data][product]': 'prod',
      'items[0][price_data][unit_amount]': '5999', 'items[0][price_data][recurring][interval]': 'month',
      payment_behavior: 'error_if_incomplete', 'metadata[membership_id]': 'm1',
    },
  });
  await one(sub, () => S.retrieveSubscription(env, 'sub_1'), { method: 'GET', path: '/subscriptions/sub_1' });
  await one(sub, () => S.cancelSubscriptionAtPeriodEnd(env, 'sub_1'), { path: '/subscriptions/sub_1', key: /^fitzy:sub-cancel:/, form: { cancel_at_period_end: 'true' } });
  await one(sub, () => S.resumeSubscription(env, 'sub_1'), { path: '/subscriptions/sub_1', key: /^fitzy:sub-cancel:/, form: { cancel_at_period_end: 'false' } });

  stub([404, { error: { type: 'invalid_request_error', code: 'resource_missing' } }], [200, {}]);
  assert.equal((await S.ensurePlanProduct(env, { slug: 'vip', name: 'Fitzy VIP' })).id, 'fitzy_plan_vip');
  assert.deepEqual([calls[0].method, calls[0].url], ['GET', `${API}/products/fitzy_plan_vip`]);
  assert.deepEqual(calls[1].form, { id: 'fitzy_plan_vip', name: 'Fitzy VIP' });
  assert.equal(calls[1].key, 'fitzy:product:fitzy_plan_vip');

  await assert.rejects(S.stripeRequest(env, 'POST', '/refunds', {}), /idempotency key/);
  stub();
  for (const bad of [0, -5, 10.5, NaN, '100']) {
    assert.equal((await S.chargeBooking(env, { ...args, amountCents: bad })).error, 'invalid_amount');
    assert.equal((await S.refund(env, { paymentIntentId: 'p', amountCents: bad, idempotencyKey: 'k' })).error, 'invalid_amount');
  }
  assert.equal(calls.length, 0);
});

/* --------------------------------------------------------------- charges --- */

test('booking: charged once, however often it is asked', async () => {
  const env = setup();
  stub([200, pi()]);
  assert.equal((await P.chargeBookingForOrder(env, 'o1')).ok, true);
  assert.deepEqual([order(env).booking_payment_status, order(env).stripe_booking_pi], ['paid', 'pi_1']);
  assert.equal((await P.chargeBookingForOrder(env, 'o1')).already, true);
  assert.equal(calls.length, 1);
  assert.equal(ledger(env)[0].status, 'succeeded');
});

test('booking: two at once, one charge', async () => {
  const env = setup();
  stub([200, pi()]);
  const rs = await Promise.all([P.chargeBookingForOrder(env, 'o1'), P.chargeBookingForOrder(env, 'o1')]);
  assert.equal(calls.length, 1);
  assert.deepEqual(rs.map((r) => r.error).sort(), ['in_flight', null].sort());
});

test('booking: bank approval is not a payment', async () => {
  const env = setup();
  stub([200, pi({ status: 'requires_action', amount_received: 0 })]);
  const r = await P.chargeBookingForOrder(env, 'o1');
  assert.deepEqual([r.ok, r.requires_action, r.client_secret], [false, true, 'cs']);
  assert.equal(order(env).booking_payment_status, 'requires_action');
  // the order is then cancelled: the pending approval is called off, not refunded
  stub([200, { id: 'pi_1', status: 'canceled' }]);
  assert.equal((await P.refundBookingForCancellation(env, 'o1', 2999)).status, 'nothing_charged');
  assert.match(calls[0].url, /pi_1\/cancel$/);
  assert.equal(order(env).booking_payment_status, 'cancelled');
});

test('fuel: a decline stays visible, and the retry reuses the same intent', async () => {
  const env = setup();
  stub();
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, 'not_settled');
  deliver(env, 6000);
  assert.equal((await P.unpaidFuel(env.DB)).length, 1);

  stub(declined('authentication_required', { id: 'pi_f', amount: 6000 }));
  const r = await P.chargeFuelForOrder(env, 'o1');
  assert.deepEqual([r.ok, r.error, r.requires_action], [false, 'authentication_required', true]);
  assert.deepEqual([order(env).fuel_payment_status, order(env).fuel_payment_error, order(env).stripe_fuel_pi],
    ['failed', 'authentication_required', 'pi_f']);
  assert.equal((await P.unpaidFuel(env.DB))[0].fuel_total, '$60.00');

  // ops corrected the gallons in between
  deliver(env, 6100);
  stub([200, pi({ id: 'pi_f' })], [200, pi({ id: 'pi_f', amount: 6100, amount_received: 6100 })]);
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
  assert.deepEqual(calls.map((c) => c.url), [`${API}/payment_intents/pi_f`, `${API}/payment_intents/pi_f/confirm`]);
  assert.deepEqual(calls[0].form, { amount: '6100' });
  assert.deepEqual(calls[1].form, { payment_method: 'pm_1', off_session: 'true' });
  assert.deepEqual(calls.map((c) => c.key), ['fitzy:fuel:o1:2:amount', 'fitzy:fuel:o1:2']);
  assert.equal(order(env).fuel_payment_status, 'paid');
  assert.equal((await P.unpaidFuel(env.DB)).length, 0);
  assert.deepEqual(ledger(env).map((l) => [l.attempt, l.status, l.amount_cents]), [[1, 'failed', 6000], [2, 'succeeded', 6100]]);
});

test('fuel: a retry that finds it already paid is a success', async () => {
  const env = setup(); deliver(env);
  stub(declined('card_declined', { id: 'pi_f' }));
  await P.chargeFuelForOrder(env, 'o1');
  stub([400, { error: { type: 'invalid_request_error', code: 'payment_intent_unexpected_state', payment_intent: pi({ id: 'pi_f' }) } }]);
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
  assert.equal(order(env).fuel_payment_status, 'paid');
});

test('fuel: a dead intent is replaced', async () => {
  const env = setup(); deliver(env);
  stub(declined('card_declined', { id: 'pi_f' }));
  await P.chargeFuelForOrder(env, 'o1');
  stub([400, { error: { code: 'payment_intent_unexpected_state', payment_intent: pi({ id: 'pi_f', status: 'canceled' }) } }],
    [200, pi({ id: 'pi_g', amount_received: 6000 })]);
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).id, 'pi_g');
  assert.deepEqual([order(env).fuel_payment_status, order(env).stripe_fuel_pi], ['paid', 'pi_g']);
});

test('fuel: no answer is neither paid nor failed, and the retry repeats the same request', async () => {
  for (const lost of [new Error('socket'), [500, { error: { type: 'api_error' } }]]) {
    const env = setup(); deliver(env);
    stub(lost);
    const r = await P.chargeFuelForOrder(env, 'o1');
    assert.deepEqual([r.ok, r.outcome_unknown], [false, true]);
    assert.equal(order(env).fuel_payment_status, 'processing');
    assert.equal(ledger(env)[0].status, 'unknown');
    const first = calls[0];
    env.DB.raw.exec("UPDATE users SET stripe_payment_method_id='pm_2' WHERE id='u1'");
    stub([200, pi({ amount_received: 6000 })]);
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).ok, true);
    assert.deepEqual([calls[0].key, calls[0].form], [first.key, first.form]);
    assert.equal(ledger(env).length, 1);
  }
  // a day later the key may be gone, so it will not guess
  const env = setup(); deliver(env);
  stub(new Error('socket'));
  await P.chargeFuelForOrder(env, 'o1');
  env.DB.raw.exec("UPDATE payments SET created_at = datetime('now','-24 hours')");
  stub();
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, 'needs_reconciling');
});

test('fuel: cash, zero, and no card never reach Stripe', async () => {
  for (const how of ['cash', 'mixed']) {
    const env = setup(); deliver(env, 6000, how); stub();
    assert.equal((await P.chargeFuelForOrder(env, 'o1')).status, 'not_required');
    assert.equal(order(env).fuel_payment_status, 'not_required');
  }
  const env = setup(); deliver(env); stub();
  env.DB.raw.exec("UPDATE users SET stripe_payment_method_id=NULL WHERE id='u1'");
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).error, 'no_card');
  assert.deepEqual([order(env).fuel_payment_status, order(env).fuel_payment_error], ['failed', 'no_card']);
  assert.equal((await P.unpaidFuel(env.DB)).length, 1);
});

/* --------------------------------------------------------------- refunds --- */

test('refund: the amount given, once', async () => {
  const env = setup();
  stub([200, pi()], [200, { id: 're_1', status: 'succeeded' }]);
  await P.chargeBookingForOrder(env, 'o1');
  assert.equal((await P.refundBookingForCancellation(env, 'o1', 3000)).error, 'exceeds_refundable');
  assert.equal((await P.refundBookingForCancellation(env, 'o1', 0)).status, 'nothing_due');
  assert.equal(calls.length, 1);
  assert.equal((await P.refundBookingForCancellation(env, 'o1', 499)).ok, true);
  assert.equal((await P.refundBookingForCancellation(env, 'o1', 499)).already, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].form.amount, '499');
  assert.deepEqual([order(env).booking_payment_status, order(env).booking_refunded_cents], ['partially_refunded', 499]);
});

/* --------------------------------------------------------------- webhook --- */

let n = 0;
const event = (type, object, id = `evt_${n += 1}`) => ({ id, type, data: { object } });
async function send(env, ev, header) {
  const body = JSON.stringify(ev);
  const res = await webhook({
    env, request: new Request('https://x/api/stripe/webhook', { method: 'POST', body, headers: { 'stripe-signature': header ?? sign(body) } }),
  });
  return { status: res.status, ...(await res.json()) };
}
const meta = (kind) => ({ metadata: { order_id: 'o1', kind } });

test('webhook: refusals', async () => {
  const ev = event('payment_intent.succeeded', pi(meta('booking')));
  for (const s of [undefined, '', 'whsec_xxx']) {
    assert.equal((await send({ ...setup(), STRIPE_WEBHOOK_SECRET: s }, ev)).status, 503);
  }
  const env = setup();
  assert.equal((await send(env, ev, sign(JSON.stringify(ev), 'whsec_wrong'))).status, 400);
  assert.equal((await send(env, ev, sign(JSON.stringify(ev), SECRET, 1000))).status, 400);
  assert.equal((await send(env, ev, '')).status, 400);
  assert.equal(order(env).booking_payment_status, 'not_charged');
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) n FROM stripe_events').get().n, 0);
});

test('webhook: payment events, twice and out of order', async () => {
  const env = setup(); deliver(env); stub();
  const ok = event('payment_intent.succeeded', pi({ id: 'pi_f', amount_received: 6000, ...meta('fuel') }));
  const bad = event('payment_intent.payment_failed',
    pi({ id: 'pi_f', status: 'requires_payment_method', last_payment_error: { code: 'card_declined' }, ...meta('fuel') }));

  assert.equal((await send(env, bad)).received, true);
  assert.deepEqual([order(env).fuel_payment_status, order(env).fuel_payment_error], ['failed', 'card_declined']);
  assert.equal((await send(env, ok)).duplicate, undefined);
  assert.equal(order(env).fuel_payment_status, 'paid');
  assert.equal((await send(env, ok)).duplicate, true);
  // an older failure turning up late does not undo it
  await send(env, { ...bad, id: 'evt_late' });
  assert.deepEqual([order(env).fuel_payment_status, order(env).fuel_payment_error], ['paid', null]);
  assert.equal(order(env).booking_payment_status, 'not_charged');

  await send(env, event('payment_intent.requires_action', pi({ ...meta('booking') })));
  assert.equal(order(env).booking_payment_status, 'requires_action');
  // someone else's intent, a strange kind, and an event we do not use
  await send(env, event('payment_intent.succeeded', pi({ id: 'pi_x', metadata: {} })));
  await send(env, event('payment_intent.succeeded', pi({ id: 'pi_x', metadata: { order_id: 'o1', kind: 'constructor' } })));
  assert.equal((await send(env, event('customer.created', { id: 'cus_1' }))).status, 200);
  assert.equal(order(env).booking_payment_status, 'requires_action');
});

test('webhook: settles a charge whose response was lost', async () => {
  const env = setup(); deliver(env);
  stub(new Error('socket'));
  await P.chargeFuelForOrder(env, 'o1');
  await send(env, event('payment_intent.succeeded', pi({ id: 'pi_f', amount_received: 6000, ...meta('fuel') })));
  assert.equal(order(env).fuel_payment_status, 'paid');
  assert.deepEqual([ledger(env)[0].status, ledger(env)[0].stripe_id], ['succeeded', 'pi_f']);
  stub();
  assert.equal((await P.chargeFuelForOrder(env, 'o1')).already, true);
});

test('webhook: refunds reported by both sides count once; a bounced one is undone', async () => {
  const env = setup();
  stub([200, pi()], [200, { id: 're_1', status: 'succeeded' }]);
  await P.chargeBookingForOrder(env, 'o1');
  await P.refundBookingForCancellation(env, 'o1', 499);
  const ev = event('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1', amount_refunded: 499 });
  await send(env, ev); await send(env, ev);
  assert.equal(order(env).booking_refunded_cents, 499);
  await send(env, event('refund.failed', { id: 're_1', payment_intent: 'pi_1', amount: 499 }));
  assert.deepEqual([order(env).booking_payment_status, order(env).booking_refunded_cents, order(env).booking_payment_error],
    ['paid', 0, 'refund_failed']);
  // and can be issued again
  stub([200, { id: 're_2', status: 'succeeded' }]);
  await P.refundBookingForCancellation(env, 'o1', 499);
  assert.equal(calls[0].key, 'fitzy:refund:o1:2');
  await send(env, event('charge.refunded', { id: 'ch_1', payment_intent: 'pi_1', amount_refunded: 2999 }));
  assert.equal(order(env).booking_payment_status, 'refunded');
});

test('webhook: a failed handler is not recorded, so the retry works', async () => {
  const env = setup();
  const batch = env.DB.batch;
  env.DB.batch = async () => { throw new Error('D1 down'); };
  const ev = event('payment_intent.succeeded', pi(meta('booking')));
  assert.equal((await send(env, ev)).status, 500);
  env.DB.batch = batch;
  assert.equal((await send(env, ev)).duplicate, undefined);
  assert.equal(order(env).booking_payment_status, 'paid');
});

test('webhook: two deliveries at once apply once', async () => {
  const env = setup();
  const ev = event('payment_intent.succeeded', pi(meta('booking')));
  const rs = await Promise.all([send(env, ev), send(env, ev)]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200]);
  assert.equal(rs.filter((r) => r.duplicate).length, 1);
});

/* ------------------------------------------------------------ membership --- */

const at = (iso) => Date.parse(iso) / 1000;
const sub = (o = {}) => ({
  id: 'sub_1', status: 'active', customer: 'cus_1', cancel_at_period_end: false, metadata: { membership_id: 'm1' },
  items: { data: [{ current_period_start: at('2026-01-31T20:00:00Z'), current_period_end: at('2026-02-28T20:00:00Z') }] }, ...o,
});
const invoice = (id, start, end, o = {}) => ({
  id, customer: 'cus_1', amount_paid: 5999, amount_due: 5999,
  parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1', metadata: { membership_id: 'm1' } } },
  lines: { data: [{ period: { start: at(start), end: at(end) } }] }, ...o,
});

test('membership: join, decline, cancel, resume', async () => {
  let env = setup();
  stub([200, {}], [402, { error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.' } }]);
  assert.equal((await P.startMembership(env, 'm1')).error, 'card_declined');
  assert.deepEqual([member(env).status, member(env).stripe_subscription_id], ['paused', null]);

  env = setup();
  stub([200, {}], [200, sub()]);
  assert.equal((await P.startMembership(env, 'm1')).ok, true);
  assert.equal(calls[1].form['items[0][price_data][unit_amount]'], '5999');
  const m = member(env);
  assert.deepEqual([m.status, m.stripe_subscription_id, m.cycle_start, m.cycle_end], ['active', 'sub_1', '2026-01-31', '2026-02-27']);
  assert.equal((await P.startMembership(env, 'm1')).already, true);
  assert.equal(calls.length, 2);

  stub([200, sub({ cancel_at_period_end: true })], [200, sub()], [200, sub({ cancel_at_period_end: true })]);
  await P.cancelMembershipAtPeriodEnd(env, 'm1');
  assert.equal(member(env).cancel_at_period_end, 1);
  await P.resumeMembership(env, 'm1');
  assert.equal(member(env).cancel_at_period_end, 0);
  await P.cancelMembershipAtPeriodEnd(env, 'm1');
  assert.equal(new Set(calls.map((c) => c.key)).size, 3);
});

test('membership: renewals, failures and the end, by webhook', async () => {
  const env = setup();
  // the event beats our own API response
  const first = event('invoice.paid', invoice('in_1', '2026-01-31T20:00:00Z', '2026-02-28T20:00:00Z'));
  await send(env, first); await send(env, first);
  assert.deepEqual([member(env).status, member(env).stripe_subscription_id, member(env).cycle_end], ['active', 'sub_1', '2026-02-27']);

  // renewal attempt declined: past due, and no new visits
  const due = invoice('in_2', '2026-02-28T20:00:00Z', '2026-03-31T19:00:00Z');
  await send(env, event('invoice.payment_failed', due));
  assert.deepEqual([member(env).status, member(env).cycle_start], ['past_due', '2026-01-31']);
  await send(env, event('invoice.paid', due));
  assert.deepEqual([member(env).status, member(env).cycle_start, member(env).cycle_end], ['active', '2026-02-28', '2026-03-30']);
  // late copies of old news
  await send(env, event('invoice.payment_failed', due));
  await send(env, { ...first, id: 'evt_again' });
  assert.deepEqual([member(env).status, member(env).cycle_start], ['active', '2026-02-28']);
  assert.deepEqual(ledger(env).map((l) => [l.stripe_id, l.status, l.user_id]), [['in_1', 'succeeded', 'u1'], ['in_2', 'succeeded', 'u1']]);

  // stale payload; Stripe's current answer is the one used
  stub([200, sub({ cancel_at_period_end: true })]);
  await send(env, event('customer.subscription.updated', sub({ status: 'past_due' })));
  assert.deepEqual([member(env).status, member(env).cancel_at_period_end], ['active', 1]);
  // and if Stripe cannot be asked, the event is retried
  stub(new Error('socket'));
  assert.equal((await send(env, event('customer.subscription.updated', sub()))).status, 500);

  await send(env, event('customer.subscription.deleted', sub({ status: 'canceled', ended_at: at('2026-03-31T19:00:00Z') })));
  assert.deepEqual([member(env).status, member(env).cancelled_at], ['cancelled', '2026-03-31 19:00:00']);
  stub([200, sub()]);
  await send(env, event('customer.subscription.updated', sub()));
  assert.equal(member(env).status, 'cancelled');
});

/* ------------------------------------------------------------- endpoints --- */

const req = (env, fn, sid, body, verb = 'POST') => fn({
  env, request: new Request('https://x/', {
    method: verb, headers: sid ? { cookie: `fitzy_session=${sid}` } : {}, body: body && JSON.stringify(body),
  }),
}).then(async (r) => ({ status: r.status, body: await r.json() }));
const cardOf = (id, customer = 'cus_1') => ({ id, type: 'card', customer, card: { brand: 'amex', last4: '0005' } });

test('endpoints: signed out, and switched off', async () => {
  const env = setup({}); stub();
  for (const [fn, verb] of [[config, 'GET'], [setupIntent], [method.onRequestGet, 'GET'], [method.onRequestPost], [method.onRequestDelete, 'DELETE']]) {
    assert.equal((await req(env, fn, null, null, verb)).status, 401);
  }
  assert.deepEqual((await req(env, config, 's1', null, 'GET')).body, { enabled: false, publishable_key: null, support_phone: '+18056303805' });
  assert.equal((await req(env, setupIntent, 's1')).status, 503);
  assert.equal((await req(env, method.onRequestPost, 's1', { setup_intent_id: 'seti_1' })).status, 503);
  assert.equal((await req(env, method.onRequestDelete, 's1', null, 'DELETE')).status, 503);
  assert.equal(calls.length, 0);
  // never a secret, never a mismatched pair
  for (const pk of ['sk_test_abc123', 'pk_live_abc123', 'pk_test_xxx']) {
    const c = (await req({ ...env, ...KEYS, STRIPE_PUBLISHABLE_KEY: pk }, config, 's1', null, 'GET')).body;
    assert.deepEqual([c.enabled, c.publishable_key], [false, null]);
  }
  assert.equal((await req({ ...env, ...KEYS }, config, 's1', null, 'GET')).body.publishable_key, 'pk_test_abc123');
});

test('endpoints: add, replace and remove a card', async () => {
  const env = setup();
  const u = (id) => env.DB.raw.prepare('SELECT * FROM users WHERE id=?').get(id);

  stub([200, { id: 'cus_2' }], [200, { id: 'seti_1', client_secret: 'secret' }]);
  assert.deepEqual((await req(env, setupIntent, 's2')).body, { client_secret: 'secret' });
  assert.equal(u('u2').stripe_customer_id, 'cus_2');

  // someone else's setup intent
  stub([200, { id: 'seti_9', status: 'succeeded', customer: 'cus_2', payment_method: 'pm_9' }]);
  assert.equal((await req(env, method.onRequestPost, 's1', { setup_intent_id: 'seti_9' })).status, 404);
  assert.equal(u('u1').stripe_payment_method_id, 'pm_1');
  stub();
  assert.equal((await req(env, method.onRequestPost, 's1', { setup_intent_id: '../customers' })).status, 400);

  stub([200, { id: 'seti_3', status: 'succeeded', customer: 'cus_1', payment_method: 'pm_3' }], [200, cardOf('pm_3')], [200, {}], [200, cardOf('pm_1', null)]);
  const saved = await req(env, method.onRequestPost, 's1', { setup_intent_id: 'seti_3' });
  assert.deepEqual(saved.body, { ok: true, card: { brand: 'amex', last4: '0005' } });
  assert.match(calls[3].url, /pm_1\/detach$/);

  // a late event about the card that was just replaced
  stub([200, cardOf('pm_1', null)]);
  await send(env, event('setup_intent.succeeded', { id: 'seti_0', customer: 'cus_1', payment_method: 'pm_1' }));
  assert.equal(u('u1').stripe_payment_method_id, 'pm_3');
  // and the one that saves a card when the tab was closed
  stub([200, cardOf('pm_4', 'cus_2')], [200, {}]);
  await send(env, event('setup_intent.succeeded', { id: 'seti_1', customer: 'cus_2', payment_method: 'pm_4' }));
  assert.equal(u('u2').card_last4, '0005');

  stub();
  assert.match((await req(env, method.onRequestDelete, 's1', null, 'DELETE')).body.error, /2026-12-30 delivery/);
  deliver(env);
  assert.match((await req(env, method.onRequestDelete, 's1', null, 'DELETE')).body.error, /still to be paid/);
  env.DB.raw.exec("UPDATE orders SET fuel_payment_status='paid'; UPDATE memberships SET status='active'");
  assert.match((await req(env, method.onRequestDelete, 's1', null, 'DELETE')).body.error, /membership renews/);
  env.DB.raw.exec("UPDATE memberships SET status='cancelled'");
  stub([200, cardOf('pm_3', null)]);
  assert.equal((await req(env, method.onRequestDelete, 's1', null, 'DELETE')).status, 200);
  assert.deepEqual((await req(env, method.onRequestGet, 's1', null, 'GET')).body, { card: null });
});
