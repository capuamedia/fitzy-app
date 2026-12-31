# Payments

The Stripe integration is complete and **inert**. With no `STRIPE_SECRET_KEY`
every function returns `{ ok: false, disabled: true }`, calls nothing and
writes nothing. Nothing is wired into booking, delivery, cancel or membership
yet; this file says where each call goes.

| File | What it is |
|---|---|
| `functions/_shared/stripe.js` | Talks to Stripe. No database. |
| `functions/_shared/payments.js` | Charges an order, records the outcome. **Call this one.** |
| `functions/_shared/stripe-events.js` | What each webhook event changes |
| `functions/api/stripe/webhook.js` | `POST /api/stripe/webhook`, the only route without a session |
| `functions/api/payments/*` | `config`, `setup-intent`, `method` for the card screen |
| `public/app/payment.html` | The card screen |
| `migrations/0004_payments.sql` | Columns, the `payments` ledger, `stripe_events` |
| `tests/payments.test.mjs` | `node --test tests/payments.test.mjs` |

## Reading a result

Every function returns the same shape. Check in this order:

| Field | Meaning | Do |
|---|---|---|
| `disabled` | No key. Nothing was charged. | Carry on as the app does today. Never show "paid". |
| `ok` | It happened. For a charge, the money moved. | Continue |
| `requires_action` | The bank wants the customer to approve it | See Booking, below |
| `outcome_unknown` | We asked and did not hear back | **Not a failure.** Undo nothing. Call the same function again, or let the webhook settle it. |
| otherwise | It failed. `error` is a code, `message` is safe to show. | Show `message` |

`id` and `status` are Stripe's. Charges also return `amount_cents` and
`client_secret`. `already: true` means an earlier call did this and nothing
happened now, so every function in the wiring table is safe to repeat.

These functions take an order or membership id and trust it. The route must
already have checked that it belongs to the signed-in user, or that the
caller is the owner.

## Wiring

| When | Call | Where |
|---|---|---|
| Booking placed | `chargeBookingForOrder(env, orderId)` | `api/booking/index.js`, after `env.DB.batch(statements)` |
| Delivery settled | `chargeFuelForOrder(env, orderId)` | `api/ops/orders/[id]/delivery.js`, after its batch |
| Ops retries a fuel charge | `chargeFuelForOrder(env, orderId)` | a new owner-only button and route |
| Order cancelled | `refundBookingForCancellation(env, orderId, terms.refund_cents)` | the cancel route, after the order is marked cancelled |
| Membership joined | `startMembership(env, membershipId)` | the join route, after the row is inserted |
| Membership cancelled | `cancelMembershipAtPeriodEnd(env, membershipId)` | the cancel route |
| Changed their mind | `resumeMembership(env, membershipId)` | the resume route |
| Ops dashboard | `unpaidFuel(env.DB)` | wherever unpaid balances are listed |

### Booking

Before inserting, if `stripeEnabled(env)` and the user has no
`stripe_payment_method_id` and the total is above zero, send them to
`/app/payment.html`. Then insert, charge, and act on the result:

- **ok or disabled**: respond as now.
- **`requires_action`**: keep the order, return `client_secret`, and have the
  page call `stripe.handleNextAction({ clientSecret })`. The webhook marks it
  paid. If the customer gives up, cancel the order as below. Nothing expires
  an abandoned one yet, and it holds its slot.
- **`outcome_unknown`**: keep the order. It reads `processing`.
- **failed**: mark the order `cancelled` so the slot frees up, call
  `refundBookingForCancellation(env, orderId, 0)`, which calls off the unpaid
  charge, and return 402 with `message`.

### Delivery

A declined fuel charge does not undo the delivery. Return the settlement as
now, plus the charge result, so ops sees "delivered, fuel not paid".

**`delivery.js` needs one more guard:** refuse to re-settle when
`fuel_payment_status` is `processing`, `paid`, `partially_refunded` or
`refunded`. Otherwise correcting the gallons after payment changes the total
and nothing charges or refunds the difference. Re-settling after a decline is
fine; the retry charges the corrected amount.

Fuel settled as `cash` or `mixed` is never charged to a card.

### Cancel

Work out `cancellationTerms` first, mark the order cancelled, then refund.
The amount is refunded exactly as given. There is one refund per order, so a
double tap cannot refund twice; anything further is done by hand in the
Stripe dashboard and the webhook records it. If the refund fails, call it
again. If the booking was never paid, the pending charge is called off.

