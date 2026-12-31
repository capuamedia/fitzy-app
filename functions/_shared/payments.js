/**
 * Moving money, and writing down what happened.
 *
 * stripe.js talks to Stripe and knows nothing about orders. This knows
 * about orders and is what the rest of the app calls. docs/payments.md says
 * where each function belongs and what to do with every answer.
 *
 * How it stays right when answers are lost, late or repeated:
 *
 *   - `payments` is the record. A row is written before any request that
 *     could move money, and nothing else can start on the same money until
 *     that row has an answer. The database enforces both (0007).
 *   - A charge is two requests. The first makes a PaymentIntent, and its id
 *     goes in the row. Only then is it charged. So a charge with no answer
 *     always has a name to ask about, and it can only succeed once.
 *   - A row is closed by what Stripe says about the payment, refund or
 *     subscription itself. A refused key or a timeout says nothing about it
 *     and closes nothing.
 *   - An order's payment status is never set by hand. It is worked out from
 *     the rows, by deriveStatements(), after every change.
 *
 * Until payments are switched on, every function here returns { ok: false,
 * disabled: true } before touching the database.
 */

import { serviceDate, centsToUsd, newId } from './lib.js';
import { addDays } from './booking.js';
import { LIVE_ORDER_STATUSES } from './profile.js';
import {
  DISABLED, paymentsReady, ensureCustomer, retrievePaymentMethod, setDefaultPaymentMethod,
  detachPaymentMethod, createIntent, confirmCharge, readIntent, cancelPaymentIntent,
  refund, listRefunds, ensurePlanProduct, createSubscription, findSubscription,
  retrieveSubscription, endSubscription, cancelSubscriptionAtPeriodEnd, resumeSubscription,
} from './stripe.js';

const stop = (error, message, extra = {}) =>
  ({ ok: false, id: null, status: null, error, message, requires_action: false, ...extra });
const done = (status, id = null, extra = {}) =>
  ({ ok: true, id, status, error: null, requires_action: false, ...extra });

const inFlight = () =>
  stop('in_flight', 'That payment is already going through.', { outcome_unknown: true });
const noAnswer = (r = {}) => stop('outcome_unknown',
  'We are still confirming an earlier payment. Nothing more has been charged.',
  { id: r.id ?? null, cause: r.error ?? null, outcome_unknown: true });
const amountChanged = (chargedCents, totalCents) => stop('amount_changed',
  'The amount changed after this was charged.',
  { charged_cents: chargedCents, total_cents: totalCents });
const orderChanged = () => stop('order_changed', 'This order just changed. Please try again.');
const noOrder = () => stop('no_such_order', 'Order not found.');
const orderCancelled = (extra) => stop('order_cancelled', 'This order was cancelled.', extra);
const noCard = () => stop('no_card', 'Add a card before we can take payment.');

/**
 * The separate sums of money on an order. Each is collected by its own
 * charges and returned by its own refunds, and one never pays for another.
 */
const PURSES = {
  booking: {
    charges: ['booking'], refund: 'refund',
    columns: {
      total: 'booking_total_cents', pi: 'stripe_booking_pi', status: 'booking_payment_status',
      error: 'booking_payment_error', refunded: 'booking_refunded_cents',
    },
  },
  fuel: {
    charges: ['fuel', 'fuel_adjustment'], refund: 'fuel_refund',
    columns: {
      total: 'fuel_total_cents', pi: 'stripe_fuel_pi', status: 'fuel_payment_status',
      error: 'fuel_payment_error', refunded: 'fuel_refunded_cents',
    },
  },
  // Never refunded by the app. A refund by hand is recorded against it.
  cancellation_fee: { charges: ['cancellation_fee'], refund: null },
};
export const CHARGE_KINDS = Object.values(PURSES).flatMap((p) => p.charges);
export const purseOf = (kind) =>
  Object.keys(PURSES).find((k) => PURSES[k].charges.includes(kind) || PURSES[k].refund === kind);

const quoted = (list) => list.map((k) => `'${k}'`).join(',');
const CHARGES_SQL = quoted(CHARGE_KINDS);
const purseKinds = (purse) => quoted([...PURSES[purse].charges, PURSES[purse].refund].filter(Boolean));

// Stripe's minimum card charge in US dollars. Less than this owed is let go.
const MIN_CHARGE_CENTS = 50;
// A request can still be running for this long, so a second caller waits.
const IN_FLIGHT_SECONDS = 120;
// Stripe keeps an idempotency key for at least 24 hours. Past that, the same
// key could do the thing a second time, so stop well short of it.
const REPLAY_LIMIT_SECONDS = 23 * 3600;
// Another request got there first this many times running: let the caller go.
const MAX_ROUNDS = 8;

/* ------------------------------------------------------------ the ledger -- */

const isOpen = (row) => row.status === 'pending' || row.status === 'unknown';
const stillRunning = (row) => row.status === 'pending' && row.idle_s < IN_FLIGHT_SECONDS;
const isDuplicate = (e) => /UNIQUE/i.test(String(e?.message));

const ROW = `*, unixepoch('now') - unixepoch(updated_at) AS idle_s,
             unixepoch('now') - unixepoch(created_at) AS age_s`;

/**
 * Everything known about one purse, from one read.
 *
 * `token` changes whenever a row is added or money is recorded. Starting
 * anything new is conditional on it, so a decision made from an old read
 * cannot be acted on.
 */
async function readPurse(db, orderId, purse) {
  const { charges: kinds, refund: refundKind } = PURSES[purse];
  const { results: all } = await db
    .prepare(`SELECT ${ROW} FROM payments WHERE order_id = ? ORDER BY rowid`)
    .bind(orderId)
    .all();
  const rows = all.filter((r) => kinds.includes(r.kind) || r.kind === refundKind);
  const charges = rows.filter((r) => kinds.includes(r.kind));
  const sum = (list) => list.reduce((n, r) => n + r.amount_cents, 0);
  const won = (r) => r.status === 'succeeded';

  const holdings = charges.filter(won).map((c) => {
    const back = all.filter((r) => won(r) && r.refund_of === c.stripe_id);
    return {
      id: c.stripe_id, captured: c.amount_cents, refunded: sum(back),
      by_hand: sum(back.filter((r) => r.by_hand)),
    };
  });
  const captured = holdings.reduce((n, h) => n + h.captured, 0);
  const refunded = holdings.reduce((n, h) => n + h.refunded, 0);
  const byHand = holdings.reduce((n, h) => n + h.by_hand, 0);

  return {
    purse, rows, holdings, captured, refunded,
    held: captured - refunded,
    // What has been collected towards the total. Money returned by hand was
    // somebody's decision, and asking for it again would undo it.
    collected: captured - (refunded - byHand),
    lastCharge: charges.at(-1) ?? null,
    open: rows.find(isOpen) ?? null,
    nextAttempt: (kind) => Math.max(0, ...rows.filter((r) => r.kind === kind).map((r) => r.attempt)) + 1,
    token: `${rows.length}:${sum(rows.filter(won))}`,
  };
}

/** SQL for "nothing has happened to this purse since it was read". */
const UNCHANGED = (purse) => `(SELECT COUNT(*) || ':' || COALESCE(SUM(CASE WHEN status = 'succeeded' THEN amount_cents END), 0)
                                 FROM payments WHERE order_id = ? AND kind IN (${purseKinds(purse)})) = ?`;

/** Close an attempt that still has no answer. Never touches one that has. */
const closeRow = (db, rowId, status, { stripeId = null, error = null } = {}) => db
  .prepare(
    `UPDATE payments
        SET status = ?, stripe_id = COALESCE(?, stripe_id), error_code = ?, updated_at = datetime('now')
      WHERE id = ? AND status IN ('pending','unknown')`
  )
  .bind(status, stripeId, error, rowId);

/** Take over an attempt nobody is working on. One caller wins. */
async function claimRow(db, row) {
  const res = await db
    .prepare(
      `UPDATE payments SET status = 'pending', updated_at = datetime('now')
        WHERE id = ? AND (status = 'unknown'
          OR (status = 'pending' AND unixepoch('now') - unixepoch(updated_at) >= ${IN_FLIGHT_SECONDS}))`
    )
    .bind(row.id)
    .run();
  return res.meta.changes === 1;
}

/**
 * Something a person has to look at. Once per reason and Stripe object;
 * `reopen` is for one that can happen again after it was dealt with.
 */
export const reviewStatement = (db, {
  reason, orderId = null, membershipId = null, stripeId, expected = null, actual = null, reopen = false,
}) => db
  .prepare(
    `INSERT INTO payment_reviews
       (reason, order_id, membership_id, stripe_id, expected_cents, actual_cents)
     VALUES (?, (SELECT id FROM orders WHERE id = ?), (SELECT id FROM memberships WHERE id = ?), ?, ?, ?)
     ON CONFLICT (reason, stripe_id) DO ${reopen
    ? 'UPDATE SET resolved_at = NULL, expected_cents = excluded.expected_cents, actual_cents = excluded.actual_cents'
    : 'NOTHING'}`
  )
  .bind(reason, orderId, membershipId, stripeId, expected, actual);

/* ---------------------------------------------------------- the statuses -- */

const held = (purse, column) => `(SELECT COALESCE(SUM(h.${column}), 0) FROM payment_holdings h
                                   WHERE h.order_id = orders.id AND h.purse = '${purse}')`;
const lastOf = (kinds, column, also = '') => `(SELECT p.${column} FROM payments p
                                   WHERE p.order_id = orders.id AND p.kind IN (${quoted(kinds)}) ${also}
                                   ORDER BY p.rowid DESC LIMIT 1)`;
// A refund counts too: until it has an answer we do not know what we hold.
const unanswered = (purse) => `EXISTS (SELECT 1 FROM payments p WHERE p.order_id = orders.id
                                   AND p.kind IN (${purseKinds(purse)}) AND p.status IN ('pending','unknown'))`;

// What the card should have paid for fuel. NULL while it is not known: a
// delivery that has not happened, or was reopened and not settled again.
const FUEL_TARGET = `CASE
  WHEN status = 'delivered' AND fuel_total_cents IS NOT NULL
    THEN CASE WHEN settlement_method = 'card' THEN fuel_total_cents ELSE 0 END
  WHEN status IN ('cancelled','no_access') THEN 0 END`;

const notPaid = (c, kinds) => `CASE
  WHEN ${lastOf(kinds, 'status')} IN ('requires_action','failed') THEN ${lastOf(kinds, 'status')}
  WHEN ${c.error} = 'no_card' THEN 'failed'
  ELSE 'not_charged' END`;
const whyNotPaid = (c, kinds) => `CASE
  WHEN ${lastOf(kinds, 'status')} IN ('requires_action','failed') THEN ${lastOf(kinds, 'error_code')}
  WHEN ${c.error} = 'no_card' THEN 'no_card' END`;

/**
 * Write an order's payment columns from its rows. Goes in the same batch as
 * whatever changed the rows, so the two are never seen to disagree.
 */
