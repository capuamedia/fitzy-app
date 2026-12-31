/**
 * node --no-warnings --test tests/payments-wiring.test.mjs
 *
 * The order routes with payments wired in, driven as requests against the
 * real migrations and a stand-in for Stripe. After each scenario the money
 * Stripe holds is compared with what the order says it should.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { makeDb, user, R } from './d1.mjs';
import { fakeStripe } from './fake-stripe.mjs';
import * as B from '../functions/_shared/booking.js';
import { serviceDate } from '../functions/_shared/lib.js';
import * as P from '../functions/_shared/payments.js';
import { onRequestPost as book } from '../functions/api/booking/index.js';
import { onRequestGet as getOrder } from '../functions/api/account/orders/[id].js';
import { onRequestGet as listOrders } from '../functions/api/account/orders.js';
import { onRequestPost as cancel } from '../functions/api/account/orders/[id]/cancel.js';
import { onRequestGet as opsOrder } from '../functions/api/ops/orders/[id].js';
import { onRequestPost as delivery } from '../functions/api/ops/orders/[id]/delivery.js';
import { onRequestPost as status } from '../functions/api/ops/orders/[id]/status.js';
import { onRequestPost as retryFuel } from '../functions/api/ops/orders/[id]/fuel-charge.js';
import { onRequestGet as attention } from '../functions/api/ops/payments-attention.js';
import { onRequestPost as webhook } from '../functions/api/stripe/webhook.js';

console.warn = () => {};
console.error = () => {};

// Joined up here so nothing in the repo looks like a key to a scanner.
const RANDOM = 'a1B2c3D4e5F6g7H8i9J0k1L2';
const KEYS = {
  STRIPE_SECRET_KEY: `sk_${'test'}_${RANDOM}`, STRIPE_PUBLISHABLE_KEY: `pk_${'test'}_${RANDOM}`,
  STRIPE_WEBHOOK_SECRET: `whsec_${RANDOM}`,
};
const TOMORROW = B.addDays(serviceDate(), 1);
const FEE = 2499;      // zone 2, one vehicle

function setup({ keys = KEYS, card = true, member = false } = {}) {
  const DB = makeDb();
  const q = (sql, ...a) => DB.raw.prepare(sql).run(...a);
  q('DELETE FROM service_hours');
  for (let d = 0; d < 7; d += 1) q("INSERT INTO service_hours (dow, opens_at, closes_at, active) VALUES (?, '00:00', '23:59', 1)", d);
  q("UPDATE settings SET value = '0' WHERE key = 'min_lead_time_minutes'");
  user(DB, 'a', 2, '91360');
  user(DB, 'b', 2, '91360');
  if (card) q("UPDATE users SET stripe_customer_id = 'cus_1', stripe_payment_method_id = 'pm_1' WHERE id = 'a'");
  q("INSERT INTO sessions (id, user_id, expires_at) VALUES ('s-owner', 'owner-justin', datetime('now', '+1 day'))");
  q("INSERT INTO waiver_acceptances (user_id, document, version, typed_name) SELECT 'a', 'liability_waiver', value, 'T' FROM settings WHERE key = 'waiver_current_version'");
  q("INSERT INTO vehicles (id, user_id, make, model, fuel_grade, tank_gallons) VALUES ('v1', 'a', 'Toyota', '4Runner', '87', 23)");
  q("INSERT INTO fuel_prices (effective_date, fuel_grade, price_mills) VALUES (?, '87', 5000)", serviceDate());
  if (member) {
    q(`INSERT INTO memberships (id, user_id, plan_id, zone_id, price_cents, visits_included, cycle_start, cycle_end)
       VALUES ('m1', 'a', 1, 2, 5999, 4, ?, ?)`, B.addDays(TOMORROW, -5), B.addDays(TOMORROW, 20));
  }
  const s = fakeStripe();
  s.card('pm_1');
  return { env: { DB, ...keys }, DB, s, q };
}

const hit = async (fn, env, { as = 'a', id = null, body, url = 'http://x/' } = {}) => {
  const r = await fn({
    request: new Request(url, {
      method: body === undefined ? 'GET' : 'POST', headers: as ? { cookie: `fitzy_session=s-${as}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env, params: { id },
  });
  return { s: r.status, b: await r.json() };
};
const wanted = (extra) => ({
  location_id: 'l-a', vehicle_ids: ['v1'], delivery_date: TOMORROW, window_start: '08:00', tip_cents: 0, ...extra,
});
const place = async (t, extra = {}) => {
  const day = await B.windowsForDate(t.DB, TOMORROW, {});
  return hit(book, t.env, { body: wanted({ window_start: day.windows[0].start, ...extra }) });
};
const row = (t, id) => t.DB.raw.prepare('SELECT * FROM orders WHERE id = ?').get(id);
const only = (t) => {
  const all = t.DB.raw.prepare('SELECT * FROM orders').all();
  assert.equal(all.length, 1);
  return all[0];
};
const charges = (t) => [...t.s.intents.values()].filter((p) => p.status === 'succeeded');
const see = async (t, id) => (await hit(getOrder, t.env, { id })).b.order;
/** Move an order to a window that is open now, so the late terms apply. */
const makeLate = (t, id) => t.q("UPDATE orders SET delivery_date = ?, window_start = '00:00', window_end = '24:00' WHERE id = ?", serviceDate(), id);
/** Nothing is still running: as if a few minutes had gone by. */
const later = (t) => t.q("UPDATE payments SET updated_at = datetime(updated_at, '-10 minutes')");
const op = (t, fn, id, body = {}) => hit(fn, t.env, { as: 'owner', id, body });
const settle = (t, id, gallons, settlement = 'card') => {
  const ov = t.DB.raw.prepare('SELECT id FROM order_vehicles WHERE order_id = ?').get(id).id;
  return op(t, delivery, id, { gallons: { [ov]: gallons }, settlement });
};
const opsView = async (t, id) => (await hit(opsOrder, t.env, { as: 'owner', id })).b;

