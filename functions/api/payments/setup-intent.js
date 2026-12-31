/**
 * POST /api/payments/setup-intent — begin adding a card.
 *
 * Returns the client secret Stripe.js uses to send the card straight to
 * Stripe. Nothing is charged, and the card number never comes here.
 */

import { json, fail, currentUser } from '../../_shared/lib.js';
import { stripeEnabled, publishableKey, createSetupIntent } from '../../_shared/stripe.js';
import { customerFor } from '../../_shared/payments.js';

export async function onRequestPost({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);
  if (!stripeEnabled(env) || !publishableKey(env)) {
    return json({ error: 'Card payments are not switched on yet.', disabled: true }, 503);
  }

  const customer = await customerFor(env, user);
  if (!customer.ok) return fail("We couldn't start that. Please try again.", 502);

  const intent = await createSetupIntent(env, { customerId: customer.id, userId: user.id });
  if (!intent.ok) return fail("We couldn't start that. Please try again.", 502);

  return json({ client_secret: intent.client_secret }, 201);
}
