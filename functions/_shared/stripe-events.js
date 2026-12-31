/**
 * What each Stripe event changes.
 *
 * statementsFor() returns the writes instead of making them, so the route
 * can commit them together with the event id. It throws when it needs
 * something from Stripe and cannot get it; the route answers 500 and Stripe
 * delivers the event again.
 *
 * Events arrive more than once and out of order. Every write here is one
 * that is still right in either case.
 */

import { stripeEnabled, retrieveSubscription, readSubscription } from './stripe.js';
import {
  CHARGES, paidStatements, unpaidStatements, refundedStatements,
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
  return orderId && Object.hasOwn(CHARGES, kind) ? { orderId, kind } : null;
}

function invoiceSubscription(invoice) {
  const d = invoice.parent?.subscription_details;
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
  'payment_intent.succeeded': (db, pi) => {
    const o = orderCharge(pi);
    return o ? paidStatements(db, o.kind, o.orderId, pi.id, pi.amount_received) : [];
  },

  'payment_intent.payment_failed': (db, pi) => {
    const o = orderCharge(pi);
    if (!o) return [];
    const e = pi.last_payment_error ?? {};
    const code = e.decline_code === 'authentication_required'
      ? 'authentication_required' : (e.code ?? 'card_declined');
    return unpaidStatements(db, o.kind, o.orderId, pi.id, 'failed', code);
  },

  'payment_intent.requires_action': (db, pi) => {
    const o = orderCharge(pi);
    return o
      ? unpaidStatements(db, o.kind, o.orderId, pi.id, 'requires_action', 'authentication_required')
      : [];
  },

  // Includes refunds made by hand in the Stripe dashboard.
  'charge.refunded': (db, ch) => (ch.payment_intent
    ? refundedStatements(db, ch.payment_intent, ch.amount_refunded) : []),

  // A refund can be accepted and then bounce days later. The customer does
  // not have the money, so the order must stop saying they do.
  'refund.failed': (db, re) => {
    if (!re.payment_intent) return [];
    return [
      ...Object.values(CHARGES).map((c) => db.prepare(
        `UPDATE orders
            SET ${c.refunded} = MAX(0, ${c.refunded} - ?),
                ${c.status} = CASE WHEN ${c.refunded} - ? <= 0 THEN 'paid' ELSE 'partially_refunded' END,
                ${c.error} = 'refund_failed'
          WHERE ${c.pi} = ? AND ${c.refunded} > 0
            AND NOT EXISTS (SELECT 1 FROM payments WHERE stripe_id = ? AND status = 'failed')`
      ).bind(re.amount, re.amount, re.payment_intent, re.id)),
      db.prepare(
        `UPDATE payments SET status = 'failed', error_code = 'refund_failed', updated_at = datetime('now')
          WHERE stripe_id = ? AND kind = 'refund'`
      ).bind(re.id),
    ];
  },

  // Covers a customer who closes the tab the moment their card is accepted.
  'setup_intent.succeeded': async (db, si, env) => {
    if (!si.customer || !si.payment_method) return [];
    // Card details are not on this event, so without a key there is
    // nothing worth saving.
    if (!stripeEnabled(env)) return [];
    const user = await db
      .prepare('SELECT * FROM users WHERE stripe_customer_id = ? AND deleted_at IS NULL')
      .bind(si.customer)
      .first();
    if (!user || user.stripe_payment_method_id === si.payment_method) return [];
    const r = await adoptCard(env, user, si.payment_method);
    // A card that is gone or not theirs will still be so next time. Anything
    // else is worth another delivery.
    if (!r.ok && !['not_your_card', 'not_a_card', 'resource_missing'].includes(r.error)) {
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
    const out = [invoiceLedger(db, invoice, sub, 'succeeded', invoice.amount_paid)];
    const period = invoicePeriod(invoice);
    if (period) {
      const c = cycleFrom(period.start, period.end);
      out.push(db.prepare(
        `UPDATE memberships
            SET status = 'active', cycle_start = ?, cycle_end = ?,
                stripe_subscription_id = ?, stripe_customer_id = COALESCE(stripe_customer_id, ?)
          WHERE ${MATCH} AND status != 'cancelled'
            AND (cycle_start <= ? OR stripe_subscription_id IS NULL)`
      ).bind(c.cycle_start, c.cycle_end, sub.id, invoice.customer, sub.id, sub.membershipId, c.cycle_start));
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
    let sub = readSubscription(payload);
    // Two updates can land in the wrong order and nothing in the payload
    // says which is newer. Ask for the current state instead.
    if (stripeEnabled(env)) {
      const fresh = await retrieveSubscription(env, sub.id);
      if (!fresh.ok) throw new Error(`could not read subscription: ${fresh.error}`);
      sub = fresh;
    }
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
