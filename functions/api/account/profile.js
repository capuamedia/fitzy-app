/**
 * GET   /api/account/profile — name, email, text consents.
 * PATCH /api/account/profile — change any of them.
 *
 * The phone number is read-only here. It is how the customer signs in, so
 * changing it needs its own verified flow; sending one is refused rather
 * than ignored, so nobody believes it was saved.
 *
 * Service and marketing texts are separate permissions under TCPA. Turning
 * one on never touches the other, and each grant is logged with its time.
 * users.sms_consent_at is one column for both, so the log in
 * waiver_acceptances is what can answer "when did they agree to offers?".
 */

import { json, fail, currentUser, getSettings } from '../../_shared/lib.js';
import { longDate, storedServiceDate } from '../../_shared/membership.js';

// Wording version of the consent lines on account.html. Change it with them.
const CONSENT_VERSION = '1';

const CONSENTS = ['sms_service_consent', 'sms_marketing_consent'];
const DOCUMENTS = { sms_service_consent: 'sms_service', sms_marketing_consent: 'sms_marketing' };

export const SERVICE_OFF_WARNING =
  "With delivery texts off, we won't text you when your delivery is confirmed or the truck is on the way.";

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clean = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);

const readablePhone = (e164) => {
  const d = String(e164 ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : e164;
};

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
  const { support_phone: support } = await getSettings(db, ['support_phone']);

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
    support_phone: support ? { tel: support, display: readablePhone(support) } : null,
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

  let body;
  try { body = await request.json(); } catch { return fail('Expected a JSON body'); }
  if (!body || typeof body !== 'object') return fail('Expected a JSON body');

  if (has(body, 'phone')) return fail('Call us to change your mobile number.');

  const next = { ...user };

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

  const turnedOn = CONSENTS.filter((k) => next[k] && !user[k]);
  // Keep the existing time while an earlier consent still rests on it.
  const keepTime = user.sms_consent_at && CONSENTS.some((k) => user[k] && next[k]);
  if (turnedOn.length && !keepTime) next.sms_consent_at = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users
          SET first_name = ?, last_name = ?, email = ?,
              sms_service_consent = ?, sms_marketing_consent = ?, sms_consent_at = ?
        WHERE id = ?`
    ).bind(
      next.first_name, next.last_name, next.email,
      next.sms_service_consent, next.sms_marketing_consent, next.sms_consent_at,
      user.id
    ),
    ...turnedOn.map((k) => env.DB.prepare(
      `INSERT INTO waiver_acceptances
         (user_id, document, version, typed_name, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(
      user.id, DOCUMENTS[k], CONSENT_VERSION, `${next.first_name} ${next.last_name}`,
      request.headers.get('cf-connecting-ip') || null,
      (request.headers.get('user-agent') || '').slice(0, 300) || null
    )),
  ]);

  const serviceTurnedOff = user.sms_service_consent && !next.sms_service_consent;
  return json({
    ok: true,
    profile: await shape(env.DB, next),
    warning: serviceTurnedOff ? SERVICE_OFF_WARNING : null,
  });
}
