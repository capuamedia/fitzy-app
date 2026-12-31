/**
 * Where the order routes meet payments.js.
 *
 * payments.js decides what to charge or return and records it. This decides
 * what a route does with the answer: keep the booking, let it go, or tell
 * ops that something is not paid. docs/payments.md is the contract.
 *
 * With payments off nothing here writes, calls out, or adds to a response.
 */

import { centsToUsd } from './lib.js';
import { paymentsReady } from './stripe.js';
import {
  chargeBookingForOrder, abandonBooking, refundBookingForCancellation, chargeCancellationFee,
  chargeFuelForOrder, settleFuelDifference, unpaidFuel, paymentsNeedingAttention,
} from './payments.js';

/* -------------------------------------------- conditions for an UPDATE --
 * Fragments for the WHERE of a statement on `orders`, from docs/payments.md.
 * Each has to be in the write itself: a check before it can be out of date.
 * ------------------------------------------------------------------------- */

/**
 * Nothing about this order's fuel money is waiting for an answer, and it is
 * not a delivery settled before payments were on. The second half applies
 * only once they are on, and only while it stands as delivered: one that was
 * reopened has to be settled again, and is billed like any other.
 */
export const fuelIsQuiet = (env) => `fuel_payment_status != 'processing'${
  paymentsReady(env) ? " AND NOT (fuel_payment_status = 'settled_outside' AND status = 'delivered')" : ''}
  AND NOT EXISTS (SELECT 1 FROM payments p
                   WHERE p.order_id = orders.id
                     AND p.kind IN ('fuel', 'fuel_adjustment', 'fuel_refund')
                     AND p.status IN ('pending', 'unknown'))`;

/**
 * For the SET of the settling UPDATE. The old settlement went when the
 * delivery was reopened, so the new one starts unpaid. fuelIsQuiet() in the
 * same WHERE keeps this off a delivery that was never reopened.
 */
export const startFuelAfresh = (env) => (paymentsReady(env)
  ? "fuel_payment_status = CASE WHEN fuel_payment_status = 'settled_outside' THEN 'not_charged' ELSE fuel_payment_status END,"
  : '');

/** No booking money has ever moved, so the order can be brought back. */
export const BOOKING_UNTOUCHED = `booking_payment_status IN ('not_charged', 'not_required', 'settled_outside')
  AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = orders.id)`;

export const fuelBusyMessage = (order) => (order.fuel_payment_status === 'settled_outside'
  ? "This delivery was settled before card payments were on, so it can't be changed here."
  : 'A fuel payment on this delivery is still being confirmed. Try again in a few minutes.');

/* ------------------------------------------------------------- booking -- */

const NOT_PAID = ['failed', 'requires_action'];
const LET_GO_REASON = 'Payment did not go through';

/**
 * A booking with no payment on record. Not proof that none was taken: an
 * approval can reach Stripe before the news of it reaches us.
 */
export const bookingUnpaid = (order) =>
  order.booking_total_cents > 0 && NOT_PAID.includes(order.booking_payment_status);

/**
 * What can be said about a booking charge that is not simply paid. Null when
 * the ordinary terms describe it.
 *
 *   never     nothing was charged. Only a cancellation writes 'cancelled',
 *             and only once Stripe says the charge is dead.
 *   checking  no payment on record, and Stripe has not said there is none
 *   outside   booked before payments were on, and never charged by the app
 *
 * `payments`: whether they are on. Until then nothing was paid through the
 * app, and orders read as they always have.
 * `captured` is what the booking has collected. An unanswered refund is
 * 'processing' too, and then the payment itself is not in doubt.
 */
export function chargeState(order, { payments, captured = 0 }) {
  if (!(order.booking_total_cents > 0)) return null;
  return {
    cancelled: 'never', not_required: payments ? 'outside' : null, failed: 'checking', requires_action: 'checking',
    processing: captured > 0 ? null : 'checking',
  }[order.booking_payment_status] ?? null;
}