function deriveStatements(db, orderId) {
  const b = PURSES.booking.columns; const bk = PURSES.booking.charges;
  const f = PURSES.fuel.columns; const fk = PURSES.fuel.charges;
  const due = 'COALESCE(cancellation_refund_cents, booking_total_cents)';
  return [
    db.prepare(
      `UPDATE orders SET
         ${b.status} = CASE
           WHEN ${b.status} = 'settled_outside' THEN ${b.status}
           WHEN ${unanswered('booking')} THEN 'processing'
           WHEN ${held('booking', 'captured')} = 0 THEN CASE
             -- Only refundBookingForCancellation says a charge is off, once it is.
             WHEN status = 'cancelled' AND ${b.status} IN ('cancelled','not_required') THEN ${b.status}
             WHEN ${b.total} = 0 THEN 'not_required'
             -- Let go by a person: booked before payments were on.
             WHEN ${b.status} = 'not_required' AND ${lastOf(bk, 'id')} IS NULL THEN 'not_required'
             ELSE ${notPaid(b, bk)} END
           WHEN ${held('booking', 'captured - h.refunded')} <= 0 THEN 'refunded'
           WHEN ${held('booking', 'captured - h.refunded')} >= ${b.total} THEN 'paid'
           ELSE 'partially_refunded' END,
         ${b.error} = CASE WHEN ${held('booking', 'captured')} = 0 THEN ${whyNotPaid(b, bk)} END,
         ${b.refunded} = ${held('booking', 'refunded')},
         ${b.pi} = COALESCE(${lastOf(bk, 'stripe_id')}, CASE WHEN ${lastOf(bk, 'id')} IS NULL THEN ${b.pi} END)
       WHERE id = ?`
    ).bind(orderId),
    db.prepare(
      `UPDATE orders SET
         ${f.status} = CASE
           WHEN ${f.status} = 'settled_outside' THEN ${f.status}
           WHEN ${unanswered('fuel')} THEN 'processing'
           WHEN ${FUEL_TARGET} - ${held('fuel', 'captured - h.refunded + h.by_hand')} >= ${MIN_CHARGE_CENTS} THEN ${notPaid(f, fk)}
           WHEN ${held('fuel', 'captured')} = 0 THEN CASE
             WHEN ${FUEL_TARGET} IS NULL THEN ${notPaid(f, fk)} ELSE 'not_required' END
           WHEN ${held('fuel', 'captured - h.refunded')} <= 0 THEN 'refunded'
           WHEN ${held('fuel', 'captured - h.refunded')} < ${FUEL_TARGET} AND ${held('fuel', 'by_hand')} > 0
             THEN 'partially_refunded'
           ELSE 'paid' END,
         ${f.error} = CASE WHEN ${FUEL_TARGET} - ${held('fuel', 'captured - h.refunded + h.by_hand')} >= ${MIN_CHARGE_CENTS}
                           THEN ${whyNotPaid(f, fk)} END,
         ${f.refunded} = ${held('fuel', 'refunded')},
         ${f.pi} = COALESCE(${lastOf(fk, 'stripe_id')}, CASE WHEN ${lastOf(fk, 'id')} IS NULL THEN ${f.pi} END)
       WHERE id = ?`
    ).bind(orderId),
    // What the customer is told about a refund. Untouched until something
    // has been collected: before that there may be nothing to give back.
    db.prepare(
      `UPDATE orders SET
         cancellation_refund_cents = ${due},
         cancellation_owed_cents = COALESCE(cancellation_owed_cents, 0),
         refund_status = CASE
           WHEN ${due} = 0 THEN 'not_applicable'
           WHEN ${held('booking', 'refunded')} >= ${due} THEN 'issued'
           WHEN ${lastOf(['refund'], 'status', "AND p.by_hand = 0 AND p.error_code IS NOT 'never_sent'")} = 'failed' THEN 'failed'
           ELSE 'due' END
       WHERE id = ? AND status = 'cancelled' AND ${held('booking', 'captured')} > 0`
    ).bind(orderId),
  ];
}

/* ------------------------------------------------------ facts from Stripe --
 * Used by our own requests and by the webhook, so an order ends up the same
 * whichever hears first, and hearing twice changes nothing.
 * ------------------------------------------------------------------------- */

/**
 * A PaymentIntent succeeded. Recorded on the latest attempt that used it,
 * and on that one only.
 */
const collectedStatements = (db, orderId, intentId, amountCents) => [
  db.prepare(
    `UPDATE payments
        SET status = 'succeeded', amount_cents = ?, error_code = NULL, updated_at = datetime('now')
      WHERE id = (SELECT id FROM payments WHERE stripe_id = ? AND kind IN (${CHARGES_SQL})
                   ORDER BY rowid DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM payments WHERE stripe_id = ? AND kind IN (${CHARGES_SQL})
                         AND status = 'succeeded')`
  ).bind(amountCents, intentId, intentId),
  ...deriveStatements(db, orderId),
];

/** An attempt turned out not to have been paid. Never undoes one that was. */
const notCollectedStatements = (db, orderId, rowId, status, error) => [
  db.prepare(
    `UPDATE payments SET status = ?, error_code = ?, updated_at = datetime('now')
      WHERE id = ? AND status IN ('pending','unknown','requires_action')`
  ).bind(status, error, rowId),
  ...deriveStatements(db, orderId),
];

const declineCode = (e) => (e?.decline_code === 'authentication_required'
  ? 'authentication_required' : e?.code ?? null);

/** What a PaymentIntent, as Stripe has it now, says about its latest attempt. */
export function intentStatements(db, orderId, row, pi) {
  if (pi.status === 'processing') return [];
  if (pi.status === 'succeeded') return collectedStatements(db, orderId, pi.id, pi.amount_received || pi.amount);
  const [status, error] = pi.status === 'requires_action' ? ['requires_action', 'authentication_required']
    : pi.status === 'canceled' ? ['failed', 'called_off']
      : ['failed', declineCode(pi.error) ?? 'not_charged'];
  return notCollectedStatements(db, orderId, row.id, status, error);
}
const recordIntent = (db, orderId, row, pi) => db.batch(intentStatements(db, orderId, row, pi));

/**
 * Make the refunds we have on a charge match Stripe's list of them.
 *
 * Ours are matched by the row id we put on them. Any other was made by hand
 * and gets a row of its own, so it counts from then on.
 */
export async function refundListStatements(db, orderId, purse, intentId, refunds) {
  const { results: known } = await db
    .prepare("SELECT id FROM payments WHERE order_id = ? AND kind IN ('refund','fuel_refund')")
    .bind(orderId)
    .all();
  const ours = new Set(known.map((r) => r.id));
  const kind = purse === 'fuel' ? 'fuel_refund' : 'refund';
  return [
    ...refunds.map((r) => (ours.has(r.payment_id)
      ? db.prepare(
        `UPDATE payments SET status = ?, stripe_id = ?, error_code = ?, updated_at = datetime('now') WHERE id = ?`
      ).bind(r.went_out ? 'succeeded' : 'failed', r.id, r.went_out ? null : 'refund_bounced', r.payment_id)
      : db.prepare(
        `INSERT INTO payments (id, user_id, order_id, kind, attempt, amount_cents, status, stripe_id,
                               idempotency_key, refund_of, by_hand)
         SELECT ?, o.user_id, o.id, ?,
                (SELECT COALESCE(MAX(attempt), 0) + 1 FROM payments WHERE order_id = o.id AND kind = ?),
                ?, ?, ?, ?, ?, 1
           FROM orders o WHERE o.id = ?
         ON CONFLICT (idempotency_key) DO UPDATE
           SET status = excluded.status, amount_cents = excluded.amount_cents, updated_at = datetime('now')`
      ).bind(newId(), kind, kind, r.amount, r.went_out ? 'succeeded' : 'failed', r.id,
        `stripe:${r.id}`, intentId, orderId))),
    ...deriveStatements(db, orderId),
  ];
}

/** Read every refund on every charge in a purse. Null, or why it could not be done. */
async function syncRefunds(env, orderId, purse, holdings) {
  for (const h of holdings) {
    const list = await listRefunds(env, h.id);
    if (!list.ok) return noAnswer(list);
    await env.DB.batch(await refundListStatements(env.DB, orderId, purse, h.id, list.refunds));
  }
  return null;
}

/* ------------------------------------------------------------ open rows -- */

const loadOrder = (db, orderId) => db
  .prepare(
    `SELECT o.*, u.stripe_customer_id, u.stripe_payment_method_id
       FROM orders o JOIN users u ON u.id = o.user_id
      WHERE o.id = ?`
  )
  .bind(orderId)
  .first();

/** What the order's terms let us keep of what its card has paid. Null while not known. */
function mayKeep(order, purse, captured) {
  if (purse === 'fuel') return fuelTarget(order);
  if (order.status !== 'cancelled') return null;
  return captured - (order.cancellation_refund_cents ?? order.booking_total_cents);
}

async function refundStillDue(db, orderId, row) {
  const purse = purseOf(row.kind);
  const state = await readPurse(db, orderId, purse);
  const keep = mayKeep(await loadOrder(db, orderId), purse, state.captured);
  return keep !== null && state.held - row.amount_cents >= keep;
}

/**
 * Get an answer for an attempt that has none. Null once it has one, or the
 * result to return because it still does not.
 */
async function answer(env, orderId, row) {
  if (stillRunning(row)) return inFlight();
  const db = env.DB;

  if (CHARGE_KINDS.includes(row.kind)) {
    // No id means it never got as far as being charged: the id is written
    // down first. At worst there is a PaymentIntent nobody will ever use.
    if (!row.stripe_id) {
      await db.batch(notCollectedStatements(db, orderId, row.id, 'failed', 'never_sent'));
      return null;
    }
    const seen = await readIntent(env, row.stripe_id);
    if (!seen.ok || seen.intent.status === 'processing') return noAnswer({ id: row.stripe_id, error: seen.error });
    await recordIntent(db, orderId, row, seen.intent);
    return null;
  }

  // A refund. Stripe's lists have it if it was made, and any made by hand
  // since, which can mean that this one is no longer due.
  const { holdings } = await readPurse(db, orderId, purseOf(row.kind));
  const blocked = await syncRefunds(env, orderId, purseOf(row.kind), holdings);
  if (blocked) return blocked;
  const now = await db.prepare('SELECT status FROM payments WHERE id = ?').bind(row.id).first();
  if (!isOpen(now)) return null;
  // Not there. Given up on if the key is too old to use again, or if things
  // have changed and nobody would ask for it now.
  const unwanted = !await refundStillDue(db, orderId, row);
  if (row.age_s > REPLAY_LIMIT_SECONDS || (unwanted && row.idle_s >= IN_FLIGHT_SECONDS)) {
    await db.batch(notCollectedStatements(db, orderId, row.id, 'failed', 'never_sent'));
    return null;
  }
  if (unwanted) return noAnswer({ id: row.refund_of });
  // Still due. The same request again, under the same key.
  if (!await claimRow(db, row)) return inFlight();
  const r = await sendRefund(env, orderId, row);
  return r.outcome_unknown ? r : null;
}

