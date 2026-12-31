/**
 * node --test tests/membership-fuzz.test.mjs
 *
 * Random lives of one customer's memberships: joining, cancelling, resuming,
 * joining again, months passing, cards failing, somebody busy in the Stripe
 * dashboard; with requests lost, late or refused, Workers dying, and events
 * early, late or twice. Every database call and every Stripe request is a
 * place where something else can get in between.
 *
 * Grown from the third review's generator. The caller does what
 * docs/payments.md tells it to and nothing else.
 *
 *   FUZZ_SEED=1234 node --test tests/membership-fuzz.test.mjs     that one again
 *   FUZZ_FROM=100000 FUZZ_RUNS=50000 node --test ...              a longer hunt
 *
 * The clock does not move. A month passing is everything on record, here and
 * at Stripe, becoming a month older.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { makeDb } from './d1.mjs';
import { fakeStripe } from './fake-stripe.mjs';
import * as P from '../functions/_shared/payments.js';
import { closeEndedMemberships, cycleFor } from '../functions/_shared/membership.js';
import { readSubscription } from '../functions/_shared/stripe.js';
import { serviceDate } from '../functions/_shared/lib.js';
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
const DAY = 86400;
const LISTED = { olderThanSeconds: 0 };

const RAW = makeDb();
const x = (sql) => RAW.raw.exec(sql);
const all = (sql, ...a) => RAW.raw.prepare(sql).all(...a);
const get = (sql, ...a) => RAW.raw.prepare(sql).get(...a);
x(`INSERT INTO users (id, first_name, last_name, phone, stripe_customer_id, stripe_payment_method_id)
     VALUES ('u1','Ana','Diaz','+18055550001','cus_1','pm_1');
   INSERT INTO locations (id,user_id,label,address_line1,city,zip,zone_id) VALUES ('l1','u1','Home','1 A St','Thousand Oaks','91360',2);`);

function random(seed) {
  let a = seed >>> 0;                                  // mulberry32
  const next = () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, pick: (list) => list[Math.floor(next() * list.length)], chance: (p) => next() < p };
}

/** Runs things a step at a time, in any order. A step is one database call or half a request. */
function scheduler({ next, chance }, log) {
  const s = { parked: [], live: 0, serial: true, broke: null };
  s.gate = () => (s.serial ? Promise.resolve() : new Promise((go) => { s.parked.push(go); }));
  s.spawn = (name, fn) => {
    s.live += 1; log.push(`> ${name}`);
    fn().then(
      (v) => log.push(`< ${name}: ${v?.ok ?? ''} ${v?.status ?? ''} ${v?.error ?? ''}`),
      (e) => { log.push(`! ${name}: ${e.message}`); if (!/injected/.test(e.message)) s.broke ??= e; },
    ).finally(() => { s.live -= 1; });
  };
  s.step = async () => {
    for (let spins = 0; s.parked.length < s.live; spins += 1) {
      await new Promise((k) => { setImmediate(k); });
      if (spins > 1e5) throw new Error('the harness is stuck');
    }
    if (!s.parked.length) return false;
    const [go] = s.parked.splice(Math.floor(next() * s.parked.length), 1);
    // A Worker can be stopped anywhere. It never comes back.
    if (chance(0.01)) { s.live -= 1; log.push('  x worker died'); return true; }
    go();
    return true;
  };
  s.drain = async () => { while (await s.step()); };
  return s;
}