const readOrder = (db, orderId) => db
  .prepare(
    `SELECT id, status, booking_total_cents, booking_payment_status, cancellation_reason,
            cancellation_owed_cents, settlement_method, fuel_total_cents,
            fuel_payment_status, fuel_payment_error
       FROM orders WHERE id = ?`
  )
  .bind(orderId)
  .first();

/** A booking already let go, asked about again. */
const wasDeclined = (order, refusal) => ({
  state: 'declined', ...refusal, nothing_charged: order.booking_payment_status === 'cancelled',
});

/** The charge was refused. Free the slot, unless it was paid after all. */
async function letGo(env, orderId, userId, refusal) {
  const db = env.DB;
  const res = await db
    .prepare(
      `UPDATE orders
          SET status = 'cancelled', cancelled_at = datetime('now'),
              cancellation_reason = ?
        WHERE id = ? AND user_id = ? AND status = 'scheduled'
          AND NOT EXISTS (SELECT 1 FROM payments p
                           WHERE p.order_id = orders.id AND p.kind = 'booking' AND p.status = 'succeeded')`
    )
    .bind(LET_GO_REASON, orderId, userId)
    .run();

  if (!res.meta.changes) {
    // Paid after all, or somebody moved the order on. The row says which.
    const now = await readOrder(db, orderId);
    if (now.status === 'cancelled') {
      return now.cancellation_reason === LET_GO_REASON ? wasDeclined(now, refusal) : { state: 'cancelled' };
    }
    return {
      state: {
        paid: 'paid', partially_refunded: 'paid', refunded: 'paid',
        processing: 'confirming', requires_action: 'needs_approval',
      }[now.booking_payment_status] ?? 'failed',
    };
  }

  // The order is off either way. If this gets no answer the job finishes it.
  let gone = null;
  try { gone = await abandonBooking(env, orderId); } catch (e) {
    console.error('[payments] abandon failed', orderId, e?.message);
  }
  return { state: 'declined', ...refusal, nothing_charged: Boolean(gone?.ok && gone.status === 'nothing_charged') };
}

/**
 * Charge a booking that has just been written. Null with payments off.
 *
 *   paid, none      carry on
 *   confirming      no answer yet. The order stays; nobody may undo it.
 *   needs_approval  the bank wants the customer. `client_secret` for the page.
 *   declined        refused, and the order has been cancelled
 *   failed          refused, but the order could not be let go. It stays.
 *   cancelled       somebody cancelled it while it was being charged
 */
export async function payForBooking(env, orderId, userId) {
  if (!paymentsReady(env)) return null;
  let r;
  try {
    r = await chargeBookingForOrder(env, orderId);
  } catch (e) {
    // We do not know how far it got, which is not the same as failing.
    console.error('[payments] booking charge outcome unknown', orderId, e?.message);
    return { state: 'confirming' };
  }
  if (r.ok) return { state: r.status === 'succeeded' ? 'paid' : 'none' };
  if (r.outcome_unknown) return { state: 'confirming' };
  // By the status, not the flag. A refusal for want of approval sets the flag
  // and carries a secret too, and there is nothing left on it to approve.
  if (r.status === 'requires_action' && r.client_secret) {
    return { state: 'needs_approval', client_secret: r.client_secret };
  }

  const refusal = { message: r.message, needs_card: r.error === 'no_card' };
  if (r.error === 'order_cancelled') {
    // By the customer, or by an identical request whose charge was declined.
    // `settled` is missing when it was noticed before anything was charged,
    // and then the cancellation itself may have been turned away because this
    // charge was still open. Left there, the customer would read "Refund due"
    // for money that was never taken. Harmless to repeat.
    if (!r.settled) {
      try { await refundBookingForCancellation(env, orderId); } catch (e) {
        console.error('[payments] settling a cancelled booking failed', orderId, e?.message);
      }
    }
    const now = await readOrder(env.DB, orderId);
    return now?.cancellation_reason === LET_GO_REASON
      ? wasDeclined(now, { message: 'Your card payment did not go through.', needs_card: false })
      : { state: 'cancelled' };
  }
  try {
    return await letGo(env, orderId, userId, refusal);
  } catch (e) {
    console.error('[payments] could not let a declined booking go', orderId, e?.message);
    return { state: 'failed' };
  }
}

