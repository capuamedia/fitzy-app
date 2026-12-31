/**
 * POST /api/membership/join
 *   { plan, accepted_renewal, expect_price_cents, expect_cycle_start,
 *     expect_renews_on }
 *
 * The client names a plan, never a price. The `expect_` fields are what the
 * customer was shown when they agreed. They are compared, not used, so
 * nobody is signed up at a price or on dates they did not see — a screen
 * left open past midnight shows yesterday's.
 *
 * Billing happens behind startMembershipBilling(). This route never writes
 * a membership itself.
 */

import { json, fail, currentUser } from '../../_shared/lib.js';
import {
  closeEndedMemberships, currentMembership, memberView, pricingLocation,
  noOfferReason, membershipOffers, startMembershipBilling,
  readObject, refuse,
} from '../../_shared/membership.js';

export async function onRequestPost({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  const body = await readObject(request);
  if (!body) return fail('Expected a JSON body');

  await closeEndedMemberships(env.DB, user.id);
  const existing = await currentMembership(env.DB, user.id);
  if (existing) {
    return fail(
      existing.cancel_at_period_end
        ? 'You still have a membership. Resume it instead of joining again.'
        : 'You already have a membership.',
      409
    );
  }

  const location = await pricingLocation(env.DB, user.id);
  if (!location) {
    return fail(
      await noOfferReason(env.DB, user.id) === 'no_address'
        ? 'Add an address first, so we know your price.'
        : "We don't deliver to your address yet, so a membership would not cover anything."
    );
  }

  const offer = (await membershipOffers(env.DB, location))
    .find((o) => o.plan === String(body.plan ?? 'standard'));
  if (!offer) return fail('That plan is not available.');

  if (body.accepted_renewal !== true) {
    return fail('Please confirm you understand the monthly renewal.');
  }
  if (Number(body.expect_price_cents) !== offer.price_cents) {
    return json({
      error: `The price for your area is ${offer.price} a month. Please check it and try again.`,
      actual_cents: offer.price_cents,
    }, 409);
  }
  if (body.expect_cycle_start !== offer.cycle_start || body.expect_renews_on !== offer.renews_on) {
    return json({
      error: `Your first renewal would now be ${offer.renews_on_label}. Please check the dates and try again.`,
      actual_cycle_start: offer.cycle_start,
      actual_renews_on: offer.renews_on,
    }, 409);
  }

  const started = await startMembershipBilling(env, env.DB, user, {
    ...offer,
    consent: {
      ip: request.headers.get('cf-connecting-ip') || null,
      user_agent: (request.headers.get('user-agent') || '').slice(0, 300) || null,
    },
  });
  if (!started.ok) return refuse(started);

  const membership = await currentMembership(env.DB, user.id);
  return json({
    ok: true,
    test_activation: started.test_activation,
    message: started.message,
    membership: await memberView(env.DB, membership),
  }, 201);
}
