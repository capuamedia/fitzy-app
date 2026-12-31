/**
 * Membership: the calendar, the offer, and the one place billing starts.
 *
 * What a visit costs is NOT here. That is priceVisit() in booking.js, which
 * decides whether a membership covers a visit. This file decides when a
 * cycle begins and ends, what joining costs in a given zone, and what
 * cancelling means.
 *
 * Cycle dates are service dates ('YYYY-MM-DD', Pacific) and BOTH ENDS ARE
 * INCLUSIVE, because activeMembership() counts orders with
 * `delivery_date <= cycle_end`. So cycle_end is the day before renewal, and
 * the renewal date is always cycle_end + 1. Writing Stripe's period end
 * straight into cycle_end would put the renewal day in two cycles at once.
 */

import {
  json, serviceDate, centsToUsd, newId, getSettings, asInt,
} from './lib.js';
import { addDays, activeMembership } from './booking.js';
import { stripeEnabled } from './stripe.js';

/* ------------------------------------------------------------ requests -- */

/**
 * The JSON object a request carries, or null for anything else. `null`,
 * `[]` and `3` are all valid JSON, so parsing without an error is not enough
 * to start reading fields off the result.
 */
export async function readObject(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch { return null; }
}

export const readablePhone = (e164) => {
  const d = String(e164 ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : e164;
};

/** The number to call, for screens that have to say "call us". */
export async function supportPhone(db) {
  const { support_phone: tel } = await getSettings(db, ['support_phone']);
  return tel ? { tel, display: readablePhone(tel) } : null;
}

/** A refusal from one of the billing seams, as a response. */
export const refuse = ({ error, status, support_phone: phone }) =>
  json(phone ? { error, support_phone: phone } : { error }, status);

/* -------------------------------------------------------- the calendar -- */

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December',
];

const partsOf = (iso) => iso.split('-').map(Number);
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** '2027-01-29' -> 'January 29, 2027' */
export function longDate(iso) {
  const [y, m, d] = partsOf(iso);
  return `${MONTH_NAMES[m - 1]} ${d}, ${y}`;
}

/** A stored UTC timestamp, SQLite's format or ISO, as a Pacific calendar date. */
export const storedServiceDate = (stamp) =>
  serviceDate(new Date(`${stamp.replace(' ', 'T').replace(/Z$/, '')}Z`));

