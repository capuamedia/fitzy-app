/**
 * Moving money, and writing down what happened.
 *
 * stripe.js talks to Stripe and knows nothing about orders. This knows
 * about orders and is what the rest of the app calls. docs/payments.md says
 * where each function belongs.
 *
 * `payments` is the record of what was collected and returned. Every
 * request to move money is written there before it goes out, because the
 * answer to "did that go through?" can be "we don't know", and then the row
 * holds the idempotency key that makes asking again safe. The status
 * columns on the order are a summary of it.
 *
 * Until payments are switched on, every function here returns { ok: false,
 * disabled: true } before touching the database.
 */

import { serviceDate, centsToUsd, newId } from './lib.js';
import { addDays } from './booking.js';
import { LIVE_ORDER_STATUSES } from './profile.js';
import {
  DISABLED, paymentsReady, ensureCustomer, retrievePaymentMethod, setDefaultPaymentMethod,
  detachPaymentMethod, createCharge, confirmCharge, readIntent, findIntent, cancelPaymentIntent,
  refund, listRefunds, ensurePlanProduct, createSubscription, retrieveSubscription, endSubscription,
  cancelSubscriptionAtPeriodEnd, resumeSubscription,
} from './stripe.js';

const stop = (error, message, extra = {}) =>
  ({ ok: false, id: null, status: null, error, message, requires_action: false, ...extra });
const done = (status, id = null, extra = {}) =>
  ({ ok: true, id, status, error: null, requires_action: false, ...extra });

const inFlight = () =>
  stop('in_flight', 'That payment is already going through.', { outcome_unknown: true });
const needsReconciling = () => stop('needs_reconciling',
  'We need to check on an earlier payment before trying again.', { outcome_unknown: true });
const amountChanged = (chargedCents, totalCents) => stop('amount_changed',
  'The amount changed after this was sent to the card.',
  { charged_cents: chargedCents, total_cents: totalCents });
const noOrder = () => stop('no_such_order', 'Order not found.');
const orderCancelled = (extra) => stop('order_cancelled', 'This order was cancelled.', extra);
const noCard = () => stop('no_card', 'Add a card before we can take payment.');

/** Column names per charge. Fixed strings, never input. */
export const CHARGES = {
  booking: {
    total: 'booking_total_cents', pi: 'stripe_booking_pi',
    status: 'booking_payment_status', error: 'booking_payment_error',
    refunded: 'booking_refunded_cents', refundKind: 'refund', kinds: "'booking'",
  },
  fuel: {
    total: 'fuel_total_cents', pi: 'stripe_fuel_pi',
    status: 'fuel_payment_status', error: 'fuel_payment_error',
    refunded: 'fuel_refunded_cents', refundKind: 'fuel_refund', kinds: "'fuel','fuel_adjustment'",
  },
};

const COLLECTED = ['paid', 'partially_refunded', 'refunded'];
const COLLECTED_SQL = "'paid','partially_refunded','refunded'";

// Stripe's minimum card charge in US dollars.
const MIN_CHARGE_CENTS = 50;

/* ------------------------------------------------------------- attempts -- */

// A request can still be running for this long, so a second caller waits.
const IN_FLIGHT_SECONDS = 120;
// Stripe keeps an idempotency key for at least 24 hours. Past that, the
// same key could start a second charge, so stop well short of it.
const REPLAY_LIMIT_SECONDS = 23 * 3600;

const lastAttempt = (db, column, id, kind) => db
  .prepare(
    `SELECT *, unixepoch('now') - unixepoch(updated_at) AS idle_s,
            unixepoch('now') - unixepoch(created_at) AS age_s,
            unixepoch(created_at) AS created_unix
       FROM payments WHERE ${column} = ? AND kind = ?
      ORDER BY attempt DESC LIMIT 1`
  )
  .bind(id, kind)
  .first();
const lastForOrder = (db, orderId, kind) => lastAttempt(db, 'order_id', orderId, kind);

/** We asked and never learned the answer. */
const unresolved = (row) => row?.status === 'pending' || row?.status === 'unknown';
const stillRunning = (row) => row?.status === 'pending' && row.idle_s < IN_FLIGHT_SECONDS;

/** Why an unresolved attempt cannot be repeated right now, or null. */
function repeatBlocked(row) {
  if (stillRunning(row)) return inFlight();
  if (row.age_s > REPLAY_LIMIT_SECONDS) return needsReconciling();
  return null;
}

const isDuplicate = (e) => /UNIQUE/i.test(String(e?.message));

const closeAttempt = (db, rowId, status, stripeId, error = null) => db
  .prepare(
    `UPDATE payments
        SET status = ?, stripe_id = COALESCE(?, stripe_id), error_code = ?, updated_at = datetime('now')
      WHERE id = ? AND status != 'succeeded'`
  )
  .bind(status, stripeId ?? null, error, rowId);

/** Something a person has to look at. Once per reason and Stripe object. */
export const reviewStatement = (db, {
  reason, orderId = null, membershipId = null, stripeId, expected = null, actual = null,
}) => db
  .prepare(
    `INSERT OR IGNORE INTO payment_reviews
       (reason, order_id, membership_id, stripe_id, expected_cents, actual_cents)
     VALUES (?, (SELECT id FROM orders WHERE id = ?), (SELECT id FROM memberships WHERE id = ?), ?, ?, ?)`
  )
  .bind(reason, orderId, membershipId, stripeId, expected, actual);