let events = 0;
const tell = async (t, type, object) => {
  const raw = JSON.stringify({ id: `evt_w${events += 1}`, type, livemode: false, data: { object } });
  const at = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', KEYS.STRIPE_WEBHOOK_SECRET).update(`${at}.${raw}`).digest('hex');
  const r = await webhook({
    request: new Request('http://x/', { method: 'POST', headers: { 'stripe-signature': `t=${at},v1=${v1}` }, body: raw }),
    env: t.env,
  });
  assert.equal(r.status, 200);
};
/** A paid booking, delivered and waiting to be settled. */
async function ready(t) {
  const { b } = await place(t);
  assert.equal(b.payment?.state, 'paid');
  t.q("UPDATE orders SET status = 'en_route', delivery_date = ? WHERE id = ?", serviceDate(), b.order_id);
  return b.order_id;
}

/* ------------------------------------------------------------- no keys --- */

test('keys absent: every flow runs as before and Stripe is never called', async () => {
  for (const keys of [{}, { ...KEYS, STRIPE_SECRET_KEY: 'sk_test_xxx' }, { ...KEYS, STRIPE_PUBLISHABLE_KEY: '' }]) {
    const t = setup({ keys, card: false });
    const made = await place(t, { booking_key: 'k'.repeat(20) });
    assert.equal(made.s, 201);
    assert.deepEqual(Object.keys(made.b), ['ok', 'order_id', 'delivery_date', 'window', 'total', 'charges', 'rate_note']);
    const id = made.b.order_id;
    // No key is honoured, so a second identical request is a second order, as today.
    assert.notEqual((await place(t, { booking_key: 'k'.repeat(20) })).b.order_id, id);
    assert.ok(!('payment' in (await see(t, id)).charges.booking));

    for (const to of ['confirmed', 'en_route']) assert.equal((await op(t, status, id, { status: to })).s, 200);
    const done = await settle(t, id, 10);
    assert.equal(done.s, 200);
    assert.ok(!('fuel_charge' in done.b) && !('fuel_payment' in done.b));
    // Deliveries from before migration 0004 can still be reopened and corrected.
    t.q("UPDATE orders SET fuel_payment_status = 'settled_outside' WHERE id = ?", id);
    assert.equal((await settle(t, id, 11)).s, 200);
    assert.equal((await op(t, status, id, { status: 'en_route', confirm: true })).s, 200);
    assert.equal((await op(t, status, id, { status: 'no_access' })).s, 200);
    const view = await opsView(t, id);
    assert.ok(!('fuel_payment' in view) && !('payment_alerts' in view));

    const other = t.DB.raw.prepare('SELECT id FROM orders WHERE id != ?').get(id).id;
    makeLate(t, other);
    const off = await hit(cancel, t.env, { id: other, body: { expect_fee_cents: 2500 } });
    assert.equal(off.s, 200);
    assert.deepEqual([off.b.order.cancelled.fee, off.b.order.cancelled.outcome.label], ['$25.00', 'Balance due']);
    assert.equal((await op(t, status, other, { status: 'scheduled' })).s, 200);

    assert.equal((await op(t, retryFuel, id)).s, 503);
    assert.deepEqual((await hit(attention, t.env, { as: 'owner' })).b, { enabled: false, items: [] });
    assert.equal(t.s.calls.length, 0);
    assert.equal(t.DB.raw.prepare('SELECT COUNT(*) n FROM payments').get().n, 0);
  }
});

/* ------------------------------------------------------------- booking --- */

test('booking: a card is needed, unless there is nothing to pay', async () => {
  const t = setup({ card: false });
  const r = await place(t);
  assert.deepEqual([r.s, r.b.needs_card], [402, true]);
  assert.equal(t.DB.raw.prepare('SELECT COUNT(*) n FROM orders').get().n, 0);

  const m = setup({ card: false, member: true });
  const free = await place(m);
  assert.deepEqual([free.s, free.b.payment.state, only(m).booking_payment_status], [201, 'none', 'not_required']);
  assert.equal((await place(m, { tip_cents: 500 })).s, 402);
  assert.equal(t.s.calls.length + m.s.calls.length, 0);
});

