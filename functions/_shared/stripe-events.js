/**
 * What each Stripe event changes.
 *
 * statementsFor() returns the writes instead of making them, so the route
 * can commit them together with the event id. followUp() then does anything
 * that has to go back to Stripe, such as refunding an order that was
 * cancelled while it was being paid for. Either throws when Stripe cannot
 * be reached; the route answers 500 and Stripe delivers the event again.
 *
 * Events arrive more than once and out of order. Every write here is one
 * that is still right in either case.
 */

import { listRefunds, retrieveSubscription, readSubscription } from './stripe.js';
import {
  CHARGES, paidStatements, unpaidStatements, refundListStatements, reviewStatement,
  settleIfCancelled, endOrphanedSubscription, adoptCard, membershipStatus, cycleFrom,
} from './payments.js';

/** The events to subscribe the endpoint to. Listed in docs/payments.md. */
export const HANDLED_EVENTS = [
  'payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.requires_action',
  'charge.refunded', 'refund.failed', 'setup_intent.succeeded',
  'invoice.paid', 'invoice.payment_failed',
  'customer.subscription.updated', 'customer.subscription.deleted',
];

const CHARGE_KINDS = ['booking', 'fuel', 'fuel_adjustment', 'cancellation_fee'];

/** Our own charges carry these. A subscription's do not, and are handled as invoices. */
function orderCharge(pi) {
  const { order_id: orderId, kind } = pi.metadata ?? {};
  return orderId && CHARGE_KINDS.includes(kind) ? { orderId, kind } : null;
}

/**
 * The order and the ledger row a PaymentIntent event belongs to.
 *
 * The row that already names this intent, or else the latest one if it is
 * still waiting to learn its intent's id because a response was lost.
 */
async function findCharge(db, pi) {
  const o = orderCharge(pi);
  if (!o) return null;
  const order = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(o.orderId).first();
  const { results: rows } = await db
    .prepare('SELECT * FROM payments WHERE order_id = ? AND kind = ? ORDER BY attempt DESC')
    .bind(o.orderId, o.kind)
    .all();
  const latest = rows[0] ?? null;
  const row = rows.find((r) => r.stripe_id === pi.id) ?? (latest && !latest.stripe_id ? latest : null);
  const recorded = CHARGES[o.kind] ? order?.[CHARGES[o.kind].pi] : null;
  return { ...o, order, row, latest, expected: !recorded || recorded === pi.id };
}

async function chargeSucceeded(db, pi) {
  const f = await findCharge(db, pi);
  if (!f || f.row?.status === 'succeeded') return [];
  const amount = pi.amount_received;
  const flag = (reason, expected) => reviewStatement(db, {
    reason, orderId: f.orderId, stripeId: pi.id, expected, actual: amount,
  });

  if (!f.order || !f.row || !f.expected) return [flag('unexpected_payment', f.row?.amount_cents ?? null)];
  if (amount !== f.row.amount_cents) return [flag('amount_mismatch', f.row.amount_cents)];

  // The charge we sent, but the order asks for something else by now. The
  // ledger records the money; paidStatements leaves the order unpaid.
  const total = CHARGES[f.kind] ? f.order[CHARGES[f.kind].total] : amount;
  return [
    ...paidStatements(db, f.kind, f.orderId, f.row.id, pi.id, amount),
    ...(total === amount ? [] : [flag('amount_mismatch', total)]),
  ];
}

async function chargeNotPaid(db, pi, status, code) {
  const f = await findCharge(db, pi);
  // Old news about an earlier try, or a request whose own answer is on its
  // way, must not overwrite what is known.
  if (!f?.order || !f.row || !f.expected || f.row.id !== f.latest.id
      || f.row.status === 'pending' || f.row.status === 'succeeded') return [];
  return unpaidStatements(db, f.kind, f.orderId, f.row.id, pi.id, status, code);
}

