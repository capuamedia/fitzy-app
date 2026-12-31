/**
 * Moving money, and writing down what happened.
 *
 * stripe.js talks to Stripe and knows nothing about orders. This knows
 * about orders and is what the rest of the app calls. docs/payments.md says
 * where each function belongs.
 *
 * Every charge is written to `payments` before the request goes out. The
 * answer to "did that go through?" can be "we don't know", and when it is,
 * the row holds the idempotency key that makes asking again safe.
 *
 * With no Stripe key, every function here returns { ok: false,
 * disabled: true } before touching the database.
 */

import { serviceDate, centsToUsd, newId } from './lib.js';
import { addDays } from './booking.js';
import { LIVE_ORDER_STATUSES } from './profile.js';
import {
  stripeEnabled, ensureCustomer, retrievePaymentMethod, setDefaultPaymentMethod,
  detachPaymentMethod, chargeBooking, chargeFuelOffSession, cancelPaymentIntent, refund,
  ensurePlanProduct, createSubscription, cancelSubscriptionAtPeriodEnd, resumeSubscription,
} from './stripe.js';

const DISABLED = Object.freeze({
  ok: false, disabled: true, id: null, status: null,
  error: 'payments_disabled', message: 'Card payments are not switched on yet.',
  requires_action: false,
});

const stop = (error, message, extra = {}) =>
  ({ ok: false, id: null, status: null, error, message, requires_action: false, ...extra });
const done = (status, id = null, extra = {}) =>
  ({ ok: true, id, status, error: null, requires_action: false, ...extra });

/** Column names per charge. Fixed strings, never input. */
export const CHARGES = {
  booking: {
    total: 'booking_total_cents', pi: 'stripe_booking_pi',
    status: 'booking_payment_status', error: 'booking_payment_error',
    refunded: 'booking_refunded_cents',
  },
  fuel: {
    total: 'fuel_total_cents', pi: 'stripe_fuel_pi',
    status: 'fuel_payment_status', error: 'fuel_payment_error',
    refunded: 'fuel_refunded_cents',
  },
};

const COLLECTED = ['paid', 'partially_refunded', 'refunded'];

/* ------------------------------------------------------------- attempts -- */

// A request can still be running for this long, so a second caller waits.
const IN_FLIGHT_SECONDS = 120;
// Stripe keeps an idempotency key for at least 24 hours. Past that, the
// same key could start a second charge, so stop well short of it.
const REPLAY_LIMIT_SECONDS = 23 * 3600;

/**
 * Open the next attempt, or pick an unresolved one back up.
 *
 * Returns { row } to go ahead with, or { blocked } with the result to
 * return instead.
 */
