/**
 * Stripe over plain fetch. No database in here.
 *
 * The Node SDK is not used on Workers, so this is the small part of it the
 * app needs: a form-encoded client, one function per operation, and webhook
 * signature verification.
 *
 * Nothing in this file reaches the network unless a real-looking
 * STRIPE_SECRET_KEY is set. Without one every operation returns
 * { ok: false, disabled: true }, and no caller can mistake that for a
 * payment.
 *
 * Result of every operation:
 *
 *   ok               the thing happened. For a charge: the money moved.
 *   id               the Stripe object id, when there is one
 *   status           Stripe's own status word
 *   error            a short code to store and branch on
 *   message          a sentence safe to show a customer
 *   requires_action  the bank wants the customer to approve it
 *   outcome_unknown  we asked and did not learn the answer. NOT a failure:
 *                    retry with the same idempotency key, never a new one.
 *
 * Recording results is payments.js. Routes call that, not this.
 */

const API = 'https://api.stripe.com/v1';

/**
 * Pinned, so an upgrade in the Stripe dashboard cannot change the shape of
 * a response under us. Create the webhook endpoint on this same version.
 */
export const STRIPE_API_VERSION = '2026-12-16.endive';

const TIMEOUT_MS = 20000;

/* ----------------------------------------------------------------- keys -- */

// .dev.vars.example ships `sk_test_xxx`. Copying that file must not turn
// payments on.
const isPlaceholder = (v) => /_x+$/i.test(v);

export function stripeEnabled(env) {
  const key = env?.STRIPE_SECRET_KEY;
  return typeof key === 'string' && /^(sk|rk)_/.test(key) && !isPlaceholder(key);
}

/** The publishable key, or null. Never returns anything that is not one. */
export function publishableKey(env) {
  const key = env?.STRIPE_PUBLISHABLE_KEY;
  if (typeof key !== 'string' || !key.startsWith('pk_') || isPlaceholder(key)) return null;
  // A test key on one side and a live key on the other fails in the
  // customer's hands, after they have typed their card.
  if (stripeEnabled(env)
      && key.startsWith('pk_live_') !== /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY)) return null;
  return key;
}

export function webhookSecret(env) {
  const s = env?.STRIPE_WEBHOOK_SECRET;
  return typeof s === 'string' && s.startsWith('whsec_') && !isPlaceholder(s) ? s : null;
}

const DISABLED = Object.freeze({
  ok: false, disabled: true, id: null, status: null,
  error: 'payments_disabled', message: 'Card payments are not switched on yet.',
  requires_action: false,
});

/* --------------------------------------------------------------- client -- */

/** Stripe's bracket syntax: { a: { b: 1 }, c: ['x'] } -> a[b]=1&c[0]=x */
export function encodeForm(params) {
  const out = new URLSearchParams();
  const walk = (key, value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((v, i) => walk(`${key}[${i}]`, v));
    else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(key ? `${key}[${k}]` : k, v);
    } else out.append(key, String(value));
  };
  walk('', params ?? {});
  return out.toString();
}

/**
 * One request. Returns { ok, http, data, error, unknown }; never throws for
 * anything Stripe or the network does.
 *
 * Every write must carry an idempotency key, and leaving it out is a bug in
 * the caller rather than something to paper over here.
 */
export async function stripeRequest(env, method, path, params = null, idempotencyKey = null) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (method === 'POST' && !idempotencyKey) {
    throw new Error(`Stripe write to ${path} without an idempotency key`);
  }

  const headers = {
    authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
    'stripe-version': STRIPE_API_VERSION,
  };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;

  const form = params ? encodeForm(params) : '';
  let url = `${API}${path}`;
  let body;
  if (method === 'GET') {
    if (form) url += `?${form}`;
  } else {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = form;
  }

  let http = 0;
  let data = null;
  try {
    const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    http = res.status;
    data = await res.json();
    if (res.ok) return { ok: true, http, data, error: null, unknown: false };
  } catch {
    // No response, or one that could not be read. The request may well have
    // been carried out.
    return { ok: false, http, data: null, error: { code: 'network_error' }, unknown: true };
  }

  const error = data?.error ?? {};
  // 5xx: Stripe says to treat the outcome as indeterminate. 409: the same
  // key is still executing. 429: not executed, and the same key is still
  // the right thing to retry with.
  const unknown = http >= 500 || http === 409 || http === 429;
  // Type and code only. Messages and bodies can carry customer details.
  console.warn(`[stripe] ${method} ${path.split('/')[1]} ${http} ${error.type ?? ''} ${error.code ?? ''}`);
  return { ok: false, http, data, error, unknown };
}