/* -------------------------------------------------------- cancellation -- */

/**
 * Settle the money on an order its customer has just cancelled. Every status
 * is written by payments.js; read the order again afterwards.
 *
 * Fuel first: a delivery can be paid for, reopened and then cancelled, and
 * none of that is owed any more. What happens to it does not depend on the
 * booking, nor the booking on it.
 *
 * The late fee is collected only from somebody whose booking stood: paid, or
 * with nothing to pay. Whether to collect it when the booking charge never
 * went through is the client's decision and has not been made, so it is not.
 */
export async function settleCancelledBooking(env, orderId) {
  if (!paymentsReady(env)) return;
  const fuel = await env.DB
    .prepare("SELECT 1 AS n FROM payments WHERE order_id = ? AND kind IN ('fuel','fuel_adjustment','fuel_refund') LIMIT 1")
    .bind(orderId)
    .first();
  if (fuel) await settleFuel(env, orderId);

  const back = await refundBookingForCancellation(env, orderId);
  if (!back.ok || back.status === 'settled_outside') return;
  const order = await readOrder(env.DB, orderId);
  if (!(order.cancellation_owed_cents > 0)) return;
  if (back.status === 'nothing_charged' && order.booking_total_cents > 0) return;
  await chargeCancellationFee(env, orderId);
}

/* ---------------------------------------------------------------- fuel -- */

/**
 * Make what the card has paid for fuel match how the delivery now stands.
 * For settling, correcting, switching to cash, closing, and the retry button.
 * Null with payments off. Never throws.
 */
export async function settleFuel(env, orderId) {
  if (!paymentsReady(env)) return null;
  try {
    const order = await readOrder(env.DB, orderId);
    let r = null;
    if (order?.status === 'delivered' && order.settlement_method === 'card') {
      r = await chargeFuelForOrder(env, orderId);
      if (r.error !== 'amount_changed') return r;
    }
    return await settleFuelDifference(env, orderId);
  } catch (e) {
    console.error('[payments] fuel outcome unknown', orderId, e?.message);
    return {
      ok: false, outcome_unknown: true, error: 'outcome_unknown',
      message: "We don't know yet whether that went through. Check again in a few minutes.",
    };
  }
}

const WHY = {
  no_card: 'There is no card on file. Ask the customer to add one, then retry.',
  card_declined: 'The card was declined. Ask the customer to replace it, then retry.',
  authentication_required: "The customer's bank wants approval, which can't be given after delivery. Ask them to replace the card, then retry.",
};

// Both helpers return a page of every order. One order must not fall off it.
const EVERY = 1000000;

/**
 * Where the fuel money and any other money on one order stands, for ops.
 * Null with payments off.
 *
 * What is owed comes from unpaidFuel and paymentsNeedingAttention, which
 * count the money. `fuel_payment_status` can say paid on a delivery that was
 * corrected afterwards, so on its own it never makes anything read as paid.
 */
export async function orderMoney(env, orderId) {
  if (!paymentsReady(env)) return null;
  const db = env.DB;
  const [order, held, unpaid, attention] = await Promise.all([
    readOrder(db, orderId),
    db.prepare(
      `SELECT COALESCE(SUM(captured - refunded), 0) AS cents FROM payment_holdings
        WHERE order_id = ? AND purse = 'fuel'`
    ).bind(orderId).first(),
    unpaidFuel(db, EVERY),
    paymentsNeedingAttention(db, { olderThanSeconds: 0, limit: EVERY }),
  ]);
  const mine = attention.filter((a) => a.order_id === orderId);
  return {
    booking: bookingLine(order),
    fuel: fuelState(order, held.cents, unpaid.find((o) => o.id === orderId), mine),
    // The fuel has its own line, and an answer may still be on its way.
    alerts: mine.filter((a) => !a.reason.startsWith('fuel_') && a.reason !== 'no_answer').map(explain),
  };
}