/** Take the refunds on a charge from Stripe's list, not from the event. */
async function syncRefunds(db, env, paymentIntentId) {
  if (!paymentIntentId) return [];
  const order = await db
    .prepare('SELECT id, stripe_booking_pi, stripe_fuel_pi FROM orders WHERE stripe_booking_pi = ? OR stripe_fuel_pi = ?')
    .bind(paymentIntentId, paymentIntentId)
    .first();
  if (!order) {
    // A refund, made by hand, of a charge the order keeps no total for.
    const row = await db
      .prepare("SELECT * FROM payments WHERE stripe_id = ? AND kind IN ('fuel_adjustment','cancellation_fee')")
      .bind(paymentIntentId)
      .first();
    return row
      ? [reviewStatement(db, { reason: 'refund_by_hand', orderId: row.order_id, stripeId: paymentIntentId, expected: row.amount_cents })]
      : [];
  }
  const list = await listRefunds(env, paymentIntentId);
  if (!list.ok) throw new Error(`could not read refunds: ${list.error}`);
  const kind = order.stripe_booking_pi === paymentIntentId ? 'booking' : 'fuel';
  return refundListStatements(db, kind, order.id, list.refunds);
}

function invoiceSubscription(invoice) {
  if (invoice.parent?.type !== 'subscription_details') return null;
  const d = invoice.parent.subscription_details;
  if (!d?.subscription) return null;
  return {
    id: typeof d.subscription === 'string' ? d.subscription : d.subscription.id,
    membershipId: d.metadata?.membership_id ?? null,
  };
}

/** The service period on the invoice, from its latest-ending recurring line. */
function invoicePeriod(invoice) {
  return (invoice.lines?.data ?? [])
    .filter((l) => l.period && l.period.end > l.period.start)
    .map((l) => l.period)
    .sort((a, b) => b.end - a.end)[0] ?? null;
}

// By subscription id, or by our own id for an event that beats our API
// response to the database.
const MATCH = '(stripe_subscription_id = ? OR (stripe_subscription_id IS NULL AND id = ?))';

function invoiceLedger(db, invoice, sub, status, cents) {
  return db
    .prepare(
      `INSERT INTO payments (id, user_id, membership_id, kind, amount_cents, status,
                             stripe_id, idempotency_key)
       SELECT ?, user_id, id, 'membership', ?, ?, ?, ? FROM memberships WHERE ${MATCH}
       ON CONFLICT (idempotency_key) DO UPDATE
         SET status = excluded.status, amount_cents = excluded.amount_cents,
             updated_at = datetime('now')
       WHERE payments.status != 'succeeded'`
    )
    .bind(crypto.randomUUID(), cents, status, invoice.id, `invoice:${invoice.id}`, sub.id, sub.membershipId);
}

const isoFrom = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');

