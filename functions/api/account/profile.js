/**
 * GET   /api/account/profile — name, email, text consents.
 * PATCH /api/account/profile — change any of them.
 *
 * The phone number is read-only here. It is how the customer signs in, so
 * changing it needs its own verified flow; sending one is refused rather
 * than ignored, so nobody believes it was saved.
 *
 * Service and marketing texts are separate permissions under TCPA. Turning
 * one on never touches the other, and each grant and each withdrawal is
 * logged with its time.
 * users.sms_consent_at is one column for both, so the log in
 * waiver_acceptances is what can answer "when did they agree to offers?".
 */

import { json, fail, currentUser } from '../../_shared/lib.js';
import {
  longDate, storedServiceDate, readObject, readablePhone, supportPhone,
} from '../../_shared/membership.js';

// Wording version of the consent lines on account.html. Change it with them.
const CONSENT_VERSION = '2';

const CONSENTS = ['sms_service_consent', 'sms_marketing_consent'];
const DOCUMENTS = { sms_service_consent: 'sms_service', sms_marketing_consent: 'sms_marketing' };

export const SERVICE_OFF_WARNING =
  "With this off, we won't text you about your deliveries. Sign-in codes still come by text.";

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clean = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);

async function shape(db, user) {
  const { results } = await db
    .prepare(
      `SELECT document, MAX(accepted_at) AS at FROM waiver_acceptances
        WHERE user_id = ? AND document IN ('sms_service', 'sms_marketing')
        GROUP BY document`
    )
    .bind(user.id)
    .all();
  const logged = Object.fromEntries(results.map((r) => [r.document, r.at]));

  // Consents given at signup predate the log and only have the shared column.
  const consent = (key) => {
    const at = user[key] ? logged[DOCUMENTS[key]] ?? user.sms_consent_at : null;
    return {
      on: Boolean(user[key]),
      since: at,
      since_label: at ? longDate(storedServiceDate(at)) : null,
    };
  };

  return {
    first_name: user.first_name,
    last_name: user.last_name,
    email: user.email,
    phone: readablePhone(user.phone),
    support_phone: await supportPhone(db),
    sms_service: consent('sms_service_consent'),
    sms_marketing: consent('sms_marketing_consent'),
    service_off_warning: SERVICE_OFF_WARNING,
  };
}

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);
  return json({ profile: await shape(env.DB, user) });
}

export async function onRequestPatch({ request, env }) {
  const user = await currentUser(request, env.DB);
  if (!user) return fail('Not signed in', 401);

  const body = await readObject(request);
  if (!body) return fail('Expected a JSON body');

  if (has(body, 'phone')) return fail('Call us to change your mobile number.');

  // Only what was sent goes in here, and only this is written. Writing the
  // whole row back would let a slow email change undo a consent withdrawn
  // while it was in flight.
  const next = {};

  if (has(body, 'first_name')) {
    next.first_name = clean(body.first_name, 60);
    if (!next.first_name) return fail('Enter your first name.');
  }
  if (has(body, 'last_name')) {
    next.last_name = clean(body.last_name, 60);
    if (!next.last_name) return fail('Enter your last name.');
  }
  if (has(body, 'email')) {
    next.email = clean(body.email, 160).toLowerCase() || null;
    if (next.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(next.email)) {
      return fail("That email address doesn't look right.");
    }
  }
  for (const key of CONSENTS) {
    if (!has(body, key)) continue;
    // Consent has to be an unambiguous yes; "false" the string is not one.
    if (typeof body[key] !== 'boolean') return fail('Text settings must be on or off.');
    next[key] = body[key] ? 1 : 0;
  }

  if (Object.keys(next).length) await save(env.DB, user.id, next, request);

  // Read back rather than echoed, so the reply is what is really stored.
  const after = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  return json({
    ok: true,
    profile: await shape(env.DB, after),
    warning: next.sms_service_consent === 0 && user.sms_service_consent ? SERVICE_OFF_WARNING : null,
  });
}

/**
 * Write the sent fields and log each consent that really changes.
 *
 * Every "did it change?" is asked of the row inside the batch, not of the
 * copy read at the start of the request. The log goes first because it has
 * to see the old value. Column names come from `next`, whose keys are only
 * ever the ones set above.
 */
async function save(db, userId, next, request) {
  const sent = CONSENTS.filter((k) => k in next);

  const log = sent.map((k) => db.prepare(
    `INSERT INTO waiver_acceptances
       (user_id, document, version, typed_name, ip_address, user_agent)
     SELECT id, ?, ?, first_name || ' ' || last_name, ?, ?
       FROM users WHERE id = ? AND ${k} != ?`
  ).bind(
    next[k] ? DOCUMENTS[k] : `${DOCUMENTS[k]}_withdrawn`, CONSENT_VERSION,
    request.headers.get('cf-connecting-ip') || null,
    (request.headers.get('user-agent') || '').slice(0, 300) || null,
    userId, next[k]
  ));

  const sets = Object.keys(next).map((k) => `${k} = ?`);
  const values = Object.values(next);

  // The shared timestamp moves on a new grant, unless an earlier consent
  // that is staying on still rests on it.
  const granted = sent.filter((k) => next[k]).map((k) => `${k} = 0`);
  if (granted.length) {
    const staying = CONSENTS.filter((k) => next[k] !== 0).map((k) => `${k} = 1`);
    sets.push(
      `sms_consent_at = CASE
         WHEN (${granted.join(' OR ')})
              AND (sms_consent_at IS NULL OR NOT (${staying.join(' OR ')}))
         THEN ? ELSE sms_consent_at END`
    );
    values.push(new Date().toISOString());
  }

  await db.batch([
    ...log,
    db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...values, userId),
  ]);
}