/** The booking total, for ops: the name of the line, and the same mid-sentence. */
function bookingLine(order) {
  if (order.booking_total_cents === 0) return { state: 'none', label: 'Due at booking', phrase: null };
  const say = (state, label, phrase) => ({ state, label, phrase });
  switch (order.booking_payment_status) {
    case 'paid': return say('paid', 'Charged at booking', 'already taken at booking');
    case 'partially_refunded': return say('refunded', 'Booking, partly refunded', 'charged at booking and partly refunded');
    case 'refunded': return say('refunded', 'Booking, refunded', 'charged at booking and refunded');
    case 'processing':
    case 'requires_action': return say('checking', 'Booking, being checked', 'booking, whose payment is still being checked');
    case 'failed': return say('failed', 'Booking, payment failed', 'booking, whose payment failed');
    case 'not_required':
    case 'settled_outside': return say('outside', 'Booking, paid outside the app', 'booking, which was not charged through the app');
    default: return say('not_charged', 'Booking, not charged', 'booking, which has not been charged');
  }
}

function fuelState(order, held, owed, attention) {
  const status = order.fuel_payment_status;
  const over = attention.find((a) => a.reason === 'fuel_overpaid');
  const say = (state, title, detail, retry = null) =>
    ({ state, title, detail, retry, held: centsToUsd(held), owed: owed ? centsToUsd(owed.owed_cents) : null });

  if (status === 'settled_outside' && order.status !== 'delivered') {
    return order.status === 'cancelled' ? null : say('outside', 'Settled once already, outside the app',
      'Settling again with "Charge card on file" charges the whole amount. If the customer has already paid, choose "Collected cash".');
  }
  if (status === 'settled_outside') return say('outside', 'Settled before card payments were on', null);
  if (status === 'processing') {
    return say('confirming', 'Fuel payment not confirmed yet',
      'We asked Stripe and are waiting for an answer. It may have gone through.', 'Check again');
  }
  if (attention.some((a) => a.reason === 'fuel_reopened')) {
    return say('reopened', `${centsToUsd(held)} already charged for fuel`,
      'Settle again and the difference is charged or refunded.');
  }
  if (owed) {
    const why = WHY[order.fuel_payment_error]
      ?? (NOT_PAID.includes(status) ? 'The charge did not go through.' : 'It has not been charged yet.');
    return say(NOT_PAID.includes(status) ? 'failed' : 'unpaid',
      held > 0 ? `${centsToUsd(owed.owed_cents)} of the fuel is not paid` : `Fuel not paid: ${centsToUsd(owed.owed_cents)}`,
      held > 0 ? `${centsToUsd(held)} was paid. ${why}` : why, 'Retry fuel charge');
  }
  if (over) {
    return say('refund_due', `${centsToUsd(over.amount_cents)} is due back to the customer`,
      `The card has paid ${centsToUsd(held)}, which is more than this fuel came to.`, 'Send the refund');
  }
  if (held > 0) return say('paid', `Fuel paid by card: ${centsToUsd(held)}`, null);
  if (order.status !== 'delivered' || order.fuel_total_cents === null) return null;
  if (status === 'refunded') return say('refunded', 'Fuel refunded to the card', null);
  if (order.settlement_method !== 'card') return say('cash', 'Fuel paid in cash', 'Nothing was charged to the card.');
  return say('too_small', 'Too small to charge', 'Under 50 cents is let go.');
}

/* ------------------------------------------------- the attention list -- */