test('booking: paid once, for the booking total', async () => {
  const t = setup();
  const r = await place(t, { tip_cents: 500 });
  assert.deepEqual([r.s, r.b.payment], [201, { state: 'paid' }]);
  const o = only(t);
  assert.equal(o.booking_payment_status, 'paid');
  assert.equal(o.booking_total_cents, FEE + 500);
  assert.equal(t.s.held(o.id), o.booking_total_cents);
  assert.equal((await see(t, o.id)).charges.booking.title, 'Charged at booking');
});

test('booking declined: the slot is free, the visit is back, and the answer says so', async () => {
  const t = setup();
  t.s.behaviour.pm_1 = 'decline';
  const r = await place(t);
  assert.equal(r.s, 402);
  assert.equal(r.b.payment_declined, true);
  assert.match(r.b.error, /declined.*not booked.*nothing was charged/i);
  const o = only(t);
  assert.deepEqual([o.status, o.booking_payment_status, o.cancellation_fee_cents], ['cancelled', 'cancelled', 0]);
  assert.equal(t.s.held(o.id), 0);
  assert.equal([...t.s.intents.values()][0].status, 'canceled');
  assert.equal((await see(t, o.id)).cancelled.outcome.label, 'Nothing was charged');
  assert.deepEqual(await P.paymentsNeedingAttention(t.DB, { olderThanSeconds: 0 }), []);
});

test('booking declined, and nobody can say if the charge was called off: no claim is made', async () => {
  const t = setup();
  t.s.behaviour.pm_1 = 'decline';
  t.s.next = [null, null, 'before'];        // made, declined, then no answer
  const r = await place(t);
  assert.equal(r.s, 402);
  assert.doesNotMatch(r.b.error, /nothing was charged/);
  assert.equal(only(t).status, 'cancelled');
});

test('booking the bank wants approved: kept, not called paid, and the same press finishes it', async () => {
  const t = setup();
  t.s.behaviour.pm_1 = 'approve';
  const key = { booking_key: 'press-one-press-one' };
  const r = await place(t, key);
  assert.deepEqual([r.s, r.b.payment], [201, { state: 'needs_approval', client_secret: 'cs' }]);
  const id = r.b.order_id;
  assert.equal(row(t, id).status, 'scheduled');
  assert.equal((await see(t, id)).charges.booking.payment.state, 'needs_approval');

  const again = await place(t, key);
  assert.deepEqual([again.b.order_id, again.b.payment.state], [id, 'needs_approval']);

  const pi = [...t.s.intents.values()][0];
  Object.assign(pi, { status: 'succeeded', amount_received: pi.amount });
  assert.equal((await place(t, key)).b.payment.state, 'paid');
  assert.equal(only(t).booking_payment_status, 'paid');
  assert.equal(t.s.intents.size, 1);
  assert.ok(!('payment' in (await see(t, id)).charges.booking));
});

test('a refusal for want of approval is a decline, though it carries a secret', async () => {
  const t = setup();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/confirm')) return real(url, init);
    const pi = [...t.s.intents.values()][0];
    Object.assign(pi, { status: 'requires_payment_method' });
    return new Response(JSON.stringify({ error: {
      type: 'card_error', code: 'card_declined', decline_code: 'authentication_required', message: 'Not approved.', payment_intent: pi,
    } }), { status: 402 });
  };
  const r = await place(t);
  assert.equal(r.s, 402);
  assert.equal(only(t).status, 'cancelled');
});

test('booking answer lost: the order stays, and the same press or the webhook finds out', async () => {
  for (const how of ['press', 'webhook']) {
    for (const lost of ['before', 'after']) {
      const t = setup();
      t.s.next = [null, lost];
      const key = { booking_key: 'press-one-press-one' };
      const r = await place(t, key);
      assert.deepEqual([r.s, r.b.payment.state], [201, 'confirming']);
      const id = r.b.order_id;
      assert.deepEqual([row(t, id).status, row(t, id).booking_payment_status], ['scheduled', 'processing']);
      assert.equal((await see(t, id)).charges.booking.payment.state, 'confirming');

      if (how === 'webhook' && lost === 'after') await tell(t, 'payment_intent.succeeded', [...t.s.intents.values()][0]);
      else assert.equal((await place(t, key)).b.payment.state, 'paid');
      assert.equal(only(t).booking_payment_status, 'paid');
      assert.equal(charges(t).length, 1);
      assert.equal(t.s.held(id), row(t, id).booking_total_cents);
    }
  }
});

test('booking charge throws: never treated as a failure', async () => {
  const t = setup();
  const batch = t.DB.batch;
  // The card is charged, and then the database cannot be written to.
  t.s.next = [null, () => { t.DB.batch = async () => { throw new Error('D1 is down'); }; }];
  const key = { booking_key: 'press-one-press-one' };
  const r = await place(t, key);
  t.DB.batch = batch;
  assert.deepEqual([r.s, r.b.payment.state], [201, 'confirming']);
  assert.equal(only(t).status, 'scheduled');
  assert.equal(charges(t).length, 1);

  later(t);
  assert.equal((await place(t, key)).b.payment.state, 'paid');
  assert.equal(only(t).booking_payment_status, 'paid');
  assert.equal(charges(t).length, 1);
});

