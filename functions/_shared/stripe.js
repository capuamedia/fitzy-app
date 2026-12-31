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

/**
 * A real key is a prefix and a long random string. Anything else is a
 * placeholder somebody forgot to replace: `sk_test_xxx`,
 * `sk_test_your_key_here`, `sk_test_00000000000000000000`.
 */
const looksReal = (key, prefix) => {
  const m = typeof key === 'string' && new RegExp(`^(?:${prefix})([A-Za-z0-9]{20,})$`).exec(key);
  return Boolean(m) && /\d/.test(m[1]) && /[A-Za-z]/.test(m[1]) && new Set(m[1]).size >= 8;
};

/** The secret key is usable. On its own this is not enough to take payment. */
export const stripeEnabled = (env) => looksReal(env?.STRIPE_SECRET_KEY, '(?:sk|rk)_(?:test|live)_');

export const isLiveMode = (env) => /^(sk|rk)_live_/.test(env?.STRIPE_SECRET_KEY ?? '');

/**
 * Payments are on: a secret key and a publishable key, both real, both test
 * or both live. The one question every path that touches money asks, so the
 * card screen, the charges and the webhook cannot disagree about it.
 */
export const paymentsReady = (env) => stripeEnabled(env)
  && looksReal(env.STRIPE_PUBLISHABLE_KEY, isLiveMode(env) ? 'pk_live_' : 'pk_test_');

/** The publishable key, or null. Never returns anything that is not one. */
export const publishableKey = (env) => (paymentsReady(env) ? env.STRIPE_PUBLISHABLE_KEY : null);

export const webhookSecret = (env) =>
  (looksReal(env?.STRIPE_WEBHOOK_SECRET, 'whsec_') ? env.STRIPE_WEBHOOK_SECRET : null);

export const DISABLED = Object.freeze({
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

  // GET and DELETE are repeatable as they are; Stripe ignores a key on them.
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
  // An error about the request and not about the thing asked for says nothing
  // about whether an earlier try went through: a refused key (401, 403), a
  // key already in use or mismatched (409, idempotency_error), too many
  // requests (429), or a fault at Stripe (5xx, documented as indeterminate).
  const unknown = http >= 500 || [401, 403, 409, 429].includes(http)
    || error.type === 'idempotency_error';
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
    requires_action: code === 'authentication_required',
    outcome_unknown: Boolean(r.unknown),
  };
}

const enc = encodeURIComponent;

/** A key for operations that set an absolute state (see docs/payments.md). */
const oneTimeKey = (label) => `fitzy:${label}:${crypto.randomUUID()}`;

/* ------------------------------------------------------------- customer -- */

/**
 * Return the user's Stripe customer, creating it the first time.
 *
 * Created with the user id and nothing else. The key is fixed per user, so
 * a lost response is retried as the same request even if they changed their
 * email in between; Stripe refuses a repeated key with different details.
 * The details go on afterwards, and failing to add them fails nothing.
 */
export async function ensureCustomer(env, user) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (user.stripe_customer_id) {
    return { ok: true, id: user.stripe_customer_id, status: 'existing', error: null, requires_action: false };
  }
  const r = await stripeRequest(env, 'POST', '/customers',
    { metadata: { user_id: user.id } }, `fitzy:customer:${user.id}`);
  if (!r.ok) return failure(r);
  await stripeRequest(env, 'POST', `/customers/${enc(r.data.id)}`, {
    name: `${user.first_name} ${user.last_name}`.trim(),
    phone: user.phone,
    email: user.email || undefined,
  }, oneTimeKey('customer-details'));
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
    customer: r.data.customer, payment_method: r.data.payment_method, created: r.data.created,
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

const invalidAmount = () => ({
  ok: false, id: null, status: null, error: 'invalid_amount',
  message: GENERIC, requires_action: false,
});
const isAmount = (n) => Number.isInteger(n) && n > 0;

/**
 * Make a PaymentIntent without charging it.
 *
 * Charging is a second request, sent once the id is in our ledger. If this
 * one is lost no money can have moved, and if that one is lost we know
 * exactly which payment to ask about.
 */