const GENERIC = "We couldn't process that card right now. Please try again.";

function failure(r) {
  if (r.disabled) return { ...DISABLED };
  const e = r.error ?? {};
  const code = e.decline_code === 'authentication_required'
    ? 'authentication_required'
    : (e.code || e.type || 'stripe_error');
  return {
    ok: false,
    id: null,
    status: null,
    error: r.unknown && !e.code ? 'outcome_unknown' : code,
    // Only card errors carry wording meant for the cardholder. Anything
    // else describes our own mistake.
    message: e.type === 'card_error' && e.message ? e.message : GENERIC,
    requires_action: code === 'authentication_required'
      || code === 'subscription_payment_intent_requires_action',
    outcome_unknown: Boolean(r.unknown),
  };
}

const enc = encodeURIComponent;

/** A key for operations that set an absolute state (see docs/payments.md). */
const oneTimeKey = (label) => `fitzy:${label}:${crypto.randomUUID()}`;

/* ------------------------------------------------------------- customer -- */

/** Return the user's Stripe customer, creating it the first time. */
export async function ensureCustomer(env, user) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (user.stripe_customer_id) {
    return { ok: true, id: user.stripe_customer_id, status: 'existing', error: null, requires_action: false };
  }
  const r = await stripeRequest(env, 'POST', '/customers', {
    name: `${user.first_name} ${user.last_name}`.trim(),
    phone: user.phone,
    email: user.email || undefined,
    metadata: { user_id: user.id },
  }, `fitzy:customer:${user.id}`);
  if (!r.ok) return failure(r);
  return { ok: true, id: r.data.id, status: 'created', error: null, requires_action: false };
}

/* --------------------------------------------------------- card on file -- */

export async function createSetupIntent(env, { customerId, userId }) {
  const r = await stripeRequest(env, 'POST', '/setup_intents', {
    customer: customerId,
    usage: 'off_session',
    // Card only. `payment_method_types` was removed from this endpoint in
    // the endive API release and now returns a 400.
    allowed_payment_method_types: ['card'],
    metadata: { user_id: userId },
  }, oneTimeKey('setup'));
  if (!r.ok) return failure(r);
  return {
    ok: true, id: r.data.id, status: r.data.status, error: null,
    requires_action: false, client_secret: r.data.client_secret,
  };
}

export async function retrieveSetupIntent(env, id) {
  const r = await stripeRequest(env, 'GET', `/setup_intents/${enc(id)}`);
  if (!r.ok) return failure(r);
  return {
    ok: true, id: r.data.id, status: r.data.status, error: null, requires_action: false,
    customer: r.data.customer, payment_method: r.data.payment_method,
  };
}

const cardOf = (pm) => ({
  ok: true, id: pm.id, status: pm.customer ? 'attached' : 'detached',
  error: null, requires_action: false,
  type: pm.type, customer: pm.customer ?? null,
  brand: pm.card?.brand ?? null, last4: pm.card?.last4 ?? null,
});

export async function retrievePaymentMethod(env, id) {
  const r = await stripeRequest(env, 'GET', `/payment_methods/${enc(id)}`);
  return r.ok ? cardOf(r.data) : failure(r);
}

/** A confirmed SetupIntent attaches its card already; this is for any other route in. */
export async function attachPaymentMethod(env, { customerId, paymentMethodId }) {
  const r = await stripeRequest(env, 'POST', `/payment_methods/${enc(paymentMethodId)}/attach`,
    { customer: customerId }, oneTimeKey('attach'));
  return r.ok ? cardOf(r.data) : failure(r);
}

/** Subscriptions renew on this card, so replacing it moves them too. */
export async function setDefaultPaymentMethod(env, { customerId, paymentMethodId }) {
  const r = await stripeRequest(env, 'POST', `/customers/${enc(customerId)}`,
    { invoice_settings: { default_payment_method: paymentMethodId } }, oneTimeKey('default'));
  if (!r.ok) return failure(r);
  return { ok: true, id: paymentMethodId, status: 'default', error: null, requires_action: false };
}

export async function detachPaymentMethod(env, paymentMethodId) {
  const r = await stripeRequest(env, 'POST', `/payment_methods/${enc(paymentMethodId)}/detach`,
    null, oneTimeKey('detach'));
  return r.ok ? cardOf(r.data) : failure(r);
}

/* -------------------------------------------------------------- charges -- */