test('double submit: one order and one charge, at once or later, even for the last slot', async () => {
  for (const slots of [6, 1]) {
    const t = setup();
    t.q("UPDATE settings SET value = ? WHERE key = 'slots_per_window'", String(slots));
    const key = { booking_key: 'press-one-press-one' };
    const both = await Promise.all([place(t, key), place(t, key)]);
    for (const r of both) assert.ok(r.s < 300, JSON.stringify(r.b));
    assert.equal(both[0].b.order_id, both[1].b.order_id);
    assert.ok((await place(t, key)).s < 300);
    assert.equal(only(t).booking_payment_status, 'paid');
    assert.equal(charges(t).length, 1);
  }
  // Declined, twice at once: still nothing booked and nothing held.
  const t = setup();
  t.s.behaviour.pm_1 = 'decline';
  const key = { booking_key: 'press-one-press-one' };
  await Promise.all([place(t, key), place(t, key)]);
  assert.equal((await place(t, key)).s, 402);
  assert.equal(only(t).status, 'cancelled');
  assert.equal(t.s.held(only(t).id), 0);
});

test("a key never finds somebody else's order", async () => {
  const t = setup();
  const key = 'press-one-press-one';
  const { b } = await place(t, { booking_key: key });
  t.q("INSERT INTO waiver_acceptances (user_id, document, version, typed_name) SELECT 'b', 'liability_waiver', value, 'T' FROM settings WHERE key = 'waiver_current_version'");
  const r = await hit(book, t.env, { as: 'b', body: wanted({ booking_key: key }) });
  assert.equal(r.s, 400);
  assert.ok(!JSON.stringify(r.b).includes(b.order_id));
});

/* -------------------------------------------------------------- cancel --- */

test('cancel: early gives it all back, late keeps the fee, and the words follow the status', async () => {
  for (const late of [false, true]) {
    const t = setup();
    const { b } = await place(t, { tip_cents: 1000 });
    if (late) makeLate(t, b.order_id);
    const r = await hit(cancel, t.env, { id: b.order_id, body: { expect_fee_cents: late ? 2500 : 0 } });
    assert.equal(r.s, 200);
    const o = row(t, b.order_id);
    assert.equal(o.refund_status, 'issued');
    assert.equal(o.cancellation_refund_cents, FEE + 1000 - (late ? 2500 : 0));
    assert.equal(t.s.held(o.id), late ? 2500 : 0);
    assert.equal(r.b.order.cancelled.outcome.label, 'Refunded');
    // Its money is gone, so it cannot be brought back unpaid.
    const back = await op(t, status, o.id, { status: 'scheduled' });
    assert.equal(back.s, 409);
    assert.match(back.b.error, /new booking/);
  }
});

test('cancel: a refund that is lost or refused is never called sent', async () => {
  for (const [break_, stored, label] of [
    // The list of refunds is read first, then the refund is asked for.
    [(s) => { s.next = [null, 'after']; }, 'due', 'Refund due'],
    [(s) => { s.refundFails = 400; }, 'failed', 'Refund delayed'],
  ]) {
    const t = setup();
    const { b } = await place(t);
    break_(t.s);
    const r = await hit(cancel, t.env, { id: b.order_id, body: { expect_fee_cents: 0 } });
    assert.deepEqual([r.s, r.b.status], [200, 'cancelled']);
    assert.equal(r.b.order.cancelled.outcome.label, label);
    assert.equal(row(t, b.order_id).refund_status, stored);
    if (stored === 'due') {
      await P.reconcilePending(t.env);
      assert.equal((await see(t, b.order_id)).cancelled.outcome.label, 'Refunded');
      assert.equal(t.s.held(b.order_id), 0);
    }
  }
});

test('cancel late on a covered visit: the fee is a charge of its own', async () => {
  for (const how of [undefined, 'decline']) {
    const t = setup({ member: true });
    const { b } = await place(t);
    makeLate(t, b.order_id);
    assert.equal((await see(t, b.order_id)).cancellation.owed_on_card, true);
    t.s.behaviour.pm_1 = how;
    const r = await hit(cancel, t.env, { id: b.order_id, body: { expect_fee_cents: 2500 } });
    assert.equal(r.s, 200);
    assert.equal(t.s.held(b.order_id), how ? 0 : 2500);
    assert.equal(r.b.order.cancelled.outcome.label, how ? 'Balance due' : 'Late fee paid');
  }
});

test('cancel late on a booking that was never paid: no fee shown, none taken', async () => {
  const t = setup();
  t.s.behaviour.pm_1 = 'approve';
  const { b } = await place(t, { tip_cents: 1000 });
  makeLate(t, b.order_id);
  const terms = (await see(t, b.order_id)).cancellation;
  assert.deepEqual([terms.fee_cents, terms.owed_cents, terms.outcome.label], [0, 0, 'Booking payment']);
  assert.match(terms.note, /still checking.*Any amount taken will be returned/);
  const r = await hit(cancel, t.env, { id: b.order_id, body: { expect_fee_cents: 0 } });
  assert.equal(r.s, 200);
  assert.equal(r.b.order.cancelled.outcome.label, 'Nothing was charged');
  assert.ok(!JSON.stringify(r.b.order.cancelled).includes('$25'));
  assert.equal(t.s.held(b.order_id), 0);
  assert.equal([...t.s.intents.values()][0].status, 'canceled');
});

