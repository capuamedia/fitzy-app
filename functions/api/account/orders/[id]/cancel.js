/**
 * POST /api/account/orders/:id/cancel — the customer calls it off.
 *
 *   { expect_fee_cents, reason? }
 *
 * The fee is worked out here, at the moment of cancelling. The one on the
 * customer's screen may be minutes old, and the free window can close while
 * they read it, so a fee that differs from the one they were shown comes
 * back as a 409 with the new terms instead of being charged.
 */

import { json, fail, currentUser } from '../../../../_shared/lib.js';
import {
  CANCELLABLE_STATUSES, loadOrder, orderSettings, cancellationView, settleCancellation,
} from '../../../../_shared/orders.js';

const REFUSALS = {
  en_route: 'This delivery is already on the way, so it can\'t be cancelled here. Please call or text us.',
  delivered: 'This delivery has already been made.',
  cancelled: 'This delivery is already cancelled.',
  no_access: 'This delivery is already closed.',
};
const refuse = (status) => fail(REFUSALS[status] ?? "This delivery can't be cancelled.", 409);

export async function onRequestPost({ request, env, params }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  let body;
  try { body = await request.json(); } catch { return fail('Expected a JSON body'); }
  if (!body || typeof body !== 'object') return fail('Expected a JSON body');

  const order = await loadOrder(env.DB, user.id, params.id);
  if (!order) return fail('Order not found', 404);
  if (!CANCELLABLE_STATUSES.includes(order.status)) return refuse(order.status);

  const settings = await orderSettings(env.DB);
  const terms = cancellationView(order, settings);

  if (body.expect_fee_cents != null && Number(body.expect_fee_cents) !== terms.fee_cents) {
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
  // here, ops may have marked this order en route.
  const open = CANCELLABLE_STATUSES.map(() => '?').join(',');
  const res = await env.DB
    .prepare(
      `UPDATE orders
          SET status = 'cancelled',
              cancelled_at = datetime('now'),
              cancellation_fee_cents = ?,
              cancellation_reason = ?
        WHERE id = ? AND user_id = ? AND status IN (${open})`
    )
    .bind(terms.fee_cents, reason, order.id, user.id, ...CANCELLABLE_STATUSES)
    .run();

  if (!res.meta.changes) {
    const current = await loadOrder(env.DB, user.id, order.id);
    return refuse(current?.status);
  }

  await settleCancellation(env, order, terms);

  return json({ ok: true, status: 'cancelled', cancellation: terms });
}