function chargeResult(r) {
  // A declined charge is an HTTP error whose body still carries the
  // PaymentIntent, and that intent is the one to retry.
  const pi = r.ok ? r.data : r.error?.payment_intent;
  if (!pi) return failure(r);

  const base = {
    id: pi.id,
    status: pi.status,
    amount_cents: pi.amount_received || pi.amount,
    client_secret: pi.client_secret,
  };
  // Asking again about an intent that already went through is a success
  // reported as an error.
  if (pi.status === 'succeeded') return { ok: true, error: null, requires_action: false, ...base };
  if (pi.status === 'requires_action') {
    return {
      ok: false, error: 'authentication_required', requires_action: true,
      message: 'Your bank needs you to approve this payment.', ...base,
    };
  }
  if (r.ok && pi.status === 'processing') {
    return { ok: false, error: null, requires_action: false, message: null, ...base };
  }
  if (r.ok) {
    return { ok: false, error: `unexpected_${pi.status}`, requires_action: false, message: GENERIC, ...base };
  }
  return { ...failure(r), ...base };
}

/**
 * Charge a saved card.
 *
 * With `paymentIntentId`, retries that same intent instead of creating one.
 * An intent can only ever succeed once, so a retry that crosses paths with
 * a late success cannot charge the customer twice.
 */
async function charge(env, kind, {
  customerId, paymentMethodId, amountCents, orderId, idempotencyKey,
  paymentIntentId = null, description = null,
}) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return {
      ok: false, id: null, status: null, error: 'invalid_amount',
      message: GENERIC, requires_action: false,
    };
  }

  // Fuel is charged after the customer has walked away. Booking is charged
  // with them looking at the screen, so their bank can ask them something.
  const presence = kind === 'fuel' ? { off_session: true } : { use_stripe_sdk: true };

  if (paymentIntentId) {
    const path = `/payment_intents/${enc(paymentIntentId)}`;
    // The amount is re-sent every time: ops may have corrected the gallons
    // since the declined attempt.
    let r = await stripeRequest(env, 'POST', path, { amount: amountCents }, `${idempotencyKey}:amount`);
    if (r.ok) {
      r = await stripeRequest(env, 'POST', `${path}/confirm`,
        { payment_method: paymentMethodId, ...presence }, idempotencyKey);
    }
    // Stripe cancels an intent after too many attempts. A cancelled intent
    // can never collect, so starting a fresh one is safe.
    if ((r.ok ? r.data : r.error?.payment_intent)?.status !== 'canceled') return chargeResult(r);
  }

  return chargeResult(await stripeRequest(env, 'POST', '/payment_intents', {
    amount: amountCents,
    currency: 'usd',
    customer: customerId,
    payment_method: paymentMethodId,
    allowed_payment_method_types: ['card'],
    confirm: true,
    ...presence,
    description: description || undefined,
    // How a webhook finds its way back to the order, even if our own
    // response never arrived.
    metadata: { order_id: orderId, kind },
  }, paymentIntentId ? `${idempotencyKey}:new` : idempotencyKey));
}

export const chargeBooking = (env, args) => charge(env, 'booking', args);
export const chargeFuelOffSession = (env, args) => charge(env, 'fuel', args);

/** Call off a charge that has not gone through. */
export async function cancelPaymentIntent(env, id) {
  const r = await stripeRequest(env, 'POST', `/payment_intents/${enc(id)}/cancel`,
    { cancellation_reason: 'requested_by_customer' }, `fitzy:cancel-pi:${id}`);
  if (r.ok) return { ok: true, id: r.data.id, status: r.data.status, error: null, requires_action: false };
  const pi = r.error?.payment_intent;
  if (pi?.status === 'canceled') return { ok: true, id: pi.id, status: 'canceled', error: null, requires_action: false };
  return { ...failure(r), id, status: pi?.status ?? null };
}

/** Refund exactly the amount given. What that amount should be is policy, and policy is booking.js. */
export async function refund(env, { paymentIntentId, amountCents, orderId, idempotencyKey }) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return {
      ok: false, id: null, status: null, error: 'invalid_amount',
      message: GENERIC, requires_action: false,
    };
  }
  const r = await stripeRequest(env, 'POST', '/refunds', {
    payment_intent: paymentIntentId,
    amount: amountCents,
    reason: 'requested_by_customer',
    metadata: { order_id: orderId },
  }, idempotencyKey);
  if (!r.ok) return failure(r);
  const ok = r.data.status === 'succeeded' || r.data.status === 'pending';
  return {
    ok, id: r.data.id, status: r.data.status,
    error: ok ? null : `refund_${r.data.status}`, requires_action: false,
  };
}

/* -------------------------------------------------------- subscriptions -- */

