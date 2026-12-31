/**
 * POST /api/membership/cancel — stop renewing at the end of the paid month.
 *
 * Nothing ends today. One call, no reason required, and calling it twice is
 * harmless. Works on a past-due membership too: a failed card is not a
 * reason someone cannot leave.
 */

import { json, fail, currentUser } from '../../_shared/lib.js';
import {
  closeEndedMemberships, currentMembership, memberView, setCancelAtPeriodEnd,
} from '../../_shared/membership.js';

export async function onRequestPost({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  await closeEndedMemberships(env.DB, user.id);
  const membership = await currentMembership(env.DB, user.id);
  if (!membership) return fail("You don't have a membership to cancel.", 404);

  if (!membership.cancel_at_period_end) {
    const done = await setCancelAtPeriodEnd(env, env.DB, user, membership, true);
    if (!done.ok) return fail(done.error, done.status);
  }

  const after = await currentMembership(env.DB, user.id);
  return json({ ok: true, membership: await memberView(env.DB, after) });
}