const ordinal = (n) => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${{ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th'}`;
};

/**
 * `n` months after `iso`, landing on `anchorDay` or on the last day of a
 * month too short to have it.
 *
 * The anchor day is passed in rather than read off `iso`. Stepping from the
 * previous date instead is the classic bug: Jan 31 -> Feb 28 -> Mar 28, and
 * the member has moved to the 28th for good.
 */
export function addMonthsAnchored(iso, n, anchorDay = partsOf(iso)[2]) {
  const [y, m] = partsOf(iso);
  const index = y * 12 + (m - 1) + n;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const day = Math.min(anchorDay, daysInMonth(year, month));
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** The nth cycle (0 = the first) for someone who signed up on `signupDate`. */
export function cycleFor(signupDate, n = 0) {
  const renewsOn = addMonthsAnchored(signupDate, n + 1);
  return {
    cycle_start: addMonthsAnchored(signupDate, n),
    cycle_end: addDays(renewsOn, -1),
    renews_on: renewsOn,
  };
}

export const renewalDate = (membership) => addDays(membership.cycle_end, 1);

/**
 * The day of the month this membership really renews on.
 *
 * Only a cycle that starts on the last day of a month is ambiguous: Feb 28
 * could be someone who joined on the 28th or on the 31st. The signup date
 * settles it, and created_at is UTC so it goes through serviceDate first.
 */
export function anchorDayOf(membership) {
  const [y, m, day] = partsOf(membership.cycle_start);
  if (day !== daysInMonth(y, m) || !membership.created_at) return day;
  return Math.max(day, partsOf(storedServiceDate(membership.created_at))[2]);
}

/** The cycle after the current one. For whoever handles a paid renewal. */
export function nextCycle(membership) {
  const start = renewalDate(membership);
  const renewsOn = addMonthsAnchored(start, 1, anchorDayOf(membership));
  return { cycle_start: start, cycle_end: addDays(renewsOn, -1), renews_on: renewsOn };
}

/* ------------------------------------------------------ is it worth it -- */

/**
 * How many visits a month before a plan costs less than paying per visit.
 *
 * `visits` is the first count at which the plan is strictly cheaper.
 * `even_at` is set when the count below it is within a dollar: in Westlake
 * two visits cost $69.98 against a $69.99 plan, and calling that either a
 * win or a loss would be silly. Null when the plan never catches up within
 * the visits it includes.
 */
export function breakEven({ priceCents, perVisitCents, visitsIncluded }) {
  if (!(perVisitCents > 0)) return { visits: null, even_at: null, saves_cents: 0 };
  const visits = Math.floor(priceCents / perVisitCents) + 1;
  const shortfall = priceCents - (visits - 1) * perVisitCents;
  const evenAt = visits > 1 && shortfall < 100 ? visits - 1 : null;
  if (visits > visitsIncluded) return { visits: null, even_at: evenAt, saves_cents: 0 };
  return {
    visits,
    even_at: evenAt,
    saves_cents: visits * perVisitCents - priceCents,
  };
}

/* ---------------------------------------------------------- cancelling -- */

/**
 * What cancelling at period end means for this member.
 *
 * Nothing is taken away early: the cycle is paid for, so its visits stay
 * usable through cycle_end. Visits are counted per cycle, so any left after
 * that are gone. Resuming works until the last paid day is over.
 */
export function cancellationOutcome(membership, today = serviceDate()) {
  const left = Math.max(0, (membership.visits_included ?? 0) - (membership.visits_used ?? 0));
  const running = today <= membership.cycle_end;
  return {
    benefits_through: membership.cycle_end,
    benefits_through_label: longDate(membership.cycle_end),
    visits_left: running ? left : 0,
    can_resume: running && Boolean(membership.cancel_at_period_end),
  };
}

/**
 * Close memberships whose last paid day has passed.
 *
 * Two kinds qualify: ones the customer cancelled, and ones with no Stripe
 * subscription behind them (test activations), which nobody is going to pay
 * to renew. A Stripe-backed membership that is merely past its date is left
 * alone — its renewal webhook may just be late, and that is Stripe's call.
 */
export async function closeEndedMemberships(db, userId, today = serviceDate()) {
  await db
    .prepare(
      `UPDATE memberships
          SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, datetime('now'))
        WHERE user_id = ? AND status IN ('active', 'past_due', 'paused')
          AND cycle_end < ?
          AND (cancel_at_period_end = 1 OR stripe_subscription_id IS NULL)`
    )
    .bind(userId, today)
    .run();
}

/**
 * The membership a customer has, including one that is not currently paying
 * for visits. activeMembership() is asked first so the visit count shown
 * here is the same one the booking flow charges by; it ignores past_due and
 * paused rows, which this has to show and which must block a second join.
 */
export async function currentMembership(db, userId) {
  const active = await activeMembership(db, userId);
  if (active) return active;
  return db
    .prepare(
      `SELECT * FROM memberships
        WHERE user_id = ? AND status IN ('past_due', 'paused')
        ORDER BY cycle_start DESC LIMIT 1`
    )
    .bind(userId)
    .first();
}

/* ----------------------------------------------------------- the offer -- */

/** The address a plan is priced from: the default if served, else the oldest that is. */
export async function pricingLocation(db, userId) {
  return db
    .prepare(
      `SELECT l.id, l.label, l.zip, z.id AS zone_id, z.name AS zone_name,
              z.monthly_price_cents, z.per_visit_cents
         FROM locations l JOIN zones z ON z.id = l.zone_id AND z.active = 1
        WHERE l.user_id = ? AND l.deleted_at IS NULL
        ORDER BY l.is_default DESC, l.created_at ASC LIMIT 1`
    )
    .bind(userId)
    .first();
}

/** Why there is no offer, in words the screen can act on. */
export async function noOfferReason(db, userId) {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM locations WHERE user_id = ? AND deleted_at IS NULL')
    .bind(userId)
    .first();
  return row.n ? 'out_of_area' : 'no_address';
}

/**
 * PLACEHOLDER — the wording is pending attorney review.
 *
 * California's auto-renewal law wants price, interval, automatic renewal and
 * how to cancel shown clearly before the customer commits. These are plain
 * facts about how the app behaves, not the agreement. RENEWAL_TERMS_VERSION
 * is stored with every acceptance: change it whenever these words change.
 */
export const RENEWAL_TERMS_VERSION = 'PLACEHOLDER-1';

export function renewalTerms({ priceCents, startsOn, renewsOn }) {
  const price = centsToUsd(priceCents);
  const day = partsOf(startsOn)[2];
  const monthly = day > 28
    ? `the ${ordinal(day)} of every month, or the last day of a shorter month`
    : `the ${ordinal(day)} of every month`;
  return [
    { label: 'What you pay', text: `${price} every month, charged to your card on file. Fuel is separate.` },
    { label: "When you're charged", text: `Today, then on ${monthly}. Your first renewal is ${longDate(renewsOn)}.` },
    { label: 'How long it runs', text: 'Until you cancel. It renews automatically every month without asking you again.' },
    { label: 'How to cancel', text: "In the app, any time: Account, then Membership, then Cancel membership. You keep your visits through the end of the month you've paid for." },
  ];
}

/** Every active plan, priced for this address. Standard takes the zone's price. */
export async function membershipOffers(db, location, today = serviceDate()) {
  const { results: plans } = await db
    .prepare('SELECT * FROM plans WHERE active = 1 ORDER BY sort_order ASC')
    .all();
  const cycle = cycleFor(today);

  return plans.map((p) => {
    const priceCents = p.price_cents ?? location.monthly_price_cents;
    // Standard only. Against paying per visit VIP looks like a saving from
    // seven visits, but the fair comparison there is Standard plus overage.
    const even = p.slug === 'standard'
      ? breakEven({
          priceCents,
          perVisitCents: location.per_visit_cents,
          visitsIncluded: p.visits_included,
        })
      : null;
    return {
      plan_id: p.id,
      plan: p.slug,
      name: p.name,
      zone_id: location.zone_id,
      zone_name: location.zone_name,
      price_cents: priceCents,
      price: centsToUsd(priceCents),
      visits_included: p.visits_included,
      extras: planExtras(p),
      break_even: even && { ...even, saves: centsToUsd(even.saves_cents) },
      ...cycle,
      renews_on_label: longDate(cycle.renews_on),
      terms: renewalTerms({ priceCents, startsOn: cycle.cycle_start, renewsOn: cycle.renews_on }),
    };
  });
}

export const planExtras = (p) => [
  p.includes_tire_check ? 'Tire pressure check at every visit' : null,
  p.includes_window_wash ? 'Window cleaning at every visit' : null,
].filter(Boolean);

/** The rules that apply to every visit, member or not. Read from settings. */
export async function visitRules(db) {
  const s = await getSettings(db, [
    'vehicles_included_per_visit', 'extra_vehicle_cents', 'motorhome_fee_cents',
  ]);
  return {
    vehicles_included: asInt(s.vehicles_included_per_visit, 2),
    extra_vehicle: centsToUsd(asInt(s.extra_vehicle_cents, 1000)),
    motorhome: centsToUsd(asInt(s.motorhome_fee_cents, 4000)),
  };
}

/* ------------------------------------------------------------- billing -- */

/**
 * 'test'        activates with no charge
 * 'unavailable' no way to take payment, so nobody can join
 *
 * 'test' needs both a local machine and no Stripe key. DEV_CODE_VIA_ACCESS
 * is deliberately not consulted: it is set on the live site, where it lets a
 * sign-in code be shown, and that must never also mean free memberships. A
 * Stripe key means payment is meant to be real, so nothing is given away.
 */
export function billingMode(env) {
  // A placeholder key (the `sk_test_xxx` in .dev.vars.example) is not a
  // key: stripeEnabled is the one definition of "Stripe is on", so a fresh
  // local checkout can still try the join flow.
  return env.ENVIRONMENT === 'development' && !stripeEnabled(env)
    ? 'test'
    : 'unavailable';
}

/**
 * THE SEAM. Everything that starts charging for a membership goes here.
 *
 * `offer` is one entry from membershipOffers() plus `consent`
 * ({ ip, user_agent }): what the customer was shown and agreed to. Returns
 * { ok: true, membership_id, test_activation, message } or
 * { ok: false, status, error }.
 *
 * Stripe replaces the 'unavailable' branch. It must not activate a
 * membership until payment has succeeded; activateMembership() below writes
 * the row in the shape the booking flow expects.
 */
export async function startMembershipBilling(env, db, user, offer) {
  if (billingMode(env) !== 'test') {
    return { ok: false, status: 503, error: 'Memberships open soon. Nothing was charged.' };
  }

  const id = await activateMembership(db, user, offer);
  if (!id) return { ok: false, status: 409, error: 'You already have a membership.' };
  return {
    ok: true,
    membership_id: id,
    test_activation: true,
    message: 'Test activation: no card was charged.',
  };
}

/** 'PLACEHOLDER-1; price_cents=5999; cycle_start=2026-12-30; renews_on=2027-01-30' */
const agreedVersion = (offer) => [
  RENEWAL_TERMS_VERSION,
  `price_cents=${offer.price_cents}`,
  `cycle_start=${offer.cycle_start}`,
  `renews_on=${offer.renews_on}`,
].join('; ');

/**
 * Write the membership and the record of what was agreed to, together.
 *
 * The "no other membership" check is inside the INSERT rather than before
 * it, so a double tap cannot create two. Returns null when one exists.
 */
export async function activateMembership(db, user, offer, stripe = {}) {
  const id = newId();
  const [inserted] = await db.batch([
    db.prepare(
      `INSERT INTO memberships
         (id, user_id, plan_id, zone_id, price_cents, visits_included, status,
          cycle_start, cycle_end, stripe_subscription_id, stripe_customer_id)
       SELECT ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM memberships
                           WHERE user_id = ? AND status IN ('active', 'past_due', 'paused'))`
    ).bind(
      id, user.id, offer.plan_id, offer.zone_id, offer.price_cents, offer.visits_included,
      offer.cycle_start, offer.cycle_end,
      stripe.subscription_id ?? null, stripe.customer_id ?? null,
      user.id
    ),
    // Same append-only table as the waiver: who, which wording, when, where.
    // typed_name is the account name; this acceptance is a ticked box. The
    // version carries the price and dates too, because the same wording at a
    // different price is a different agreement.
    db.prepare(
      `INSERT INTO waiver_acceptances
         (user_id, document, version, typed_name, ip_address, user_agent)
       SELECT ?, 'membership_renewal', ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM memberships WHERE id = ?)`
    ).bind(
      user.id, agreedVersion(offer), `${user.first_name} ${user.last_name}`,
      offer.consent?.ip ?? null, offer.consent?.user_agent ?? null, id
    ),
  ]);
  return inserted.meta.changes ? id : null;
}

/**
 * Turn renewal off or back on.
 *
 * A membership billed by Stripe is refused until Stripe is told too.
 * Setting only our flag would show "you won't be charged again" to someone
 * who is about to be charged again. The Stripe lane fills this branch in:
 * update the subscription first, then fall through to the write.
 */
export async function setCancelAtPeriodEnd(env, db, user, membership, cancel) {
  if (membership.stripe_subscription_id) {
    return {
      ok: false,
      status: 503,
      error: 'We could not change your renewal in the app just now. Call us and we will do it for you.',
      support_phone: await supportPhone(db),
    };
  }
  const { meta } = await db
    .prepare(
      `UPDATE memberships
          SET cancel_at_period_end = ?,
              cancelled_at = CASE WHEN ? = 1 THEN COALESCE(cancelled_at, datetime('now')) END
        WHERE id = ? AND user_id = ? AND status IN ('active', 'past_due', 'paused')`
    )
    .bind(cancel ? 1 : 0, cancel ? 1 : 0, membership.id, user.id)
    .run();
  if (!meta.changes) return { ok: false, status: 409, error: 'That membership has already ended.' };
  return { ok: true };
}

/* ------------------------------------------------------------ the view -- */

/** Everything the membership and account screens show about a member. */
export async function memberView(db, membership, today = serviceDate()) {
  const plan = await db.prepare('SELECT * FROM plans WHERE id = ?').bind(membership.plan_id).first();
  const zone = await db.prepare('SELECT * FROM zones WHERE id = ?').bind(membership.zone_id).first();
  const here = await pricingLocation(db, membership.user_id);

  const active = membership.status === 'active';
  const cancelling = Boolean(membership.cancel_at_period_end);
  const outcome = cancellationOutcome(membership, today);
  const renewsOn = renewalDate(membership);

  let visits = null;
  if (active) {
    // The same rows activeMembership counted, so the list and the number
    // above it cannot disagree.
    const { results } = await db
      .prepare(
        `SELECT o.id, o.delivery_date, o.address_snapshot,
                (SELECT COUNT(*) FROM order_vehicles v WHERE v.order_id = o.id) AS vehicles
           FROM orders o
          WHERE o.membership_id = ? AND o.user_id = ? AND o.status != 'cancelled'
            AND o.delivery_date >= ? AND o.delivery_date <= ?
          ORDER BY o.delivery_date DESC`
      )
      .bind(membership.id, membership.user_id, membership.cycle_start, membership.cycle_end)
      .all();
    visits = {
      included: membership.visits_included,
      used: membership.visits_used,
      left: Math.max(0, membership.visits_included - membership.visits_used),
      list: results.map((o) => {
        let snap = {};
        try { snap = JSON.parse(o.address_snapshot); } catch { /* row still counts */ }
        const [, m, d] = partsOf(o.delivery_date);
        return {
          id: o.id,
          date_label: `${MONTH_NAMES[m - 1].slice(0, 3)} ${d}`,
          address: snap.address_line1 ?? snap.label ?? '',
          vehicles: o.vehicles,
        };
      }),
    };
  }

  return {
    id: membership.id,
    state: active && cancelling ? 'cancelling' : membership.status,
    plan: plan.slug,
    name: plan.name,
    extras: planExtras(plan),
    zone_name: zone?.name ?? null,
    price_cents: membership.price_cents,
    price: centsToUsd(membership.price_cents),
    cycle_start: membership.cycle_start,
    cycle_end: membership.cycle_end,
    cycle_end_label: longDate(membership.cycle_end),
    // Null once cancelled: there is no renewal to give a date for.
    renews_on: cancelling ? null : renewsOn,
    renews_on_label: cancelling ? null : longDate(renewsOn),
    // Past its date and still here means the renewal has not been confirmed.
    renewal_processing: active && !cancelling && today > membership.cycle_end,
    cancel_at_period_end: cancelling,
    can_resume: outcome.can_resume,
    on_cancel: outcome,
    visits,
    is_test: !membership.stripe_subscription_id,
    // What a visit costs once the plan stops covering it.
    per_visit: here ? { zone_name: here.zone_name, price: centsToUsd(here.per_visit_cents) } : null,
  };
}
