/**
 * POST /api/ops/orders/:id/delivery — record gallons and settle the fuel.
 *
 * This is the money step. Everything else in the ops dashboard is bookkeeping;
 * this is the call that decides what a customer is charged.
 *
 * Three rules it exists to protect:
 *
 *   1. Fuel bills at the rate posted ON THE DELIVERY DATE, not the rate
 *      quoted at booking. Booking runs 14 days out; freezing the quote
 *      would hand Justin the market risk for the whole window against a
 *      margin that is only the delivery fee. The quote is kept so the
 *      receipt can show both when they differ.
 *   2. Each line rounds once, at the end: gallons x mills / 10 -> cents.
 *      Rounding per-gallon or mid-calculation drifts by a cent or two, and a
 *      cent of drift on an invoice is a dispute.
 *   3. A gallon figure far outside the vehicle's tank size is almost always
 *      a misplaced decimal — 145 instead of 14.5 overcharges tenfold. The
 *      caller must confirm explicitly rather than have it waved through.
 */

import { json, fail, requireOwner, fuelLineCents, centsToUsd, effectiveRates } from '../../../../_shared/lib.js';
import {
  fuelIsQuiet, startFuelAfresh, fuelBusyMessage, settleFuel, orderMoney,
} from '../../../../_shared/order-payments.js';

// A fill above this multiple of the tank's capacity is treated as suspect.
// Not blocked outright — a tank size can be wrong, or missing entirely.
const TANK_TOLERANCE = 1.25;

