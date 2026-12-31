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

import { listRefunds, readIntent, retrieveSubscription, readSubscription } from './stripe.js';
import {
  CHARGE_KINDS, purseOf, intentStatements, refundListStatements, reviewStatement,
  settleIfCancelled, endOrphanedSubscription, orphanEnded,
  adoptCard, membershipStatus, cycleFrom,
} from './payments.js';

/** The events to subscribe the endpoint to. Listed in docs/payments.md. */
export const HANDLED_EVENTS = [
  'payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.requires_action',
  'charge.refunded', 'refund.failed', 'setup_intent.succeeded',
  'invoice.paid', 'invoice.payment_failed',
  'customer.subscription.updated', 'customer.subscription.deleted',
];

/** Our own charges carry these. A subscription's do not, and are handled as invoices. */
function orderCharge(pi) {
  const { order_id: orderId, kind } = pi.metadata ?? {};
  return orderId && CHARGE_KINDS.includes(kind) ? { orderId, kind } : null;
}

/**
 * The latest attempt that used a PaymentIntent. There always is one for a
 * charge of ours: the id is written down before the charge is sent.
 */
const latestAttempt = (db, intentId) => db
  .prepare(
    `SELECT * FROM payments WHERE stripe_id = ? AND kind IN (${CHARGE_KINDS.map(() => '?').join(',')})
      ORDER BY rowid DESC LIMIT 1`
  )
  .bind(intentId, ...CHARGE_KINDS)
  .first();

async function chargeSucceeded(db, pi) {
  const o = orderCharge(pi);
  if (!o) return [];
  const row = await latestAttempt(db, pi.id);
  const flag = (reason) => [reviewStatement(db, {
    reason, orderId: o.orderId, stripeId: pi.id, expected: row?.amount_cents ?? null, actual: pi.amount_received,
  })];
  if (!row || row.order_id !== o.orderId) return flag('unexpected_payment');
  if (row.status === 'succeeded') return [];
  if (pi.amount_received !== row.amount_cents) return flag('amount_mismatch');
  return intentStatements(db, row.order_id, row, { ...pi, status: 'succeeded' });
}

/**
 * A decline, or a bank asking for approval. An attempt can reuse the last
 * one's PaymentIntent, so this may be old news about that one. It is only a
 * reason to ask where the payment stands now.
 */
async function chargeNotPaid(db, pi, env) {
  const row = orderCharge(pi) && await latestAttempt(db, pi.id);
  // One still being sent will have its own answer in a moment.
  if (!row || !['unknown', 'requires_action'].includes(row.status)) return [];
  const now = await readIntent(env, pi.id);
  if (!now.ok) throw new Error(`could not read payment: ${now.error}`);
  return intentStatements(db, row.order_id, row, now.intent);
}

/** Take the refunds on a charge from Stripe's list, not from the event. */
async function syncRefunds(db, env, intentId) {
  const row = intentId && await latestAttempt(db, intentId);
  if (!row) return [];
  const list = await listRefunds(env, intentId);
  if (!list.ok) throw new Error(`could not read refunds: ${list.error}`);
  return refundListStatements(db, row.order_id, purseOf(row.kind), intentId, list.refunds);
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

  'payment_intent.payment_failed': chargeNotPaid,
  'payment_intent.requires_action': chargeNotPaid,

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
  'invoice.paid': async (db, invoice) => {
    const sub = invoiceSubscription(invoice);
    if (!sub) return [];
    const ours = await db.prepare(`SELECT id FROM memberships WHERE ${MATCH}`).bind(sub.id, sub.membershipId).first();
    if (!ours) {
      // Somebody is being billed for a membership we do not have, or for a
      // second subscription to one that we do.
      return [reviewStatement(db, {
        reason: 'unexpected_subscription', membershipId: sub.membershipId, stripeId: sub.id,
        actual: invoice.amount_paid, reopen: true,
      })];
    }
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
    ).bind(isoFrom(sub.ended_at ?? Math.floor(Date.now() / 1000)), sub.id, sub.id, sub.membership_id),
    orphanEnded(db, sub.id)];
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