/** Each `reason` in docs/payments.md: what it is, and what to do. */
const REASONS = {
  no_answer: ['No answer from Stripe', 'It may or may not have gone through. If it stays here, check it in Stripe.'],
  booking_unpaid: ['Booking not paid', 'It is on the calendar and the card has not paid. Contact the customer.'],
  booking_amount: ['Booking paid at a different amount', 'Refund or collect the difference in Stripe.'],
  fuel_unpaid: ['Fuel not paid', 'Open the order to retry. If the card was declined, the customer has to replace it first.'],
  fuel_overpaid: ['Fuel refund due', 'More was charged than the fuel came to. Open the order to send it back.'],
  fuel_reopened: ['Paid delivery reopened', 'Settle it again, or close it.'],
  refund_due: ['Refund not sent yet', 'The delivery was cancelled and money is still due back.'],
  refund_failed: ['Refund did not go through', 'The customer does not have this money. Check it in Stripe.'],
  refund_blocked: ['Stripe refused a refund', 'Check it in Stripe, then return it another way.'],
  late_fee_unpaid: ['Late fee not collected', 'Decide whether to collect it or let it go.'],
  late_fee_undecided: ['Late cancel of a booking that was never paid', 'Nothing to do. No fee was taken, and it is not a debt until the rule for this case is decided.'],
  subscription_ending: ['Cancelled membership finishing', 'Nothing to do. Stripe has agreed to end it; this clears within a day or so.'],
  cancel_unconfirmed: ['Cancel not confirmed by Stripe', 'The member asked to cancel and will be billed again if this stays. It is being resent; if it is still here tomorrow, cancel it in Stripe.'],
  resume_unconfirmed: ['Resume not confirmed', 'We do not know yet whether it worked. If it did not, the member was told to press it again.'],
  cancelled_not_called_off: ['Cancelled, charge still open', 'The delivery is cancelled but its charge could still be paid. Check it in Stripe.'],
  join_failed: ['Membership not started', 'The first payment did not go through.'],
  subscription_not_ended: ['Ended membership may still be billing', 'End the subscription in Stripe.'],
  membership_cancelled_after_payment: ['Month paid on an ended membership', 'Decide whether to refund it.'],
  unexpected_payment: ["Payment we didn't ask for", 'Check it in Stripe.'],
  amount_mismatch: ['Stripe reported a different amount', 'Check it in Stripe.'],
  unexpected_subscription: ['Subscription with no membership', 'Someone may be paying twice. Check it in Stripe now.'],
};

function explain(item) {
  const [title, action] = REASONS[item.reason] ?? [item.reason.replaceAll('_', ' '), 'Check it in Stripe.'];
  const cents = item.amount_cents;
  return { ...item, title, action, amount: cents === null ? null : centsToUsd(Math.abs(cents)) };
}

/** Everything about money that needs a person, with whose it is. Null with payments off. */
export async function attentionList(env) {
  if (!paymentsReady(env)) return null;
  const db = env.DB;
  const items = await paymentsNeedingAttention(db);
  const ids = (key) => JSON.stringify([...new Set(items.map((i) => i[key]).filter(Boolean))]);
  const [orders, members] = await Promise.all([
    db.prepare(
      `SELECT o.id, o.invoice_number, o.delivery_date, u.first_name, u.last_name, u.phone
         FROM orders o JOIN users u ON u.id = o.user_id
        WHERE o.id IN (SELECT value FROM json_each(?))`
    ).bind(ids('order_id')).all(),
    db.prepare(
      `SELECT m.id, u.first_name, u.last_name, u.phone
         FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.id IN (SELECT value FROM json_each(?))`
    ).bind(ids('membership_id')).all(),
  ]);
  const whose = new Map([...orders.results, ...members.results].map((r) => [r.id, r]));
  return items.map((i) => {
    const w = whose.get(i.order_id ?? i.membership_id);
    return {
      ...explain(i),
      customer: w ? `${w.first_name} ${w.last_name}` : null,
      phone: w?.phone ?? null,
      invoice_number: w?.invoice_number ?? null,
      delivery_date: w?.delivery_date ?? null,
    };
  });
}