test('cancel late while the charge is unanswered, and it never went through: the fee is withdrawn', async () => {
  const t = setup();
  t.s.next = [null, 'before'];
  const { b } = await place(t);
  makeLate(t, b.order_id);
  assert.equal((await see(t, b.order_id)).cancellation.fee_cents, 2500);
  const r = await hit(cancel, t.env, { id: b.order_id, body: { expect_fee_cents: 2500 } });
  assert.equal(r.b.order.cancelled.outcome.label, 'Nothing was charged');
  assert.equal(r.b.order.cancelled.fee_cents, 0);
  const { b: past } = await hit(listOrders, t.env, { url: 'http://x/?scope=past' });
  assert.equal(past.orders[0].charges.cancellation_fee, null);
  assert.equal(t.s.held(b.order_id), 0);
});

test('cancel: paid between reading the terms and cancelling, so the terms are shown again', async () => {
  const t = setup();
  t.s.behaviour.pm_1 = 'approve';
  const { b } = await place(t);
  makeLate(t, b.order_id);
  const prepare = t.DB.prepare;
  t.DB.prepare = (sql) => {
    if (/SET status = 'cancelled'/.test(sql)) {
      t.DB.prepare = prepare;
      t.q("UPDATE payments SET status = 'succeeded'");
      t.q("UPDATE orders SET booking_payment_status = 'paid'");
    }
    return prepare(sql);
  };
  const r = await hit(cancel, t.env, { id: b.order_id, body: { expect_fee_cents: 0 } });
  assert.deepEqual([r.s, r.b.terms_changed, r.b.cancellation.fee_cents], [409, true, 2500]);
  assert.equal(row(t, b.order_id).status, 'scheduled');
});

test('cancel racing the booking charge: nothing is kept', async () => {
  for (const at of [0, 1]) {      // while the payment is made, and while it is charged
    const t = setup();
    let cancelled;
    const during = async () => {
      cancelled = await hit(cancel, t.env, { id: only(t).id, body: { expect_fee_cents: 0 } });
    };
    t.s.next = at ? [null, during] : [during];
    const r = await place(t);
    assert.equal(cancelled.s, 200);
    assert.equal(r.b.payment.state, 'cancelled');
    const o = only(t);
    assert.equal(o.status, 'cancelled');
    assert.equal(t.s.held(o.id), 0);
    assert.equal((await see(t, o.id)).cancelled.outcome.label, at ? 'Refunded' : 'Nothing was charged');
  }
});

/* ---------------------------------------------------------------- fuel --- */

test('fuel: charged on settling, then corrected up, down and to cash', async () => {
  const t = setup();
  const id = await ready(t);
  const booking = row(t, id).booking_total_cents;
  const fuel = () => t.s.held(id) - booking;

  const first = await settle(t, id, 10);
  assert.deepEqual([first.s, first.b.fuel_charge.ok, first.b.fuel_payment.state], [200, true, 'paid']);
  assert.equal(fuel(), 5000);
  await settle(t, id, 12);
  assert.equal(fuel(), 6000);
  await settle(t, id, 8);
  assert.equal(fuel(), 4000);
  assert.equal((await opsView(t, id)).fuel_payment.state, 'paid');

  // Pressing settle again with the same gallons moves nothing.
  const n = charges(t).length;
  await settle(t, id, 8);
  assert.equal(charges(t).length, n);

  const cash = await settle(t, id, 8, 'cash');
  assert.equal(cash.b.settlement, 'mixed');
  assert.equal(fuel(), 0);
  assert.notEqual((await opsView(t, id)).fuel_payment.state, 'paid');
});

test('fuel paid in cash from the start: Stripe is not asked anything', async () => {
  const t = setup();
  const id = await ready(t);
  const n = t.s.calls.length;
  const r = await settle(t, id, 10, 'cash');
  assert.deepEqual([r.s, r.b.fuel_payment.state], [200, 'cash']);
  assert.equal(t.s.calls.length, n);
});

test('fuel declined: the delivery stands, ops sees it, and a new card and retry pay it once', async () => {
  const t = setup();
  const id = await ready(t);
  t.s.behaviour.pm_1 = 'decline';
  const r = await settle(t, id, 10);
  assert.deepEqual([r.s, r.b.ok, r.b.fuel_charge.error, r.b.fuel_payment.state], [200, true, 'card_declined', 'failed']);
  assert.equal(row(t, id).status, 'delivered');
  assert.equal((await opsView(t, id)).fuel_payment.owed, '$50.00');

  assert.equal((await hit(retryFuel, t.env, { as: 'a', id, body: {} })).s, 403);
  assert.equal((await hit(retryFuel, t.env, { as: null, id, body: {} })).s, 401);
  assert.equal((await op(t, retryFuel, 'nope')).s, 404);
  assert.equal((await op(t, retryFuel, id)).s, 409);

  t.s.card('pm_2');
  t.q("UPDATE users SET stripe_payment_method_id = 'pm_2' WHERE id = 'a'");
  const both = await Promise.all([op(t, retryFuel, id), op(t, retryFuel, id)]);
  assert.ok(both.some((x) => x.b.ok));
  assert.equal((await op(t, retryFuel, id)).b.fuel_payment.state, 'paid');
  assert.equal(t.s.held(id), row(t, id).booking_total_cents + 5000);
  assert.equal(charges(t).filter((p) => p.metadata.kind === 'fuel').length, 1);
});

