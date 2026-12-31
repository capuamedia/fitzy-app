/**
 * GET /api/membership — your plan, or what one would cost you.
 *
 * A member gets `membership`; anyone else gets `offers`, priced for the zone
 * of their own address. With no address we serve there is no offer and
 * `reason` says why: a price from some default zone would be a wrong number
 * shown confidently.
 */

import { json, fail, currentUser, centsToUsd } from '../../_shared/lib.js';
import {
  closeEndedMemberships, currentMembership, memberView, pricingLocation,
  noOfferReason, membershipOffers, visitRules, billingMode,
} from '../../_shared/membership.js';

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  await closeEndedMemberships(env.DB, user.id);
  const rules = await visitRules(env.DB);
  const membership = await currentMembership(env.DB, user.id);
  if (membership) {
    return json({ member: true, membership: await memberView(env.DB, membership), rules });
  }

  const location = await pricingLocation(env.DB, user.id);
  if (!location) {
    return json({
      member: false, offers: [], reason: await noOfferReason(env.DB, user.id), rules,
    });
  }

  return json({
    member: false,
    reason: null,
    billing: billingMode(env),
    zone: {
      id: location.zone_id,
      name: location.zone_name,
      zip: location.zip,
      per_visit_cents: location.per_visit_cents,
      per_visit: centsToUsd(location.per_visit_cents),
    },
    offers: await membershipOffers(env.DB, location),
    rules,
  });
}