/**
 * Make sure an unpaid PaymentIntent can never be paid. Null once that is
 * certain or it turns out to have been paid, which is recorded.
 */
async function endIntent(env, orderId, row, known = null) {
  if (!row?.stripe_id || row.status === 'succeeded' || row.error_code === 'called_off') return null;
  const db = env.DB;
  const seen = known ? { ok: true, intent: known } : await readIntent(env, row.stripe_id);
  if (!seen.ok || seen.intent.status === 'processing') return noAnswer({ id: row.stripe_id, error: seen.error });
  if (seen.intent.status === 'succeeded') {
    await recordIntent(db, orderId, row, seen.intent);
    return null;
  }
  if (seen.intent.status !== 'canceled') {
    const off = await cancelPaymentIntent(env, row.stripe_id);
    // Refused can mean it was paid a moment ago. The next read will say.
    if (!off.ok) return noAnswer({ id: row.stripe_id, error: off.error });
  }
  await db.batch([
    db.prepare(
      `UPDATE payments SET status = 'failed', error_code = 'called_off', updated_at = datetime('now')
        WHERE stripe_id = ? AND kind IN (${CHARGES_SQL}) AND status != 'succeeded'`
    ).bind(row.stripe_id),
    ...deriveStatements(db, orderId),
  ]);
  return null;
}

/* -------------------------------------------------------------- charges -- */

/**
 * What has to be true of the order, at the instant of the write, for a
 * charge to go out. `?` is the total the charge was worked out from.
 */
const CHARGEABLE = {
  booking: "status != 'cancelled' AND booking_total_cents = ? AND booking_payment_status NOT IN ('settled_outside','not_required')",
  fuel: `status = 'delivered' AND settlement_method = 'card' AND fuel_total_cents = ?
         AND fuel_payment_status != 'settled_outside'`,
  cancellation_fee: "status = 'cancelled' AND cancellation_owed_cents = ?",
};

const DESCRIPTIONS = {
  booking: 'delivery', fuel: 'fuel', fuel_adjustment: 'fuel, corrected', cancellation_fee: 'late cancellation fee',
};

const AGAIN = Symbol('something changed; look again');

/**
 * One attempt to collect `amount` towards `total`. Returns a result, or
 * AGAIN when what it was about to do is no longer known to be right.
 */
async function attempt(env, order, state, { kind, amount, total }) {
  const db = env.DB;
  const { purse } = state;
  const allowed = CHARGEABLE[purse];
  const card = order.stripe_payment_method_id;
  const offSession = kind !== 'booking';

  // The last try may have left a PaymentIntent that can still be paid.
  // Use it again, or be certain it is dead, before there is another one.
  const last = state.lastCharge;
  let reuse = null;
  if (last?.stripe_id && last.status !== 'succeeded' && last.error_code !== 'called_off') {
    const seen = await readIntent(env, last.stripe_id);
    if (!seen.ok || seen.intent.status === 'processing') return noAnswer({ id: last.stripe_id, error: seen.error });
    const pi = seen.intent;
    const same = pi.amount === amount && last.kind === kind;
    if (pi.status === 'succeeded') {
      await recordIntent(db, order.id, last, pi);
      return AGAIN;
    }
    if (same && !offSession && pi.status === 'requires_action' && pi.payment_method === card) {
      return stop('authentication_required', 'Your bank needs you to approve this payment.', {
        id: pi.id, status: pi.status, requires_action: true, client_secret: pi.client_secret,
      });
    }
    if (same && ['requires_payment_method', 'requires_confirmation'].includes(pi.status)) reuse = pi.id;
    else {
      const blocked = await endIntent(env, order.id, last, pi);
      return blocked ?? AGAIN;
    }
  }

  const n = state.nextAttempt(kind);
  const row = {
    id: newId(), kind, amount_cents: amount, payment_method_id: card, stripe_id: reuse,
    idempotency_key: `fitzy:${kind}:${order.id}:${n}`,
  };
  try {
    const [inserted] = await db.batch([
      db.prepare(
        `INSERT INTO payments (id, user_id, order_id, kind, attempt, amount_cents, status,
                               payment_method_id, stripe_id, idempotency_key)
         SELECT ?, user_id, id, ?, ?, ?, 'pending', ?, ?, ? FROM orders
          WHERE id = ? AND ${allowed} AND ${UNCHANGED(purse)}`
      ).bind(row.id, kind, n, amount, card, reuse, row.idempotency_key,
        order.id, total, order.id, state.token),
      ...deriveStatements(db, order.id),
    ]);
    if (!inserted.meta.changes) return AGAIN;
  } catch (e) {
    if (isDuplicate(e)) return inFlight();
    throw e;
  }

  const unknown = async (r) => {
    await db.batch([closeRow(db, row.id, 'unknown', { error: r.error }), ...deriveStatements(db, order.id)]);
    return noAnswer({ id: row.stripe_id, error: r.error });
  };

  if (!row.stripe_id) {
    const made = await createIntent(env, {
      kind: row.kind, orderId: order.id, customerId: order.stripe_customer_id,
      amountCents: row.amount_cents, idempotencyKey: `${row.idempotency_key}:create`,
      description: `Fitzy ${DESCRIPTIONS[row.kind]} ${order.delivery_date}`,
    });
    if (!made.ok) {
      if (made.outcome_unknown) return unknown(made);
      await db.batch(notCollectedStatements(db, order.id, row.id, 'failed', made.error));
      return made;
    }
    row.stripe_id = made.id;
    // The id is written down, and the order looked at once more, before
    // anything is charged.
    const [kept] = await db.batch([
      db.prepare(
        `UPDATE payments SET stripe_id = ?, updated_at = datetime('now')
          WHERE id = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND ${allowed})`
      ).bind(made.id, row.id, order.id, total),
      ...deriveStatements(db, order.id),
    ]);
    if (!kept.meta.changes) {
      await db.batch(notCollectedStatements(db, order.id, row.id, 'failed', 'never_sent'));
      return AGAIN;
    }
  }

  const sent = await confirmCharge(env, row.stripe_id, {
    paymentMethodId: row.payment_method_id, offSession, idempotencyKey: `${row.idempotency_key}:confirm`,
  });
  if (sent.ok) {
    await db.batch(collectedStatements(db, order.id, sent.id, sent.amount_cents));
    return sent;
  }
  if (sent.outcome_unknown || sent.status === 'processing') return unknown(sent);
  if (sent.status === 'requires_action') {
    await db.batch(notCollectedStatements(db, order.id, row.id, 'requires_action', sent.error));
    return sent;
  }
  // Refused. The refusal carries the intent when it is about the card; if it
  // does not, ask, rather than take the refusal's word for where it stands.
  if (!sent.status) {
    const seen = await readIntent(env, row.stripe_id);
    if (!seen.ok) return unknown(seen);
    if (seen.intent.status === 'processing') return unknown({ error: null });
    if (['succeeded', 'requires_action'].includes(seen.intent.status)) {
      await recordIntent(db, order.id, row, seen.intent);
      return AGAIN;
    }
  }
  await db.batch(notCollectedStatements(db, order.id, row.id, 'failed',
    sent.status === 'canceled' ? 'called_off' : sent.error));
  return sent;
}

/**
 * Collect what an order owes. `decide(order, state)` says what that is once
 * every earlier attempt has an answer: { kind, amount, total } or a result.
 */
async function collect(env, orderId, purse, refuse, decide) {
  const db = env.DB;
  let fresh = false;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const order = await loadOrder(db, orderId);
    if (!order) return noOrder();
    const no = refuse(order);
    if (no) {
      // Cancelled before we got here, or while we were being answered. There
      // may be money to give back, or a charge that could still be paid.
      return no.error === 'order_cancelled'
        ? { ...no, settled: await settleIfCancelled(env, orderId) } : no;
    }

    const state = await readPurse(db, orderId, purse);
    if (state.open) {
      const blocked = await answer(env, orderId, state.open);
      if (blocked) return blocked;
      continue;
    }
    const want = decide(order, state);
    if (!want.kind) {
      // Every status is worked out again here, so a total that ops changed
      // is reflected even when there is nothing to charge.
      await db.batch([
        ...(want.error === 'no_card' && PURSES[purse].columns
          ? [db.prepare(`UPDATE orders SET ${PURSES[purse].columns.error} = 'no_card' WHERE id = ?`).bind(orderId)] : []),
        ...deriveStatements(db, orderId),
      ]);
      return want;
    }
    if (state.holdings.length && !fresh) {
      // Some was collected before, so what is short depends on what has gone
      // back. A refund can bounce, or be made by hand, without us hearing.
      const blocked = await syncRefunds(env, orderId, purse, state.holdings);
      if (blocked) return blocked;
      fresh = true;
      continue;
    }

    const result = await attempt(env, order, state, want);

    // Cancelled while Stripe was answering. Whatever happened, undo it.
    if (purse !== 'cancellation_fee' && result !== AGAIN && !result.outcome_unknown) {
      const settled = await settleIfCancelled(env, orderId);
      if (settled) return orderCancelled({ settled });
    }
    if (result !== AGAIN) return result;
  }
  return orderChanged();
}

const needsCard = (order) => !order.stripe_customer_id || !order.stripe_payment_method_id;

/** Charge fees and tip when the booking is placed. */
export async function chargeBookingForOrder(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  return collect(env, orderId, 'booking', (order) => {
    if (['settled_outside', 'not_required'].includes(order.booking_payment_status)) return done(order.booking_payment_status);
    return order.status === 'cancelled' ? orderCancelled() : null;
  }, (order, s) => {
    const total = order.booking_total_cents;
    if (s.refunded > 0) return stop('already_refunded', 'This charge has already been refunded.');
    if (s.captured > 0) {
      return s.captured === total
        ? done('succeeded', s.holdings[0].id, { already: true, amount_cents: s.captured })
        : amountChanged(s.captured, total);
    }
    if (total === 0) return done('not_required');
    if (total < MIN_CHARGE_CENTS) return done('below_minimum');
    if (needsCard(order)) return noCard();
    return { kind: 'booking', amount: total, total };
  });
}

const fuelTarget = (order) => {
  if (order.status === 'delivered' && order.fuel_total_cents != null) {
    // 'mixed' is cash for the fuel and card for the booking. That and
    // 'cash' both mean the fuel is already in Justin's hand.
    return order.settlement_method === 'card' ? order.fuel_total_cents : 0;
  }
  return order.status === 'cancelled' || order.status === 'no_access' ? 0 : null;
};

