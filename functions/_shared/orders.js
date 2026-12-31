/**
 * One order, as its customer sees it.
 *
 * The detail endpoint, the cancel endpoint and the 409 the cancel endpoint
 * returns when the terms moved all describe the same order, so the shapes
 * are built here once. The money rules themselves stay in booking.js; this
 * file reads recorded amounts and asks `cancellationTerms` for live ones.
 */

import {
  getSettings, asInt, asBool, serviceDate, serviceTime, centsToUsd, millsToUsd,
  effectiveRates, toMinutes, toHHMM,
} from './lib.js';
import { SETTING_KEYS, cancellationTerms, chargeLines } from './booking.js';
import { gradeLabel, LIVE_ORDER_STATUSES } from './profile.js';
import { bookingUnpaid, chargeState, settleCancelledBooking } from './order-payments.js';
import {
  STATUS_LABELS, readableDate, readableTime,
} from '../api/account/orders.js';

/** Once the truck is moving, a cancel is a phone call and not a button. */
export const CANCELLABLE_STATUSES = ['scheduled', 'confirmed'];

export const orderSettings = (db) => getSettings(db, [...SETTING_KEYS, 'support_phone']);

/** The order row, only if it belongs to this user. Null otherwise. */
export function loadOrder(db, userId, orderId) {
  return db
    .prepare(
      `SELECT o.*, z.name AS zone_name, z.per_visit_cents, z.monthly_price_cents,
              (SELECT u.stripe_payment_method_id IS NOT NULL FROM users u WHERE u.id = o.user_id) AS has_card
         FROM orders o JOIN zones z ON z.id = o.zone_id
        WHERE o.id = ? AND o.user_id = ?`
    )
    .bind(orderId, userId)
    .first();
}

/* --------------------------------------------------------------- labels -- */

/** A finished order can be from another year, where "Nov 4" is ambiguous. */
function dateLabel(iso, today) {
  const label = readableDate(iso, today);
  return iso.slice(0, 4) === today.slice(0, 4) || label === 'Tomorrow'
    ? label
    : `${label}, ${iso.slice(0, 4)}`;
}

/** The date as it reads mid-sentence: "today", "on Thursday, Nov 6". */
function dateInSentence(iso, today) {
  const label = dateLabel(iso, today);
  return label === 'Today' || label === 'Tomorrow' ? label.toLowerCase() : `on ${label}`;
}

/** SQLite's UTC 'YYYY-MM-DD HH:MM:SS' -> "Tuesday, Nov 4, 2:14pm" Pacific. */
function stampLabel(utc, today) {
  if (!utc) return null;
  const at = new Date(`${utc.replace(' ', 'T').replace(/Z$/, '')}Z`);
  if (Number.isNaN(at.getTime())) return null;
  return `${dateLabel(serviceDate(at), today)}, ${readableTime(serviceTime(at))}`;
}

/** At least two decimals, up to three, so the printed sum can be checked. */
const gallonsLabel = (g) =>
  g.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 });