test('fuel needing approval reads as unpaid, with a way out', async () => {
  const t = setup();
  const id = await ready(t);
  t.s.behaviour.pm_1 = 'approve';
  const r = await settle(t, id, 10);
  assert.equal(r.b.fuel_payment.state, 'failed');
  assert.match(r.b.fuel_payment.detail, /replace the card/);
});

test('fuel answer lost: nothing can change under it, and a retry or the webhook settles it', async () => {
  for (const how of ['retry', 'webhook']) {
    const t = setup();
    const id = await ready(t);
    t.s.next = [null, 'after'];
    const r = await settle(t, id, 10);
    assert.deepEqual([r.s, r.b.fuel_payment.state], [200, 'confirming']);
    // Not even by a request that got past the check before the write.
    for (const x of [await settle(t, id, 20), await op(t, status, id, { status: 'en_route', confirm: true })]) {
      assert.equal(x.s, 409);
      assert.match(x.b.error, /still being confirmed/);
    }
    assert.equal(row(t, id).fuel_total_cents, 5000);

    if (how === 'retry') assert.equal((await op(t, retryFuel, id)).b.ok, true);
    else await tell(t, 'payment_intent.succeeded', [...t.s.intents.values()].at(-1));
    assert.equal((await opsView(t, id)).fuel_payment.state, 'paid');
    assert.equal(t.s.held(id), row(t, id).booking_total_cents + 5000);
  }
});

test('the guard is in the write, not only in the check before it', async () => {
  for (const [fn, body, sql] of [
    [delivery, null, /SET fuel_total_cents/], [status, { status: 'en_route', confirm: true }, /SET status/],
  ]) {
    const t = setup();
    const id = await ready(t);
    await settle(t, id, 10);
    const ov = t.DB.raw.prepare('SELECT id FROM order_vehicles').get().id;
    const prepare = t.DB.prepare;
    t.DB.prepare = (q) => {
      if (sql.test(q)) {
        t.DB.prepare = prepare;
        t.q("UPDATE payments SET status = 'unknown' WHERE kind = 'fuel'");
      }
      return prepare(q);
    };
    const r = await op(t, fn, id, body ?? { gallons: { [ov]: 20 }, settlement: 'card' });
    assert.equal(r.s, 409);
    assert.equal(row(t, id).fuel_total_cents, 5000);
    assert.equal(t.DB.raw.prepare('SELECT gallons FROM order_vehicles').get().gallons, 10);
  }
});

test('a paid delivery reopened: no money moves until it is settled again or closed', async () => {
  for (const end of ['settled', 'no_access']) {
    const t = setup();
    const id = await ready(t);
    await settle(t, id, 10);
    const n = t.s.calls.length;
    assert.equal((await op(t, status, id, { status: 'en_route', confirm: true })).s, 200);
    assert.equal(t.s.calls.length, n);
    assert.equal((await opsView(t, id)).fuel_payment.state, 'reopened');
    if (end === 'settled') await settle(t, id, 9);
    else assert.equal((await op(t, status, id, { status: 'no_access' })).s, 200);
    assert.equal(t.s.held(id), row(t, id).booking_total_cents + (end === 'settled' ? 4500 : 0));
  }
});

test('corrected up and declined: a column that says paid is not believed', async () => {
  const t = setup();
  const id = await ready(t);
  await settle(t, id, 10);
  t.s.behaviour.pm_1 = 'decline';
  await settle(t, id, 12);
  // As it stands after a correction that nothing has charged for yet.
  t.q("UPDATE orders SET fuel_payment_status = 'paid', fuel_payment_error = NULL WHERE id = ?", id);
  const f = (await opsView(t, id)).fuel_payment;
  assert.notEqual(f.state, 'paid');
  assert.deepEqual([f.held, f.owed, f.retry], ['$50.00', '$10.00', 'Retry fuel charge']);
});

/* ----------------------------------------------------------- attention --- */

test('attention list: owner only, with whose it is and what to do', async () => {
  const t = setup();
  const id = await ready(t);
  t.s.behaviour.pm_1 = 'decline';
  await settle(t, id, 10);
  assert.equal((await hit(attention, t.env, { as: 'a' })).s, 403);
  assert.deepEqual((await hit(attention, t.env, { as: 'owner' })).b, { enabled: true, items: [] });
  t.q("UPDATE payments SET created_at = datetime('now', '-2 hours'), updated_at = datetime('now', '-2 hours')");
  const { items } = (await hit(attention, t.env, { as: 'owner' })).b;
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].reason, items[0].amount, items[0].customer, items[0].order_id],
    ['fuel_unpaid', '$50.00', 'Test Person', id]);
  assert.ok(items[0].title && items[0].action);
});