const collectFuel = (env, orderId, correcting) => collect(env, orderId, 'fuel', (order) => {
  if (order.fuel_payment_status === 'settled_outside') return done('settled_outside');
  if (order.status === 'cancelled') return orderCancelled();
  return order.status !== 'delivered' || order.fuel_total_cents == null
    ? stop('not_settled', 'Record the gallons before charging for fuel.') : null;
}, (order, s) => {
  const total = fuelTarget(order);
  const short = total - s.collected;
  const settled = s.held <= total && short < MIN_CHARGE_CENTS;
  if (s.captured > 0 && !settled && !correcting && !(s.collected === 0 && s.held <= 0)) {
    return amountChanged(s.held, total);
  }
  if (settled || short <= 0) {
    if (s.captured > 0) {
      return done(correcting ? 'settled' : 'succeeded', s.holdings.at(-1).id, { already: true, amount_cents: s.held });
    }
    return done(total === 0 ? 'not_required' : 'below_minimum');
  }
  if (needsCard(order)) return noCard();
  // The gallons went up after the first payment: collect the difference.
  return { kind: s.collected > 0 ? 'fuel_adjustment' : 'fuel', amount: short, total };
});

/** Charge the fuel after ops settles the delivery. Also the retry. */
export async function chargeFuelForOrder(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  return collectFuel(env, orderId, false);
}

/**
 * Collect the part of a late fee that the booking did not cover.
 *
 * `cancellation_owed_cents` is set when a member's covered visit, which had
 * nothing to pay at booking, is cancelled late.
 */
export async function chargeCancellationFee(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  return collect(env, orderId, 'cancellation_fee', (order) => (order.status === 'cancelled'
    ? null : stop('order_not_cancelled', 'This order is not cancelled.')), (order, s) => {
    const owed = order.cancellation_owed_cents ?? 0;
    if (s.captured > 0) {
      return done('succeeded', s.holdings[0].id, { already: true, amount_cents: s.captured });
    }
    if (owed === 0) return done('nothing_due');
    if (owed < MIN_CHARGE_CENTS) return done('below_minimum');
    if (needsCard(order)) return noCard();
    return { kind: 'cancellation_fee', amount: owed, total: owed };
  });
}

/* --------------------------------------------------------------- refunds -- */

/** Send the refund a row describes, and write down what came back. */
async function sendRefund(env, orderId, row) {
  const db = env.DB;
  const r = await refund(env, {
    paymentIntentId: row.refund_of, amountCents: row.amount_cents, orderId,
    paymentId: row.id, idempotencyKey: row.idempotency_key,
  });
  await db.batch([
    closeRow(db, row.id, r.ok ? 'succeeded' : r.outcome_unknown ? 'unknown' : 'failed',
      { stripeId: r.id, error: r.ok ? null : r.error }),
    ...deriveStatements(db, orderId),
  ]);
  return r.outcome_unknown ? noAnswer(r) : r;
}

/**
 * Give money back until only the right amount is held.
 *
 * `decide(order, state)` returns { keep, guard, binds } or a result. What
 * has already gone back is read from Stripe first, so a refund somebody made
 * in the dashboard is not made twice. Each charge gives back at most its own
 * money, so it can take more than one.
 */
async function giveBack(env, orderId, purse, decide) {
  const db = env.DB;
  const refused = new Set();
  let fresh = false;
  let sent = 0;
  let lastId = null;

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const order = await loadOrder(db, orderId);
    const state = await readPurse(db, orderId, purse);
    if (state.open) {
      const blocked = await answer(env, orderId, state.open);
      if (blocked) return blocked;
      continue;
    }
    const want = decide(order, state);
    if (want.keep === undefined) return want;
    const excess = state.held - want.keep;
    if (excess <= 0) {
      await db.batch([
        ...deriveStatements(db, orderId),
        // It went through in the end, so nobody has to look at it.
        db.prepare(
          `UPDATE payment_reviews SET resolved_at = datetime('now')
            WHERE reason = 'refund_blocked' AND stripe_id = ? AND resolved_at IS NULL`
        ).bind(state.holdings[0]?.id ?? ''),
      ]);
      return done('succeeded', lastId, sent ? { amount_cents: sent } : { already: true, amount_cents: state.refunded });
    }
    if (!fresh) {
      const blocked = await syncRefunds(env, orderId, purse, state.holdings);
      if (blocked) return blocked;
      fresh = true;
      continue;
    }

    const from = state.holdings
      .map((h) => ({ id: h.id, left: h.captured - h.refunded }))
      .filter((h) => h.left > 0 && !refused.has(h.id))
      .sort((a, b) => b.left - a.left)[0];
    if (!from) {
      await reviewStatement(db, {
        reason: 'refund_blocked', orderId, stripeId: state.holdings[0].id, expected: excess, actual: sent, reopen: true,
      }).run();
      return stop(refused.size ? 'refund_refused' : 'exceeds_refundable', 'We could not return all of this automatically. Call us and we will sort it out.',
        { amount_cents: sent, left_cents: excess });
    }

    const kind = PURSES[purse].refund;
    const n = state.nextAttempt(kind);
    const row = {
      id: newId(), kind, refund_of: from.id, amount_cents: Math.min(excess, from.left),
      idempotency_key: `fitzy:${kind}:${orderId}:${n}`,
    };
    try {
      const res = await db.prepare(
        `INSERT INTO payments (id, user_id, order_id, kind, attempt, amount_cents, status, idempotency_key, refund_of)
         SELECT ?, user_id, id, ?, ?, ?, 'pending', ?, ? FROM orders
          WHERE id = ? AND ${want.guard} AND ${UNCHANGED(purse)}`
      ).bind(row.id, kind, n, row.amount_cents, row.idempotency_key, row.refund_of,
        orderId, ...want.binds, orderId, state.token).run();
      if (!res.meta.changes) continue;
    } catch (e) {
      if (isDuplicate(e)) return inFlight();
      throw e;
    }
    const r = await sendRefund(env, orderId, row);
    if (r.outcome_unknown) return r;
    if (r.ok) { sent += row.amount_cents; lastId = r.id; } else {
      // Stripe will not refund this charge. Look again, then try another.
      refused.add(from.id);
      fresh = false;
    }
  }
  return orderChanged();
}

/**
 * Settle the booking charge on a cancelled order.
 *
 * Returns `cancellation_refund_cents`, stored on the order when it was
 * cancelled and not second-guessed here, less anything already given back.
 * With nothing stored (cancelled from the ops dashboard) it is the full
 * booking total. If the booking was never paid, the pending charge is
 * called off instead. Writes `refund_status`. Safe to repeat.
 */
export async function refundBookingForCancellation(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const db = env.DB;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const order = await loadOrder(db, orderId);
    if (!order) return noOrder();
    if (order.status !== 'cancelled') return stop('order_not_cancelled', 'Cancel the order first.');
    if (order.booking_payment_status === 'settled_outside') return done('settled_outside');

    const state = await readPurse(db, orderId, 'booking');
    if (state.captured > 0) {
      const due = order.cancellation_refund_cents ?? order.booking_total_cents;
      if (due === 0) {
        await db.batch(deriveStatements(db, orderId));
        return done('nothing_due');
      }
      return giveBack(env, orderId, 'booking', (o, s) => ({
        keep: mayKeep(o, 'booking', s.captured),
        guard: "status = 'cancelled' AND COALESCE(cancellation_refund_cents, booking_total_cents) = ?",
        binds: [due],
      }));
    }

    const blocked = state.open
      ? await answer(env, orderId, state.open)
      : await endIntent(env, orderId, state.lastCharge);
    if (blocked) return blocked;
    if (state.open) continue;

    const res = await db
      .prepare(
        `UPDATE orders
            SET booking_payment_status = CASE WHEN booking_payment_status = 'not_required' THEN 'not_required' ELSE 'cancelled' END,
                booking_payment_error = NULL, refund_status = 'not_applicable'
          WHERE id = ? AND status = 'cancelled' AND ${UNCHANGED('booking')}`
      )
      .bind(orderId, orderId, state.token)
      .run();
    if (res.meta.changes) return done('nothing_charged');
  }
  return orderChanged();
}

/**
 * Give up on a booking whose payment did not go through.
 *
 * Not a cancellation: there was never a paid booking, so there is no fee
 * and no policy. The pending charge is called off, and if it turns out the
 * money moved after all, every cent goes back. Mark the order cancelled
 * first, so nothing can charge it again.
 *
 * Refused unless a charge was tried and never succeeded, and refused once the
 * order has been cancelled on its terms. A paid booking has terms, and so
 * does a member's covered visit with nothing to pay; this must not be a way
 * around either.
 */
export async function abandonBooking(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const res = await env.DB
    .prepare(
      `UPDATE orders
          SET cancellation_refund_cents = booking_total_cents, cancellation_fee_cents = 0,
              cancellation_owed_cents = 0
        WHERE id = ? AND status = 'cancelled'
          AND cancellation_fee_cents = 0 AND COALESCE(cancellation_owed_cents, 0) = 0
          AND (${lastOf(PURSES.booking.charges, 'id')} IS NOT NULL OR booking_payment_error = 'no_card')
          AND ${held('booking', 'captured')} = 0`
    )
    .bind(orderId)
    .run();
  if (res.meta.changes) return refundBookingForCancellation(env, orderId);
  const order = await loadOrder(env.DB, orderId);
  if (!order) return noOrder();
  if (order.status !== 'cancelled') return stop('order_not_cancelled', 'Cancel the order first.');
  const { captured } = await readPurse(env.DB, orderId, 'booking');
  if (captured === 0) return stop('not_abandonable', 'This booking has cancellation terms, so they apply.');
  // Asked again about one this already gave up on.
  if (order.cancellation_refund_cents === order.booking_total_cents) {
    return refundBookingForCancellation(env, orderId);
  }
  return stop('already_paid', 'This booking was paid for, so its cancellation terms apply.');
}

/** Refund fuel until no more is held than the order now asks for. */
const giveBackFuel = (env, orderId) => giveBack(env, orderId, 'fuel', (order) => {
  const target = fuelTarget(order);
  return target === null
    ? stop('not_settled', 'Record the gallons before charging for fuel.')
    : {
        keep: target,
        guard: 'status IS ? AND settlement_method IS ? AND fuel_total_cents IS ?',
        binds: [order.status, order.settlement_method, order.fuel_total_cents],
      };
});

/**
 * Make the fuel charged match the fuel owed.
 *
 * For when the gallons were corrected after the card was charged, it was
 * switched to cash, or a paid delivery was reopened and never made. Refunds
 * the excess, or charges the shortfall as a payment of its own.
 */
export async function settleFuelDifference(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const order = await loadOrder(env.DB, orderId);
  if (!order) return noOrder();
  if (order.fuel_payment_status === 'settled_outside') return done('settled_outside');
  if (fuelTarget(order) === null) return stop('not_settled', 'Record the gallons before charging for fuel.');

  const back = await giveBackFuel(env, orderId);
  if (!back.ok) return back;
  if (fuelTarget(order) === 0) {
    // Nothing is owed on the card, so a declined charge must not come back.
    const { lastCharge } = await readPurse(env.DB, orderId, 'fuel');
    return await endIntent(env, orderId, lastCharge) ?? back;
  }
  const charged = await collectFuel(env, orderId, true);
  return charged.ok && charged.already && back.amount_cents && !back.already ? back : charged;
}