function parseJson(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

function addressView(order) {
  // Bookings write JSON. The dev and demo seeds hold a plain string.
  const a = parseJson(order.address_snapshot);
  const lines = a
    ? [
        [a.address_line1, a.address_line2].filter(Boolean).join(', '),
        [a.city, [a.state, a.zip].filter(Boolean).join(' ')].filter(Boolean).join(', '),
      ].filter(Boolean)
    : [order.address_snapshot];
  return {
    label: a?.label ?? null,
    lines,
    gate_code: order.gate_code_snapshot ?? null,
    notes: order.parking_notes ?? null,
  };
}

/* ------------------------------------------------------------- timeline -- */

const STEPS = [
  { key: 'scheduled', label: 'Booked',     column: 'created_at',   note: "We've got your request." },
  { key: 'confirmed', label: 'Confirmed',  column: 'confirmed_at', note: 'Your window is confirmed.' },
  { key: 'en_route',  label: 'On the way', column: 'en_route_at',  note: 'On the road to you.' },
  { key: 'delivered', label: 'Delivered',  column: 'delivered_at', note: "Fuel's in." },
];

/**
 * Position comes from the status, times come from the columns.
 *
 * The columns alone are not enough in either direction: ops can settle a
 * delivery without ever tapping "en route", and un-cancelling an order
 * leaves its old confirmed_at behind on something that is pending again.
 */
export function timeline(order, today) {
  const entry = (s, state) => ({
    key: s.key, label: s.label, note: s.note, state,
    at: state === 'upcoming' ? null : stampLabel(order[s.column], today),
  });

  if (order.status === 'cancelled' || order.status === 'no_access') {
    const reached = STEPS.slice(0, 3).filter((s) => order[s.column]).map((s) => entry(s, 'done'));
    return [...reached, {
      key: order.status,
      label: STATUS_LABELS[order.status],
      note: order.status === 'cancelled' ? 'No fuel was delivered.' : "We couldn't get to the vehicle.",
      state: 'stopped',
      // Ops stamps cancelled_at for both endings.
      at: stampLabel(order.cancelled_at, today),
    }];
  }

  const here = STEPS.findIndex((s) => s.key === order.status);
  return STEPS.map((s, i) => entry(
    s, i < here || order.status === 'delivered' ? 'done' : i === here ? 'current' : 'upcoming'
  ));
}

/* --------------------------------------------------------- cancellation -- */

/**
 * The amounts and the lines that explain them, from settled figures.
 *
 * The fee can be more than the booking total: a member with a covered visit
 * and no tip had nothing to pay. A refund of $0.00 would hide that there is
 * still a balance, so what is owed is its own figure.
 *
 * What is said about the refund is what refund_status says happened to it,
 * and `charge` (chargeState) says when there may be no payment to refund.
 */
const REFUND_LABELS = { issued: 'Refunded', failed: 'Refund delayed' };

function moneyView(order, { fee_cents: fee, refund_cents: refund, owed_cents: owed, refund_status: status }, { lateFee = null, charge = null } = {}) {
  // Whatever the fee does not explain is tip that was kept.
  const keptTip = order.booking_total_cents - fee - (refund - owed);

  const lines = [{ label: 'Booking total', amount: centsToUsd(order.booking_total_cents) }];
  if (charge !== 'outside') lines.push({ label: 'Cancellation fee', amount: fee ? `−${centsToUsd(fee)}` : 'None' });
  if (keptTip > 0 && charge !== 'outside') lines.push({ label: 'Tip, not refundable', amount: `−${centsToUsd(keptTip)}` });

  let outcome = { label: 'Refund', amount: 'None' };
  let note = null;
  if (charge === 'never') outcome = { label: 'Nothing was charged', amount: 'None' };
  else if (charge === 'outside') {
    outcome = { label: 'Booking payment', amount: 'Not through the app' };
    note = "This booking wasn't charged through the app. Call or text us about any refund.";
  } else if (charge === 'checking') {
    outcome = { label: 'Booking payment', amount: 'Being checked' };
    note = `We're still checking your booking payment. ${
      refund === order.booking_total_cents ? 'Any amount taken will be returned.'
        : refund > 0 ? `If it went through, ${centsToUsd(refund)} of it will be returned.`
          : 'If it went through, it goes toward the fee.'}`;
  } else if (owed > 0 && lateFee?.captured) {
    const kept = lateFee.captured - lateFee.refunded;
    outcome = kept > 0
      ? { label: 'Late fee paid', amount: centsToUsd(kept) }
      : { label: 'Late fee refunded', amount: centsToUsd(lateFee.refunded) };
  } else if (owed > 0) outcome = { label: 'Balance due', amount: centsToUsd(owed) };
  else if (refund > 0) {
    outcome = { label: REFUND_LABELS[status] ?? 'Refund due', amount: centsToUsd(refund) };
  }

  return {
    fee_cents: fee,
    fee: centsToUsd(fee),
    refund_cents: refund,
    refund: centsToUsd(refund),
    owed_cents: owed,
    owed: centsToUsd(owed),
    refund_status: status,
    lines,
    outcome,
    ...(note ? { note } : {}),
  };
}

function amountsFrom(order, { fee_cents: fee, tip_refunded: tipRefunded }) {
  const net = order.booking_total_cents - fee - (tipRefunded ? 0 : order.tip_cents);
  const refund = Math.max(0, net);
  return {
    fee_cents: fee,
    refund_cents: refund,
    owed_cents: Math.max(0, -net),
    refund_status: refund > 0 ? 'due' : 'not_applicable',
  };
}

/**
 * The amounts for a booking with no payment on record: no fee, and if it
 * turns out to have been charged after all, every cent goes back.
 */
const unpaidAmounts = (order) => ({
  fee_cents: 0, refund_cents: order.booking_total_cents, owed_cents: 0, refund_status: 'not_applicable',
});

/** One the app never charged: no fee to take, and no refund to promise. */
const outsideAmounts = { fee_cents: 0, refund_cents: 0, owed_cents: 0, refund_status: 'not_applicable' };

/**
 * The window came and went and the order was never worked.
 *
 * Charging a late-cancellation fee for a visit that did not happen would be
 * wrong, and so would a quiet self-serve cancel: somebody needs to know.
 */
export function windowPassed(order, now = new Date()) {
  if (!CANCELLABLE_STATUSES.includes(order.status)) return false;
  const today = serviceDate(now);
  return order.delivery_date < today
    || (order.delivery_date === today
      && toMinutes(serviceTime(now)) >= toMinutes(order.window_end));
}

const phoneLabel = (e164) => {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 ?? '');
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
};