/* ----------------------------------------------- what an outcome writes --
 * Shared with the webhook handler, so an order ends up the same whether we
 * heard from the API response or from the event. The ledger row is always
 * named by its own id: the PaymentIntent on it can be a replacement.
 * ------------------------------------------------------------------------- */

/** What the ledger says we hold for a charge, less what we gave back. */
async function collected(db, orderId, kind) {
  const c = CHARGES[kind];
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN kind IN (${c.kinds}) THEN amount_cents ELSE -amount_cents END), 0) AS n
         FROM payments
        WHERE order_id = ? AND status = 'succeeded' AND kind IN (${c.kinds}, ?)`
    )
    .bind(orderId, c.refundKind)
    .first();
  return row.n;
}

/** Set an order's status from what was collected and returned. */
const settledStatus = (db, kind, orderId) => {
  const c = CHARGES[kind];
  const gross = `(SELECT COALESCE(SUM(p.amount_cents), 0) FROM payments p
                   WHERE p.order_id = orders.id AND p.status = 'succeeded' AND p.kind IN (${c.kinds}))`;
  return db
    .prepare(
      `UPDATE orders
          SET ${c.error} = NULL,
              ${c.status} = CASE
                WHEN ${gross} <= ${c.refunded} THEN 'refunded'
                WHEN ${c.total} IS NULL OR ${c.refunded} = 0
                  OR ${gross} - ${c.refunded} >= ${c.total} THEN 'paid'
                ELSE 'partially_refunded' END
        WHERE id = ? AND ${gross} > 0`
    )
    .bind(orderId);
};

/**
 * The money moved.
 *
 * The ledger records it whatever the amount. The order is only marked paid
 * if the amount is what the order asks for now, and if the order has been
 * cancelled in the meantime the refund is written down as due in the same
 * transaction.
 */
export function paidStatements(db, kind, orderId, rowId, paymentIntentId, amountCents) {
  const out = [
    db.prepare(
      `UPDATE payments
          SET status = 'succeeded', stripe_id = ?, amount_cents = ?, error_code = NULL,
              updated_at = datetime('now')
        WHERE id = ?`
    ).bind(paymentIntentId, amountCents, rowId),
  ];
  const c = CHARGES[kind];
  if (!c) {
    if (kind === 'fuel_adjustment') out.push(settledStatus(db, 'fuel', orderId));
    return out;
  }
  out.push(
    db.prepare(
      `UPDATE orders
          SET ${c.status} = CASE
                WHEN ${c.status} IN ('partially_refunded','refunded') AND ${c.pi} = ? THEN ${c.status}
                WHEN ${c.total} = ? THEN 'paid'
                ELSE ${c.status} END,
              ${c.error} = NULL, ${c.pi} = ?
        WHERE id = ?`
    ).bind(paymentIntentId, amountCents, paymentIntentId, orderId)
  );
  if (kind === 'booking') {
    out.push(db.prepare(
      `UPDATE orders
          SET cancellation_refund_cents = COALESCE(cancellation_refund_cents, booking_total_cents),
              cancellation_owed_cents = COALESCE(cancellation_owed_cents, 0),
              refund_status = 'due'
        WHERE id = ? AND status = 'cancelled' AND booking_payment_status = 'paid'
          AND booking_refunded_cents = 0
          AND COALESCE(cancellation_refund_cents, booking_total_cents) > 0`
    ).bind(orderId));
  }
  return out;
}

/** It did not. Never undoes a payment: events can arrive out of order. */
export function unpaidStatements(db, kind, orderId, rowId, paymentIntentId, status, errorCode) {
  const out = [
    closeAttempt(db, rowId, status === 'requires_action' ? 'requires_action' : 'failed', paymentIntentId, errorCode),
  ];
  const c = CHARGES[kind];
  if (c) {
    out.push(db.prepare(
      `UPDATE orders
          SET ${c.status} = ?, ${c.error} = ?, ${c.pi} = COALESCE(?, ${c.pi})
        WHERE id = ? AND ${c.status} NOT IN (${COLLECTED_SQL},'cancelled','settled_outside')`
    ).bind(status, errorCode, paymentIntentId ?? null, orderId));
  }
  return out;
}

const setOrder = (db, kind, orderId, status, error = null) => {
  const c = CHARGES[kind];
  return db
    .prepare(
      `UPDATE orders SET ${c.status} = ?, ${c.error} = ?
        WHERE id = ? AND ${c.status} NOT IN (${COLLECTED_SQL},'settled_outside')`
    )
    .bind(status, error, orderId);
};

/* -------------------------------------------------------------- charges -- */

const loadOrder = (db, orderId) => db
  .prepare(
    `SELECT o.*, u.stripe_customer_id, u.stripe_payment_method_id
       FROM orders o JOIN users u ON u.id = o.user_id
      WHERE o.id = ?`
  )
  .bind(orderId)
  .first();

/**
 * What has to be true of the order, at the instant of the write, for a
 * charge to go out. `?` is the total the charge was worked out from.
 */
const CHARGEABLE = {
  booking: `status != 'cancelled' AND booking_total_cents = ?
            AND booking_payment_status NOT IN (${COLLECTED_SQL},'settled_outside')`,
  // 'refunded' can be charged again: an order reopened and delivered after
  // its fuel was given back.
  fuel: `status = 'delivered' AND settlement_method = 'card' AND fuel_total_cents = ?
         AND fuel_payment_status NOT IN ('paid','partially_refunded','settled_outside')`,
  fuel_adjustment: "status = 'delivered' AND settlement_method = 'card' AND fuel_total_cents = ?",
  cancellation_fee: "status = 'cancelled' AND cancellation_owed_cents = ?",
};

const DESCRIPTIONS = {
  booking: 'delivery', fuel: 'fuel', fuel_adjustment: 'fuel, corrected', cancellation_fee: 'late cancellation fee',
};

/**
 * Claim the order and send one charge.
 *
 * The claim and the ledger row are one transaction, conditional on the
 * order not having been cancelled or re-priced since it was read. Whoever
 * cancels after that finds the charge in the ledger.
 */
async function attemptCharge(env, { order, kind, amountCents, totalCents, last }) {
  const db = env.DB;
  const c = CHARGES[kind];
  const allowed = CHARGEABLE[kind];

  let row = null;
  if (unresolved(last)) {
    const blocked = repeatBlocked(last);
    if (blocked) return blocked;
    // Same key, same amount, same card: Stripe returns what happened the
    // first time rather than doing it twice.
    row = last;
  }

  const statements = [];
  if (c) {
    statements.push(db.prepare(
      `UPDATE orders SET ${c.status} = 'processing', ${c.error} = NULL WHERE id = ? AND ${allowed}`
    ).bind(order.id, totalCents));
  }
  if (row) {
    statements.push(db.prepare(
      `UPDATE payments SET status = 'pending', updated_at = datetime('now')
        WHERE id = ? AND status IN ('pending','unknown')
          AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND ${allowed})`
    ).bind(row.id, order.id, totalCents));
  } else {
    const attempt = (last?.attempt ?? 0) + 1;
    row = {
      id: newId(), attempt, amount_cents: amountCents, stripe_id: null,
      payment_method_id: order.stripe_payment_method_id,
      idempotency_key: `fitzy:${kind}:${order.id}:${attempt}`,
    };
    statements.push(db.prepare(
      `INSERT INTO payments (id, user_id, order_id, kind, attempt, amount_cents, status,
                             payment_method_id, idempotency_key)
       SELECT ?, user_id, id, ?, ?, ?, 'pending', ?, ? FROM orders WHERE id = ? AND ${allowed}`
    ).bind(row.id, kind, attempt, amountCents, row.payment_method_id, row.idempotency_key,
      order.id, totalCents));
  }

  let written;
  try { written = await db.batch(statements); } catch (e) {
    // Two at once both tried to be the next attempt, and this one lost.
    if (isDuplicate(e)) return inFlight();
    throw e;
  }
  if (!written[written.length - 1].meta.changes) {
    const now = await loadOrder(db, order.id);
    return now?.status === 'cancelled' && kind !== 'cancellation_fee'
      ? orderCancelled()
      : stop('order_changed', 'This order just changed. Please try again.');
  }

  // An intent from an earlier, unpaid try. After a paid one it is history.
  const prior = row.stripe_id
    ?? (last?.status === 'succeeded' ? null : c ? order[c.pi] : last?.stripe_id) ?? null;
  const result = await sendCharge(env, { order, kind, row, prior });

  if (result.ok) {
    await db.batch(paidStatements(db, kind, order.id, row.id, result.id, result.amount_cents));
  } else if (result.outcome_unknown || result.status === 'processing') {
    // Not a failure and not a payment. The order stays 'processing' until
    // the webhook, or a retry on the same key, says which.
    await db.batch([
      closeAttempt(db, row.id, 'unknown', result.id, result.error),
      ...(c && result.id
        ? [db.prepare(`UPDATE orders SET ${c.pi} = ? WHERE id = ?`).bind(result.id, order.id)] : []),
    ]);
    return result;
  } else {
    await db.batch(unpaidStatements(db, kind, order.id, row.id, result.id,
      result.status === 'requires_action' ? 'requires_action' : 'failed', result.error));
  }

  // Cancelled while Stripe was answering. Whatever happened, undo it.
  if (kind !== 'cancellation_fee') {
    const now = await loadOrder(db, order.id);
    if (now.status === 'cancelled') return orderCancelled({ settled: await settleIfCancelled(env, order.id) });
  }
  if (result.ok && result.amount_cents !== row.amount_cents) {
    return amountChanged(result.amount_cents, totalCents);
  }
  return result;
}

/**
 * One charge at Stripe: retry the intent we already have, or make one.
 *
 * The existing intent is read first and acted on by its status. The docs do
 * not say which statuses accept a new amount, so an intent for the wrong
 * amount is cancelled and replaced, never edited.
 */
async function sendCharge(env, { order, kind, row, prior }) {
  const offSession = kind !== 'booking';
  if (prior) {
    const seen = await readIntent(env, prior);
    if (!seen.ok) return { ...seen, id: prior };
    const pi = seen.intent;

    if (pi && pi.status !== 'canceled') {
      if (pi.status === 'succeeded') {
        return done('succeeded', pi.id, { amount_cents: pi.amount_received || pi.amount });
      }
      if (pi.status === 'processing') return stop(null, null, { id: pi.id, status: 'processing' });

      if (pi.amount === row.amount_cents) {
        if (pi.status === 'requires_action' && !offSession && pi.payment_method === row.payment_method_id) {
          return stop('authentication_required', 'Your bank needs you to approve this payment.', {
            id: pi.id, status: pi.status, requires_action: true, client_secret: pi.client_secret,
          });
        }
        if (pi.status === 'requires_payment_method' || pi.status === 'requires_confirmation') {
          return confirmCharge(env, pi.id, {
            paymentMethodId: row.payment_method_id, offSession,
            idempotencyKey: `${row.idempotency_key}:confirm`,
          });
        }
      }

      const off = await cancelPaymentIntent(env, pi.id);
      // Until it is known to be dead there must not be a second one.
      if (!off.ok) {
        return stop('outcome_unknown', 'We are still confirming an earlier payment.',
          { id: pi.id, outcome_unknown: true });
      }
    }
    // Let go of the dead intent before asking for its replacement, so that
    // an event about the new one is not mistaken for a stranger's.
    const c = CHARGES[kind];
    await env.DB.batch([
      env.DB.prepare('UPDATE payments SET stripe_id = NULL WHERE id = ?').bind(row.id),
      ...(c ? [env.DB.prepare(`UPDATE orders SET ${c.pi} = NULL WHERE id = ?`).bind(order.id)] : []),
    ]);
  }

  return createCharge(env, {
    kind, offSession, orderId: order.id,
    customerId: order.stripe_customer_id,
    paymentMethodId: row.payment_method_id,
    amountCents: row.amount_cents,
    idempotencyKey: `${row.idempotency_key}:create`,
    description: `Fitzy ${DESCRIPTIONS[kind]} ${order.delivery_date}`,
  });
}

async function chargeOrder(env, kind, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const db = env.DB;
  const c = CHARGES[kind];

  const order = await loadOrder(db, orderId);
  if (!order) return noOrder();
  if (order[c.status] === 'settled_outside') return done('settled_outside');
  if (order.status === 'cancelled') return orderCancelled();
  if (kind === 'booking' && ['partially_refunded', 'refunded'].includes(order[c.status])) {
    return stop('already_refunded', 'This charge has already been refunded.');
  }
  if (kind === 'fuel' && (order.fuel_total_cents == null || order.status !== 'delivered')) {
    return stop('not_settled', 'Record the gallons before charging for fuel.');
  }

  // 'mixed' is cash for the fuel and card for the booking. That and 'cash'
  // both mean the fuel is already in Justin's hand.
  const total = kind === 'fuel' && order.settlement_method !== 'card' ? 0 : order[c.total];
  const held = await collected(db, orderId, kind);
  const last = await lastForOrder(db, orderId, kind);

  if (held > 0) {
    if (held !== total) return amountChanged(held, total);
    // Safe to call twice: the second call reports the first one's payment.
    if (!COLLECTED.includes(order[c.status])) await settledStatus(db, kind, orderId).run();
    return done('succeeded', order[c.pi], { already: true, amount_cents: held });
  }
  // Repeating a request repeats its amount. If that is no longer the right
  // amount, settleFuelDifference finds out what happened to it first.
  if (unresolved(last) && last.amount_cents !== total) return amountChanged(null, total);

  if (total === 0) {
    await setOrder(db, kind, orderId, 'not_required').run();
    return done('not_required');
  }
  if (!order.stripe_customer_id || !order.stripe_payment_method_id) {
    await setOrder(db, kind, orderId, 'failed', 'no_card').run();
    return noCard();
  }
  return attemptCharge(env, { order, kind, amountCents: total, totalCents: total, last });
}

/** Charge fees and tip when the booking is placed. */
export const chargeBookingForOrder = (env, orderId) => chargeOrder(env, 'booking', orderId);

/** Charge the fuel after ops settles the delivery. Also the retry. */
export const chargeFuelForOrder = (env, orderId) => chargeOrder(env, 'fuel', orderId);

/**
 * Collect the part of a late fee that the booking did not cover.
 *
 * `cancellation_owed_cents` is set when a member's covered visit, which had
 * nothing to pay at booking, is cancelled late.
 */
export async function chargeCancellationFee(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const order = await loadOrder(env.DB, orderId);
  if (!order) return noOrder();
  if (order.status !== 'cancelled') return stop('order_not_cancelled', 'This order is not cancelled.');

  const owed = order.cancellation_owed_cents ?? 0;
  const last = await lastForOrder(env.DB, orderId, 'cancellation_fee');
  if (last?.status === 'succeeded') {
    return done('succeeded', last.stripe_id, { already: true, amount_cents: last.amount_cents });
  }
  if (owed === 0) return done('nothing_due');
  if (owed < MIN_CHARGE_CENTS) return done('below_minimum');
  if (!order.stripe_customer_id || !order.stripe_payment_method_id) return noCard();
  return attemptCharge(env, {
    order, kind: 'cancellation_fee', amountCents: owed, totalCents: owed, last,
  });
}

/**
 * Find out what became of a charge, and end it if it has not been paid.
 *
 * For when the charge is no longer wanted. It asks instead of repeating the
 * request, because repeating one that never arrived would make the charge.
 * Returns { state: 'collected' | 'none' } or { blocked }.
 */
async function resolveCharge(env, order, kind, row) {
  if (row?.status === 'succeeded') return { state: 'collected' };
  if (stillRunning(row)) return { blocked: inFlight() };
  const db = env.DB;
  const id = row?.stripe_id ?? (CHARGES[kind] ? order[CHARGES[kind].pi] : null);
  if (!row || (!id && !unresolved(row))) return { state: 'none' };

  const seen = id
    ? await readIntent(env, id)
    : await findIntent(env, {
        customerId: order.stripe_customer_id, orderId: order.id, kind, since: row.created_unix - 60,
      });
  if (!seen.ok) return { blocked: { ...seen, outcome_unknown: true } };

  const pi = seen.intent;
  if (pi?.status === 'succeeded') {
    await db.batch(paidStatements(db, kind, order.id, row.id, pi.id, pi.amount_received || pi.amount));
    return { state: 'collected' };
  }
  if (pi && pi.status !== 'canceled') {
    const off = pi.status === 'processing' ? { ok: false } : await cancelPaymentIntent(env, pi.id);
    if (!off.ok) {
      return {
        blocked: stop('charge_outcome_unknown', 'We are still confirming the original payment.',
          { outcome_unknown: true }),
      };
    }
  }
  await closeAttempt(db, row.id, 'failed', pi?.id, pi ? 'called_off' : 'never_sent').run();
  return { state: 'none' };
}

/* --------------------------------------------------------------- refunds -- */

/** Set the refunded total from the ledger. A larger one seen at Stripe stands. */
const refundedFromLedger = (db, kind, orderId) => {
  const c = CHARGES[kind];
  return db
    .prepare(
      `UPDATE orders
          SET ${c.refunded} = MAX(${c.refunded}, (
                SELECT COALESCE(SUM(p.amount_cents), 0) FROM payments p
                 WHERE p.order_id = orders.id AND p.kind = ? AND p.status = 'succeeded'))
        WHERE id = ?`
    )
    .bind(c.refundKind, orderId);
};

/** What the customer is told about their refund, from what has happened to it. */
const refundStatus = (db, orderId) => db
  .prepare(
    `UPDATE orders
        SET refund_status = CASE
              WHEN booking_refunded_cents >= cancellation_refund_cents THEN 'issued'
              WHEN (SELECT p.status FROM payments p WHERE p.order_id = orders.id AND p.kind = 'refund'
                     ORDER BY p.attempt DESC LIMIT 1) = 'failed' THEN 'failed'
              ELSE 'due' END
      WHERE id = ? AND status = 'cancelled' AND cancellation_refund_cents > 0`
  )
  .bind(orderId);

/** Send one refund against a charge, or finish the one already started. */
async function sendRefund(env, order, kind, amountCents) {
  const db = env.DB;
  const c = CHARGES[kind];
  const pi = order[c.pi];
  let last = await lastForOrder(db, order.id, c.refundKind);

  // Too old to repeat, but a refund can be looked up by our own row id.
  if (unresolved(last) && last.age_s > REPLAY_LIMIT_SECONDS) {
    const seen = await listRefunds(env, pi);
    if (!seen.ok) return needsReconciling();
    await db.batch([
      ...refundListStatements(db, kind, order.id, seen.refunds),
      closeAttempt(db, last.id, 'failed', null, 'never_sent'),
    ]);
    last = await lastForOrder(db, order.id, c.refundKind);
    if (last.status === 'succeeded') {
      return done('succeeded', last.stripe_id, { already: true, amount_cents: last.amount_cents });
    }
  }

  let row = last;
  if (unresolved(last)) {
    // Finished before anything is checked: the refund being resumed may be
    // the very one that used up what is left.
    if (stillRunning(last)) return inFlight();
  } else {
    if (amountCents === 0) return done('nothing_due');
    const now = await loadOrder(db, order.id);
    const held = await db
      .prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS n FROM payments WHERE stripe_id = ? AND status = 'succeeded'`)
      .bind(pi)
      .first();
    if (amountCents > held.n - now[c.refunded]) {
      return stop('exceeds_refundable', 'That is more than is left to refund.');
    }
    const attempt = (last?.attempt ?? 0) + 1;
    row = { id: newId(), amount_cents: amountCents, idempotency_key: `fitzy:${c.refundKind}:${order.id}:${attempt}` };
    try {
      await db.prepare(
        `INSERT INTO payments (id, user_id, order_id, kind, attempt, amount_cents, status, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
      ).bind(row.id, order.user_id, order.id, c.refundKind, attempt, amountCents, row.idempotency_key).run();
    } catch (e) {
      if (isDuplicate(e)) return inFlight();
      throw e;
    }
  }

  const result = await refund(env, {
    paymentIntentId: pi, amountCents: row.amount_cents, orderId: order.id,
    paymentId: row.id, idempotencyKey: row.idempotency_key,
  });
  const status = result.ok ? 'succeeded' : result.outcome_unknown ? 'unknown' : 'failed';
  await db.batch([
    closeAttempt(db, row.id, status, result.id, result.error),
    ...(result.ok ? [refundedFromLedger(db, kind, order.id), settledStatus(db, kind, order.id)] : []),
    ...(kind === 'booking' ? [refundStatus(db, order.id)] : []),
  ]);
  return { ...result, amount_cents: row.amount_cents };
}

/**
 * Bring an order into line with Stripe's own list of refunds on a charge.
 *
 * The list, and not the amount on an event: a bounced refund and an old
 * event about it can arrive in either order, and only the list is current.
 */
export function refundListStatements(db, kind, orderId, refunds) {
  const c = CHARGES[kind];
  const total = refunds.filter((r) => r.went_out).reduce((n, r) => n + r.amount, 0);
  return [
    ...refunds.filter((r) => r.payment_id).map((r) => db.prepare(
      `UPDATE payments SET status = ?, stripe_id = ?, error_code = ?, updated_at = datetime('now')
        WHERE id = ? AND order_id = ? AND kind = ?`
    ).bind(r.went_out ? 'succeeded' : 'failed', r.id, r.went_out ? null : 'refund_failed',
      r.payment_id, orderId, c.refundKind)),
    db.prepare(`UPDATE orders SET ${c.refunded} = ? WHERE id = ?`).bind(total, orderId),
    settledStatus(db, kind, orderId),
    ...(kind === 'booking' ? [refundStatus(db, orderId)] : []),
  ];
}

/**
 * Settle the booking charge on a cancelled order.
 *
 * Refunds `cancellation_refund_cents`, stored on the order when it was
 * cancelled and not second-guessed here. With nothing stored (cancelled
 * from the ops dashboard) it is the full booking total. If the booking was
 * never paid, the pending charge is called off instead.
 *
 * Writes `refund_status`. Safe to repeat: there is one refund per order.
 */
export async function refundBookingForCancellation(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const db = env.DB;
  let order = await loadOrder(db, orderId);
  if (!order) return noOrder();
  if (order.status !== 'cancelled') return stop('order_not_cancelled', 'Cancel the order first.');
  if (order.booking_payment_status === 'settled_outside') return done('settled_outside');

  const due = order.cancellation_refund_cents ?? order.booking_total_cents;
  const last = await lastForOrder(db, orderId, 'refund');
  if (!unresolved(last) && order.booking_refunded_cents > 0 && order.booking_refunded_cents >= due) {
    await refundStatus(db, orderId).run();
    return done('succeeded', last?.stripe_id ?? null, { already: true, amount_cents: due });
  }

  if (!COLLECTED.includes(order.booking_payment_status)) {
    const charge = await resolveCharge(env, order, 'booking', await lastForOrder(db, orderId, 'booking'));
    if (charge.blocked) return charge.blocked;
    if (charge.state === 'none') {
      await db.batch([
        ...(order.booking_payment_status === 'not_required' ? [] : [setOrder(db, 'booking', orderId, 'cancelled')]),
        db.prepare("UPDATE orders SET refund_status = 'not_applicable' WHERE id = ? AND status = 'cancelled'")
          .bind(orderId),
      ]);
      return done('nothing_charged');
    }
    order = await loadOrder(db, orderId);
  }

  if (due === 0) return done('nothing_due');
  if (order.cancellation_refund_cents == null) {
    await db
      .prepare(
        `UPDATE orders
            SET cancellation_refund_cents = ?, refund_status = 'due',
                cancellation_owed_cents = COALESCE(cancellation_owed_cents, 0)
          WHERE id = ? AND status = 'cancelled'`
      )
      .bind(due, orderId)
      .run();
  }
  return sendRefund(env, order, 'booking', due);
}

/**
 * Give up on a booking whose payment did not go through.
 *
 * Not a cancellation: there was never a paid booking, so there is no fee
 * and no policy. The pending charge is called off, and if it turns out the
 * money moved after all, every cent goes back. Mark the order cancelled
 * first, so nothing can charge it again.
 */
export async function abandonBooking(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const res = await env.DB
    .prepare(
      `UPDATE orders
          SET cancellation_refund_cents = booking_total_cents, cancellation_fee_cents = 0,
              cancellation_owed_cents = 0
        WHERE id = ? AND status = 'cancelled'`
    )
    .bind(orderId)
    .run();
  if (!res.meta.changes) return stop('order_not_cancelled', 'Cancel the order first.');
  return refundBookingForCancellation(env, orderId);
}

/**
 * Make the fuel charged match the fuel owed.
 *
 * For when the gallons were corrected after the card was charged, or a paid
 * delivery was reopened and never made. Refunds the excess from the original
 * charge, or charges the shortfall as a payment of its own.
 */
export async function settleFuelDifference(env, orderId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const db = env.DB;
  let order = await loadOrder(db, orderId);
  if (!order) return noOrder();
  if (order.fuel_payment_status === 'settled_outside') return done('settled_outside');

  const delivered = order.status === 'delivered' && order.fuel_total_cents != null;
  const called = order.status === 'cancelled' || order.status === 'no_access';
  if (!delivered && !called) return stop('not_settled', 'Record the gallons before charging for fuel.');
  const total = delivered && order.settlement_method === 'card' ? order.fuel_total_cents : 0;

  // Nothing can be compared until every earlier request has an answer.
  for (const kind of ['fuel', 'fuel_adjustment']) {
    const row = await lastForOrder(db, orderId, kind);
    if (unresolved(row)) {
      const r = await resolveCharge(env, order, kind, row);
      if (r.blocked) return r.blocked;
    }
  }
  order = await loadOrder(db, orderId);
  if (unresolved(await lastForOrder(db, orderId, 'fuel_refund'))) {
    const r = await sendRefund(env, order, 'fuel', 0);
    if (!r.ok) return r;
    order = await loadOrder(db, orderId);
  }

  const held = await collected(db, orderId, 'fuel');
  if (held === 0) {
    if (delivered) return chargeFuelForOrder(env, orderId);
    await setOrder(db, 'fuel', orderId, 'not_required').run();
    return done('not_required');
  }
  if (held === total) {
    await settledStatus(db, 'fuel', orderId).run();
    return done('settled', order.stripe_fuel_pi);
  }
  if (held > total) return sendRefund(env, order, 'fuel', held - total);

  if (total - held < MIN_CHARGE_CENTS) return done('below_minimum');
  if (!order.stripe_payment_method_id) return noCard();
  return attemptCharge(env, {
    order, kind: 'fuel_adjustment', amountCents: total - held, totalCents: total,
    last: await lastForOrder(db, orderId, 'fuel_adjustment'),
  });
}

/**
 * If this order has been cancelled, undo whatever it was charged. Null when
 * it has not. Run after any news of a payment, because a customer can
 * cancel while the money is moving.
 */
export async function settleIfCancelled(env, orderId) {
  const order = await loadOrder(env.DB, orderId);
  if (order?.status !== 'cancelled') return null;
  const booking = await refundBookingForCancellation(env, orderId);
  const fuel = await lastForOrder(env.DB, orderId, 'fuel') ? await settleFuelDifference(env, orderId) : null;
  return { ok: booking.ok && (fuel?.ok ?? true), booking, fuel };
}

/* ---------------------------------------------------------- unpaid fuel -- */

// Delivered, to be paid by card, and not covered by what was collected.
// 'not_charged' is in here on purpose: a delivery nobody then charged is
// owed just as much as a declined one. So is one that was paid and then
// corrected upwards.
const FUEL_HELD = `(SELECT COALESCE(SUM(CASE WHEN p.kind = 'fuel_refund' THEN -p.amount_cents ELSE p.amount_cents END), 0)
                      FROM payments p
                     WHERE p.order_id = o.id AND p.status = 'succeeded'
                       AND p.kind IN ('fuel','fuel_adjustment','fuel_refund'))`;
const FUEL_OWED = `o.status = 'delivered' AND o.settlement_method = 'card' AND o.fuel_total_cents > 0
  AND (o.fuel_payment_status IN ('not_charged','processing','requires_action','failed')
    OR (o.fuel_payment_status IN (${COLLECTED_SQL}) AND ${FUEL_HELD} < o.fuel_total_cents
        AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.kind = 'fuel' AND p.status = 'succeeded')))`;

/** Fuel delivered and not fully paid for, oldest first. */
export async function unpaidFuel(db, limit = 50) {
  const { results } = await db
    .prepare(
      `SELECT o.id, o.delivery_date, o.fuel_total_cents, o.fuel_payment_status,
              o.fuel_payment_error, ${FUEL_HELD} AS collected_cents,
              u.first_name, u.last_name, u.phone
         FROM orders o JOIN users u ON u.id = o.user_id
        WHERE ${FUEL_OWED}
        ORDER BY o.delivery_date ASC, o.id ASC LIMIT ?`
    )
    .bind(limit)
    .all();
  return results.map((o) => ({
    ...o,
    fuel_total: centsToUsd(o.fuel_total_cents),
    owed_cents: o.fuel_total_cents - o.collected_cents,
    owed: centsToUsd(o.fuel_total_cents - o.collected_cents),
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
    .prepare(`SELECT 1 AS n FROM orders o WHERE o.user_id = ? AND ${FUEL_OWED} LIMIT 1`)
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

/**
 * Start billing for a membership row that already exists.
 *
 * The row comes first because its id is how the webhook finds it. The price
 * is the row's `price_cents`, captured from the member's zone when they
 * joined. Insert it with status 'paused'; this makes it 'active' only once
 * the first month is paid.
 *
 * Each try is in the ledger, under the same rule as a charge: a lost
 * response is repeated with the same key, and not at all after 23 hours.
 */
export async function startMembership(env, membershipId) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const db = env.DB;

  const m = await loadMembership(db, membershipId);
  if (!m) return stop('no_such_membership', 'Membership not found.');
  if (m.status === 'cancelled') return stop('membership_cancelled', 'That membership has ended.');
  if (m.stripe_subscription_id) return done(m.status, m.stripe_subscription_id, { already: true });
  if (!m.user_customer_id || !m.stripe_payment_method_id) return noCard();

  // Another membership with a subscription, or with one that may exist.
  const other = await db
    .prepare(
      `SELECT m.stripe_subscription_id AS sub FROM memberships m
        WHERE m.user_id = ? AND m.id != ?
          AND ((m.stripe_subscription_id IS NOT NULL AND m.status != 'cancelled')
            OR EXISTS (SELECT 1 FROM payments p
                        WHERE p.membership_id = m.id AND p.kind = 'subscription'
                          AND p.status IN ('pending','unknown')))
        LIMIT 1`
    )
    .bind(m.user_id, m.id)
    .first();
  if (other) return other.sub ? stop('already_member', 'You already have a membership.') : needsReconciling();

  const last = await lastAttempt(db, 'membership_id', m.id, 'subscription');
  if (unresolved(last)) {
    const blocked = repeatBlocked(last);
    if (blocked) return blocked;
  }

  const product = await ensurePlanProduct(env, { slug: m.plan_slug, name: m.plan_name });
  if (!product.ok) return product;

  let row = last;
  if (!unresolved(last)) {
    const attempt = (last?.attempt ?? 0) + 1;
    row = { id: newId(), amount_cents: m.price_cents, idempotency_key: `fitzy:subscription:${m.id}:${attempt}` };
    try {
      const res = await db.prepare(
        `INSERT INTO payments (id, user_id, membership_id, kind, attempt, amount_cents, status, idempotency_key)
         SELECT ?, user_id, id, 'subscription', ?, ?, 'pending', ? FROM memberships
          WHERE id = ? AND status != 'cancelled' AND stripe_subscription_id IS NULL`
      ).bind(row.id, attempt, row.amount_cents, row.idempotency_key, m.id).run();
      if (!res.meta.changes) return stop('membership_changed', 'That membership just changed. Please try again.');
    } catch (e) {
      if (isDuplicate(e)) return inFlight();
      throw e;
    }
  }

  const sub = await createSubscription(env, {
    customerId: m.user_customer_id, priceCents: row.amount_cents,
    productId: product.id, membershipId: m.id, idempotencyKey: row.idempotency_key,
  });
  if (!sub.ok) {
    await closeAttempt(db, row.id, sub.outcome_unknown ? 'unknown' : 'failed', null, sub.error).run();
    return sub;
  }

  const cycle = sub.period_start && sub.period_end
    ? cycleFrom(sub.period_start, sub.period_end)
    : { cycle_start: m.cycle_start, cycle_end: m.cycle_end };
  const written = await db.batch([
    closeAttempt(db, row.id, 'succeeded', sub.id),
    db.prepare('UPDATE memberships SET stripe_subscription_id = ?, stripe_customer_id = ? WHERE id = ?')
      .bind(sub.id, m.user_customer_id, m.id),
    db.prepare(
      `UPDATE memberships SET status = ?, cycle_start = ?, cycle_end = ?
        WHERE id = ? AND status != 'cancelled'`
    ).bind(membershipStatus(sub.status) ?? m.status, cycle.cycle_start, cycle.cycle_end, m.id),
  ]);
  if (!written[2].meta.changes) {
    await endOrphanedSubscription(env, m.id);
    return stop('membership_cancelled', 'That membership was cancelled before it started.');
  }
  return { ...sub, ...cycle };
}

/**
 * End a subscription whose membership has already ended here, so it cannot
 * go on billing. Null when there is nothing to end.
 *
 * Whatever its first month cost has been paid and is not refunded by code:
 * that is a person's decision, and it is left for one.
 */
export async function endOrphanedSubscription(env, membershipId) {
  const m = await env.DB
    .prepare("SELECT * FROM memberships WHERE id = ? AND status = 'cancelled' AND stripe_subscription_id IS NOT NULL")
    .bind(membershipId)
    .first();
  if (!m) return null;
  const sub = await retrieveSubscription(env, m.stripe_subscription_id);
  if (!sub.ok) return sub;
  // Ended, or ending by itself at the end of a month they cancelled.
  if (membershipStatus(sub.status) === 'cancelled' || sub.cancel_at_period_end) return null;
  const r = await endSubscription(env, m.stripe_subscription_id);
  await reviewStatement(env.DB, {
    reason: r.ok ? 'membership_cancelled_after_payment' : 'subscription_not_ended',
    membershipId, stripeId: m.stripe_subscription_id, actual: m.price_cents,
  }).run();
  return r;
}

async function setMembershipCancel(env, membershipId, cancel) {
  if (!paymentsReady(env)) return { ...DISABLED };
  const m = await loadMembership(env.DB, membershipId);
  if (!m?.stripe_subscription_id) return stop('no_subscription', 'There is no subscription to change.');
  if (m.status === 'cancelled') return stop('membership_cancelled', 'That membership has ended.');

  const r = await (cancel ? cancelSubscriptionAtPeriodEnd : resumeSubscription)(env, m.stripe_subscription_id);
  if (!r.ok) return r;
  await env.DB
    .prepare(
      `UPDATE memberships
          SET cancel_at_period_end = ?,
              cancelled_at = CASE WHEN ? = 1 THEN COALESCE(cancelled_at, datetime('now')) END
        WHERE id = ? AND status != 'cancelled'`
    )
    .bind(cancel ? 1 : 0, cancel ? 1 : 0, m.id)
    .run();
  return r;
}

/** Stop renewing. The member keeps what they paid for until the cycle ends. */
export const cancelMembershipAtPeriodEnd = (env, id) => setMembershipCancel(env, id, true);
/** Changed their mind before the cycle ended. */
export const resumeMembership = (env, id) => setMembershipCancel(env, id, false);