/**
 * If this order has been cancelled, undo whatever it was charged. Null when
 * it has not. Run after any news of a payment, because a customer can
 * cancel while the money is moving.
 *
 * The usual result, taken from whichever part did not go well, plus each
 * part's own under `booking` and `fuel` (null when no fuel was ever charged).
 */
export async function settleIfCancelled(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED, booking: null, fuel: null };
  const order = await loadOrder(env.DB, orderId);
  if (order?.status !== 'cancelled') return null;
  const booking = await refundBookingForCancellation(env, orderId);
  const { rows } = await readPurse(env.DB, orderId, 'fuel');
  const fuel = rows.length ? await settleFuelDifference(env, orderId) : null;
  const parts = [booking, fuel].filter(Boolean);
  // No answer comes first: while one part has none, neither is finished.
  const bad = parts.find((p) => p.outcome_unknown) ?? parts.find((p) => !p.ok);
  return bad ? { ...bad, booking, fuel } : done('settled', null, { booking, fuel });
}

/* ------------------------------------------------------- what is owed -- */

// Every order with what its fuel should have cost the card and what we hold.
const FUEL = `SELECT o.*, ${FUEL_TARGET} AS target,
    (SELECT COALESCE(SUM(h.captured - h.refunded), 0) FROM payment_holdings h
      WHERE h.order_id = o.id AND h.purse = 'fuel') AS fuel_held,
    (SELECT COALESCE(SUM(h.captured - h.refunded + h.by_hand), 0) FROM payment_holdings h
      WHERE h.order_id = o.id AND h.purse = 'fuel') AS fuel_collected
  FROM orders o`;
// 'not_charged' is owed too: a delivery nobody then charged is owed just as
// much as a declined one. So is one that was paid and then corrected upwards.
const FUEL_OWED = `fuel_payment_status != 'settled_outside' AND target - fuel_collected >= ${MIN_CHARGE_CENTS}`;
// Over here, and Stripe has not said it is over there. Our own cancel flag is
// not proof of anything: only stripe_ended_at is.
const MAY_STILL_BILL = `(m.status = 'cancelled' AND m.stripe_subscription_id IS NOT NULL
  AND m.stripe_ended_at IS NULL)`;
const JOIN_OPEN = (m) => `EXISTS (SELECT 1 FROM payments p WHERE p.membership_id = ${m}.id
  AND p.kind = 'subscription' AND p.status IN ('pending','unknown'))`;
// Read from the money, so an order whose refund was never started counts too.
const BACK_DUE = `(COALESCE(o.cancellation_refund_cents, o.booking_total_cents)
  - (SELECT COALESCE(SUM(h.refunded), 0) FROM payment_holdings h WHERE h.order_id = o.id AND h.purse = 'booking'))`;
const REFUND_DUE = `(o.status = 'cancelled' AND ${BACK_DUE} > 0 AND (COALESCE(o.refund_status, '') IN ('due','failed')
  OR (o.booking_payment_status != 'settled_outside'
      AND EXISTS (SELECT 1 FROM payment_holdings h WHERE h.order_id = o.id AND h.purse = 'booking'))))`;
const FUEL_OVER = "fuel_payment_status != 'settled_outside' AND target IS NOT NULL AND fuel_held > target";

/**
 * Where one order's fuel money stands, worked out from the money.
 *
 * For anything that shows or decides on it. `fuel_payment_status` is written
 * when a payment function runs, so between ops correcting the gallons and the
 * difference being settled it can still say 'paid'.
 *
 *   total_cents  what the card should pay, or null while that is not known
 *   held_cents   what the card has paid, less everything returned
 *   owed_cents   still to collect from the customer
 *   over_cents   to give back to them
 *   state        processing | settled_outside | not_settled | reopened |
 *                owed | failed | over | paid | nothing_due
 */
export async function fuelState(db, orderId) {
  const o = await db
    .prepare(
      `SELECT f.*, EXISTS (SELECT 1 FROM payments p WHERE p.order_id = f.id AND p.kind IN (${purseKinds('fuel')})
                            AND p.status IN ('pending','unknown')) AS unanswered
         FROM (${FUEL}) f WHERE f.id = ?`
    )
    .bind(orderId)
    .first();
  if (!o) return null;
  const known = o.target !== null && o.fuel_payment_status !== 'settled_outside';
  const short = known ? o.target - o.fuel_collected : 0;
  const owed = short >= MIN_CHARGE_CENTS ? short : 0;
  const over = known ? Math.max(0, o.fuel_held - o.target) : 0;
  const state = o.fuel_payment_status === 'settled_outside' ? 'settled_outside'
    : o.unanswered ? 'processing'
      : o.target === null ? (o.fuel_held > 0 ? 'reopened' : 'not_settled')
        : over ? 'over'
          : owed ? (['failed', 'requires_action'].includes(o.fuel_payment_status) ? 'failed' : 'owed')
            : o.target > 0 ? 'paid' : 'nothing_due';
  return { state, total_cents: o.target, held_cents: o.fuel_held, owed_cents: owed, over_cents: over };
}

/** Fuel delivered and not fully paid for, oldest first. */
export async function unpaidFuel(db, limit = 50) {
  const { results } = await db
    .prepare(
      `SELECT f.id, f.delivery_date, f.fuel_total_cents, f.fuel_payment_status, f.fuel_payment_error,
              f.fuel_held AS collected_cents, f.target - f.fuel_collected AS owed_cents,
              u.first_name, u.last_name, u.phone
         FROM (${FUEL}) f JOIN users u ON u.id = f.user_id
        WHERE ${FUEL_OWED}
        ORDER BY f.delivery_date ASC, f.id ASC LIMIT ?`
    )
    .bind(limit)
    .all();
  return results.map((o) => ({
    ...o, fuel_total: centsToUsd(o.fuel_total_cents), owed: centsToUsd(o.owed_cents),
  }));
}

/** Payments that did not match what we asked for, for a person to sort out. */
export async function paymentsToReview(db, limit = 50) {
  const { results } = await db
    .prepare('SELECT * FROM payment_reviews WHERE resolved_at IS NULL ORDER BY id ASC LIMIT ?')
    .bind(limit)
    .all();
  return results;
}

/**
 * Everything about money that is not finished. If something is stuck and is
 * not in this list, that is a bug.
 *
 * `olderThanSeconds` leaves out what may still be on its way. Each entry has
 * a `reason` (docs/payments.md says what to do about each), whichever of
 * order_id, membership_id and stripe_id apply, amount_cents and since.
 *
 * `orderId` asks about one order, without reading the others.
 */
export async function paymentsNeedingAttention(db, { olderThanSeconds = 3600, limit = 200, orderId = null } = {}) {
  const old = (column) => `unixepoch('now') - unixepoch(${column}) >= ${Math.max(0, Math.trunc(olderThanSeconds))}`;
  const lastTouched = `(SELECT MAX(p.updated_at) FROM payments p WHERE p.order_id = o.id)`;
  const NEVER_PAID = `(o.booking_total_cents > 0 AND o.booking_payment_status != 'settled_outside'
    AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.kind = 'booking' AND p.status = 'succeeded'))`;
  // Separate queries, because D1 allows only a few terms in one UNION.
  const lists = await db.batch([
    `SELECT reason, order_id, membership_id, stripe_id, actual_cents AS amount_cents, created_at AS since
       FROM payment_reviews WHERE resolved_at IS NULL`,
    // One that Stripe agreed to end, on its last day, is only waiting for Stripe.
    `SELECT CASE WHEN m.cancel_at_period_end = 1 AND m.cycle_end >= date('now', '-3 days')
                 THEN 'subscription_ending' ELSE 'subscription_not_ended' END,
       NULL, m.id, m.stripe_subscription_id, m.price_cents, m.cancelled_at
       FROM memberships m WHERE ${MAY_STILL_BILL}`,
    `SELECT CASE m.cancel_wanted WHEN 1 THEN 'cancel_unconfirmed' ELSE 'resume_unconfirmed' END,
       NULL, m.id, m.stripe_subscription_id, m.price_cents, COALESCE(m.cancel_wanted_at, m.created_at)
       FROM memberships m WHERE m.cancel_wanted IS NOT NULL AND m.status != 'cancelled'
       AND ${old('COALESCE(m.cancel_wanted_at, m.created_at)')}`,
    `SELECT 'no_answer', order_id, membership_id, COALESCE(stripe_id, refund_of), amount_cents, created_at
       FROM payments WHERE status IN ('pending','unknown') AND ${old('created_at')}`,
    `SELECT 'booking_unpaid', o.id, NULL, o.stripe_booking_pi, o.booking_total_cents, ${lastTouched}
       FROM orders o WHERE o.status != 'cancelled'
       AND o.booking_total_cents >= ${MIN_CHARGE_CENTS}
       AND (o.booking_payment_status IN ('failed','requires_action','cancelled')
       OR (o.booking_payment_status = 'not_charged' AND COALESCE(o.settlement_method, '') != 'cash'))
       AND ${old(`COALESCE(${lastTouched}, o.created_at)`)}`,
    `-- The booking total moved after it was paid, or a refunded one is back on.
       SELECT 'booking_amount', o.id, NULL, o.stripe_booking_pi, o.collected - o.booking_total_cents, ${lastTouched}
       FROM (SELECT b.*, (SELECT SUM(h.captured - h.refunded + h.by_hand) FROM payment_holdings h
                           WHERE h.order_id = b.id AND h.purse = 'booking') AS collected FROM orders b) o
       WHERE o.status != 'cancelled' AND o.booking_payment_status != 'settled_outside'
       AND o.collected != o.booking_total_cents`,
    `-- Paid, then reopened. Nobody can say what is owed until it is closed.
       SELECT 'fuel_reopened', o.id, NULL, o.stripe_fuel_pi, o.fuel_held, ${lastTouched}
       FROM (${FUEL}) o WHERE o.target IS NULL AND o.fuel_held > 0`,
    `SELECT 'fuel_unpaid', o.id, NULL, o.stripe_fuel_pi, o.target - o.fuel_collected, COALESCE(${lastTouched}, o.delivered_at)
       FROM (${FUEL}) o WHERE ${FUEL_OWED} AND ${old(`COALESCE(${lastTouched}, o.delivered_at, o.created_at)`)}`,
    `SELECT 'fuel_overpaid', o.id, NULL, o.stripe_fuel_pi, o.fuel_held - o.target, ${lastTouched}
       FROM (${FUEL}) o WHERE ${FUEL_OVER} AND ${old(lastTouched)}`,
    `SELECT CASE WHEN o.refund_status = 'failed' THEN 'refund_failed' ELSE 'refund_due' END,
       o.id, NULL, o.stripe_booking_pi, ${BACK_DUE}, o.cancelled_at
       FROM orders o WHERE ${REFUND_DUE}
       AND ${old('COALESCE(o.cancelled_at, o.created_at)')}`,
    `SELECT 'cancelled_not_called_off', o.id, NULL, o.stripe_booking_pi, o.booking_total_cents, o.cancelled_at
       FROM orders o WHERE o.status = 'cancelled' AND NOT ${REFUND_DUE}
       AND o.booking_payment_status IN ('failed','requires_action')
       AND ${old('COALESCE(o.cancelled_at, o.created_at)')}`,
    // A booking that was never paid has terms nobody has decided to enforce.
    // Kept apart, with the whole fee, so that nobody chases it as a debt.
    `SELECT CASE WHEN ${NEVER_PAID} THEN 'late_fee_undecided' ELSE 'late_fee_unpaid' END,
       o.id, NULL, NULL, CASE WHEN ${NEVER_PAID} THEN MAX(o.cancellation_fee_cents, COALESCE(o.cancellation_owed_cents, 0))
                              ELSE o.cancellation_owed_cents END, o.cancelled_at
       FROM orders o WHERE o.status = 'cancelled'
       AND (COALESCE(o.cancellation_owed_cents, 0) >= ${MIN_CHARGE_CENTS}
         OR (o.cancellation_fee_cents > 0 AND ${NEVER_PAID}
             AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.kind = 'booking')))
       AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.kind = 'cancellation_fee'
       AND p.status IN ('succeeded','pending','unknown'))
       AND ${old('COALESCE(o.cancelled_at, o.created_at)')}`,
    `SELECT 'join_failed', NULL, m.id, NULL, m.price_cents, m.created_at
       FROM memberships m WHERE m.status = 'paused' AND m.stripe_subscription_id IS NULL
       AND COALESCE((SELECT p.status FROM payments p WHERE p.membership_id = m.id AND p.kind = 'subscription'
       ORDER BY p.rowid DESC LIMIT 1), 'failed') = 'failed'
       AND ${old('m.created_at')}`,
  ].map((sql) => db.prepare(`WITH found (reason, order_id, membership_id, stripe_id, amount_cents, since)
    AS (${sql}) SELECT * FROM found ${orderId === null ? '' : 'WHERE order_id = ?'}
    ORDER BY since LIMIT ?`).bind(...(orderId === null ? [] : [orderId]), limit)));
  return lists.flatMap((l) => l.results)
    .sort((a, b) => String(a.since ?? '').localeCompare(String(b.since ?? '')))
    .slice(0, limit);
}

