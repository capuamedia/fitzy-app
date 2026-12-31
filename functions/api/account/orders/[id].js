/**
 * GET /api/account/orders/:id — one delivery, for the customer who booked it.
 *
 * Someone else's order is a 404 and not a 403: a 403 would confirm that the
 * id exists.
 */

import { json, fail, currentUser } from '../../../_shared/lib.js';
import { paymentsReady } from '../../../_shared/stripe.js';
import { loadOrder, orderSettings, orderView } from '../../../_shared/orders.js';

export async function onRequestGet({ request, env, params }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  const order = await loadOrder(env.DB, user.id, params.id);
  if (!order) return fail('Order not found', 404);

  const settings = await orderSettings(env.DB);
  return json({
    order: await orderView(env.DB, order, settings, new Date(), { payments: paymentsReady(env) }),
  });
}
