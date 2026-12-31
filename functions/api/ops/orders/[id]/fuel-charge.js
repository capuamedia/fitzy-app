/**
 * POST /api/ops/orders/:id/fuel-charge — try the fuel payment again.
 *
 * For a declined card that has been replaced, a charge or refund that never
 * got an answer, or a refund still due after a correction. What to collect
 * or return comes from the order; the request carries nothing. Pressing it
 * on fuel that is already paid changes nothing.
 */

import { json, fail, requireOwner } from '../../../../_shared/lib.js';
import { paymentsReady } from '../../../../_shared/stripe.js';
import { settleFuel, orderMoney } from '../../../../_shared/order-payments.js';

export async function onRequestPost({ request, env, params }) {
  const who = await requireOwner(request, env.DB);
  if (who instanceof Response) return who;
  if (!paymentsReady(env)) return json({ error: 'Card payments are not switched on yet.', disabled: true }, 503);

  const order = await env.DB.prepare('SELECT id FROM orders WHERE id = ?').bind(params.id).first();
  if (!order) return fail('Order not found', 404);

  const r = await settleFuel(env, order.id);
  const { fuel } = await orderMoney(env, order.id);
  if (r.ok) return json({ ok: true, fuel_payment: fuel });
  // 202: asked, and not answered. Not a failure, so it does not read as one.
  return json({ ok: false, error: r.message, outcome_unknown: Boolean(r.outcome_unknown), fuel_payment: fuel },
    r.outcome_unknown ? 202 : 409);
}