export function windowPassedMessage(settings) {
  const phone = phoneLabel(settings.support_phone);
  return 'This delivery window has passed, so it can\'t be cancelled here. '
    + `There is no cancellation fee. Please text or call us${phone ? ` at ${phone}` : ''}.`;
}

/** What cancelling costs right now, or null if it cannot be done here. */
export function cancellationView(order, settings, now = new Date(), { payments = false } = {}) {
  if (!CANCELLABLE_STATUSES.includes(order.status) || windowPassed(order, now)) return null;
  const terms = cancellationTerms(order, settings, now);

  // cancellationTerms never reaches back past midnight of the delivery day,
  // so neither does the time we print.
  const cutoffAt = Math.max(0, toMinutes(order.window_start) - terms.cutoff_minutes);

  const charge = chargeState(order, { payments });
  const amounts = charge === 'outside' ? outsideAmounts
    : bookingUnpaid(order) ? unpaidAmounts(order) : amountsFrom(order, terms);
  // Matches settleCancelledBooking: the fee goes on the card only when the
  // booking was paid or had nothing to pay. Less than 50 cents is let go.
  const onCard = payments && order.has_card && amounts.owed_cents >= 50
    && (order.booking_total_cents === 0 || PAID.includes(order.booking_payment_status));

  return {
    ...moneyView(order, amounts, { charge }),
    ...(onCard ? { owed_on_card: true } : {}),
    inside_cutoff: terms.inside_cutoff,
    // Named before it applies, so the free case can say what it turns into.
    late_fee: centsToUsd(asInt(settings.cancellation_fee_cents, 2500)),
    // "7am on Thursday, Nov 6". A time can be checked; "2 hours before your
    // window" is a word problem.
    cutoff_label: `${readableTime(toHHMM(cutoffAt))} ${dateInSentence(order.delivery_date, serviceDate(now))}`,
  };
}

/**
 * An order already cancelled, from the amounts stored when it happened.
 *
 * Only rows with nothing stored are worked out from today's settings: those
 * cancelled before the columns existed, or by ops.
 */
