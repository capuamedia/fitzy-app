/**
 * node --test tests/payments-fuzz.test.mjs
 *
 * Random sequences of everything that can happen to an order's money, with
 * lost, late, repeated and out-of-order news of it, against the fake Stripe.
 * After every step the books have to agree with Stripe. At the end the job
 * runs, and what is held has to be exactly what is owed, or be on the list
 * for a person.
 *
 * A failure prints its seed and its steps. To run that one again:
 *
 *   FUZZ_SEED=1234 node --test tests/payments-fuzz.test.mjs
 *   FUZZ_FROM=100000 FUZZ_RUNS=50000 node --test tests/payments-fuzz.test.mjs     a longer hunt, on new seeds
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { makeDb } from './d1.mjs';
import { fakeStripe } from './fake-stripe.mjs';
import * as P from '../functions/_shared/payments.js';
import { onRequestPost as webhook } from '../functions/api/stripe/webhook.js';

console.warn = () => {};
console.error = () => {};

const RUNS = Number(process.env.FUZZ_RUNS) || 3000;
const FROM = Number(process.env.FUZZ_FROM) || 1;
const ONLY = Number(process.env.FUZZ_SEED) || null;

const RANDOM = 'a1B2c3D4e5F6g7H8i9J0k1L2';
const SECRET = `whsec_${RANDOM}`;
const KEYS = {
  STRIPE_SECRET_KEY: `sk_${'test'}_${RANDOM}`, STRIPE_PUBLISHABLE_KEY: `pk_${'test'}_${RANDOM}`,
  STRIPE_WEBHOOK_SECRET: SECRET,
};

/** One database for all runs: migrating a new one each time is most of the cost. */
const DB = makeDb();
const x = (sql) => DB.raw.exec(sql);
const get = (sql, ...a) => DB.raw.prepare(sql).get(...a);
const all = (sql, ...a) => DB.raw.prepare(sql).all(...a);
x(`INSERT INTO users (id, first_name, last_name, phone, stripe_customer_id, stripe_payment_method_id)
     VALUES ('u1','Ana','Diaz','+18055550001','cus_1','pm_1');
   INSERT INTO locations (id,user_id,label,address_line1,city,zip,zone_id) VALUES ('l1','u1','Home','1 A St','Thousand Oaks','91360',2);`);
function reset() {
  x(`DELETE FROM payments; DELETE FROM payment_reviews; DELETE FROM stripe_events; DELETE FROM memberships; DELETE FROM orders;
     UPDATE users SET stripe_payment_method_id='pm_1';
     INSERT INTO orders (id,user_id,location_id,zone_id,delivery_date,window_start,window_end,address_snapshot,tip_cents,booking_total_cents)
       VALUES ('o1','u1','l1',2,'2026-12-30','09:00','13:00','{}',500,2999);
     INSERT INTO memberships (id,user_id,plan_id,zone_id,price_cents,visits_included,status,cycle_start,cycle_end)
       VALUES ('m1','u1',1,2,5999,4,'paused','2026-01-31','2026-02-27');`);
}

function random(seed) {
  let a = seed >>> 0;                                  // mulberry32
  const next = () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list) => list[Math.floor(next() * list.length)];
  return { next, pick, chance: (p) => next() < p };
}

const FUEL = "('fuel','fuel_adjustment')";
const order = () => get("SELECT * FROM orders WHERE id='o1'");
const member = () => get("SELECT * FROM memberships WHERE id='m1'");
const LISTED = { olderThanSeconds: 0 };