/* ----------------------------------------------------------- the job -- */

/**
 * Finish what can be finished by asking Stripe. For a scheduled job; safe to
 * run at any time, as often as you like, and twice at once.
 *
 * It finds out what became of every request that had no answer, sends
 * refunds that are due, passes on cancellations Stripe has not confirmed, and
 * ends subscriptions that should not exist. It never charges anybody, and
 * never turns a renewal back on: both are for a person to start.
 *
 * A refund Stripe has refused is left alone. Asking again gets the same
 * answer, and it is in paymentsNeedingAttention for a person.
 */
export async function reconcilePending(env, db = env.DB, { limit = 20 } = {}) {
  const report = { checked: 0, settled: 0, waiting: 0, errors: 0 };
  if (!paymentsReady(env)) return { ...report, disabled: true };
  const on = { ...env, DB: db };

  const run = async (work) => {
    report.checked += 1;
    try {
      const r = await work();
      if (r?.outcome_unknown) report.waiting += 1; else report.settled += 1;
    } catch (e) {
      report.errors += 1;
      console.error(`[payments] reconcile: ${e?.message}`);
    }
  };
  const refusedLast = (kind) => `COALESCE((SELECT p.status = 'failed' AND p.error_code != 'never_sent'
      FROM payments p WHERE p.order_id = o.id AND p.kind = '${kind}' AND p.by_hand = 0
      ORDER BY p.rowid DESC LIMIT 1), 0)`;

  // At random, so a few that cannot be settled do not hold up the rest.
  const { results: orders } = await db
    .prepare(
      `SELECT o.id, o.status FROM (${FUEL}) o
        WHERE EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.status IN ('pending','unknown')
                        AND (p.status = 'unknown' OR unixepoch('now') - unixepoch(p.updated_at) >= ${IN_FLIGHT_SECONDS}))
           OR o.booking_payment_status = 'requires_action'
           OR (o.status = 'cancelled' AND o.booking_payment_status = 'failed')
           OR (${REFUND_DUE} AND COALESCE(o.refund_status, 'due') != 'failed')
           OR (${FUEL_OVER} AND NOT ${refusedLast('fuel_refund')})
        ORDER BY random() LIMIT ?`
    )
    .bind(limit)
    .all();
  for (const o of orders) {
    await run(async () => {
      for (const purse of Object.keys(PURSES)) {
        const { open, lastCharge } = await readPurse(db, o.id, purse);
        // An approval may have been given without us hearing.
        const ask = open ?? (lastCharge?.status === 'requires_action' ? lastCharge : null);
        const blocked = ask && await answer(on, o.id, ask);
        if (blocked) return blocked;
      }
      if (o.status === 'cancelled') {
        return settleIfCancelled(on, o.id);
      }
      // Asked again: an answer above may be what put it over.
      const over = await db.prepare(`SELECT 1 AS n FROM (${FUEL}) o WHERE o.id = ? AND ${FUEL_OVER}`).bind(o.id).first();
      return over ? giveBackFuel(on, o.id) : null;
    });
  }

  const { results: joins } = await db
    .prepare(
      `SELECT DISTINCT membership_id AS id FROM payments
        WHERE kind = 'subscription' AND status IN ('pending','unknown') ORDER BY random() LIMIT ?`
    )
    .bind(limit)
    .all();
  for (const m of joins) {
    await run(async () => await answerJoin(on, m.id) ?? await closeUnstarted(db, m.id) ?? afterJoin(on, m.id));
  }

  // Asked for and not confirmed; or past its last day with no word from
  // Stripe of a renewal or an end.
  const { results: changes } = await db
    .prepare(
      `SELECT m.id FROM memberships m
        WHERE m.status != 'cancelled' AND ${LEASE_FREE} AND NOT ${JOIN_OPEN('m')}
          AND (m.cancel_wanted IS NOT NULL
            OR (m.stripe_subscription_id IS NOT NULL AND m.cycle_end < date('now', '-2 days')))
        ORDER BY random() LIMIT ?`
    )
    .bind(limit)
    .all();
  for (const m of changes) await run(async () => await closeUnstarted(db, m.id) ?? syncMembership(on, m.id));

  const { results: orphans } = await db
    .prepare(`SELECT m.id FROM memberships m WHERE ${MAY_STILL_BILL} ORDER BY random() LIMIT ?`)
    .bind(limit)
    .all();
  for (const m of orphans) await run(() => endOrphanedSubscription(on, m.id));

  return report;
}

/* --------------------------------------------------------- card on file -- */

/** The user's Stripe customer id, created and stored on first use. */
export async function customerFor(env, user) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const r = await ensureCustomer(env, user);
  if (r.ok && r.id !== user.stripe_customer_id) {
    await env.DB
      .prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ? AND stripe_customer_id IS NULL')
      .bind(r.id, user.id)
      .run();
  }
  return r;
}

const superseded = () => stop('superseded', 'You have changed your card since then.');

/**
 * Make a card the one on file.
 *
 * Called when the browser finishes and again when the webhook arrives, in
 * either order. What the card is, and whose, comes from Stripe and never
 * from the request. `setUpAt` is when its SetupIntent was created: a card
 * loses to one set up later, however late the news of it arrives.
 */
export async function adoptCard(env, user, paymentMethodId, setUpAt) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const db = env.DB;
  if (!Number.isInteger(setUpAt)) return stop('not_your_card', 'That card could not be saved. Please add it again.');

  const pm = await retrievePaymentMethod(env, paymentMethodId);
  if (!pm.ok) return pm;
  if (!user.stripe_customer_id || pm.customer !== user.stripe_customer_id) {
    return stop('not_your_card', 'That card could not be saved. Please add it again.');
  }
  if (pm.type !== 'card') return stop('not_a_card', 'Please use a card.');

  const old = user.stripe_payment_method_id;
  if (user.card_set_at > setUpAt) {
    if (pm.id !== old) await detachPaymentMethod(env, pm.id);
    return superseded();
  }

  const set = await setDefaultPaymentMethod(env, {
    customerId: user.stripe_customer_id, paymentMethodId: pm.id,
  });
  if (!set.ok) return set;

  const res = await db
    .prepare(
      `UPDATE users
          SET stripe_payment_method_id = ?, card_brand = ?, card_last4 = ?, card_set_at = ?
        WHERE id = ? AND stripe_customer_id = ? AND (card_set_at IS NULL OR card_set_at <= ?)`
    )
    .bind(pm.id, pm.brand, pm.last4, setUpAt, user.id, user.stripe_customer_id, setUpAt)
    .run();
  if (!res.meta.changes) {
    // A newer card was saved while this one was being looked up. Put the
    // newer one back as the default at Stripe too.
    const now = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
    if (now.stripe_payment_method_id) {
      await setDefaultPaymentMethod(env, {
        customerId: now.stripe_customer_id, paymentMethodId: now.stripe_payment_method_id,
      });
    }
    return superseded();
  }

  // One card on file. A leftover is untidy, not harmful, so failing to
  // detach it does not fail the save.
  if (old && old !== pm.id) await detachPaymentMethod(env, old);
  return done('saved', pm.id, { brand: pm.brand, last4: pm.last4 });
}

/** Why this card cannot be removed right now, or null. */
export async function cardInUse(db, userId) {
  const live = await db
    .prepare(
      `SELECT delivery_date FROM orders
        WHERE user_id = ? AND status IN (${LIVE_ORDER_STATUSES.map(() => '?').join(',')})
        ORDER BY delivery_date ASC LIMIT 1`
    )
    .bind(userId, ...LIVE_ORDER_STATUSES)
    .first();
  if (live) {
    return `This card pays for the fuel on your ${live.delivery_date} delivery. `
      + 'You can replace it, or remove it once that delivery is done.';
  }

  const owed = await db
    .prepare(`SELECT 1 AS n FROM (${FUEL}) WHERE user_id = ? AND ${FUEL_OWED} LIMIT 1`)
    .bind(userId)
    .first();
  if (owed) return 'There is fuel from a past delivery still to be paid. You can replace this card instead.';

  const member = await db
    .prepare(
      `SELECT 1 AS n FROM memberships
        WHERE user_id = ? AND status IN ('active','past_due') AND cancel_at_period_end = 0
        LIMIT 1`
    )
    .bind(userId)
    .first();
  if (member) return 'Your membership renews on this card. You can replace it, or cancel the membership first.';

  return null;
}