const handlers = {
  'payment_intent.succeeded': chargeSucceeded,

  'payment_intent.payment_failed': (db, pi) => {
    const e = pi.last_payment_error ?? {};
    return chargeNotPaid(db, pi, 'failed', e.decline_code === 'authentication_required'
      ? 'authentication_required' : (e.code ?? 'card_declined'));
  },

  'payment_intent.requires_action': (db, pi) =>
    chargeNotPaid(db, pi, 'requires_action', 'authentication_required'),

  // Includes refunds made by hand in the Stripe dashboard.
  'charge.refunded': (db, ch, env) => syncRefunds(db, env, ch.payment_intent),

  // A refund can be accepted and then bounce days later. The customer does
  // not have the money, so somebody has to be told.
  'refund.failed': async (db, re, env) => [
    ...(await syncRefunds(db, env, re.payment_intent)),
    reviewStatement(db, {
      reason: 'refund_failed', orderId: re.metadata?.order_id ?? null, stripeId: re.id, actual: re.amount,
    }),
  ],

  // Covers a customer who closes the tab the moment their card is accepted.
  'setup_intent.succeeded': async (db, si, env) => {
    if (!si.customer || !si.payment_method) return [];
    const user = await db
      .prepare('SELECT * FROM users WHERE stripe_customer_id = ? AND deleted_at IS NULL')
      .bind(si.customer)
      .first();
    if (!user || user.stripe_payment_method_id === si.payment_method) return [];
    const r = await adoptCard(env, user, si.payment_method, si.created);
    // A card that is gone or not theirs will still be so next time. Anything
    // else is worth another delivery.
    if (!r.ok && !['not_your_card', 'not_a_card', 'superseded', 'resource_missing'].includes(r.error)) {
      throw new Error(`could not save card: ${r.error}`);
    }
    return [];
  },

  // The one event that moves a membership into its next cycle. Doing it on
  // subscription.updated would hand out fresh visits before the renewal
  // had been paid for.
  'invoice.paid': (db, invoice) => {
    const sub = invoiceSubscription(invoice);
    if (!sub) return [];
    const out = [
      invoiceLedger(db, invoice, sub, 'succeeded', invoice.amount_paid),
      // Settles a join whose response was lost.
      db.prepare(
        `UPDATE payments SET status = 'succeeded', stripe_id = ?, error_code = NULL, updated_at = datetime('now')
          WHERE kind = 'subscription' AND status IN ('pending','unknown')
            AND membership_id IN (SELECT id FROM memberships WHERE ${MATCH})`
      ).bind(sub.id, sub.id, sub.membershipId),
      // Kept even on a membership that has ended, so the subscription can
      // be found and ended too.
      db.prepare('UPDATE memberships SET stripe_subscription_id = ? WHERE id = ? AND stripe_subscription_id IS NULL')
        .bind(sub.id, sub.membershipId),
    ];
    const period = invoicePeriod(invoice);
    if (period) {
      const c = cycleFrom(period.start, period.end);
      out.push(db.prepare(
        `UPDATE memberships
            SET status = 'active', cycle_start = ?, cycle_end = ?,
                stripe_customer_id = COALESCE(stripe_customer_id, ?)
          WHERE stripe_subscription_id = ? AND status != 'cancelled'
            AND (cycle_start <= ? OR status = 'paused')`
      ).bind(c.cycle_start, c.cycle_end, invoice.customer, sub.id, c.cycle_start));
    }
    return out;
  },

  'invoice.payment_failed': (db, invoice) => {
    const sub = invoiceSubscription(invoice);
    if (!sub) return [];
    return [
      invoiceLedger(db, invoice, sub, 'failed', invoice.amount_due),
      // Unless that same invoice has been paid since.
      db.prepare(
        `UPDATE memberships SET status = 'past_due'
          WHERE stripe_subscription_id = ? AND status = 'active'
            AND NOT EXISTS (SELECT 1 FROM payments WHERE stripe_id = ? AND status = 'succeeded')`
      ).bind(sub.id, invoice.id),
    ];
  },

  'customer.subscription.updated': async (db, payload, env) => {
    // Two updates can land in the wrong order and nothing in the payload
    // says which is newer. Ask for the current state instead.
    const sub = await retrieveSubscription(env, payload.id);
    if (!sub.ok) throw new Error(`could not read subscription: ${sub.error}`);
    const status = membershipStatus(sub.status);
    if (!status) return [];
    return [db.prepare(
      `UPDATE memberships
          SET status = ?, cancel_at_period_end = ?, stripe_subscription_id = ?,
              cancelled_at = CASE WHEN ? = 'cancelled' THEN COALESCE(cancelled_at, datetime('now'))
                                  ELSE cancelled_at END
        WHERE ${MATCH} AND status != 'cancelled'`
    ).bind(status, sub.cancel_at_period_end ? 1 : 0, sub.id, status, sub.id, sub.membership_id)];
  },

  'customer.subscription.deleted': (db, payload) => {
    const sub = readSubscription(payload);
    return [db.prepare(
      `UPDATE memberships
          SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, ?), stripe_subscription_id = ?
        WHERE ${MATCH}`
    ).bind(isoFrom(sub.ended_at ?? Math.floor(Date.now() / 1000)), sub.id, sub.id, sub.membership_id)];
  },
};

/** The writes for one verified event. An event we do not handle has none. */
export async function statementsFor(env, event) {
  const handler = Object.hasOwn(handlers, event.type) ? handlers[event.type] : null;
  return handler ? handler(env.DB, event.data.object, env) : [];
}

/**
 * What an event means for something that has since been cancelled here.
 *
 * Runs after the event is recorded, and again if it is delivered again, so
 * a refund that could not be sent is tried until it is.
 */
export async function followUp(env, event) {
  const object = event.data.object;
  let result = null;

  if (event.type.startsWith('payment_intent.')) {
    const o = orderCharge(object);
    if (o && o.kind !== 'cancellation_fee') result = await settleIfCancelled(env, o.orderId);
  } else if (event.type === 'invoice.paid' || event.type === 'customer.subscription.updated') {
    const id = event.type === 'invoice.paid' ? invoiceSubscription(object)?.id : object.id;
    const m = id && await env.DB
      .prepare('SELECT id FROM memberships WHERE stripe_subscription_id = ?')
      .bind(id)
      .first();
    if (m) result = await endOrphanedSubscription(env, m.id);
  }

  const waiting = [result, result?.booking, result?.fuel].find((r) => r?.outcome_unknown);
  if (waiting) throw new Error(`could not settle a cancellation: ${waiting.error}`);
}