function cancelledView(order, settings, today, { payments, lateFee, bookingCard, fuelCard }) {
  if (order.status !== 'cancelled') return null;
  const fee = order.cancellation_fee_cents;
  const at = stampLabel(order.cancelled_at, today);
  const fuel = fuelBack(fuelCard);
  const charge = lateFee?.captured ? null : chargeState(order, { payments, captured: bookingCard?.captured });
  if (charge === 'never' || charge === 'outside') {
    return { at, ...moneyView(order, charge === 'never' ? unpaidAmounts(order) : outsideAmounts, { charge }), ...fuel };
  }
  const stored = order.cancellation_refund_cents !== null && order.cancellation_owed_cents !== null;
  const amounts = stored
    ? {
        fee_cents: fee,
        refund_cents: order.cancellation_refund_cents,
        owed_cents: order.cancellation_owed_cents,
        refund_status: order.refund_status,
      }
    : amountsFrom(order, {
        fee_cents: fee,
        tip_refunded: fee === 0 || asBool(settings.cancellation_refunds_tip),
      });
  // Whatever the amounts came from, what became of them is recorded.
  amounts.refund_status = order.refund_status ?? amounts.refund_status;
  return { at, ...moneyView(order, amounts, { lateFee, charge }), ...fuel };
}

/** Fuel the card had paid for on an order that then ended without it. */
function fuelBack(card) {
  if (!card?.captured) return {};
  const lines = [{ label: 'Fuel charged earlier', amount: centsToUsd(card.captured) }];
  if (card.refunded > 0) lines.push({ label: 'Fuel refunded', amount: centsToUsd(card.refunded) });
  if (card.captured > card.refunded) {
    lines.push({ label: 'Fuel refund due', amount: centsToUsd(card.captured - card.refunded) });
  }
  return { fuel: lines };
}

/**
 * Move the money for an order its customer has just cancelled: return
 * `cancellation_refund_cents`, and collect a late fee the booking did not
 * cover. Does nothing until payments are on.
 *
 * Call it after the cancellation is committed. It can throw or get no answer
 * from Stripe, and neither un-cancels anything: the amounts are on the order,
 * and what is unfinished is found and finished from there. `refund_status`
 * is written along the way, so read the order again afterwards and show what
 * it says. Safe to call again.
 */
export const settleCancellation = (env, orderId) => settleCancelledBooking(env, orderId);

/* ----------------------------------------------------------- membership -- */

/**
 * What joining costs here, and what it would have covered on this order.
 *
 * Null for anyone who already has a membership, including one that is
 * paused or past due: they need their plan fixed, not sold to them again.
 */
async function membershipPitch(db, order) {
  if (order.membership_id || order.delivery_fee_cents <= 0) return null;

  const existing = await db
    .prepare(`SELECT id FROM memberships WHERE user_id = ? AND status != 'cancelled' LIMIT 1`)
    .bind(order.user_id)
    .first();
  if (existing) return null;

  // The plan priced by zone. VIP is a flat price and a different pitch.
  const plan = await db
    .prepare(
      `SELECT name, visits_included FROM plans
        WHERE active = 1 AND price_cents IS NULL ORDER BY sort_order LIMIT 1`
    )
    .first();
  if (!plan) return null;

  return {
    plan_name: plan.name,
    zone_name: order.zone_name,
    monthly: centsToUsd(order.monthly_price_cents),
    visits_included: plan.visits_included,
    would_save_cents: order.delivery_fee_cents,
    would_save: centsToUsd(order.delivery_fee_cents),
    ...breakEven(order.monthly_price_cents, order.per_visit_cents, plan.visits_included),
  };
}

/**
 * Visits a month at which the plan is cheaper than paying per visit.
 *
 * In several zones two visits land one cent under the plan price. Saying it
 * "pays off at 3" there is true and misleading, and "at 2" is false, so a
 * near-tie gets said as a tie.
 */