async function run(seed, log) {
  const { pick, chance, next } = random(seed);
  reset();
  const env = { DB, ...KEYS };
  const f = fakeStripe(); f.defaults.set('cus_1', 'pm_1');
  const originalRandom = Math.random; Math.random = next;

  /* --- Stripe's side of the conversation --- */
  const queue = []; const told = new Set(); let n = 0;
  const news = (key, type, object) => {
    if (told.has(key)) return;
    told.add(key);
    queue.push({ id: `evt_${seed}_${n += 1}`, type, livemode: false, data: { object: structuredClone(object) } });
  };
  const collectNews = () => {
    for (const p of f.intents.values()) {
      const type = { succeeded: 'succeeded', requires_action: 'requires_action', requires_payment_method: 'payment_failed' }[p.status];
      if (type) news(`${p.id} ${p.status}`, `payment_intent.${type}`, p);
    }
    for (const r of f.refunds) {
      news(r.id, 'charge.refunded', { id: 'ch', payment_intent: r.payment_intent });
      if (r.status === 'failed') news(`${r.id} failed`, 'refund.failed', r);
    }
    for (const s of f.subs.values()) {
      news(s.id, 'invoice.paid', {
        id: `in_${s.id}`, customer: 'cus_1', amount_paid: 5999, amount_due: 5999,
        parent: { type: 'subscription_details', subscription_details: { subscription: s.id, metadata: s.metadata } },
        lines: { data: [{ period: { start: 1769889600, end: 1772308800 } }] },
      });
      if (s.status === 'canceled') news(`${s.id} ended`, 'customer.subscription.deleted', s);
    }
  };
  const send = async (event) => {
    const body = JSON.stringify(event); const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex')}`;
    const res = await webhook({ env, request: new Request('https://x/', { method: 'POST', body, headers: { 'stripe-signature': sig } }) });
    assert.ok([200, 500].includes(res.status));
    return res.status === 200;
  };
  /** One event, any of them, and sometimes it will come again. */
  const oneEvent = async () => {
    collectNews();
    if (!queue.length) return;
    const e = pick(queue);
    log.push(`  event ${e.type} ${e.data.object.id}`);
    if (await send(e) && chance(0.8)) queue.splice(queue.indexOf(e), 1);
  };

  /* --- what is owed --- */
  let refundDue = null;                                // what the cancel promised
  const bookingPaid = () => f.gross('booking') > 0;
  const byHand = (kinds) => f.refunds.filter((r) => r.hand && r.status === 'succeeded'
    && kinds.includes(f.intents.get(r.payment_intent).metadata.kind)).reduce((sum, r) => sum + r.amount, 0);
  f.gross = (...kinds) => [...f.intents.values()].filter((p) => kinds.includes(p.metadata.kind)).reduce((sum, p) => sum + p.amount_received, 0);
  f.net = (...kinds) => [...f.intents.values()].filter((p) => kinds.includes(p.metadata.kind))
    .reduce((sum, p) => sum + p.amount_received - f.refunded(p.id), 0);
  const fuelTotal = () => {
    const o = order();
    if (o.status === 'delivered' && o.fuel_total_cents != null) return o.settlement_method === 'card' ? o.fuel_total_cents : 0;
    return ['cancelled', 'no_access'].includes(o.status) ? 0 : null;
  };

  /* --- true at the instant the app moves money --- */
  const wrong = [];
  f.watch = (what, pi) => {
    const { kind } = pi.metadata; const o = order();
    if (kind === 'booking') {
      if (what === 'charge' && (o.status === 'cancelled' || f.net('booking') > 2999)) wrong.push('charged a booking that did not need it');
      const back = 2999 - f.net('booking');
      if (what === 'refund' && back > (o.cancellation_refund_cents ?? 2999)) wrong.push(`returned ${back} of a booking`);
    } else if (kind !== 'cancellation_fee') {
      const net = f.net('fuel', 'fuel_adjustment');
      if (what === 'charge' && net > fuelTotal()) wrong.push(`charged fuel up to ${net}, ${fuelTotal()} owed`);
      if (what === 'refund' && net < fuelTotal()) wrong.push(`refunded fuel down to ${net}, ${fuelTotal()} owed`);
    }
  };

  /* --- true after every step --- */
  const check = async (settled) => {
    const o = order();
    assert.deepEqual(wrong, []);
    for (const c of all(`SELECT stripe_id, COUNT(*) n FROM payments WHERE status='succeeded'
                          AND kind IN ('booking','fuel','fuel_adjustment','cancellation_fee') GROUP BY stripe_id`)) {
      assert.equal(c.n, 1, 'one payment, one collected row');
    }
    for (const h of all('SELECT * FROM payment_holdings')) {
      const pi = f.intents.get(h.stripe_id);
      assert.equal(pi.amount_received, h.captured, 'a row says collected and Stripe did');
      assert.ok(f.refunded(pi.id) <= pi.amount_received, 'refunded no more than was captured');
      assert.ok(h.refunded <= h.captured, 'and the ledger says so too');
    }
    // An order never says paid while less than that is held.
    const booking = f.net('booking'); const fuel = f.net('fuel', 'fuel_adjustment');
    const unheard = f.refunds.some((r) => r.hand && !get('SELECT 1 FROM payments WHERE stripe_id = ?', r.id))
      || f.refunds.some((r) => r.status === 'failed');
    if (!unheard && o.status !== 'cancelled' && o.booking_payment_status === 'paid') assert.ok(booking >= o.booking_total_cents, 'booking paid but not held');
    if (!unheard && o.fuel_payment_status === 'paid' && fuelTotal() !== null && touched === false) {
      assert.ok(fuel >= fuelTotal() - 49 - byHand(['fuel', 'fuel_adjustment']), 'fuel paid but not held');
    }
    // Nothing collected twice, whatever is still unanswered.
    assert.ok(f.gross('booking') <= 2999, 'booking charged twice');
    assert.ok(f.gross('cancellation_fee') <= 2500, 'late fee charged twice');
    assert.ok([...f.subs.values()].filter((s) => s.status === 'active').length <= 1, 'two subscriptions');

    // Anything without an answer, or with the wrong amount held, is listed.
    const list = await P.paymentsNeedingAttention(DB, LISTED);
    const listed = (test_) => list.some(test_);
    for (const p of all("SELECT * FROM payments WHERE status IN ('pending','unknown')")) {
      assert.ok(listed((r) => r.reason === 'no_answer' && (r.order_id === p.order_id && r.membership_id === p.membership_id)), 'an unanswered row is listed');
    }
    if (!settled) return list;

    const own = (reason) => list.filter((r) => r.reason === reason).length > 0;
    const captured = get("SELECT COALESCE(SUM(captured),0) c, COALESCE(SUM(refunded),0) r FROM payment_holdings");
    assert.equal(captured.c, f.gross('booking', 'fuel', 'fuel_adjustment', 'cancellation_fee'), 'the ledger has collected what Stripe has');
    assert.equal(captured.r, [...f.intents.keys()].reduce((sum, id) => sum + f.refunded(id), 0), 'and returned what Stripe has');

    // Booking.
    const wantBooking = o.status === 'cancelled'
      ? (bookingPaid() ? 2999 - (refundDue ?? 2999) : 0) : null;
    if (wantBooking !== null) {
      if (booking > wantBooking) assert.ok(own('refund_due') || own('refund_failed'), `holds ${booking} of a booking, ${wantBooking} owed`);
      else assert.ok(booking >= wantBooking - byHand(['booking']), 'booking refunded too far');
      if (booking <= wantBooking && bookingPaid()) assert.ok(['issued', 'not_applicable'].includes(o.refund_status), `refund_status ${o.refund_status}`);
      if (!bookingPaid()) assert.equal(o.refund_status, 'not_applicable', 'nothing was charged');
    } else if (booking < 2999 - byHand(['booking'])) assert.ok(own('booking_unpaid'), 'an unpaid booking is listed');

    // Fuel.
    const target = fuelTotal();
    if (target !== null) {
      const least = Math.max(0, target - byHand(['fuel', 'fuel_adjustment']));
      if (fuel > target) assert.ok(own('fuel_overpaid'), `holds ${fuel} for fuel, ${target} owed`);
      if (fuel < least - 49) assert.ok(own('fuel_unpaid'), `holds ${fuel} for fuel, ${target} owed, and nobody told`);
    }
    // Membership.
    for (const s of f.subs.values()) {
      if (s.status !== 'active') continue;
      if (member().stripe_subscription_id !== s.id || member().status === 'cancelled') {
        assert.ok(own('subscription_not_ended') || own('unexpected_subscription'), 'a stray subscription is listed');
      }
    }
    return list;
  };

  /* --- the steps --- */
  let touched = false;                                 // the total moved and nobody has settled it yet
  const cards = ['pm_1', 'pm_2', 'pm_3'];
  const settleFuel = async () => { await P.settleFuelDifference(env, 'o1'); touched = false; };
  const deliver = (cents, how = 'card') => {
    touched = true;
    x(`UPDATE orders SET status='delivered', fuel_total_cents=${cents}, settlement_method='${how}' WHERE id='o1' AND status!='cancelled'`);
  };
  const steps = {
    book: () => P.chargeBookingForOrder(env, 'o1'),
    'book twice at once': () => Promise.all([P.chargeBookingForOrder(env, 'o1'), P.chargeBookingForOrder(env, 'o1')]),
    deliver: async () => { deliver(pick([1000, 6000, 6000, 9000])); await P.chargeFuelForOrder(env, 'o1'); touched = false; },
    'retry fuel': () => P.chargeFuelForOrder(env, 'o1'),
    'retry fuel twice at once': () => Promise.all([P.chargeFuelForOrder(env, 'o1'), P.chargeFuelForOrder(env, 'o1')]),
    correct: async () => { if (order().status === 'delivered') { deliver(pick([1000, 4000, 5000, 6020, 7000, 10000])); await settleFuel(); } },
    'correct and settle twice at once': async () => {
      if (order().status === 'delivered') { deliver(pick([2000, 5000, 8000])); await Promise.all([settleFuel(), settleFuel()]); }
    },
    'correct, nobody settles': () => { if (order().status === 'delivered') deliver(pick([3000, 7000])); },
    'to cash': async () => { if (order().status === 'delivered') { deliver(order().fuel_total_cents, 'mixed'); await settleFuel(); } },
    settle: settleFuel,
    'could not deliver': async () => {
      if (order().status === 'cancelled') return;
      x("UPDATE orders SET status='no_access', fuel_total_cents=NULL, settlement_method=NULL");
      await settleFuel();
    },
    cancel: async () => {
      if (!['scheduled', 'cancelled'].includes(order().status)) return;
      if (order().status !== 'cancelled') {
        refundDue = pick([null, 0, 499, 2499, 2999]);
        x(`UPDATE orders SET status='cancelled', cancelled_at=datetime('now'), cancellation_refund_cents=${refundDue},
             cancellation_owed_cents=${refundDue === 0 && chance(0.5) ? 2500 : 0}, refund_status=${refundDue ? "'due'" : 'NULL'}`);
      }
      await P.refundBookingForCancellation(env, 'o1');
    },
    'cancel twice at once': async () => { await steps.cancel(); await Promise.all([steps.cancel(), steps.cancel()]); },
    'late fee': () => P.chargeCancellationFee(env, 'o1'),
    abandon: async () => {
      if (order().status !== 'scheduled' || !get("SELECT 1 FROM payments WHERE kind='booking'")) return;
      x(`UPDATE orders SET status='cancelled', cancelled_at=datetime('now') WHERE booking_payment_status != 'paid'`);
      if (order().status === 'cancelled') await P.abandonBooking(env, 'o1');
    },
    'new card': () => x(`UPDATE users SET stripe_payment_method_id='${pick(cards)}'`),
    'customer approves': () => {
      for (const p of f.intents.values()) if (p.status === 'requires_action') Object.assign(p, { status: 'succeeded', amount_received: p.amount });
    },
    'refund by hand': () => {
      const p = pick([...f.intents.values()].filter((i) => i.amount_received > f.refunded(i.id)));
      if (p) f.byHand(p.id, pick([200, 1000, p.amount]) > p.amount_received - f.refunded(p.id) ? p.amount_received - f.refunded(p.id) : 200).hand = true;
    },
    'a refund bounces': () => {
      const r = pick(f.refunds.filter((q) => q.status !== 'failed' && !q.hand));
      if (r) r.status = 'failed';
    },
    join: () => P.startMembership(env, 'm1'),
    'end membership': () => x("UPDATE memberships SET status='cancelled' WHERE id='m1'"),
    event: oneEvent,
    'time passes': () => {
      const ago = pick(['-10 minutes', '-10 minutes', '-2 days']);
      x(`UPDATE payments SET updated_at=datetime(updated_at,'${ago}'), created_at=datetime(created_at,'${ago}')`);
      if (ago === '-2 days') f.keys.clear();
    },
    job: () => P.reconcilePending(env),
  };
  const names = [...Object.keys(steps), 'event', 'event', 'event', 'retry fuel', 'deliver', 'book', 'correct', 'new card', 'time passes'];

  try {
    const count = 4 + Math.floor(next() * 14);
    for (let i = 0; i < count; i += 1) {
      const name = pick(names);
      const trick = () => pick(['before', 'after', 500, '500 done', 401, 409, 429, 'event', 'step']);
      f.next = chance(0.45) ? [...Array(Math.floor(next() * 5)).fill(null), trick(), ...(chance(0.3) ? [trick()] : [])] : [];
      for (const c of cards) f.behaviour[c] = pick([null, null, null, 'decline', 'approve']);
      if (chance(0.05)) f.refundFails = 400;
      f.refundsPend = chance(0.3);
      log.push(`${name}  next=${JSON.stringify(f.next)} cards=${cards.map((c) => f.behaviour[c] ?? 'ok')}${f.refundFails ? ' refund refused' : ''}`);
      // Something else happening while Stripe is still answering.
      f.next = f.next.map((t) => (t === 'event' ? oneEvent
        : t === 'step' ? () => { const other = pick(['cancel', 'retry fuel', 'settle', 'job', 'book', 'end membership']); log.push(`  meanwhile ${other}`); return steps[other](); } : t));
      await steps[name]();
      f.next = [];
      await check(false);
    }

    // Everything calms down. Whatever Stripe has to say is heard, and the job runs.
    f.refundFails = null; for (const c of cards) f.behaviour[c] = null;
    const heard = chance(0.7);
    log.push(`calm, events ${heard ? 'arrive' : 'never arrive'}`);
    for (let i = 0; i < 3; i += 1) {
      steps['time passes']();
      if (i === 1) x("UPDATE payments SET updated_at=datetime(updated_at,'-1 day'), created_at=datetime(created_at,'-1 day')");
      if (heard) { collectNews(); for (const e of queue.splice(0)) if (!await send(e)) queue.push(e); }
      await P.reconcilePending(env);
    }
    if (!heard) {
      // With no webhooks at all, only what the app never asked about can be
      // missing: refunds made or bounced in the dashboard, and a payment
      // Stripe finished after answering. Those need the events.
      if (f.refunds.some((r) => r.hand || r.status === 'failed')) return;
    }
    const left = all("SELECT * FROM payments WHERE status IN ('pending','unknown')");
    assert.deepEqual(left.map((r) => r.kind), [], 'the job leaves nothing unanswered');
    await check(true);

    // Then ops settles, and it all comes right without anyone else.
    if (order().status !== 'cancelled' && fuelTotal() !== null) {
      await steps.settle();
      const fuel = f.net('fuel', 'fuel_adjustment'); const hand = byHand(['fuel', 'fuel_adjustment']);
      assert.ok(fuel <= fuelTotal() && fuel >= fuelTotal() - hand - 49, `after settling holds ${fuel}, ${fuelTotal()} owed, ${hand} by hand`);
      await check(true);
    }
    const before = f.refunds.length + f.intents.size;
    await P.reconcilePending(env);
    assert.equal(f.refunds.length + f.intents.size, before, 'once it is right the job does nothing');
  } finally { Math.random = originalRandom; }
}

test(`fuzz: ${ONLY ? `seed ${ONLY}` : `${RUNS} random sequences`}`, async () => {
  const bad = new Map();
  for (let seed = ONLY ?? FROM; seed <= (ONLY ?? FROM + RUNS - 1); seed += 1) {
    const log = [];
    try { await run(seed, log); } catch (e) {
      const why = String(e.message).split('\n')[0].replace(/\d+/g, 'N');
      const one = bad.get(why);
      if (!one || one.log.length > log.length) bad.set(why, { seed, log, e, n: (one?.n ?? 0) + 1 }); else one.n += 1;
    }
  }
  if (bad.size) {
    assert.fail([...bad.values()].map((b) => `${b.n} runs, e.g. FUZZ_SEED=${b.seed}: ${b.e.message}\n${b.log.join('\n')}\n${
      ONLY ? `${b.e.stack}\n${JSON.stringify(all('SELECT * FROM payments'), null, 1)}\n${JSON.stringify(order())}` : ''}`).join('\n\n'));
  }
});