export async function removeCard(env, user) {
  if (!paymentsReady(env)) return { ...DISABLED };
  if (!user.stripe_payment_method_id) return done('none');
  const r = await detachPaymentMethod(env, user.stripe_payment_method_id);
  if (!r.ok) return r;
  await env.DB
    .prepare(
      // Stamped, not cleared: a late event about an older card must not
      // bring a card back after the customer took it off.
      `UPDATE users
          SET stripe_payment_method_id = NULL, card_brand = NULL, card_last4 = NULL,
              card_set_at = unixepoch('now')
        WHERE id = ? AND stripe_payment_method_id = ?`
    )
    .bind(user.id, user.stripe_payment_method_id)
    .run();
  return done('removed');
}

/* ----------------------------------------------------------- membership -- */

/** Stripe's vocabulary to ours. */
export function membershipStatus(stripeStatus) {
  return {
    active: 'active', trialing: 'active',
    past_due: 'past_due', unpaid: 'past_due', incomplete: 'past_due',
    canceled: 'cancelled', incomplete_expired: 'cancelled',
    paused: 'paused',
  }[stripeStatus] ?? null;
}

/**
 * A Stripe period as our cycle dates. Stripe's end is the instant the next
 * period starts; `cycle_end` is the last day that still counts.
 */
export const cycleFrom = (startSeconds, endSeconds) => ({
  cycle_start: serviceDate(new Date(startSeconds * 1000)),
  cycle_end: addDays(serviceDate(new Date(endSeconds * 1000)), -1),
});

const loadMembership = (db, id) => db
  .prepare(
    `SELECT m.*, p.slug AS plan_slug, p.name AS plan_name,
            u.stripe_customer_id AS user_customer_id, u.stripe_payment_method_id
       FROM memberships m
       JOIN plans p ON p.id = m.plan_id
       JOIN users u ON u.id = m.user_id
      WHERE m.id = ?`
  )
  .bind(id)
  .first();

const lastJoin = (db, membershipId) => db
  .prepare(`SELECT ${ROW} FROM payments WHERE membership_id = ? AND kind = 'subscription' ORDER BY rowid DESC LIMIT 1`)
  .bind(membershipId)
  .first();

/**
 * Tie a subscription to its membership. If the member had already asked to
 * cancel, by whatever route, that is now something Stripe has to be told.
 */
export const attachStatement = (db, subscriptionId, membershipId, customerId = null) => db
  .prepare(
    `UPDATE memberships
        SET stripe_subscription_id = ?, stripe_customer_id = COALESCE(?, stripe_customer_id),
            cancel_wanted = CASE WHEN cancel_at_period_end = 1 THEN COALESCE(cancel_wanted, 1) ELSE cancel_wanted END,
            cancel_wanted_at = CASE WHEN cancel_at_period_end = 1 THEN COALESCE(cancel_wanted_at, datetime('now')) ELSE cancel_wanted_at END,
            cancel_at_period_end = 0
      WHERE id = ? AND stripe_subscription_id IS NULL`
  )
  .bind(subscriptionId, customerId, membershipId);

/** Stripe says it is over. The one thing that closes the matter. */
export const endedStatement = (db, sub) => db
  .prepare(
    `UPDATE memberships
        SET status = 'cancelled', stripe_ended_at = COALESCE(stripe_ended_at, datetime(?, 'unixepoch')),
            cancelled_at = COALESCE(cancelled_at, datetime(?, 'unixepoch')),
            cancel_wanted = NULL, change_lease = NULL, change_lease_at = NULL
      WHERE stripe_subscription_id = ?`
  )
  .bind(...Array(2).fill(sub.ended_at ?? Math.floor(Date.now() / 1000)), sub.id);

const isOver = (sub) => membershipStatus(sub.status) === 'cancelled';

/** A subscription exists for this membership. Record it, whatever state we are in. */
async function recordJoin(db, m, sub) {
  const cycle = sub.period_start && sub.period_end
    ? cycleFrom(sub.period_start, sub.period_end)
    : { cycle_start: m.cycle_start, cycle_end: m.cycle_end };
  await db.batch([
    db.prepare(
      `UPDATE payments SET status = 'succeeded', stripe_id = ?, error_code = NULL, updated_at = datetime('now')
        WHERE membership_id = ? AND kind = 'subscription' AND status IN ('pending','unknown')`
    ).bind(sub.id, m.id),
    attachStatement(db, sub.id, m.id, m.user_customer_id),
    db.prepare(
      `UPDATE memberships SET status = ?, cycle_start = ?, cycle_end = ?
        WHERE id = ? AND status = 'paused' AND stripe_subscription_id = ?`
    ).bind(membershipStatus(sub.status) ?? m.status, cycle.cycle_start, cycle.cycle_end, m.id, sub.id),
    // It already has another one, so this is one too many.
    db.prepare(
      `INSERT INTO payment_reviews (reason, membership_id, stripe_id, actual_cents)
       SELECT 'unexpected_subscription', id, ?, price_cents FROM memberships
        WHERE id = ? AND stripe_subscription_id != ?
       ON CONFLICT (reason, stripe_id) DO NOTHING`
    ).bind(sub.id, m.id, sub.id),
  ]);
  return { ...sub, ...cycle };
}

/**
 * Once a subscription is known: carry out whatever was asked for while it was
 * not. Null when there was nothing.
 */
async function afterJoin(env, membershipId) {
  const m = await loadMembership(env.DB, membershipId);
  if (m.status === 'cancelled') return endOrphanedSubscription(env, membershipId);
  return m.stripe_subscription_id && m.cancel_wanted !== null ? syncMembership(env, membershipId) : null;
}

async function finishJoin(env, membershipId, result) {
  await afterJoin(env, membershipId);
  const now = await loadMembership(env.DB, membershipId);
  return now.status === 'cancelled'
    ? stop('membership_cancelled', 'That membership was cancelled before it started.') : result;
}

/**
 * Close a membership that never started: it has no subscription, and nothing
 * on its way that could become one. Null if that is not so.
 */
async function closeUnstarted(db, membershipId) {
  const res = await db
    .prepare(
      `UPDATE memberships AS m SET status = 'cancelled', cancelled_at = datetime('now'), cancel_wanted = NULL
        WHERE m.id = ? AND m.status = 'paused' AND m.stripe_subscription_id IS NULL AND NOT ${JOIN_OPEN('m')}`
    )
    .bind(membershipId)
    .run();
  return res.meta.changes ? done('ended') : null;
}

/**
 * Find out what became of a join that had no answer. Null once it is known,
 * or the result to return because it is not.
 *
 * Stripe is asked for the subscription by our membership id. If there is
 * none, the request may still be repeated under its own key; once it is too
 * old for that, or the membership is over, it is closed as never sent.
 */
async function answerJoin(env, membershipId) {
  const db = env.DB;
  const m = await loadMembership(db, membershipId);
  const row = await lastJoin(db, membershipId);
  if (!row || !isOpen(row)) return null;
  if (stillRunning(row)) return inFlight();

  const found = await findSubscription(env, { customerId: m.user_customer_id, membershipId });
  if (!found.ok) return noAnswer(found);
  if (found.sub && !isOver(found.sub)) {
    await recordJoin(db, m, found.sub);
    return null;
  }
  // One that failed or was ended is an answer. None at all is one only when
  // the request cannot still be on its way.
  const settled = found.sub || row.age_s > REPLAY_LIMIT_SECONDS
    || ((m.status === 'cancelled' || m.cancel_wanted === 1) && row.idle_s >= IN_FLIGHT_SECONDS);
  if (!settled) return noAnswer();
  await closeRow(db, row.id, 'failed', { stripeId: found.sub?.id, error: found.sub ? 'subscription_ended' : 'never_sent' }).run();
  return null;
}

/** Stripe may be billing for it: it has a subscription not known to be over, or a join with no answer. */
const MAY_BE_LIVE = (x) => `((${x}.stripe_subscription_id IS NOT NULL AND ${x}.stripe_ended_at IS NULL)
  OR ${JOIN_OPEN(x)})`;

/**
 * Start billing for a membership row that already exists.
 *
 * The row comes first because its id is how the webhook finds it. The price
 * is the row's `price_cents`, captured from the member's zone when they
 * joined. Insert it with status 'paused'; this makes it 'active' only once
 * the first month is paid.
 */
export async function startMembership(env, membershipId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const db = env.DB;

  let m = await loadMembership(db, membershipId);
  if (!m) return stop('no_such_membership', 'Membership not found.');
  if (m.status === 'cancelled') return stop('membership_cancelled', 'That membership has ended.');
  if (m.stripe_subscription_id) return done(m.status, m.stripe_subscription_id, { already: true });
  // One that is already running without a subscription was given, not sold.
  // Nobody agreed to be billed for it.
  if (m.status !== 'paused') return stop('not_waiting', 'That membership is not waiting to start.');

  if (m.cancel_wanted === 1 || m.cancel_at_period_end) {
    return stop('not_waiting', 'You asked us to cancel that membership.');
  }

  // Any other of theirs that Stripe may still be billing. A closed one is
  // looked up, and ended if it has to be, before there is a second.
  const { results: others } = await db
    .prepare(`SELECT x.id, x.status, x.stripe_subscription_id AS sub FROM memberships x
               WHERE x.user_id = ? AND x.id != ? AND ${MAY_BE_LIVE('x')}`)
    .bind(m.user_id, m.id)
    .all();
  for (const other of others) {
    if (other.sub && other.status !== 'cancelled') return stop('already_member', 'You already have a membership.');
    const blocked = await answerJoin(env, other.id) ?? await endOrphanedSubscription(env, other.id, { now: true });
    if (blocked?.outcome_unknown) {
      return stop('needs_reconciling', 'We are still closing an earlier membership. Please try again later.',
        { outcome_unknown: true });
    }
    const now = await loadMembership(db, other.id);
    if (now.stripe_subscription_id && now.status !== 'cancelled') {
      return stop('already_member', 'You already have a membership.');
    }
  }
  if (!m.user_customer_id || !m.stripe_payment_method_id) return noCard();

  let row = await lastJoin(db, m.id);
  if (row && isOpen(row)) {
    const blocked = await answerJoin(env, m.id);
    m = await loadMembership(db, m.id);
    if (m.stripe_subscription_id) {
      return finishJoin(env, m.id, done(m.status, m.stripe_subscription_id, { already: true }));
    }
    row = await lastJoin(db, m.id);
    // Known not to exist yet and still under its own key: ask again below.
    if (blocked && (blocked.error === 'in_flight' || blocked.cause)) return blocked;
  }

  if (row && isOpen(row)) {
    if (!await claimRow(db, row)) return inFlight();
  } else {
    const n = (row?.attempt ?? 0) + 1;
    row = { id: newId(), amount_cents: m.price_cents, idempotency_key: `fitzy:subscription:${m.id}:${n}` };
    try {
      const res = await db.prepare(
        `INSERT INTO payments (id, user_id, membership_id, kind, attempt, amount_cents, status, idempotency_key)
         SELECT ?, m.user_id, m.id, 'subscription', ?, ?, 'pending', ? FROM memberships m
          WHERE m.id = ? AND m.status = 'paused' AND m.stripe_subscription_id IS NULL
            AND m.cancel_wanted IS NOT 1 AND m.cancel_at_period_end = 0
            AND NOT EXISTS (SELECT 1 FROM memberships x
                             WHERE x.user_id = m.user_id AND x.id != m.id AND ${MAY_BE_LIVE('x')})`
      ).bind(row.id, n, row.amount_cents, row.idempotency_key, m.id).run();
      if (!res.meta.changes) return stop('membership_changed', 'That membership just changed. Please try again.');
    } catch (e) {
      if (isDuplicate(e)) return inFlight();
      throw e;
    }
  }

  const repeated = row.status === 'unknown' || row.status === 'pending';
  const product = await ensurePlanProduct(env, { slug: m.plan_slug, name: m.plan_name });
  if (!product.ok) {
    // This time nothing was sent. An earlier try under the same key may have been.
    await closeRow(db, row.id, repeated ? 'unknown' : 'failed', { error: repeated ? product.error : 'never_sent' }).run();
    return repeated ? noAnswer(product)
      : stop('not_started', 'We could not start your membership just now. Nothing was charged. Please try again.');
  }

  const sub = await createSubscription(env, {
    customerId: m.user_customer_id, priceCents: row.amount_cents,
    productId: product.id, membershipId: m.id, idempotencyKey: row.idempotency_key,
  });
  if (!sub.ok) {
    await closeRow(db, row.id, sub.outcome_unknown ? 'unknown' : 'failed', { error: sub.error }).run();
    return sub.outcome_unknown ? noAnswer(sub) : sub;
  }
  return finishJoin(env, m.id, await recordJoin(db, m, sub));
}