export function breakEven(monthlyCents, perVisitCents, visitsIncluded) {
  if (!(perVisitCents > 0)) return { break_even_visits: null, break_even_note: null };
  const visits = Math.ceil(monthlyCents / perVisitCents);
  if (visits > visitsIncluded) return { break_even_visits: null, break_even_note: null };

  const shortfall = monthlyCents - (visits - 1) * perVisitCents;
  const note = visits > 1 && shortfall <= 100
    ? `That's about the price of ${visits - 1} single deliveries.`
    : visits === 1
      ? 'It costs no more than one single delivery.'
      : `It costs less than paying per visit from ${visits} deliveries a month.`;
  return { break_even_visits: visits, break_even_note: note };
}

/* ------------------------------------------------------- the whole order -- */

const NOT_PAID = ['failed', 'requires_action'];
const PAID = ['paid', 'partially_refunded'];

/** What the card has paid and been given back for one part of an order. */
const cardMoney = (db, orderId, purse) => db
  .prepare(
    `SELECT COALESCE(SUM(captured), 0) AS captured, COALESCE(SUM(refunded), 0) AS refunded,
            COALESCE(SUM(by_hand), 0) AS by_hand
       FROM payment_holdings WHERE order_id = ? AND purse = ?`
  )
  .bind(orderId, purse)
  .first();

/**
 * How the fuel was settled. `settlement_method` says how it is meant to be
 * paid and `fuel_payment_status` whether it was. A payment intent on the row
 * says neither: a declined charge has one too.
 *
 * `card` is what was really collected. Gallons can be corrected after the
 * card was charged, and then part is paid and part is not.
 */
function settlementNote(order, card) {
  const held = card ? card.captured - card.refunded : 0;
  const status = order.fuel_payment_status;

  if (order.settlement_method === 'cash' || order.settlement_method === 'mixed') {
    return held > 0
      ? `Fuel: cash at delivery. The ${centsToUsd(held)} charged to your card is due back to you.`
      : 'Fuel: cash at delivery.';
  }
  if (order.settlement_method !== 'card' || status === 'settled_outside') return null;

  if (held > 0) {
    // Money returned by hand was let go, so it is not still owed.
    const short = order.fuel_total_cents - held - card.by_hand;
    const over = held - order.fuel_total_cents;
    // Less than Stripe's 50 cent minimum is never collected.
    if (short >= 50) {
      return `${centsToUsd(held)} was paid by card. The other ${centsToUsd(short)} ${NOT_PAID.includes(status)
        ? 'did not go through. Please check your card or call us.' : 'is still to be charged.'}`;
    }
    if (over > 0) return `${centsToUsd(held)} was paid by card. ${centsToUsd(over)} of it is due back to you.`;
    if (status === 'partially_refunded') {
      return `Fuel paid by card. ${centsToUsd(card.by_hand)} was refunded to you.`;
    }
  }
  if (PAID.includes(status)) return 'Fuel paid by card.';
  if (status === 'refunded') return 'Fuel refunded to your card.';
  if (NOT_PAID.includes(status)) {
    return 'Your card payment for fuel did not go through. Please check your card or call us.';
  }
  return 'Fuel: card. Charge pending.';
}

function bookingTitle(order) {
  if ([...PAID, 'refunded'].includes(order.booking_payment_status)) return 'Charged at booking';
  if (order.booking_payment_status === 'requires_action') return 'Booking payment not confirmed';
  if (order.booking_payment_status === 'failed') return 'Booking payment did not go through';
  return 'Booking charges';
}

/**
 * What the customer has to know about a booking payment that is not settled.
 * Null when it is, or when there is nothing to pay.
 */
