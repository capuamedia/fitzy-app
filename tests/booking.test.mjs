// node --no-warnings --test tests/booking.test.mjs
// The booking write against the real schema: membership coverage by delivery
// date, the last-visit and last-slot races, and invoice numbers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeDb, user, R } from './d1.mjs';

const B = await import(R + '/functions/_shared/booking.js');
const L = await import(R + '/functions/_shared/lib.js');
const book = (await import(R + '/functions/api/booking/index.js')).onRequestPost;
const quote = (await import(R + '/functions/api/booking/quote.js')).onRequestPost;

const call = async (fn, db, uid, body) => {
  const r = await fn({
    request: new Request('http://x/', {
      method: 'POST', headers: { cookie: 'fitzy_session=s-' + uid }, body: JSON.stringify(body),
    }),
    env: { DB: db },
  });
  return { s: r.status, b: await r.json() };
};

const today = L.serviceDate();
const day = (n) => B.addDays(today, n);

function setup({ member = null } = {}) {
  const db = makeDb();
  // Open every day, all day, so the test does not depend on the weekday it runs on.
  db.raw.exec('DELETE FROM service_hours');
  for (let d = 0; d < 7; d += 1) {
    db.raw.prepare("INSERT INTO service_hours (dow, opens_at, closes_at, active) VALUES (?, '00:00', '23:59', 1)").run(d);
  }
  db.raw.exec("UPDATE settings SET value = '0' WHERE key = 'min_lead_time_minutes'");
  user(db, 'a', 2, '91360');
  const ver = db.raw.prepare("SELECT value v FROM settings WHERE key = 'waiver_current_version'").get().v;
  db.raw.prepare("INSERT INTO waiver_acceptances (user_id, document, version, typed_name) VALUES ('a', 'liability_waiver', ?, 'Test Person')").run(ver);
  db.raw.prepare("INSERT INTO vehicles (id, user_id, make, model, fuel_grade, is_default) VALUES ('v1', 'a', 'Toyota', '4Runner', '87', 1)").run();
  db.raw.prepare("INSERT INTO fuel_prices (effective_date, fuel_grade, price_mills) VALUES (?, '87', 4899)").run(today);
  if (member) {
    const plan = db.raw.prepare('SELECT id FROM plans ORDER BY id LIMIT 1').get().id;
    db.raw.prepare(
      `INSERT INTO memberships (id, user_id, plan_id, zone_id, price_cents, visits_included,
                                cycle_start, cycle_end, cancel_at_period_end, stripe_subscription_id)
       VALUES ('m1', 'a', ?, 2, 5999, ?, ?, ?, ?, ?)`
    ).run(plan, member.visits ?? 4, member.start, member.end, member.cancelling ? 1 : 0, member.sub ?? null);
  }
  return db;
}

const windowOn = async (db, date) => (await B.windowsForDate(db, date, await L.getSettings(db, B.SETTING_KEYS))).windows.find((w) => w.available).start;
const order = async (db, date, extra = {}) =>
  call(book, db, 'a', { location_id: 'l-a', vehicle_ids: ['v1'], delivery_date: date, window_start: await windowOn(db, date), tip_cents: 0, ...extra });
const total = async (db, date) => (await call(quote, db, 'a', { location_id: 'l-a', vehicle_ids: ['v1'], delivery_date: date })).b.price;

test('a cancelling member is not covered after the last paid day', async () => {
  const db = setup({ member: { start: day(-25), end: day(4), cancelling: true, sub: 'sub_1' } });
  assert.equal((await total(db, day(4))).covered_by_plan, true);
  assert.equal((await total(db, day(5))).covered_by_plan, false);
  assert.equal((await total(db, day(5))).delivery_fee_cents, 2499);
  const r = await order(db, day(5));
  assert.equal(r.s, 201);
  assert.equal(db.raw.prepare('SELECT membership_id m, delivery_fee_cents f FROM orders').get().f, 2499);
});

test('a membership nothing will renew is not covered past its end', async () => {
  const db = setup({ member: { start: day(-25), end: day(4) } });
  assert.equal((await total(db, day(6))).covered_by_plan, false);
});

test('an ended membership stops covering without a visit to the membership screen', async () => {
  const db = setup({ member: { start: day(-40), end: day(-10) } });
  assert.equal((await total(db, day(1))).covered_by_plan, false);
  assert.equal(db.raw.prepare("SELECT status s FROM memberships").get().s, 'cancelled');
});

test('a renewing member: next-cycle visits count against the next cycle', async () => {
  const db = setup({ member: { start: day(-25), end: day(4), sub: 'sub_1', visits: 1 } });
  // The one visit of the current cycle.
  assert.equal((await order(db, day(1))).s, 201);
  assert.equal((await total(db, day(2))).is_overage, true);
  // The next cycle has its own visit, and using it is counted there.
  assert.equal((await total(db, day(6))).covered_by_plan, true);
  assert.equal((await order(db, day(6))).s, 201);
  assert.equal((await total(db, day(7))).is_overage, true);
});

test('two bookings racing for the last covered visit cannot both be free', async () => {
  const db = setup({ member: { start: day(-5), end: day(25), sub: 'sub_1', visits: 1 } });
  const [x, y] = await Promise.all([order(db, day(1), { expect_total_cents: 0 }), order(db, day(2), { expect_total_cents: 0 })]);
  assert.deepEqual([x.s, y.s].sort(), [201, 409]);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM orders WHERE membership_id = 'm1'").get().n, 1);
});

test('two bookings racing for the last slot cannot both land', async () => {
  const db = setup();
  db.raw.exec("UPDATE settings SET value = '1' WHERE key = 'slots_per_window'");
  const start = await windowOn(db, day(1));
  const go = () => call(book, db, 'a', { location_id: 'l-a', vehicle_ids: ['v1'], delivery_date: day(1), window_start: start, tip_cents: 0 });
  const [x, y] = await Promise.all([go(), go()]);
  assert.deepEqual([x.s, y.s].sort(), [201, 409]);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM orders').get().n, 1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM order_vehicles').get().n, 1);
});

test('every booking gets its own invoice number', async () => {
  const db = setup();
  await order(db, day(1)); await order(db, day(2));
  const nums = db.raw.prepare('SELECT invoice_number n FROM orders ORDER BY created_at, id').all().map((r) => r.n);
  assert.equal(new Set(nums).size, 2);
  for (const n of nums) assert.match(n, /^FZ-\d{5,}$/);
});