export async function createIntent(env, {
  kind, customerId, amountCents, orderId, idempotencyKey, description = null,
}) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (!isAmount(amountCents)) return invalidAmount();
  const r = await stripeRequest(env, 'POST', '/payment_intents', {
    amount: amountCents,
    currency: 'usd',
    customer: customerId,
    allowed_payment_method_types: ['card'],
    description: description || undefined,
    metadata: { order_id: orderId, kind },
  }, idempotencyKey);
  if (!r.ok) return failure(r);
  return { ok: true, id: r.data.id, status: r.data.status, error: null, requires_action: false };
}

/**
 * Charge a saved card with a PaymentIntent. An intent can only succeed once,
 * however many times this is sent.
 */
export async function confirmCharge(env, id, { paymentMethodId, idempotencyKey, offSession = true }) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  const r = chargeResult(await stripeRequest(env, 'POST', `/payment_intents/${enc(id)}/confirm`, {
    payment_method: paymentMethodId,
    // Only the booking is charged with the customer looking at the screen,
    // so only then can their bank ask them something.
    ...(offSession ? { off_session: true } : { use_stripe_sdk: true }),
  }, idempotencyKey));
  return { ...r, id: r.id ?? id };
}

const intentOf = (pi) => ({
  id: pi.id, status: pi.status, amount: pi.amount, amount_received: pi.amount_received,
  payment_method: pi.payment_method, client_secret: pi.client_secret,
  error: pi.last_payment_error ?? null,
});

/** How a PaymentIntent stands now: { ok, intent }. */
export async function readIntent(env, id) {
  const r = await stripeRequest(env, 'GET', `/payment_intents/${enc(id)}`);
  return r.ok ? { ok: true, intent: intentOf(r.data) } : failure(r);
}

/**
 * Call off a charge that has not gone through. Ok only when Stripe says it
 * is cancelled; anything else, read the intent to find out where it is.
 */
export async function cancelPaymentIntent(env, id) {
  const r = await stripeRequest(env, 'POST', `/payment_intents/${enc(id)}/cancel`,
    { cancellation_reason: 'requested_by_customer' },
    // Fresh each time. Cancelling twice is harmless, and a fixed key would
    // hand back a stored 500 for a day.
    oneTimeKey('cancel-pi'));
  if (!r.ok) return { ...failure(r), id };
  return { ok: r.data.status === 'canceled', id, status: r.data.status, error: null, requires_action: false };
}

/** Refund exactly the amount given. What that amount should be is policy, and policy is booking.js. */
export async function refund(env, { paymentIntentId, amountCents, orderId, paymentId, idempotencyKey }) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (!isAmount(amountCents)) return invalidAmount();
  const r = await stripeRequest(env, 'POST', '/refunds', {
    payment_intent: paymentIntentId,
    amount: amountCents,
    reason: 'requested_by_customer',
    // Our ledger row, so a refund whose response was lost can be matched.
    metadata: { order_id: orderId, payment_id: paymentId },
  }, idempotencyKey);
  if (!r.ok) return failure(r);
  const ok = refundWentOut(r.data.status);
  return {
    ok, id: r.data.id, status: r.data.status,
    error: ok ? null : `refund_${r.data.status}`, requires_action: false,
  };
}

export const refundWentOut = (status) => status !== 'failed' && status !== 'canceled';

/** Every refund on a PaymentIntent, as Stripe has them now. */
export async function listRefunds(env, paymentIntentId) {
  const r = await stripeRequest(env, 'GET', '/refunds', { payment_intent: paymentIntentId, limit: 100 });
  if (!r.ok) return failure(r);
  // A partial list would make "not on it" a guess.
  if (r.data.has_more) return failure({ error: {}, unknown: true });
  return {
    ok: true,
    refunds: r.data.data.map((x) => ({
      id: x.id, amount: x.amount, went_out: refundWentOut(x.status), payment_id: x.metadata?.payment_id ?? null,
    })),
  };
}

/* -------------------------------------------------------- subscriptions -- */

