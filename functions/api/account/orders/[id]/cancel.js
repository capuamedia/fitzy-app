/**
 * POST /api/account/orders/:id/cancel — the customer calls it off.
 *
 *   { expect_fee_cents, reason? }
 *
 * The fee is worked out here, at the moment of cancelling. The one on the
 * customer's screen may be minutes old, and the free window can close while
 * they read it, so a fee that differs from the one they were shown comes
 * back as a 409 with the new terms instead of being charged. So does a fee
 * the request does not mention at all.
 *
 * Every answer about a real order carries that order as it now stands, so
 * the page can draw it without a second request that might fail.
 */

import { json, fail, currentUser } from '../../../../_shared/lib.js';
import { paymentsReady } from '../../../../_shared/stripe.js';
import { bookingUnpaid } from '../../../../_shared/order-payments.js';
import {
  CANCELLABLE_STATUSES, loadOrder, orderSettings, orderView, cancellationView,
  windowPassed, windowPassedMessage, settleCancellation,
} from '../../../../_shared/orders.js';

const REFUSALS = {
  en_route: "This delivery is already on the way, so it can't be cancelled here. Please call or text us.",
  delivered: 'This delivery has already been made.',
  cancelled: 'This delivery is already cancelled.',
  no_access: 'This delivery is already closed.',
};

export async function onRequestPost({ request, env, params }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  let body;
  try { body = await request.json(); } catch { return fail('Expected a JSON body'); }
  if (!body || typeof body !== 'object') return fail('Expected a JSON body');

  const order = await loadOrder(env.DB, user.id, params.id);
  if (!order) return fail('Order not found', 404);

  const settings = await orderSettings(env.DB);
  // One clock reading for the whole request, so the window check and the fee
  // cannot land on different sides of a minute.
  const now = new Date();
  const payments = paymentsReady(env);

  const refuse = async (row, message) => json({
    error: message ?? REFUSALS[row.status] ?? "This delivery can't be cancelled.",
    order: await orderView(env.DB, row, settings, now, { payments }),
  }, 409);

  if (!CANCELLABLE_STATUSES.includes(order.status)) return refuse(order);
  if (windowPassed(order, now)) return refuse(order, windowPassedMessage(settings));

  const terms = cancellationView(order, settings, now, { payments });
  const unpaid = bookingUnpaid(order);

  const unseenFee = body.expect_fee_cents == null
    ? terms.fee_cents > 0
    : Number(body.expect_fee_cents) !== terms.fee_cents;
  if (unseenFee) {
    return json({
      error: terms.fee_cents > 0
        ? `The free cancellation window has closed. Cancelling now has a ${terms.fee} fee.`
        : 'The cancellation terms changed. Please check them and try again.',
      terms_changed: true,
      cancellation: terms,
    }, 409);
  }

  const reason = String(body.reason ?? '').trim().replace(/\s+/g, ' ').slice(0, 200) || null;

  // The status is checked again inside the write. Between the read above and
  // here, ops may have marked this order en route. So is an unpaid booking
  // still being unpaid: once it is paid, the cancellation has terms.
  const open = CANCELLABLE_STATUSES.map(() => '?').join(',');
  const res = await env.DB
    .prepare(
      `UPDATE orders
          SET status = 'cancelled',
              cancelled_at = datetime('now'),
              cancellation_fee_cents = ?,
              cancellation_refund_cents = ?,
              cancellation_owed_cents = ?,
              refund_status = ?,
              cancellation_reason = ?
        WHERE id = ? AND user_id = ? AND status IN (${open})
          ${unpaid ? "AND booking_payment_status IN ('failed', 'requires_action')" : ''}`
    )
    .bind(
      terms.fee_cents, terms.refund_cents, terms.owed_cents, terms.refund_status, reason,
      order.id, user.id, ...CANCELLABLE_STATUSES
    )
    .run();

  if (!res.meta.changes) {
    const moved = await loadOrder(env.DB, user.id, order.id);
    if (!CANCELLABLE_STATUSES.includes(moved.status)) return refuse(moved);
    return json({
      error: 'Your booking payment just went through, so the cancellation terms changed. Please check them and try again.',
      terms_changed: true,
      cancellation: cancellationView(moved, settings, now, { payments }),
    }, 409);
  }

  // The cancellation stands whatever happens to the money. If this throws,
  // the row keeps the status written above and the refund is still owed.
  try {
    await settleCancellation(env, order.id);
  } catch (e) {
    console.error('cancellation settlement failed', order.id, e);
  }

  const after = await loadOrder(env.DB, user.id, order.id);
  return json({
    ok: true,
    status: after.status,
    cancellation: terms,
    order: await orderView(env.DB, after, settings, now, { payments }),
  });
}
