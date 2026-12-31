/**
 * Enough of Stripe to charge, refund and lose responses against.
 *
 * Replaces fetch. Keeps idempotency keys the way the docs describe: a
 * repeated key returns the stored answer, and the same key with different
 * parameters is an error. Nothing here can reach the network.
 */
import assert from 'node:assert/strict';

export function fakeStripe() {
  const s = {
    calls: [], intents: new Map(), refunds: [], subs: new Map(), cards: new Map(), setups: new Map(),
    products: new Set(), keys: new Map(), defaults: new Map(),
    behaviour: {},      // pm id -> 'decline' | 'approve'; anything else works
    refundsPend: false, // new refunds start 'pending', which counts as sent
    refundFails: null,  // an HTTP status to answer the next refund with
    /** One per request. 'before': never arrives. 'after': done, but we never hear. fn: run mid-request. */
    next: [],
    period: ['2026-01-31T20:00Z', '2026-02-28T20:00Z'].map((d) => Date.parse(d) / 1000), // of a new subscription
    counts: { cus: 100 },
    watch: null,        // told about every charge and refund the app makes, at the moment it lands
  };
  const id = (p) => `${p}_${s.counts[p] = (s.counts[p] ?? 0) + 1}`;
  const now = () => Math.floor(Date.now() / 1000);
  const err = (status, error) => [status, { error }];

  function run(pi, form) {
    pi.payment_method = form.payment_method ?? pi.payment_method;
    const how = s.behaviour[pi.payment_method];
    if (how === 'decline') {
      pi.status = 'requires_payment_method'; pi.last_payment_error = { code: 'card_declined' };
      return err(402, { type: 'card_error', code: 'card_declined', message: 'Your card was declined.', payment_intent: { ...pi } });
    }
    if (how === 'approve') {
      if (form.off_session) {
        pi.status = 'requires_payment_method'; pi.last_payment_error = { code: 'authentication_required' };
        return err(402, { type: 'card_error', code: 'authentication_required', message: 'Approve it.', payment_intent: { ...pi } });
      }
      pi.status = 'requires_action';
      return [200, { ...pi }];
    }
    pi.status = 'succeeded'; pi.amount_received = pi.amount;
    s.watch?.('charge', pi);
    return [200, { ...pi }];
  }

  function handle(method, path, form, query) {
    const [, root, key, verb] = path.split('/');
    const unexpected = (pi) => err(400, { type: 'invalid_request_error', code: 'payment_intent_unexpected_state', message: pi.status });

    if (root === 'payment_intents') {
      if (!key) {
        assert.equal(method, 'POST');
        assert.ok(!form.confirm, 'made first, charged once its id is written down');
        assert.equal(form['allowed_payment_method_types[0]'], 'card');
        const pi = {
          id: id('pi'), status: 'requires_payment_method', amount: Number(form.amount), amount_received: 0,
          customer: form.customer, client_secret: 'cs', created: now(),
          metadata: { order_id: form['metadata[order_id]'], kind: form['metadata[kind]'] },
        };
        s.intents.set(pi.id, pi);
        return [200, { ...pi }];
      }
      const pi = s.intents.get(key);
      if (!pi) return err(404, { code: 'resource_missing' });
      if (method === 'GET') return [200, { ...pi }];
      if (verb === 'cancel') {
        if (['succeeded', 'canceled', 'processing'].includes(pi.status)) return unexpected(pi);
        pi.status = 'canceled';
        return [200, { ...pi }];
      }
      if (verb === 'confirm') {
        if (!['requires_payment_method', 'requires_confirmation'].includes(pi.status)) return unexpected(pi);
        assert.notEqual(Boolean(form.off_session), Boolean(form.use_stripe_sdk));
        assert.equal(form.use_stripe_sdk === 'true', pi.metadata.kind === 'booking');
        return run(pi, form);
      }
      assert.fail('PaymentIntents are never edited');
    }
    if (root === 'refunds') {
      if (method === 'GET') return [200, { data: s.refunds.filter((r) => r.payment_intent === query.payment_intent), has_more: false }];
      if (s.refundFails) { const x = s.refundFails; s.refundFails = null; return err(x, { type: 'invalid_request_error', code: 'charge_disputed' }); }
      const pi = s.intents.get(form.payment_intent);
      const left = pi.amount_received - s.refunded(pi.id);
      if (Number(form.amount) > left) return err(400, { code: 'charge_already_refunded' });
      const re = { id: id('re'), status: s.refundsPend ? 'pending' : 'succeeded', amount: Number(form.amount), payment_intent: pi.id, metadata: { order_id: form['metadata[order_id]'], payment_id: form['metadata[payment_id]'] } };
      s.refunds.push(re);
      s.watch?.('refund', pi);
      return [200, { ...re }];
    }
    if (root === 'products') {
      if (method === 'GET') return s.products.has(key) ? [200, { id: key }] : err(404, { code: 'resource_missing' });
      s.products.add(form.id);
      return [200, { id: form.id }];
    }
    if (root === 'subscriptions') {
      if (!key && method === 'GET') {
        assert.equal(query.status, 'all');
        return [200, { data: [...s.subs.values()].filter((x) => x.customer === query.customer).map((x) => structuredClone(x)), has_more: false }];
      }
      if (!key) {
        const how = s.behaviour[s.defaults.get(form.customer)];
        if (how) return err(402, how === 'decline'
          ? { type: 'card_error', code: 'card_declined', message: 'Your card was declined.' }
          : { type: 'card_error', code: how === 'approve' ? 'invoice_payment_intent_requires_action' : how, message: 'raw' });
        const sub = {
          id: id('sub'), status: 'active', customer: form.customer, cancel_at_period_end: false, cancel_at: null,
          metadata: { membership_id: form['metadata[membership_id]'] },
          items: { data: [{ current_period_start: s.period[0], current_period_end: s.period[1] }] },
        };
        s.subs.set(sub.id, sub);
        s.watch?.('join', sub);
        return [200, structuredClone(sub)];
      }
      const sub = s.subs.get(key);
      if (!sub) return err(404, { code: 'resource_missing' });
      if (sub.status === 'canceled' && method !== 'GET') return err(method === 'DELETE' ? 404 : 400, { type: 'invalid_request_error', code: 'resource_missing' });
      if (method === 'DELETE') { sub.status = 'canceled'; sub.ended_at = now(); }
      if (method === 'POST') sub.cancel_at_period_end = form.cancel_at_period_end === 'true';
      return [200, structuredClone(sub)];
    }
    if (root === 'customers') {
      if (!key) return [200, { id: id('cus') }];
      const d = form['invoice_settings[default_payment_method]'];
      if (d) s.defaults.set(key, d);
      return [200, { id: key }];
    }
    if (root === 'payment_methods') {
      const pm = s.cards.get(key);
      if (!pm) return err(404, { code: 'resource_missing' });
      if (verb === 'detach') pm.customer = null;
      return [200, { ...pm }];
    }
    if (root === 'setup_intents') {
      if (method === 'GET') return s.setups.has(key) ? [200, s.setups.get(key)] : err(404, { code: 'resource_missing' });
      return [200, { id: id('seti'), client_secret: 'secret' }];
    }
    return assert.fail(`unhandled ${method} ${path}`);
  }

  s.refunded = (pi) => s.refunds.filter((r) => r.payment_intent === pi && ['succeeded', 'pending'].includes(r.status)).reduce((n, r) => n + r.amount, 0);
  /** Money Stripe holds for an order, all charges less all refunds. */
  s.held = (orderId) => [...s.intents.values()].filter((p) => p.metadata.order_id === orderId)
    .reduce((n, p) => n + p.amount_received - s.refunded(p.id), 0);
  s.card = (pm, customer = 'cus_1', last4 = '4242') => s.cards.set(pm, { id: pm, type: 'card', customer, card: { brand: 'visa', last4 } });
  /** Somebody refunds a charge in the Stripe dashboard. */
  s.byHand = (pi, amount) => {
    const re = { id: id('re'), status: 'succeeded', amount, payment_intent: pi, metadata: {} };
    s.refunds.push(re);
    return re;
  };
  s.lines = () => s.calls.map((c) => `${c.method} ${c.path}`);

  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://api.stripe.com');
    const call = {
      method: init.method, path: u.pathname.replace('/v1', ''), key: init.headers['idempotency-key'],
      form: Object.fromEntries(new URLSearchParams(init.body ?? '')),
    };
    s.calls.push(call);
    if (init.method === 'POST') assert.ok(call.key, 'every write carries a key');
    const trick = s.next.shift();
    if (trick === 'before') throw new Error('socket');
    // Turned away before anything was looked at, so nothing is stored.
    // 409: the same key is in use by a request still running.
    if ([401, 403, 409, 429].includes(trick)) {
      return new Response(JSON.stringify({ error: { type: trick === 409 ? 'idempotency_error' : 'invalid_request_error' } }), { status: trick });
    }
    // Stored under the key, like any other answer. 500: nothing was done.
    // '500 done': it was done all the same.
    const broke = [500, { error: { type: 'api_error' } }];

    const body = JSON.stringify([call.path, call.form]);
    let answer;
    const stored = init.method === 'POST' && s.keys.get(call.key);
    if (stored) {
      answer = stored.body === body ? stored.answer
        : [400, { error: { type: 'idempotency_error', message: 'different parameters' } }];
    } else {
      answer = trick === 500 ? broke : handle(init.method, call.path, call.form, Object.fromEntries(u.searchParams));
      if (trick === '500 done') answer = broke;
      if (init.method === 'POST') s.keys.set(call.key, { body, answer });
    }
    if (typeof trick === 'function') await trick(call);
    if (trick === 'after') throw new Error('socket');
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  };
  return s;
}