/** The parts of a subscription the app acts on. */
export function readSubscription(sub) {
  const item = sub.items?.data?.[0];
  const periodEnd = item?.current_period_end ?? null;
  // The dashboard can give one an end date instead of the flag. That can be
  // months away, and until then it goes on renewing.
  const ends = [sub.cancel_at, sub.cancel_at_period_end ? periodEnd : null].filter(Boolean);
  const endsAt = ends.length ? Math.min(...ends) : null;
  return {
    id: sub.id,
    status: sub.status,
    customer: sub.customer,
    membership_id: sub.metadata?.membership_id ?? null,
    /** It has an end, whenever that is. */
    ending: Boolean(sub.cancel_at_period_end || sub.cancel_at),
    ends_at: endsAt,
    /** This is the last period: it will not renew. */
    cancel_at_period_end: Boolean(sub.cancel_at_period_end
      || (sub.cancel_at && periodEnd && sub.cancel_at <= periodEnd)),
    // On the item, not the subscription, since the basil API release.
    period_start: item?.current_period_start ?? null,
    period_end: periodEnd,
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
    const made = await stripeRequest(env, 'POST', '/products', { id, name: plan.name }, oneTimeKey('product'));
    // Someone else joining at the same moment may have created it first. The
    // id is what stops a duplicate, so the key does not have to.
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
 * `error_if_incomplete` means a card that cannot be charged leaves no
 * subscription behind. The alternative leaves a half-made one that can
 * still be paid hours later, after the customer has joined again. The cost
 * is that a card whose bank insists on approving this payment cannot be
 * used to join, so that case says to use another card.
 */
export async function createSubscription(env, {
  customerId, priceCents, productId, membershipId, idempotencyKey,
}) {
  if (!stripeEnabled(env)) return { ...DISABLED };
  if (!isAmount(priceCents)) return invalidAmount();
  const r = await stripeRequest(env, 'POST', '/subscriptions', {
    customer: customerId,
    items: [{
      price_data: {
        currency: 'usd', product: productId, unit_amount: priceCents,
        recurring: { interval: 'month' },
      },
    }],
    payment_behavior: 'error_if_incomplete',
    metadata: { membership_id: membershipId },
  }, idempotencyKey);
  if (r.ok) return subResult(r);

  const bad = failure(r);
  const code = r.error?.decline_code === 'authentication_required' ? 'authentication_required' : r.error?.code;
  if (code === 'authentication_required' || /requires_action|action_required/.test(code ?? '')) {
    return {
      ...bad, error: 'card_needs_approval', requires_action: false,
      message: "Your bank wants to approve this payment and we can't do that here. Please use another card.",
    };
  }
  // The docs promise a 402 when the payment fails but not which code comes
  // with it, so any 402 is about the card.
  if (r.http === 402 && r.error?.type !== 'card_error') {
    return { ...bad, message: "We couldn't charge that card. Please use another card." };
  }
  return bad;
}

/** End a subscription now. Only for one that should not exist. */
export async function endSubscription(env, id) {
  const r = await stripeRequest(env, 'DELETE', `/subscriptions/${enc(id)}`);
  if (r.http === 404) return { ok: true, id, status: 'canceled', error: null, requires_action: false };
  return subResult(r);
}

export async function retrieveSubscription(env, id) {
  return subResult(await stripeRequest(env, 'GET', `/subscriptions/${enc(id)}`));
}

/**
 * The subscription started for a membership, found by the membership id we
 * put on it. For a join whose response was lost. { ok, sub } with sub null
 * if Stripe has none.
 */
export async function findSubscription(env, { customerId, membershipId }) {
  const r = await stripeRequest(env, 'GET', '/subscriptions',
    { customer: customerId, status: 'all', limit: 100 });
  if (!r.ok) return failure(r);
  const mine = r.data.data.map(readSubscription).filter((s) => s.membership_id === membershipId);
  const sub = mine.find((s) => !['canceled', 'incomplete_expired'].includes(s.status)) ?? mine[0] ?? null;
  if (!sub && r.data.has_more) return failure({ error: {}, unknown: true });
  return { ok: true, sub };
}

const setCancel = async (env, id, value) => subResult(await stripeRequest(
  env, 'POST', `/subscriptions/${enc(id)}`, { cancel_at_period_end: value },
  // Fresh every time on purpose. Stripe replays a stored response for a
  // repeated key, so with a fixed one cancel, resume, cancel would report
  // success on the last step and do nothing.
  oneTimeKey('sub-cancel')
));

export const cancelSubscriptionAtPeriodEnd = (env, id) => setCancel(env, id, true);

/**
 * Carry on renewing. Ok only if the subscription that comes back is no
 * longer ending: one given an end DATE in the dashboard may still be, and
 * the docs do not say that clearing the flag clears the date.
 */
export async function resumeSubscription(env, id) {
  const r = await setCancel(env, id, false);
  if (!r.ok || !r.ending) return r;
  return {
    ...r, ok: false, error: 'still_ending',
    message: 'We could not restart your membership here. Call us and we will do it for you.',
  };
}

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