test('an unpaid booking is said on the ops order screen', async () => {
  const t = setup();
  t.s.behaviour.pm_1 = 'approve';
  const { b } = await place(t);
  assert.deepEqual((await opsView(t, b.order_id)).payment_alerts.map((a) => a.reason), ['booking_unpaid']);
});

/* ------------------------------------------------- found by the review --- */

const page = (path) => readFileSync(`${R}/public/${path}`, 'utf8');
/** Top-level functions out of a page's script, with `given` in scope. */
const lift = (path, names, given = {}) => {
  const src = names.map((n) => {
    const found = page(path).match(new RegExp(`^(?:async )?function ${n}\\([\\s\\S]*?^}$`, 'm'));
    assert.ok(found, `${n} in ${path}`);
    return found[0];
  }).join('\n');
  return new Function(...Object.keys(given), `let attempt = null;\n${src}\nreturn { ${names.join(', ')} };`)(...Object.values(given));
};

test('the page books without crypto.randomUUID, and sends a key only with payments on', async () => {
  const picked = {
    location_id: 'l', vehicle_ids: ['v'], delivery_date: 'd', window_start: 'w', tip_cents: null, notes: '',
    quote: { price: { booking_total_cents: 2499 } },
  };
  const send = async (enabled, crypto) => {
    const sent = [];
    const { postBooking } = lift('app/book.html', ['newKey', 'keyFor', 'postBooking'], {
      state: picked, pay: { enabled }, crypto, globalThis: { crypto }, askPay: async () => {},
      fetch: async (_url, init) => { sent.push(init.body); },
    });
    await postBooking(); await postBooking();
    return sent;
  };
  const plain = '{"location_id":"l","vehicle_ids":["v"],"delivery_date":"d","window_start":"w","tip_cents":0,"notes":"","expect_total_cents":2499}';
  const old = { getRandomValues: (b) => globalThis.crypto.getRandomValues(b) };
  assert.deepEqual(await send(false, old), [plain, plain]);
  assert.deepEqual(await send(false, undefined), [plain, plain]);
  for (const crypto of [old, undefined]) {
    const [a, b] = (await send(true, crypto)).map((x) => JSON.parse(x));
    assert.match(a.booking_key, /^[A-Za-z0-9-]{16,64}$/);
    assert.equal(a.booking_key, b.booking_key);
    assert.notEqual(JSON.parse((await send(true, crypto))[0]).booking_key, a.booking_key);
  }
});