/** The parts of a subscription the app acts on. */
export function readSubscription(sub) {
  const item = sub.items?.data?.[0];
  return {
    id: sub.id,
    status: sub.status,
    customer: sub.customer,
    membership_id: sub.metadata?.membership_id ?? null,
    // The Stripe dashboard can schedule an end with a date instead of the flag.
    cancel_at_period_end: Boolean(sub.cancel_at_period_end || sub.cancel_at),
    // On the item, not the subscription, since the basil API release.
    period_start: item?.current_period_start ?? null,
    period_end: item?.current_period_end ?? null,
    ended_at: sub.ended_at ?? null,
  };
}

const subResult = (r) => (r.ok
  ? { ok: true, error: null, requires_action: false, ...readSubscription(r.data) }
  : failure(r));

/**
 * The Stripe product a plan's price hangs from. Its id is derived from the
 * plan slug, so there is nothing to configure and nothing to keep in step.
 */
export async function ensurePlanProduct(env, plan) {
  const id = `fitzy_plan_${plan.slug}`;
  const got = await stripeRequest(env, 'GET', `/products/${id}`);
  if (!got.ok) {
    if (got.disabled || got.http !== 404) return failure(got);
    const made = await stripeRequest(env, 'POST', '/products', { id, name: plan.name }, `fitzy:product:${id}`);
    // Someone else joining at the same moment may have created it first.
    if (!made.ok && made.error?.code !== 'resource_already_exists') return failure(made);
  }
  return { ok: true, id, status: 'ready', error: null, requires_action: false };
}

/**
 * Start a monthly subscription, charging the first month now.
 *
 * No billing anchor is sent: Stripe anchors on the creation time, and a
 * cycle anchored on the 31st bills on the last day of shorter months, which
 * is the rule in settings.
 *
 * `error_if_incomplete` means a declined card leaves no subscription
 * behind. The alternative leaves a half-made one that can still be paid
 * later, after the customer has already joined again.
 */
export async function createSubscription(env, { customerId, priceCents, productId, membershipId }) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (!Number.isInteger(priceCents) || priceCents <= 0) {
    return {
      ok: false, id: null, status: null, error: 'invalid_amount',
      message: GENERIC, requires_action: false,
    };
  }
  return subResult(await stripeRequest(env, 'POST', '/subscriptions', {
    customer: customerId,
    items: [{
      price_data: {
        currency: 'usd', product: productId, unit_amount: priceCents,
        recurring: { interval: 'month' },
      },
    }],
    payment_behavior: 'error_if_incomplete',
    metadata: { membership_id: membershipId },
  }, `fitzy:sub:${membershipId}`));
}

export async function retrieveSubscription(env, id) {
  return subResult(await stripeRequest(env, 'GET', `/subscriptions/${enc(id)}`));
}

const setCancel = async (env, id, value) => subResult(await stripeRequest(
  env, 'POST', `/subscriptions/${enc(id)}`, { cancel_at_period_end: value },
  // Fresh every time on purpose. Stripe replays a stored response for a
  // repeated key, so with a fixed one cancel, resume, cancel would report
  // success on the last step and do nothing.
  oneTimeKey('sub-cancel')
));

export const cancelSubscriptionAtPeriodEnd = (env, id) => setCancel(env, id, true);
export const resumeSubscription = (env, id) => setCancel(env, id, false);

/* ---------------------------------------------------- webhook signature -- */

const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Verify `Stripe-Signature` against the exact bytes received.
 *
 * Only `t` and `v1` count. The header may carry other entries, including a
 * fake `v0` on test events, and several `v1`s while a secret is being
 * rolled; any one match is enough.
 *
 * Returns { ok: true } or { ok: false, reason }.
 */
export async function verifyStripeSignature(rawBody, header, secret, {
  now = Math.floor(Date.now() / 1000), toleranceSeconds = 300,
} = {}) {
  if (!secret) return { ok: false, reason: 'no_secret' };
  if (!header) return { ok: false, reason: 'missing_header' };

  let timestamp = null;
  const candidates = [];
  for (const part of header.split(',')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) candidates.push(value);
  }
  if (!/^\d{1,12}$/.test(timestamp ?? '') || !candidates.length) {
    return { ok: false, reason: 'malformed_header' };
  }

  const encoder = new TextEncoder();
  const body = typeof rawBody === 'string' ? encoder.encode(rawBody) : new Uint8Array(rawBody);
  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);

  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, signed));

  let matched = false;
  for (const c of candidates) if (constantTimeEqual(expected, hexToBytes(c))) matched = true;
  if (!matched) return { ok: false, reason: 'no_match' };

  if (Math.abs(now - Number(timestamp)) > toleranceSeconds) return { ok: false, reason: 'stale' };
  return { ok: true };
}