async function run(seed, log) {
  const r = random(seed); const { pick, chance } = r;
  x(`DELETE FROM payments; DELETE FROM payment_reviews; DELETE FROM stripe_events; DELETE FROM memberships`);
  const s = scheduler(r, log);
  const f = fakeStripe(); f.defaults.set('cus_1', 'pm_1');
  const stripe = globalThis.fetch;
  const originalRandom = Math.random; Math.random = r.next;
  let calm = false;

  /* --- a database and a network that can fail --- */
  const slow = (st) => ({
    st, bind: (...b) => slow(st.bind(...b)),
    ...Object.fromEntries(['first', 'all', 'run'].map((k) => [k, async () => {
      await s.gate();
      if (!calm && chance(0.004)) throw new Error('injected: D1 down');
      return st[k]();
    }])),
  });
  const DB = {
    prepare: (q) => slow(RAW.prepare(q)),
    batch: async (list) => {
      await s.gate();
      if (!calm && chance(0.004)) throw new Error('injected: D1 down');
      const out = await RAW.batch(list.map((v) => v.st));
      if (!calm && chance(0.004)) throw new Error('injected: D1 down after commit');
      return out;
    },
  };
  const env = { DB, ...KEYS };
  const late = [];                                     // sent, given up on, and still on their way
  const faults = pick([0, 0.1, 0.25]);
  globalThis.fetch = async (url, init) => {
    await s.gate();
    const fate = !calm && chance(faults) ? pick(['before', 'after', 500, '500 done', 401, 409, 429, 'late']) : null;
    const what = `${init.method} ${new URL(url).pathname.replace('/v1', '')}`;
    if (fate) log.push(`  ~ ${what} ${fate}`);
    if (fate === 'late') {
      late.push(async () => { log.push(`  late ${what}`); f.next = []; await stripe(url, init); news(); });
      await s.gate();
      throw new Error('injected: timeout');
    }
    f.next = [fate];
    let res; let lost;
    try { res = await stripe(url, init); } catch (e) { lost = e; }
    news();
    if (init.method !== 'GET') log.push(`  $ ${what} ${res?.status ?? 'lost'}`);
    await s.gate();
    if (lost) throw new Error('injected: lost');
    return res;
  };
  const landLate = async () => { while (late.length) await late.pop()(); };

  /* --- what must never happen, at the moment it would --- */
  const wrong = [];
  const live = () => [...f.subs.values()].filter((v) => v.status !== 'canceled');
  const toldDone = new Set();                          // memberships whose cancel we reported as done
  f.watch = (what, sub) => {
    if (what === 'join' && live().length > 1) wrong.push('two live subscriptions');
    // The first month, as invoice.paid.
    if (what === 'join') invoice(sub, 'paid');
  };

  /* --- Stripe's side --- */
  const queue = []; let n = 0; const seen = new Map();
  const emit = (type, object) => queue.push({ id: `evt_${seed}_${n += 1}`, type, livemode: false, data: { object: structuredClone(object) } });
  const invoice = (sub, how) => {
    const [p] = sub.items.data;
    emit(how === 'paid' ? 'invoice.paid' : 'invoice.payment_failed', {
      id: `in_${sub.id}_${p.current_period_start}`, customer: 'cus_1', amount_paid: how === 'paid' ? 5999 : 0, amount_due: 5999,
      parent: { type: 'subscription_details', subscription_details: { subscription: sub.id, metadata: sub.metadata } },
      lines: { data: [{ period: { start: p.current_period_start, end: p.current_period_end } }] },
    });
  };
  const news = () => {
    for (const sub of f.subs.values()) {
      const now = JSON.stringify([sub.status, sub.cancel_at_period_end, sub.cancel_at]);
      if (seen.has(sub.id) && seen.get(sub.id) !== now) {
        emit(sub.status === 'canceled' ? 'customer.subscription.deleted' : 'customer.subscription.updated', sub);
      }
      seen.set(sub.id, now);
    }
  };
  const send = async (event) => {
    const body = JSON.stringify(event); const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex')}`;
    const res = await webhook({ env, request: new Request('https://x/', { method: 'POST', body, headers: { 'stripe-signature': sig } }) });
    return { ok: res.status === 200, status: res.status };
  };
  const deliver = async (event, again = 0.15) => {
    const res = await send(event);
    if (res.ok && !chance(again) && queue.includes(event)) queue.splice(queue.indexOf(event), 1);
    return res;
  };

  /* --- time --- */
  const now = Math.floor(Date.now() / 1000);
  f.period = [now, now + 30 * DAY];
  const older = (days) => {
    x(`UPDATE payments SET created_at=datetime(created_at,'-${days} days'), updated_at=datetime(updated_at,'-${days} days');
       UPDATE memberships SET created_at=datetime(created_at,'-${days} days'), cycle_start=date(cycle_start,'-${days} days'),
         cycle_end=date(cycle_end,'-${days} days'), ends_on=date(ends_on,'-${days} days'),
         cancel_wanted_at=datetime(cancel_wanted_at,'-${days} days'), change_lease_at=datetime(change_lease_at,'-${days} days'),
         stripe_ended_at=datetime(stripe_ended_at,'-${days} days')`);
    for (const sub of f.subs.values()) {
      const [p] = sub.items.data;
      p.current_period_start -= days * DAY; p.current_period_end -= days * DAY;
      if (sub.cancel_at) sub.cancel_at -= days * DAY;
      if (sub.ended_at) sub.ended_at -= days * DAY;
    }
    for (const e of queue) for (const l of e.data.object.lines?.data ?? []) { l.period.start -= days * DAY; l.period.end -= days * DAY; }
  };
  const minutes = (m) => x(`UPDATE payments SET created_at=datetime(created_at,'-${m} minutes'), updated_at=datetime(updated_at,'-${m} minutes');
    UPDATE memberships SET cancel_wanted_at=datetime(cancel_wanted_at,'-${m} minutes'), change_lease_at=datetime(change_lease_at,'-${m} minutes')`);
  /** Stripe does what is due: ends, renews, or fails to. */
  const billing = () => {
    for (const sub of live()) {
      const [p] = sub.items.data;
      for (;;) {
        const { ends_at: end } = readSubscription(sub);
        if (end && end <= now) { sub.status = 'canceled'; sub.ended_at = end; log.push(`  $ ${sub.id} ends`); break; }
        if (p.current_period_end > now) break;
        if (f.behaviour.pm_1 && sub.status === 'past_due') { sub.status = 'canceled'; sub.ended_at = now; log.push(`  $ ${sub.id} given up on`); break; }
        p.current_period_start = p.current_period_end; p.current_period_end += 30 * DAY;
        const how = f.behaviour.pm_1 ? 'failed' : 'paid';
        sub.status = how === 'paid' ? 'active' : 'past_due';
        log.push(`  $ ${sub.id} renews, ${how}`);
        if (toldDone.has(sub.metadata.membership_id)) wrong.push('billed after a cancel we said was done');
        invoice(sub, how);
      }
    }
    news();
  };
  const today = () => serviceDate();

  /* --- the customer, ops, and the app, following the docs --- */
  const current = () => get(`SELECT * FROM memberships WHERE user_id='u1' AND status IN ('active','past_due','paused')
                              ORDER BY status = 'active' DESC, cycle_start DESC LIMIT 1`);
  let made = 0; let byDashboard = false; let resuming = 0; let cleared = 0;
  const changeRenewal = (cancel, whatever = false) => async () => {
    await closeEndedMemberships(DB, 'u1', today());
    const m = current();
    if (!m || (!whatever && Boolean(m.cancel_at_period_end) === cancel)) return null;
    if (!cancel) { toldDone.delete(m.id); resuming += 1; }
    const clears = cleared;
    const res = await (cancel ? P.cancelMembershipAtPeriodEnd : P.resumeMembership)(env, m.id);
    // With a resume on its way as well, which of them was last is anybody's guess.
    if (!cancel) resuming -= 1; else if (res.ok && !resuming && clears === cleared) toldDone.add(m.id);
    if (cancel) assert.notEqual(res.error, 'no_subscription', 'nobody here was given one');
    return res;
  };
  const pages = {
    join: async () => {
      await closeEndedMemberships(DB, 'u1', today());
      const id = `m${made += 1}`; const c = cycleFor(today());
      x(`INSERT INTO memberships (id,user_id,plan_id,zone_id,price_cents,visits_included,status,cycle_start,cycle_end)
         SELECT '${id}','u1',1,2,5999,4,'paused','${c.cycle_start}','${c.cycle_end}'
          WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE user_id='u1' AND status IN ('active','past_due','paused'))`);
      if (!get('SELECT 1 FROM memberships WHERE id=?', id)) return null;
      const res = await P.startMembership(env, id);
      if (!res.ok && (!res.outcome_unknown || res.error === 'needs_reconciling')) {
        x(`UPDATE memberships SET status='cancelled', cancelled_at=datetime('now') WHERE id='${id}' AND status='paused'`);
      }
      return res;
    },
    'join, pressed again': async () => { const m = current(); return m?.status === 'paused' ? P.startMembership(env, m.id) : null; },
    cancel: changeRenewal(true),
    resume: changeRenewal(false),
    // Two tabs, one of them out of date.
    'cancel, from an old page': changeRenewal(true, true),
    'resume, from an old page': changeRenewal(false, true),
    'ops ends it': async () => { x("UPDATE memberships SET status='cancelled', cancelled_at=datetime('now') WHERE status='paused'"); },
    'opens the app': () => closeEndedMemberships(DB, 'u1', today()),
    event: async () => { news(); const e = pick(queue); if (!e) return null; log.push(`  event ${e.type}`); return deliver(e); },
    job: () => P.reconcilePending(env),
    'end date in the dashboard': async () => {
      const sub = live()[0]; if (!sub) return;
      byDashboard = true; cleared += 1; sub.cancel_at = now + pick([3, 20, 45, 90]) * DAY; news();
      // Moved further off than it was: that is their doing, not ours.
      if (!readSubscription(sub).cancel_at_period_end) toldDone.delete(sub.metadata.membership_id);
    },
    'end date taken off again': async () => {
      const sub = live()[0]; if (!sub) return;
      byDashboard = true; cleared += 1; toldDone.delete(sub.metadata.membership_id); sub.cancel_at = null; sub.cancel_at_period_end = false; news();
    },
    'ended in the dashboard': async () => { const sub = live()[0]; if (sub) { byDashboard = true; cleared += 1; sub.status = 'canceled'; sub.ended_at = now; news(); } },
  };
  const names = ['join', 'join', 'join', 'join, pressed again', 'cancel', 'cancel', 'cancel', 'resume', 'resume', 'ops ends it', 'cancel and resume at once', 'cancel and resume at once',
    'opens the app', 'event', 'event', 'event', 'job', 'end date in the dashboard', 'end date taken off again', 'ended in the dashboard', 'time', 'time'];

  /** Whatever Stripe still bills for a membership we have closed is on the list. */
  const closedAreListed = async () => {
    const list = await P.paymentsNeedingAttention(RAW, LISTED);
    for (const sub of live()) {
      const m = get('SELECT * FROM memberships WHERE id=?', sub.metadata.membership_id);
      if (m.status === 'cancelled') assert.ok(list.some((l) => l.membership_id === m.id), `${sub.id} is live, ${m.id} is closed, and nobody is told`);
      if (m.status !== 'cancelled' && m.cancel_at_period_end && !readSubscription(sub).ending) {
        // Allowed only while something is on its way to put it right.
        assert.ok(m.cancel_wanted !== null || m.change_lease || queue.length || byDashboard, 'we say cancelled, Stripe renews');
      }
    }
  };

  try {
    s.serial = false;
    const steps = 5 + Math.floor(r.next() * 12);
    for (let i = 0; i < steps; i += 1) {
      f.behaviour.pm_1 = pick([null, null, null, 'decline', 'approve']);
      const name = pick(names);
      if (name === 'time') {
        // Nothing takes longer than a Stripe timeout, so all of it is over by now.
        await s.drain(); await landLate(); news();
        const t = pick(['minutes', 'minutes', 'day', 'ten', 'month']);
        log.push(`time: ${t}`);
        if (t === 'minutes') minutes(5); else { older({ day: 1, ten: 10, month: 31 }[t]); f.keys.clear(); billing(); }
        await closedAreListed();
      } else {
        if (name === 'cancel and resume at once') {
          for (const tab of ['cancel, from an old page', 'resume, from an old page']) s.spawn(tab, pages[tab]);
        } else s.spawn(name, pages[name]);
        for (let k = pick([0, 3, 1e4, 1e4]); k > 0 && await s.step(); k -= 1);
      }
      if (s.broke) throw s.broke;
      assert.deepEqual(wrong, []);
    }
    await s.drain(); await landLate(); news();
    if (s.broke) throw s.broke;

    // Everything calms down. The events come, or never do, and the job runs.
    s.serial = true; calm = true; f.behaviour.pm_1 = null;
    const heard = chance(0.75);
    log.push(`calm, events ${heard ? 'arrive' : 'never arrive'}`);
    for (let i = 0; i < 4; i += 1) {
      if (i === 1) { older(1); f.keys.clear(); billing(); } else minutes(5);
      if (heard) for (const e of [...queue]) await deliver(e, 0);
      await P.reconcilePending(env);
      news();
    }
    assert.deepEqual(wrong, []);
    const list = await P.paymentsNeedingAttention(RAW, LISTED);
    assert.equal(all("SELECT 1 FROM payments WHERE kind='subscription' AND status IN ('pending','unknown')").length, 0, 'a join is still unanswered');
    assert.equal(all("SELECT 1 FROM memberships WHERE cancel_wanted IS NOT NULL AND status!='cancelled'").length, 0, 'a cancel or resume is still outstanding');
    assert.ok(live().length <= 1, 'two live subscriptions');
    await closedAreListed();
    for (const sub of live()) {
      const m = get('SELECT * FROM memberships WHERE id=?', sub.metadata.membership_id); const at = readSubscription(sub);
      assert.equal(m.stripe_subscription_id, sub.id, 'we know which subscription it is');
      if (m.status === 'cancelled') {
        assert.ok(at.cancel_at_period_end, 'the job ends what is left running');
      } else if (heard || !byDashboard) {
        assert.equal(Boolean(m.cancel_at_period_end), at.cancel_at_period_end, 'our flag is what Stripe says');
        assert.equal(Boolean(m.ends_on), at.ending, 'and so is the end date');
        assert.equal(m.status, { active: 'active', past_due: 'past_due' }[sub.status], 'and the status');
        if (heard && sub.status === 'active') assert.ok(m.cycle_end >= today(), 'and the month that was paid for');
      }
    }
    for (const id of toldDone) {
      assert.ok(!live().some((v) => v.metadata.membership_id === id && !readSubscription(v).cancel_at_period_end), 'a cancel we said was done, and it renews');
    }
    // A live row with nothing behind it would keep them from joining again.
    if (heard) for (const m of all("SELECT * FROM memberships WHERE status!='cancelled'")) {
      assert.ok(live().some((v) => v.id === m.stripe_subscription_id) || list.some((l) => l.membership_id === m.id), `${m.id} is open with no subscription`);
    }
    const before = f.calls.filter((c) => c.method !== 'GET').length;
    await P.reconcilePending(env);
    assert.equal(f.calls.filter((c) => c.method !== 'GET').length, before, 'once it is right the job changes nothing');
  } finally { Math.random = originalRandom; }
}

test(`membership fuzz: ${ONLY ? `seed ${ONLY}` : `${RUNS} random lives`}`, async () => {
  const bad = new Map();
  for (let seed = ONLY ?? FROM; seed <= (ONLY ?? FROM + RUNS - 1); seed += 1) {
    const log = [];
    try { await run(seed, log); } catch (e) {
      const why = String(e.message).split('\n')[0].replace(/\d+/g, 'N') + (/deep-equal/.test(e.message) ? e.message.match(/'.*'/)?.[0] : '');
      const one = bad.get(why);
      if (!one || one.log.length > log.length) bad.set(why, { seed, log, e, n: (one?.n ?? 0) + 1 }); else one.n += 1;
    }
  }
  if (bad.size) {
    assert.fail([...bad.values()].map((b) => `${b.n} lives, e.g. FUZZ_SEED=${b.seed}: ${b.e.message}\n${b.log.join('\n')}\n${
      ONLY ? `${b.e.stack}\n${JSON.stringify(all('SELECT * FROM memberships'), null, 1)}` : ''}`).join('\n\n'));
  }
});