function bookingPaymentNote(order, payments) {
  if (!LIVE_ORDER_STATUSES.includes(order.status)) return null;
  const phone = 'call or text us';
  switch (order.booking_payment_status) {
    case 'requires_action':
      // The bank may have been told yes a moment ago.
      return { state: 'needs_approval', title: "Your payment isn't confirmed yet",
        text: `Your time is held. If you approved the payment with your bank, we're still checking it. If you didn't, please ${phone}.` };
    case 'failed':
      return { state: 'failed', title: "Your booking payment didn't go through",
        text: `Your time is held, but the booking isn't paid. Please check your card, then ${phone}.` };
    case 'not_charged':
      // Payments are on and nothing is recorded, so we lost track part way.
      if (!payments || order.booking_total_cents < 50) return null;
      // falls through
    case 'processing':
      return { state: 'confirming', title: "We're confirming your payment",
        text: "You're booked. We haven't heard back about the payment yet, so there's no need to pay again." };
    default: return null;
  }
}

export async function orderView(db, order, settings, now = new Date(), { payments = false } = {}) {
  const today = serviceDate(now);
  const settled = order.status === 'delivered' && order.fuel_total_cents !== null;

  // Looked up only once there is something to find: a charge was tried, or a
  // late fee was left owing.
  const ended = ['cancelled', 'no_access'].includes(order.status);
  const fuelCard = (settled || ended) && !['not_charged', 'settled_outside'].includes(order.fuel_payment_status)
    ? await cardMoney(db, order.id, 'fuel') : null;
  const lateFee = order.status === 'cancelled' && order.cancellation_owed_cents > 0
    ? await cardMoney(db, order.id, 'cancellation_fee') : null;

  const bookingCard = order.status === 'cancelled' && order.booking_payment_status === 'processing'
    ? await cardMoney(db, order.id, 'booking') : null;
  const returned = ended && fuelCard?.captured > 0 ? fuelBack(fuelCard).fuel : null;

  const { results: lines } = await db
    .prepare('SELECT * FROM order_vehicles WHERE order_id = ? ORDER BY id')
    .bind(order.id)
    .all();

  const { results: photoRows } = order.status === 'delivered'
    ? await db
        .prepare(
          `SELECT id, order_vehicle_id, r2_key, kind, captured_at
             FROM meter_photos WHERE order_id = ? ORDER BY captured_at, id`
        )
        .bind(order.id)
        .all()
    : { results: [] };

  const photoView = (p) => ({
    id: p.id,
    kind: p.kind,
    caption: `Pump meter, ${p.kind} the fill`,
    at: stampLabel(p.captured_at, today),
    url: `/api/account/orders/${encodeURIComponent(order.id)}/photo?key=${encodeURIComponent(p.r2_key)}`,
  });

  // The order records one source date for all grades, and it is the oldest
  // of every posted grade, including ones not on this order. So the date is
  // looked up per grade, and only named while that row still matches what
  // was billed: a rate can be posted again after a delivery is settled.
  const posted = settled ? await effectiveRates(db, order.delivery_date) : {};
  const rateNote = (v) => {
    const source = order.fuel_rate_source_date === order.delivery_date
      ? order.delivery_date
      : posted[v.fuel_grade]?.mills === v.billed_price_mills
        ? posted[v.fuel_grade].source_date
        : null;
    if (!source) return 'The posted rate in force on your delivery day.';
    const when = dateInSentence(source, today);
    return source === order.delivery_date
      ? `The rate posted ${when}, your delivery day.`
      : `The rate posted ${when}, the latest one as of your delivery day.`;
  };

  const vehicles = lines.map((v) => {
    const snap = parseJson(v.vehicle_snapshot) ?? {};
    const base = {
      id: v.id,
      display: [snap.year, snap.color, snap.make, snap.model].filter(Boolean).join(' ') || 'Vehicle',
      plate: snap.plate ?? null,
      grade_label: gradeLabel(v.fuel_grade),
      is_extra: Boolean(v.is_extra_vehicle),
      is_motorhome: Boolean(v.is_motorhome),
      // Zero means no rate had ever been posted when this was booked.
      quoted_rate: v.quoted_price_mills > 0 ? millsToUsd(v.quoted_price_mills) : null,
      photos: photoRows.filter((p) => p.order_vehicle_id === v.id).map(photoView),
      billed: null,
    };
    // Reopening a delivery leaves gallons on the line with no fuel total.
    // Those are a draft, so they stay out until it is settled again.
    if (!settled || v.gallons === null || v.billed_price_mills === null) return base;

    return {
      ...base,
      billed: {
        gallons: gallonsLabel(v.gallons),
        rate: millsToUsd(v.billed_price_mills),
        rate_moved: v.quoted_price_mills > 0 && v.quoted_price_mills !== v.billed_price_mills,
        rate_note: rateNote(v),
        line_total: centsToUsd(v.line_total_cents),
      },
    };
  });

  const count = (flag, cents) => lines.filter((v) => v[flag]).length || (cents > 0 ? 1 : 0);
  const booked = chargeLines({
    covered_by_plan: Boolean(order.membership_id) && order.delivery_fee_cents === 0,
    is_overage: false,
    delivery_fee_cents: order.delivery_fee_cents,
    extra_vehicle_count: count('is_extra_vehicle', order.extra_vehicle_cents),
    extra_vehicle_cents: order.extra_vehicle_cents,
    vehicles_included: settings.vehicles_included_per_visit,
    motorhome_count: count('is_motorhome', order.motorhome_fee_cents),
    motorhome_fee_cents: order.motorhome_fee_cents,
    tip_cents: order.tip_cents,
    booking_total_cents: order.booking_total_cents,
  }, {});

  const live = LIVE_ORDER_STATUSES.includes(order.status);
  const payment = bookingPaymentNote(order, payments);
  const fuel = settled
    ? {
        state: 'settled',
        amount: centsToUsd(order.fuel_total_cents),
        note: settlementNote(order, fuelCard),
      }
    : live
      ? {
          state: 'pending',
          amount: 'After delivery',
          title: "Your fuel charge isn't set yet",
          note: 'Fuel is charged after we fill, on the gallons actually delivered, at the rate '
            + 'posted for your delivery day. The rate from when you booked is shown for reference only.',
        }
      : order.status === 'delivered'
        ? { state: 'awaiting', amount: 'Not final yet', note: 'Your gallons and fuel total will show here once they are recorded.' }
        : returned
          ? { state: 'none', amount: 'None', note: `${returned.map((l) => `${l.label}: ${l.amount}`).join('. ')}.` }
          : { state: 'none', amount: 'None', note: 'No fuel was delivered.' };

  return {
    id: order.id,
    invoice_number: order.invoice_number ?? null,
    status: order.status,
    status_label: STATUS_LABELS[order.status] ?? order.status,
    is_live: live,
    delivery_date: order.delivery_date,
    date_label: dateLabel(order.delivery_date, today),
    window: `${readableTime(order.window_start)} – ${readableTime(order.window_end)}`,
    delivered_at: order.status === 'delivered' ? stampLabel(order.delivered_at, today) : null,
    // Fuel was charged on this one once, so the usual note is not for us to say.
    timeline: timeline(order, today).map((s) => (returned && s.key === 'cancelled' ? { ...s, note: null } : s)),
    address: addressView(order),
    zone_name: order.zone_name,
    is_member_visit: Boolean(order.membership_id),
    vehicles,
    // Photos ops uploaded without picking a vehicle.
    other_photos: photoRows.filter((p) => p.order_vehicle_id === null).map(photoView),
    charges: {
      booking: {
        title: bookingTitle(order),
        lines: booked.now,
        total: booked.now_total,
        ...(payment ? { payment } : {}),
      },
      fuel,
      grand_total: settled ? centsToUsd(order.booking_total_cents + order.fuel_total_cents) : null,
    },
    cancellation: cancellationView(order, settings, now, { payments }),
    window_passed: windowPassed(order, now) ? windowPassedMessage(settings) : null,
    cancelled: cancelledView(order, settings, today, { payments, lateFee, bookingCard, fuelCard }),
    membership_pitch: await membershipPitch(db, order),
    support_phone: settings.support_phone ?? null,
  };
}