### Membership

1. Insert the row with `status = 'paused'` and `price_cents` from the zone
   (or the plan, for VIP).
2. Call `startMembership`. It becomes `active` only when the first month is
   paid, and takes its cycle dates from Stripe.
3. If the card is declined, mark the row `cancelled` and insert a **new** row
   for the next try. The row id is the idempotency key, so retrying the same
   row replays the same decline for a day.
4. On `outcome_unknown`, do not start another. Call again with the same id.

`invoice.paid` is what moves a member into the next cycle. A failed renewal
makes the row `past_due`, and `activeMembership()` only counts `active`, so
that member pays the per-visit rate until the card works.

## What an order records

`booking_payment_status` and `fuel_payment_status`, each with an `_error`:
`not_charged`, `processing`, `paid`, `requires_action`, `failed`,
`partially_refunded`, `refunded`, `not_required`, `cancelled`.

Orders placed before the keys exist stay `not_charged`. Switching payments on
charges nobody retroactively.

`payments` holds one row per attempt, written before the request goes out. A
row left `unknown` for over 23 hours returns `needs_reconciling` and will not
be retried automatically: look the order id up in the Stripe dashboard first.

## Idempotency

Charges, refunds and subscriptions use keys derived from our own ids, so a
repeat is the same request. A retry after a decline confirms the **same**
PaymentIntent, which can only succeed once. Changes that set a state (default
card, cancel, resume) use a fresh key each time, because Stripe replays the
stored response for a repeated key and cancel, resume, cancel would silently
do nothing.

## Setting it up

Secrets, with `wrangler pages secret put <NAME>`:

| Name | Starts with |
|---|---|
| `STRIPE_SECRET_KEY` | `sk_test_` / `sk_live_` |
| `STRIPE_PUBLISHABLE_KEY` | `pk_test_` / `pk_live_`. Same mode as the secret key, or the card screen stays off. |
| `STRIPE_WEBHOOK_SECRET` | `whsec_` |

The `_xxx` placeholders in `.dev.vars.example` count as not set.

Webhook endpoint: `https://<host>/api/stripe/webhook`, with an Access bypass
for exactly that path. Choose the **snapshot** payload (the dashboard
recommends thin; this handler reads snapshots) and API version
`2026-12-16.endive`, matching `STRIPE_API_VERSION`. Subscribe to:

```
payment_intent.succeeded        payment_intent.payment_failed
payment_intent.requires_action  charge.refunded
refund.failed                   setup_intent.succeeded
invoice.paid                    invoice.payment_failed
customer.subscription.updated   customer.subscription.deleted
```

In the dashboard's billing settings, have a subscription **cancel** once
retries run out, so a lapsed member does not stay `past_due` for good.

## Test-mode checklist

None of this has been run against Stripe. Use the cards on
https://docs.stripe.com/testing.

- [ ] Card screen: add, replace, remove. Only card fields appear, with no Link,
      Apple Pay or Google Pay.
- [ ] Close the tab right after saving a card; the webhook still saves it.
- [ ] Book: one payment, order `paid`. Double-click Confirm: still one.
- [ ] Book with a card that needs authentication: approve it, then `paid`.
- [ ] Book with a card that declines: 402, slot free again.
- [ ] Settle a delivery: a second, separate payment for the fuel.
- [ ] Settle with a card that attaches but declines: `failed`, listed in
      `unpaidFuel`. Replace the card, retry: same PaymentIntent, now paid.
- [ ] Settle as cash: no payment in Stripe.
- [ ] Cancel early and late: the refund matches `cancellationTerms` both times.
- [ ] Refund by hand in the dashboard: the order shows it.
- [ ] Join, cancel, resume, cancel: check Stripe agrees at each step.
- [ ] Renewal, failed renewal and a 31st signup, using a Stripe test clock.
- [ ] Resend an event from the dashboard: `duplicate: true`, nothing changes.

## Known gaps

- A fuel charge needing the bank's approval has no customer screen to approve
  it on. It shows as unpaid; replacing the card and retrying is the way out.
- Stripe anchors cycles in UTC. Someone who joins in the evening Pacific time
  near a month's end can renew a day earlier than their anniversary.
- Not built: Apple Pay and Google Pay, several saved cards, emailed invoices, tax.