async function openAttempt(db, { order, kind, amountCents, stripeId = null }) {
  const last = await db
    .prepare(
      `SELECT *, unixepoch('now') - unixepoch(updated_at) AS idle_s,
              unixepoch('now') - unixepoch(created_at) AS age_s
         FROM payments WHERE order_id = ? AND kind = ?
        ORDER BY attempt DESC LIMIT 1`
    )
    .bind(order.id, kind)
    .first();

  if (last && (last.status === 'pending' || last.status === 'unknown')) {
    if (last.status === 'pending' && last.idle_s < IN_FLIGHT_SECONDS) {
      return { blocked: stop('in_flight', 'That payment is already going through.', { outcome_unknown: true }) };
    }
    if (last.age_s > REPLAY_LIMIT_SECONDS) {
      return {
        blocked: stop('needs_reconciling',
          'We need to check on an earlier payment before trying again.', { outcome_unknown: true }),
      };
    }
    // Same key, same amount, same card: Stripe returns what happened the
    // first time rather than doing it twice.
    return { row: last };
  }

  const attempt = (last?.attempt ?? 0) + 1;
  const row = {
    id: newId(), user_id: order.user_id, order_id: order.id, kind, attempt,
    amount_cents: amountCents, payment_method_id: order.stripe_payment_method_id,
    stripe_id: stripeId, idempotency_key: `fitzy:${kind}:${order.id}:${attempt}`,
  };
  try {
    await db
      .prepare(
        `INSERT INTO payments (id, user_id, order_id, kind, attempt, amount_cents, status,
                               payment_method_id, stripe_id, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
      .bind(row.id, row.user_id, row.order_id, row.kind, row.attempt, row.amount_cents,
        row.payment_method_id, row.stripe_id, row.idempotency_key)
      .run();
  } catch (e) {
    if (!/UNIQUE/i.test(String(e?.message))) throw e;
    return { blocked: stop('in_flight', 'That payment is already going through.', { outcome_unknown: true }) };
  }
  return { row };
}

const closeAttempt = (db, row, result, status) => db
  .prepare(
    `UPDATE payments
        SET status = ?, stripe_id = COALESCE(?, stripe_id), error_code = ?, updated_at = datetime('now')
      WHERE id = ? AND status != 'succeeded'`
  )
  .bind(status, result.id, status === 'succeeded' ? null : result.error, row.id);

/* ----------------------------------------------- what an outcome writes --
 * Shared with the webhook handler, so an order ends up the same whether we
 * heard from the API response or from the event.
 * ------------------------------------------------------------------------- */

/** The money moved. Wins over any earlier state except a refund. */
export function paidStatements(db, kind, orderId, paymentIntentId, amountCents) {
  const c = CHARGES[kind];
  return [
    db.prepare(
      `UPDATE orders
          SET ${c.status} = CASE WHEN ${c.status} IN ('partially_refunded','refunded')
                                 THEN ${c.status} ELSE 'paid' END,
              ${c.error} = NULL, ${c.pi} = ?
        WHERE id = ?`
    ).bind(paymentIntentId, orderId),
    db.prepare(
      `UPDATE payments
          SET status = 'succeeded', stripe_id = ?, amount_cents = ?, error_code = NULL,
              updated_at = datetime('now')
        WHERE order_id = ? AND kind = ? AND (stripe_id = ? OR stripe_id IS NULL)
          AND attempt = (SELECT MAX(attempt) FROM payments WHERE order_id = ? AND kind = ?)`
    ).bind(paymentIntentId, amountCents, orderId, kind, paymentIntentId, orderId, kind),
  ];
}

/** It did not. Never undoes a payment: events can arrive out of order. */
export function unpaidStatements(db, kind, orderId, paymentIntentId, status, errorCode) {
  const c = CHARGES[kind];
  return [
    db.prepare(
      `UPDATE orders
          SET ${c.status} = ?, ${c.error} = ?, ${c.pi} = COALESCE(?, ${c.pi})
        WHERE id = ? AND ${c.status} NOT IN ('paid','partially_refunded','refunded','cancelled')
          AND (${c.pi} IS NULL OR ? IS NULL OR ${c.pi} = ?)`
    ).bind(status, errorCode, paymentIntentId, orderId, paymentIntentId, paymentIntentId),
    db.prepare(
      `UPDATE payments
          SET status = ?, stripe_id = COALESCE(?, stripe_id), error_code = ?,
              updated_at = datetime('now')
        WHERE order_id = ? AND kind = ? AND status != 'succeeded'
          AND (stripe_id IS NULL OR stripe_id = ?)
          AND attempt = (SELECT MAX(attempt) FROM payments WHERE order_id = ? AND kind = ?)`
    ).bind(status === 'requires_action' ? 'requires_action' : 'failed',
      paymentIntentId, errorCode, orderId, kind, paymentIntentId, orderId, kind),
  ];
}

/* -------------------------------------------------------------- charges -- */

const loadOrder = (db, orderId) => db
  .prepare(
    `SELECT o.*, u.stripe_customer_id, u.stripe_payment_method_id
       FROM orders o JOIN users u ON u.id = o.user_id
      WHERE o.id = ?`
  )
  .bind(orderId)
  .first();

const setOrder = (db, kind, orderId, status, error = null) => {
  const c = CHARGES[kind];
  return db
    .prepare(
      `UPDATE orders SET ${c.status} = ?, ${c.error} = ?
        WHERE id = ? AND ${c.status} NOT IN ('paid','partially_refunded','refunded')`
    )
    .bind(status, error, orderId);
};

async function chargeOrder(env, kind, orderId) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  const db = env.DB;
  const c = CHARGES[kind];

  const order = await loadOrder(db, orderId);
  if (!order) return stop('no_such_order', 'Order not found.');

  // Safe to call twice: the second call reports the first one's payment.
  if (order[c.status] === 'paid') return done('succeeded', order[c.pi], { already: true });
  if (COLLECTED.includes(order[c.status])) {
    return stop('already_refunded', 'This charge has already been refunded.');
  }
  if (order.status === 'cancelled') return stop('order_cancelled', 'This order was cancelled.');

  const amount = order[c.total];
  if (kind === 'fuel') {
    if (amount == null || order.status !== 'delivered') {
      return stop('not_settled', 'Record the gallons before charging for fuel.');
    }
    // 'mixed' is cash for the fuel and card for the booking. Both of these
    // mean the fuel is already in Justin's hand.
    if (order.settlement_method !== 'card') {
      await setOrder(db, kind, orderId, 'not_required').run();
      return done('not_required');
    }
  }
  if (amount === 0) {
    await setOrder(db, kind, orderId, 'not_required').run();
    return done('not_required');
  }

  if (!order.stripe_customer_id || !order.stripe_payment_method_id) {
    await setOrder(db, kind, orderId, 'failed', 'no_card').run();
    return stop('no_card', 'Add a card before we can take payment.');
  }

  const { row, blocked } = await openAttempt(db, {
    order, kind, amountCents: amount, stripeId: order[c.pi],
  });
  if (blocked) return blocked;
  await setOrder(db, kind, orderId, 'processing').run();

  const send = kind === 'fuel' ? chargeFuelOffSession : chargeBooking;
  const result = await send(env, {
    customerId: order.stripe_customer_id,
    paymentMethodId: row.payment_method_id,
    amountCents: row.amount_cents,
    orderId,
    idempotencyKey: row.idempotency_key,
    paymentIntentId: row.stripe_id,
    description: `Fitzy ${kind === 'fuel' ? 'fuel' : 'delivery'} ${order.delivery_date}`,
  });

  if (result.ok) {
    await db.batch(paidStatements(db, kind, orderId, result.id, result.amount_cents));
  } else if (result.outcome_unknown || result.status === 'processing') {
    // Not a failure and not a payment. The order stays 'processing' until
    // the webhook, or a retry on the same key, says which.
    await closeAttempt(db, row, result, 'unknown').run();
  } else {
    await db.batch(unpaidStatements(db, kind, orderId, result.id ?? row.stripe_id,
      result.status === 'requires_action' ? 'requires_action' : 'failed', result.error));
  }
  return result;
}

/** Charge fees and tip when the booking is placed. */
export const chargeBookingForOrder = (env, orderId) => chargeOrder(env, 'booking', orderId);

/** Charge the fuel after ops settles the delivery. Also the retry. */
export const chargeFuelForOrder = (env, orderId) => chargeOrder(env, 'fuel', orderId);

/**
 * Undo the booking charge when an order is cancelled.
 *
 * `amountCents` is cancellationTerms(...).refund_cents and is not second-
 * guessed here. One refund per order: calling this twice returns the first
 * refund, so a double tap on Cancel cannot refund twice. Anything beyond
 * that is a judgement call and belongs in the Stripe dashboard.
 *
 * A booking charge that never went through is called off instead, so a
 * customer cannot approve a payment for a delivery that is not coming.
 */
export async function refundBookingForCancellation(env, orderId, amountCents) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  const db = env.DB;

  const order = await loadOrder(db, orderId);
  if (!order) return stop('no_such_order', 'Order not found.');

  const earlier = await db
    .prepare(`SELECT * FROM payments WHERE order_id = ? AND kind = 'refund' AND status = 'succeeded' LIMIT 1`)
    .bind(orderId)
    .first();
  if (earlier) return done('succeeded', earlier.stripe_id, { already: true, amount_cents: earlier.amount_cents });

  if (!COLLECTED.includes(order.booking_payment_status)) {
    if (!order.stripe_booking_pi) {
      if (order.booking_payment_status === 'processing') {
        return stop('charge_outcome_unknown',
          'We are still confirming the original payment.', { outcome_unknown: true });
      }
      if (order.booking_payment_status !== 'not_required') {
        await setOrder(db, 'booking', orderId, 'cancelled').run();
      }
      return done('nothing_charged');
    }
    const called = await cancelPaymentIntent(env, order.stripe_booking_pi);
    if (called.ok) {
      await setOrder(db, 'booking', orderId, 'cancelled').run();
      return done('nothing_charged', order.stripe_booking_pi);
    }
    if (called.status !== 'succeeded') return called;
    // It went through after all and the webhook has not reached us yet.
    await db.batch(paidStatements(db, 'booking', orderId, order.stripe_booking_pi, order.booking_total_cents));
    order.booking_payment_status = 'paid';
  }

  if (!Number.isInteger(amountCents) || amountCents < 0) {
    return stop('invalid_amount', 'That refund amount is not valid.');
  }
  if (amountCents === 0) return done('nothing_due');
  if (amountCents > order.booking_total_cents - order.booking_refunded_cents) {
    return stop('exceeds_refundable', 'That is more than is left to refund.');
  }

  const { row, blocked } = await openAttempt(db, { order, kind: 'refund', amountCents });
  if (blocked) return blocked;

  const result = await refund(env, {
    paymentIntentId: order.stripe_booking_pi,
    amountCents: row.amount_cents,
    orderId,
    idempotencyKey: row.idempotency_key,
  });
  if (result.ok) {
    await db.batch([
      closeAttempt(db, row, result, 'succeeded'),
      ...refundedStatements(db, order.stripe_booking_pi, order.booking_refunded_cents + row.amount_cents),
    ]);
    return { ...result, amount_cents: row.amount_cents };
  }
  await closeAttempt(db, row, result, result.outcome_unknown ? 'unknown' : 'failed').run();
  return result;
}

/**
 * Record a refunded total against whichever charge it belongs to.
 *
 * Takes the running total rather than an increment: our own response and
 * the webhook both report the same refund, and two totals agree where two
 * increments would double it.
 */
export function refundedStatements(db, paymentIntentId, refundedCents) {
  return Object.values(CHARGES).map((c) => db
    .prepare(
      `UPDATE orders
          SET ${c.refunded} = MAX(${c.refunded}, ?),
              ${c.status} = CASE WHEN MAX(${c.refunded}, ?) >= ${c.total}
                                 THEN 'refunded' ELSE 'partially_refunded' END
        WHERE ${c.pi} = ?`
    )
    .bind(refundedCents, refundedCents, paymentIntentId));
}

/* ---------------------------------------------------------- unpaid fuel -- */

/**
 * Fuel delivered and not paid for, oldest first.
 *
 * 'not_charged' is in here on purpose: a delivery settled to the card that
 * nobody then charged is owed just as much as a declined one.
 */
export async function unpaidFuel(db, limit = 50) {
  const { results } = await db
    .prepare(
      `SELECT o.id, o.delivery_date, o.fuel_total_cents, o.fuel_payment_status,
              o.fuel_payment_error, u.first_name, u.last_name, u.phone
         FROM orders o JOIN users u ON u.id = o.user_id
        WHERE o.status = 'delivered' AND o.settlement_method = 'card'
          AND o.fuel_total_cents > 0
          AND o.fuel_payment_status IN ('not_charged','processing','requires_action','failed')
        ORDER BY o.delivery_date ASC, o.id ASC LIMIT ?`
    )
    .bind(limit)
    .all();
  return results.map((o) => ({ ...o, fuel_total: centsToUsd(o.fuel_total_cents) }));
}

/* --------------------------------------------------------- card on file -- */

/** The user's Stripe customer id, created and stored on first use. */
export async function customerFor(env, user) {
  const r = await ensureCustomer(env, user);
  if (r.ok && r.id !== user.stripe_customer_id) {
    await env.DB
      .prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ? AND stripe_customer_id IS NULL')
      .bind(r.id, user.id)
      .run();
  }
  return r;
}

/**
 * Make a card the one on file.
 *
 * Called when the browser finishes and again when the webhook arrives, in
 * either order. What the card is, and whose, comes from Stripe and never
 * from the request.
 */
export async function adoptCard(env, user, paymentMethodId) {
  const pm = await retrievePaymentMethod(env, paymentMethodId);
  if (!pm.ok) return pm;
  // A late event about a card that has since been replaced or removed
  // stops here, because that card is no longer attached to anyone.
  if (!user.stripe_customer_id || pm.customer !== user.stripe_customer_id) {
    return stop('not_your_card', 'That card could not be saved. Please add it again.');
  }
  if (pm.type !== 'card') return stop('not_a_card', 'Please use a card.');

  const set = await setDefaultPaymentMethod(env, {
    customerId: user.stripe_customer_id, paymentMethodId: pm.id,
  });
  if (!set.ok) return set;

  await env.DB
    .prepare(
      `UPDATE users SET stripe_payment_method_id = ?, card_brand = ?, card_last4 = ?
        WHERE id = ? AND stripe_customer_id = ?`
    )
    .bind(pm.id, pm.brand, pm.last4, user.id, user.stripe_customer_id)
    .run();

  // One card on file. A leftover is untidy, not harmful, so failing to
  // detach it does not fail the save.
  const old = user.stripe_payment_method_id;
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
    .prepare(
      `SELECT 1 AS n FROM orders
        WHERE user_id = ? AND status = 'delivered' AND settlement_method = 'card'
          AND fuel_total_cents > 0
          AND fuel_payment_status IN ('not_charged','processing','requires_action','failed')
        LIMIT 1`
    )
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
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (!user.stripe_payment_method_id) return done('none');
  const r = await detachPaymentMethod(env, user.stripe_payment_method_id);
  if (!r.ok) return r;
  await env.DB
    .prepare(
      `UPDATE users SET stripe_payment_method_id = NULL, card_brand = NULL, card_last4 = NULL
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
 * The row comes first because its id is both the idempotency key and how
 * the webhook finds it. The price is the row's `price_cents`, captured from
 * the member's zone when they joined. Insert it with status 'paused'; this
 * makes it 'active' only once the first month is paid.
 */
export async function startMembership(env, membershipId) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  const db = env.DB;

  const m = await loadMembership(db, membershipId);
  if (!m) return stop('no_such_membership', 'Membership not found.');
  if (m.stripe_subscription_id) return done(m.status, m.stripe_subscription_id, { already: true });
  if (m.status === 'cancelled') return stop('membership_cancelled', 'That membership has ended.');
  if (!m.user_customer_id || !m.stripe_payment_method_id) {
    return stop('no_card', 'Add a card before we can take payment.');
  }
  const other = await db
    .prepare(
      `SELECT id FROM memberships
        WHERE user_id = ? AND id != ? AND stripe_subscription_id IS NOT NULL AND status != 'cancelled'
        LIMIT 1`
    )
    .bind(m.user_id, m.id)
    .first();
  if (other) return stop('already_member', 'You already have a membership.');

  const product = await ensurePlanProduct(env, { slug: m.plan_slug, name: m.plan_name });
  if (!product.ok) return product;

  const sub = await createSubscription(env, {
    customerId: m.user_customer_id, priceCents: m.price_cents,
    productId: product.id, membershipId: m.id,
  });
  if (!sub.ok) return sub;

  const cycle = sub.period_start && sub.period_end
    ? cycleFrom(sub.period_start, sub.period_end)
    : { cycle_start: m.cycle_start, cycle_end: m.cycle_end };
  await db
    .prepare(
      `UPDATE memberships
          SET stripe_subscription_id = ?, stripe_customer_id = ?, status = ?,
              cycle_start = ?, cycle_end = ?
        WHERE id = ? AND status != 'cancelled'`
    )
    .bind(sub.id, m.user_customer_id, membershipStatus(sub.status) ?? m.status,
      cycle.cycle_start, cycle.cycle_end, m.id)
    .run();
  return { ...sub, ...cycle };
}

async function setMembershipCancel(env, membershipId, cancel) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  const m = await loadMembership(env.DB, membershipId);
  if (!m?.stripe_subscription_id) return stop('no_subscription', 'There is no subscription to change.');
  if (m.status === 'cancelled') return stop('membership_cancelled', 'That membership has ended.');

  const r = await (cancel ? cancelSubscriptionAtPeriodEnd : resumeSubscription)(env, m.stripe_subscription_id);
  if (!r.ok) return r;
  await env.DB
    .prepare('UPDATE memberships SET cancel_at_period_end = ? WHERE id = ?')
    .bind(cancel ? 1 : 0, m.id)
    .run();
  return r;
}

/** Stop renewing. The member keeps what they paid for until the cycle ends. */
export const cancelMembershipAtPeriodEnd = (env, id) => setMembershipCancel(env, id, true);
/** Changed their mind before the cycle ended. */
export const resumeMembership = (env, id) => setMembershipCancel(env, id, false);