test('approved at Stripe and not yet known here: nobody says nothing was charged', async () => {
  const t = setup();
  t.s.behaviour.pm_1 = 'approve';
  const { b } = await place(t);
  const id = b.order_id;
  const pi = [...t.s.intents.values()][0];
  Object.assign(pi, { status: 'succeeded', amount_received: pi.amount });
  // Where the page lands when its own follow-up was lost.
  const live = await see(t, id);
  assert.match(live.charges.booking.payment.text, /still checking/);
  assert.doesNotMatch(JSON.stringify(live), /nothing (was|has been) charged|isn't paid/i);

  t.s.next = ['before'];
  const r = await hit(cancel, t.env, { id, body: { expect_fee_cents: 0 } });
  assert.equal(t.s.held(id), FEE);
  assert.doesNotMatch(JSON.stringify(r.b), /nothing was charged/i);
  assert.match(r.b.order.cancelled.note, /still checking.*Any amount taken will be returned/);
  await P.reconcilePending(t.env);
  assert.equal(t.s.held(id), 0);
  assert.equal((await see(t, id)).cancelled.outcome.label, 'Refunded');
  assert.doesNotMatch(page('app/order.html') + page('app/book.html'), /nothing (was|has been) charged/i);
});

test('cancelled with the charge failed or waiting: no refund due, and no claim that nothing was taken', async () => {
  for (const how of ['ops cancels', 'decline, no answer']) {
    const t = setup();
    if (how === 'ops cancels') {
      t.s.behaviour.pm_1 = 'approve';
      await op(t, status, (await place(t)).b.order_id, { status: 'cancelled' });
    } else {
      t.s.behaviour.pm_1 = 'decline';
      t.s.next = [null, null, 'before'];
      assert.match((await place(t)).b.error, /still checking.*will be returned/);
    }
    const { cancelled } = await see(t, only(t).id);
    assert.equal(cancelled.outcome.amount, 'Being checked');
    assert.doesNotMatch(JSON.stringify([cancelled.outcome, cancelled.note]), /refund due|nothing was charged/i);
  }
});

test('fuel paid, reopened, walked back, cancelled by the customer: the fuel goes back too', async () => {
  for (const [lost, label] of [[false, 'Fuel refunded'], [true, 'Fuel refund due']]) {
    const t = setup();
    const id = await ready(t);
    await settle(t, id, 10);
    for (const to of ['en_route', 'confirmed']) assert.equal((await op(t, status, id, { status: to, confirm: true })).s, 200);
    t.q('UPDATE orders SET delivery_date = ? WHERE id = ?', TOMORROW, id);
    if (lost) t.s.refundFails = 400;       // the fuel refund is the first one asked for
    const { b } = await hit(cancel, t.env, { id, body: { expect_fee_cents: 0 } });
    assert.equal(b.status, 'cancelled');
    assert.equal(t.s.held(id), lost ? 5000 : 0);
    assert.equal(b.order.cancelled.outcome.label, 'Refunded');
    assert.deepEqual(b.order.cancelled.fuel.at(-1), { label, amount: '$50.00' });
    assert.doesNotMatch(JSON.stringify(b.order), /No fuel was delivered/);
  }
});

test('settled with keys off, reopened, keys on: it settles and is charged once', async () => {
  for (const keyDay of [false, true]) {
    const t = setup({ keys: {} });
    const { order_id: id } = (await place(t)).b;
    for (const to of ['confirmed', 'en_route']) await op(t, status, id, { status: to });
    await settle(t, id, 10);
    if (keyDay) t.q("UPDATE orders SET booking_payment_status = 'settled_outside', fuel_payment_status = 'settled_outside'");
    assert.equal((await op(t, status, id, { status: 'en_route', confirm: true })).s, 200);
    Object.assign(t.env, KEYS);
    const r = await settle(t, id, 10);
    assert.deepEqual([r.s, r.b.fuel_payment.state], [200, 'paid']);
    assert.equal(t.s.held(id), 5000);
    assert.equal(charges(t).length, 1);
  }
  // One that was never reopened is still left alone.
  const t = setup({ keys: {} });
  const { order_id: id } = (await place(t)).b;
  t.q("UPDATE orders SET status = 'delivered', fuel_total_cents = 5000, settlement_method = 'card', fuel_payment_status = 'settled_outside'");
  Object.assign(t.env, KEYS);
  assert.equal((await settle(t, id, 12)).s, 409);
  assert.equal((await op(t, status, id, { status: 'en_route', confirm: true })).s, 409);
  assert.equal((await op(t, retryFuel, id)).b.fuel_payment.state, 'outside');
  assert.equal(t.s.calls.length, 0);
});

test('a booking from before key day: no refund offered, no fee, and it says to call', async () => {
  for (const late of [false, true]) {
    const t = setup({ keys: {} });
    const { order_id: id } = (await place(t, { tip_cents: 1000 })).b;
    t.q("UPDATE orders SET booking_payment_status = 'not_required'");
    assert.ok(!('note' in (await see(t, id)).cancellation), 'as before until the keys are in');
    Object.assign(t.env, KEYS);
    if (late) makeLate(t, id);
    const says = (v) => {
      assert.match(v.note, /wasn't charged through the app. Call or text us about any refund/);
      assert.deepEqual([v.fee_cents, v.refund_cents, v.owed_cents], [0, 0, 0]);
      assert.deepEqual(v.lines.map((l) => l.label), ['Booking total']);
    };
    says((await see(t, id)).cancellation);
    const r = await hit(cancel, t.env, { id, body: { expect_fee_cents: 0 } });
    assert.equal(r.s, 200);
    says(r.b.order.cancelled);
    assert.equal(t.s.calls.length, 0);
  }
});

test('ops is told how the booking payment really stands', async () => {
  const t = setup();
  t.s.next = [null, 'before'];
  const { b } = await place(t);
  const state = async () => (await opsView(t, b.order_id)).booking_payment;
  assert.equal((await state()).state, 'checking');
  for (const [column, want] of [
    ['paid', 'paid'], ['requires_action', 'checking'], ['failed', 'failed'], ['not_charged', 'not_charged'],
    ['not_required', 'outside'], ['settled_outside', 'outside'], ['refunded', 'refunded'],
  ]) {
    t.q('UPDATE orders SET booking_payment_status = ?', column);
    const s = await state();
    assert.equal(s.state, want);
    assert.equal(/already taken/.test(s.phrase), want === 'paid');
  }
  assert.ok(!('booking_payment' in await opsView({ ...t, env: { DB: t.DB } }, b.order_id)));
});

test('ops order address: the JSON the app saves, and the plain text of older orders', async () => {
  const { addressText } = lift('ops/order.html', ['addressText']);
  const t = setup();
  const { b } = await place(t);
  assert.equal(addressText(row(t, b.order_id).address_snapshot), 'Home · 1 Main St · Town, CA 91360');
  for (const raw of ['1420 Lynn Rd, Newbury Park', '{broken', '123', '{}', null]) assert.equal(addressText(raw), raw);
});

test('every way of signing out clears a saved booking', () => {
  for (const p of ['app/home.html', 'app/account.html', 'ops/index.html', 'ops/pricing.html', 'ops/availability.html']) {
    const html = page(p);
    const at = html.indexOf("sessionStorage.removeItem('fitzy.booking-draft')");
    assert.ok(at > 0 && at < html.indexOf('/api/auth/logout'), p);
  }
});
