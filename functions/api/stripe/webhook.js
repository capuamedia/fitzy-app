/**
 * POST /api/stripe/webhook — Stripe telling us what happened.
 *
 * The only route in the app with no session behind it, and it sits outside
 * the Access gate, so the signature is the whole of its security. Nothing
 * in the body is parsed, logged or believed until it verifies.
 *
 *   503  payments are not switched on, or there is no signing secret
 *   400  the signature does not check out, or it is a test event on a live
 *        key or the other way round
 *   200  applied, already applied, or not an event we use
 *   500  could not apply it; Stripe will deliver it again
 */

import { json, fail } from '../../_shared/lib.js';
import {
  paymentsReady, isLiveMode, verifyStripeSignature, webhookSecret,
} from '../../_shared/stripe.js';
import { statementsFor, followUp } from '../../_shared/stripe-events.js';

export async function onRequestPost({ request, env }) {
  const secret = webhookSecret(env);
  if (!paymentsReady(env) || !secret) return fail('Webhook is not configured', 503);

  // The bytes as sent. Parsing and re-serialising would change them, and
  // the signature with them.
  const raw = await request.arrayBuffer();
  const check = await verifyStripeSignature(raw, request.headers.get('stripe-signature'), secret);
  if (!check.ok) {
    console.warn(`[stripe] webhook refused: ${check.reason}`);
    return fail('Bad signature', 400);
  }

  let event;
  try { event = JSON.parse(new TextDecoder().decode(raw)); } catch { return fail('Bad payload', 400); }
  if (!event?.id || !event.type || !event.data?.object) return fail('Bad payload', 400);

  if (event.livemode !== isLiveMode(env)) {
    console.warn(`[stripe] webhook refused: livemode ${event.livemode}`);
    return fail('Wrong mode', 400);
  }

  const seen = () => env.DB.prepare('SELECT id FROM stripe_events WHERE id = ?').bind(event.id).first();
  let duplicate = false;

  try {
    duplicate = Boolean(await seen());
    if (!duplicate) {
      const changes = await statementsFor(env, event);
      try {
        // The id goes in with the changes it caused, in one transaction. Two
        // deliveries at once: the second insert hits the primary key and its
        // changes roll back with it.
        await env.DB.batch([
          env.DB.prepare('INSERT INTO stripe_events (id, type) VALUES (?, ?)').bind(event.id, event.type),
          ...changes,
        ]);
      } catch (e) {
        duplicate = Boolean(await seen().catch(() => null));
        if (!duplicate) throw e;
      }
    }
    await followUp(env, event);
  } catch (e) {
    console.error(`[stripe] ${event.type} ${event.id} not applied: ${e?.message}`);
    return fail('Could not process this event', 500);
  }
  return json(duplicate ? { received: true, duplicate } : { received: true });
}
