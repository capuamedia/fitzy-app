/**
 * POST /api/membership/resume — undo a cancellation before it takes effect.
 *
 * Only while the paid month is still running. After that the membership is
 * closed, and starting again is a new join with the terms shown again.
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
  if (!membership) return fail('Your membership has ended. You can join again.', 409);

  if (membership.cancel_at_period_end) {
    const done = await setCancelAtPeriodEnd(env, env.DB, user, membership, false);
    if (!done.ok) return fail(done.error, done.status);
  }

  const after = await currentMembership(env.DB, user.id);
  return json({ ok: true, membership: await memberView(env.DB, after) });
}