// Stripe ends one with an end date by itself, so close to it there is nothing to do.
const SOON_SECONDS = 2 * 86400;

/**
 * End a subscription whose membership has already ended here, so it cannot
 * go on billing. Null when there is nothing to end. `now` ends one even if it
 * is about to end by itself.
 *
 * A month that was paid for is not refunded by code: that is a person's
 * decision, and it is left for one.
 */
export async function endOrphanedSubscription(env, membershipId, { now = false } = {}) {
  const db = env.DB;
  const m = await db
    .prepare(`SELECT m.* FROM memberships m WHERE m.id = ? AND ${MAY_STILL_BILL}`)
    .bind(membershipId)
    .first();
  if (!m) return null;
  const id = m.stripe_subscription_id;

  const sub = await retrieveSubscription(env, id);
  if (!sub.ok) return noAnswer(sub);
  if (isOver(sub)) {
    await endedStatement(db, sub).run();
    return null;
  }
  const ending = sub.cancel_at_period_end && sub.ends_at !== null
    && sub.ends_at < Date.now() / 1000 + SOON_SECONDS;
  if (ending && !now) return null;
  const r = await endSubscription(env, id);
  if (!r.ok) return noAnswer(r);
  await db.batch([
    endedStatement(db, { ...r, id }),
    ...(ending ? [] : [reviewStatement(db, {
      reason: 'membership_cancelled_after_payment', membershipId, stripeId: id, actual: m.price_cents,
    })]),
  ]);
  return r;
}

/* ------------------------------------------------ cancelling, resuming -- */

const LEASE_FREE = `(change_lease IS NULL
  OR unixepoch('now') - unixepoch(change_lease_at) >= ${IN_FLIGHT_SECONDS})`;

const notDoneYet = (r = {}) => stop('not_done_yet',
  "That isn't done yet. Please try again in a few minutes.",
  { cause: r.error ?? null, outcome_unknown: true });

const asWanted = (sub, cancel) => (cancel ? sub.cancel_at_period_end : !sub.ending);

/**
 * Make a membership say what its subscription says, after passing on anything
 * the member asked for.
 *
 * Reading Stripe and writing down the answer happens under a lease, one at a
 * time. Without it a cancel and a resume, or either and a webhook, can reach
 * Stripe in one order and our database in the other.
 *
 * A cancel is sent for as long as it is outstanding. A resume is sent only
 * while the member is asking (`byMember`): later, whatever Stripe says stands,
 * because nobody should be billed on the strength of a request they were told
 * had not worked.
 *
 * Returns Stripe's state with `ok: true`, whatever it is. Null if there is no
 * subscription.
 */
export async function syncMembership(env, membershipId, { byMember = false } = {}) {
  const db = env.DB;
  let refused = null;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const lease = newId();
    const got = await db
      .prepare(
        `UPDATE memberships SET change_lease = ?, change_lease_at = datetime('now')
          WHERE id = ? AND status != 'cancelled' AND stripe_subscription_id IS NOT NULL AND ${LEASE_FREE}`
      )
      .bind(lease, membershipId)
      .run();
    const m = await loadMembership(db, membershipId);
    if (!m?.stripe_subscription_id) return null;
    if (m.status === 'cancelled') return await endOrphanedSubscription(env, membershipId) ?? null;
    if (!got.meta.changes) return notDoneYet({ error: 'in_flight' });
    const letGo = () => db
      .prepare('UPDATE memberships SET change_lease = NULL, change_lease_at = NULL WHERE id = ? AND change_lease = ?')
      .bind(membershipId, lease)
      .run();

    let sub = await retrieveSubscription(env, m.stripe_subscription_id);
    if (!sub.ok) { await letGo(); return notDoneYet(sub); }

    const cancel = m.cancel_wanted === null ? null : m.cancel_wanted === 1;
    refused = null;
    if (!isOver(sub) && (cancel === true || (cancel === false && byMember)) && !asWanted(sub, cancel)) {
      const r = await (cancel ? cancelSubscriptionAtPeriodEnd : resumeSubscription)(env, sub.id);
      // It may still land. The lease stays, so nothing overtakes it.
      if (r.outcome_unknown) return notDoneYet(r);
      if (!r.ok) refused = r;
      // Not the reply to the write: what it is now.
      sub = await retrieveSubscription(env, sub.id);
      if (!sub.ok) { await letGo(); return notDoneYet(sub); }
    }

    if (isOver(sub)) {
      await endedStatement(db, sub).run();
      return { ...sub, status: 'canceled' };
    }
    const settled = cancel === null || cancel === false || asWanted(sub, cancel);
    const cycle = sub.period_start && sub.period_end ? cycleFrom(sub.period_start, sub.period_end) : null;
    // invoice.paid moves a member on. Stripe bills within hours of a period
    // starting, so one still active days later was paid and we were not told.
    const missed = cycle && sub.status === 'active' && cycle.cycle_start > m.cycle_start
      && sub.period_start < Date.now() / 1000 - 2 * 86400;
    const dates = cycle && (missed || m.status === 'paused') ? cycle : m;
    const wrote = await db
      .prepare(
        `UPDATE memberships
            SET status = ?,
                cycle_start = CASE WHEN status = 'paused' THEN ? ELSE MAX(cycle_start, ?) END,
                cycle_end = CASE WHEN status = 'paused' THEN ? ELSE MAX(cycle_end, ?) END,
                cancel_at_period_end = ?, ends_on = ?,
                cancelled_at = CASE WHEN ? = 1 THEN COALESCE(cancelled_at, datetime('now')) END,
                cancel_wanted = CASE WHEN cancel_token IS ? AND ? = 1 THEN NULL ELSE cancel_wanted END,
                change_lease = NULL, change_lease_at = NULL
          WHERE id = ? AND change_lease = ? AND status != 'cancelled'`
      )
      .bind(
        membershipStatus(sub.status) ?? m.status,
        dates.cycle_start, dates.cycle_start, dates.cycle_end, dates.cycle_end,
        sub.cancel_at_period_end ? 1 : 0,
        sub.ends_at ? addDays(serviceDate(new Date(sub.ends_at * 1000)), -1) : null,
        sub.ending ? 1 : 0, m.cancel_token, settled ? 1 : 0, membershipId, lease
      )
      .run();
    // Closed, or taken over, while we were asking. Or asked for something
    // else, by somebody who was told to wait. Look again.
    if (!wrote.meta.changes) continue;
    const after = await loadMembership(db, membershipId);
    if (after.cancel_wanted !== null && after.cancel_token !== m.cancel_token) continue;
    return { ...sub, refused };
  }
  return notDoneYet({ error: refused?.error });
}

/**
 * The member's own cancel or resume.
 *
 * What they asked for is written down first, so a cancel that cannot reach
 * Stripe now, or that comes before the subscription is even known, is still
 * carried out by the job. Ok only when Stripe has said so.
 */
async function setMembershipCancel(env, membershipId, cancel) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const db = env.DB;
  const ended = () => stop('membership_cancelled', 'That membership has ended.');
  let m = await loadMembership(db, membershipId);
  if (!m) return stop('no_such_membership', 'Membership not found.');
  if (m.status === 'cancelled') return ended();
  // Given, not sold: never had a subscription, and has none on its way.
  if (!m.stripe_subscription_id && m.status !== 'paused') {
    return stop('no_subscription', 'There is no subscription to change.');
  }

  await db
    .prepare(
      `UPDATE memberships SET cancel_wanted = ?, cancel_token = ?, cancel_wanted_at = datetime('now')
        WHERE id = ? AND status != 'cancelled'`
    )
    .bind(cancel ? 1 : 0, newId(), membershipId)
    .run();

  if (!m.stripe_subscription_id) {
    const blocked = await answerJoin(env, membershipId);
    // It never started, so there is nothing to renew or to resume.
    if (!blocked && cancel && await closeUnstarted(db, membershipId)) return done('ended');
    m = await loadMembership(db, membershipId);
    if (!m.stripe_subscription_id && m.status !== 'cancelled') {
      return blocked || cancel ? notDoneYet(blocked ?? {}) : stop('no_subscription', 'There is no subscription to change.');
    }
  }

  const sub = await syncMembership(env, membershipId, { byMember: true });
  if (sub && !sub.ok) return sub;
  m = await loadMembership(db, membershipId);
  if (m.status === 'cancelled') return cancel && m.stripe_ended_at ? done('ended') : ended();
  if (asWanted(sub, cancel)) return done(cancel ? 'ending' : 'renewing', sub.id, { ends_on: m.ends_on });
  if (sub.refused) return sub.refused;
  return stop('membership_changed', 'That membership just changed. Please check it and try again.');
}

/** Stop renewing. The member keeps what they paid for until the cycle ends. */
export const cancelMembershipAtPeriodEnd = (env, id) => setMembershipCancel(env, id, true);
/** Changed their mind before the cycle ended. */
export const resumeMembership = (env, id) => setMembershipCancel(env, id, false);
