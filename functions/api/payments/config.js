/**
 * GET /api/payments/config — whether cards can be taken, and the key the
 * browser needs to do it.
 *
 * The publishable key is meant to be public. The secret key is never read
 * into a response, and publishableKey() refuses to hand over anything that
 * is not a publishable key.
 */

import { json, fail, currentUser, getSettings } from '../../_shared/lib.js';
import { stripeEnabled, publishableKey } from '../../_shared/stripe.js';

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  const key = publishableKey(env);
  const enabled = stripeEnabled(env) && Boolean(key);
  const settings = await getSettings(env.DB, ['support_phone']);

  return json({
    enabled,
    publishable_key: enabled ? key : null,
    support_phone: settings.support_phone ?? null,
  });
}
