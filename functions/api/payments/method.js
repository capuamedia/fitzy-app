/**
 * GET    /api/payments/method — the card on file, or null.
 * POST   /api/payments/method — save the card from a finished SetupIntent.
 * DELETE /api/payments/method — remove it.
 *
 * One card per customer. Saving a new one replaces the old.
 */

import { json, fail, currentUser } from '../../_shared/lib.js';
import { paymentsReady, retrieveSetupIntent } from '../../_shared/stripe.js';
import { adoptCard, cardInUse, removeCard } from '../../_shared/payments.js';

const notOn = () => json({ error: 'Card payments are not switched on yet.', disabled: true }, 503);

const shape = (u) => (u.stripe_payment_method_id
  ? { brand: u.card_brand, last4: u.card_last4 } : null);

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);
  return json({ card: shape(user) });
}

export async function onRequestPost({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);
  if (!paymentsReady(env)) return notOn();

  let body;
  try { body = await request.json(); } catch { return fail('Expected a JSON body'); }
  const id = String(body?.setup_intent_id ?? '');
  if (!/^seti_[A-Za-z0-9_]+$/.test(id)) return fail('That card could not be saved. Please add it again.');

  // The browser says it finished. Ask Stripe, and check the intent is this
  // customer's: the id alone would let one account claim another's card.
  const intent = await retrieveSetupIntent(env, id);
  if (!intent.ok && intent.outcome_unknown) return fail("We couldn't confirm that card yet. Please try again.", 502);
  if (!intent.ok || !user.stripe_customer_id || intent.customer !== user.stripe_customer_id) {
    return fail('That card could not be saved. Please add it again.', 404);
  }
  if (intent.status !== 'succeeded' || !intent.payment_method) {
    return fail('That card was not accepted. Please try again or use another.', 409);
  }

  const saved = await adoptCard(env, user, intent.payment_method, intent.created);
  if (!saved.ok) return fail(saved.message, saved.outcome_unknown ? 502 : 409);
  return json({ ok: true, card: { brand: saved.brand, last4: saved.last4 } });
}

export async function onRequestDelete({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);
  if (!paymentsReady(env)) return notOn();
  if (!user.stripe_payment_method_id) return fail('There is no card to remove.', 404);

  // The fuel is charged after the delivery. Letting the card go first would
  // mean delivering fuel with no way to be paid for it.
  const reason = await cardInUse(env.DB, user.id);
  if (reason) return fail(reason, 409);

  const removed = await removeCard(env, user);
  if (!removed.ok) return fail("We couldn't remove that card. Please try again.", 502);
  return json({ ok: true, card: null });
}