export async function onRequestPost({ request, env, params }) {
  const who = await requireOwner(request, env.DB);
  if (who instanceof Response) return who;

  let body;
  try { body = await request.json(); } catch { return fail('Expected a JSON body'); }

  // Changing the gallons while their charge is still being answered would
  // leave the total and the payment disagreeing.
  const quiet = fuelIsQuiet(env);
  const order = await env.DB
    .prepare(
      `SELECT id, status, booking_total_cents, delivery_date, fuel_payment_status, (${quiet}) AS quiet
         FROM orders WHERE id = ?`
    )
    .bind(params.id)
    .first();
  if (!order) return fail('Order not found', 404);
  if (order.status === 'cancelled') return fail('This order was cancelled', 409);
  if (!order.quiet) return fail(fuelBusyMessage(order), 409);

  const { results: vehicles } = await env.DB
    .prepare(
      `SELECT ov.id, ov.quoted_price_mills, ov.fuel_grade,
              v.make, v.model, v.tank_gallons
         FROM order_vehicles ov
    LEFT JOIN vehicles v ON v.id = ov.vehicle_id
        WHERE ov.order_id = ?`
    )
    .bind(params.id)
    .all();

  // The billing rate comes from the delivery date, not from today. Settling
  // a Tuesday delivery on Wednesday still bills Tuesday's rate. If nothing
  // was posted that morning, the last posted rate carries forward — the
  // business does not stop because Justin overslept — and the source date
  // is recorded on the order so the carry is auditable later.
  const rateFor = await effectiveRates(env.DB, order.delivery_date);

  const missing = [...new Set(vehicles.map((v) => v.fuel_grade))].filter((g) => !rateFor[g]);
  if (missing.length) {
    return fail(
      `No ${missing.join(' or ')} price has ever been posted, so there is ` +
      `nothing to bill at. Post a rate first.`,
      409
    );
  }

  // The oldest rate in play decides what the order records as its source —
  // but only among the grades actually on this order. Taking it across
  // every posted grade let an old diesel rate date an 87/91 order.
  const gradesOnOrder = new Set(vehicles.map((v) => v.fuel_grade));
  const sourceDate = Object.entries(rateFor)
    .filter(([grade]) => gradesOnOrder.has(grade))
    .map(([, r]) => r.source_date)
    .sort()[0];

  const entries = body.gallons;
  if (!entries || typeof entries !== 'object') return fail('Expected gallons per vehicle');

  const statements = [];
  const lines = [];
  const suspect = [];
  let fuelTotal = 0;

  for (const v of vehicles) {
    const raw = entries[String(v.id)];
    if (raw === undefined || raw === null || raw === '') {
      return fail(`Enter gallons for the ${v.make} ${v.model} before settling.`);
    }

    const gallons = parseFloat(String(raw));
    if (!Number.isFinite(gallons) || gallons <= 0) {
      return fail(`Could not read the gallons for the ${v.make} ${v.model}.`);
    }

    if (v.tank_gallons && gallons > v.tank_gallons * TANK_TOLERANCE) {
      suspect.push({
        order_vehicle_id: v.id,
        vehicle: `${v.make} ${v.model}`,
        gallons,
        tank_gallons: v.tank_gallons,
      });
    }

    const rate = rateFor[v.fuel_grade];
    const billedMills = rate.mills;
    const cents = fuelLineCents(gallons, billedMills);
    fuelTotal += cents;
    lines.push({
      order_vehicle_id: v.id,
      vehicle: `${v.make} ${v.model}`,
      grade: v.fuel_grade,
      gallons,
      quoted_mills: v.quoted_price_mills,
      billed_mills: billedMills,
      // Surfaced so the receipt can say "quoted $4.899, billed $4.949"
      // rather than quietly charging a different number.
      rate_changed: billedMills !== v.quoted_price_mills,
      rate_source_date: rate.source_date,
      rate_carried_forward: rate.carried_forward,
      line_total_cents: cents,
      line_total: centsToUsd(cents),
    });

    statements.push(
      env.DB
        .prepare(
          // Guarded on the order still being in the status this request
          // read, so the lines and the order row are written together or
          // not at all (see the order UPDATE below).
          `UPDATE order_vehicles
              SET gallons = ?, billed_price_mills = ?, line_total_cents = ?
            WHERE id = ?
              AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = ? AND ${quiet})`
        )
        .bind(gallons, billedMills, cents, v.id, params.id, order.status)
    );
  }

  // The caller has to acknowledge a suspect figure. Returned as data, not as
  // a hard error, so the screen can show exactly which line looks wrong.
  if (suspect.length && !body.confirm_unusual) {
    return json({ needs_confirmation: true, suspect, lines, fuel_total: centsToUsd(fuelTotal) }, 409);
  }

  /*
   * Settlement records how the FUEL was paid, which is a separate question
   * from the delivery fee and tip already charged at booking.
   *
   *   card  - charge the card on file for the fuel
   *   cash  - Justin collected cash AND nothing was charged at booking
   *   mixed - Justin collected cash for fuel, but fee and tip went to the
   *           card at booking. This is the normal cash case.
   */
  const paid = body.settlement === 'cash' ? 'cash' : 'card';
  const settlement =
    paid === 'card' ? 'card' : order.booking_total_cents > 0 ? 'mixed' : 'cash';

  statements.push(
    env.DB
      .prepare(
        `UPDATE orders
            SET fuel_total_cents = ?,
                fuel_rate_source_date = ?,
                settlement_method = ?, ${startFuelAfresh(env)}
                status = CASE WHEN status = 'delivered' THEN status ELSE 'delivered' END,
                delivered_at = COALESCE(delivered_at, datetime('now'))
          WHERE id = ? AND status = ? AND ${quiet}`
      )
      .bind(fuelTotal, sourceDate, settlement, params.id, order.status)
  );

  // The batch is one transaction, and every statement in it is conditional
  // on the status read above. If the customer cancelled in between, nothing
  // is written and a cancelled order does not end up settled with a fuel
  // charge on it.
  const results = await env.DB.batch(statements);
  if (!results[results.length - 1]?.meta?.changes) {
    return fail('This order just changed. Reload it and try again.', 409);
  }

  // The delivery is on record whatever the card says. A declined charge is
  // reported beside it and does not undo it.
  const charge = await settleFuel(env, params.id);

  return json({
    ok: true,
    lines,
    fuel_total_cents: fuelTotal,
    fuel_total: centsToUsd(fuelTotal),
    due_at_booking: centsToUsd(order.booking_total_cents),
    settlement,
    rate_source_date: sourceDate,
    rate_carried_forward: sourceDate !== order.delivery_date,
    // Deliberately no combined total. The two charges are separate events
    // on the customer's statement and are never shown summed.
    settled_unusual: suspect.length > 0,
    ...(charge ? {
      fuel_charge: { ok: charge.ok, error: charge.error, message: charge.message ?? null },
      fuel_payment: (await orderMoney(env, params.id).catch(() => null))?.fuel ?? null,
    } : {}),
  });
}
