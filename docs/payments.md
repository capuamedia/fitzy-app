# Payments

The Stripe integration is complete and **inert**. Until both Stripe keys are set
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
| `disabled` | Payments are off. Nothing was charged. | Carry on as the app does today. Never show "paid". |
| `ok` | It happened. For a charge, the money moved. | Continue |
| `requires_action` | The bank wants the customer to approve it | See Booking, below |
| `outcome_unknown` | We asked and did not hear back | **Not a failure.** Undo nothing. Call the same function again, or let the webhook settle it. |
| otherwise | It failed. `error` is a code, `message` is safe to show. | Show `message` |

`id` and `status` are Stripe's. Charges also return `amount_cents` and, when
the bank wants approval, `client_secret`. `already: true` means an earlier
call did this and nothing happened now, so every function below is safe to
repeat.

Errors worth handling by name:

| `error` | Meaning |
|---|---|
| `amount_changed` | The fuel total is not what was charged, or was sent. Call `settleFuelDifference`. |
| `order_cancelled` | It was cancelled first, or while the card was being charged. Anything taken has been refunded or is recorded as due. |
| `needs_reconciling` | A request has had no answer for 23 hours. Not repeated; look it up in the Stripe dashboard. |
| `card_needs_approval` | Joining only. This card cannot be used here. |

These functions take an order or membership id and trust it. The route must
already have checked that it belongs to the signed-in user, or that the
caller is the owner.

## Wiring

| When | Call | Where |
|---|---|---|
| Booking placed | `chargeBookingForOrder(env, orderId)` | `api/booking/index.js`, after the insert batch |
| Booking payment failed or given up | `abandonBooking(env, orderId)` | same route, after marking the order cancelled |
| Order cancelled by the customer | `refundBookingForCancellation(env, orderId)` | `settleCancellation` in `_shared/orders.js` |
| ...and it left a balance | `chargeCancellationFee(env, orderId)` | same place, if the client wants it collected |
| Order cancelled by ops | `refundBookingForCancellation(env, orderId)` | `api/ops/orders/[id]/status.js`, after its update |
| Delivery settled | `chargeFuelForOrder(env, orderId)` | `api/ops/orders/[id]/delivery.js`, after its batch |
| ...and it returns `amount_changed` | `settleFuelDifference(env, orderId)` | same place |
| Paid delivery reopened, then `no_access` or `cancelled` | `settleFuelDifference(env, orderId)` | `status.js`, after its update |
| Ops retries a fuel charge | `chargeFuelForOrder`, then as above | a new owner-only button and route |
| Membership joined | `startMembership(env, membershipId)` | `startMembershipBilling` in `_shared/membership.js`, after the row is inserted |
| Membership cancelled, resumed | `cancelMembershipAtPeriodEnd`, `resumeMembership` `(env, membershipId)` | `setCancelAtPeriodEnd` in `_shared/membership.js` |
| Ops dashboard | `unpaidFuel(env.DB)`, `paymentsToReview(env.DB)` | wherever money owed is listed |

### Booking

Before inserting, if `paymentsReady(env)` and the total is above zero and the
user has no `stripe_payment_method_id`, send them to `/app/payment.html`.
Then insert, charge, and act on the result:

- **ok or disabled**: respond as now.
- **`requires_action`**: keep the order, return `client_secret`, and have the
  page call `stripe.handleNextAction({ clientSecret })`. The webhook marks it
  paid. Asking again returns the same approval. Nothing expires an abandoned
  one yet, and it holds its slot.
- **`outcome_unknown`**: keep the order. It reads `processing`.
- **failed, or the customer gives up**: mark the order `cancelled` so the slot
  frees up, call `abandonBooking`, and return 402 with `message`.

`abandonBooking` is not a cancellation. There is no fee and no policy: it
calls the charge off, and if the money moved after all it returns all of it.

### Cancel

The order must already be marked cancelled. The refund is the order's stored
`cancellation_refund_cents`; with none stored (an ops cancel) it is the whole
booking. There is one refund per order, so a double tap cannot refund twice.

`refund_status` is written for you, so `settleCancellation` should return what
is on the row afterwards, not the status it was given.

Four numbers, easily confused:

| Column | Meaning |
|---|---|
| `cancellation_refund_cents` | What the customer is **due**. Set once, when they cancel. |
| `booking_refunded_cents` | What has actually been **returned**, including by hand in the dashboard. |
| `cancellation_owed_cents` | What the **customer** still owes: a late fee bigger than the booking. Collected as its own charge, kind `cancellation_fee`. |
| `fuel_refunded_cents` | Returned from the original fuel charge |

`refund_status`: `due`, `issued`, `failed` (try again), `not_applicable`
(nothing was due, or nothing had been charged).

If a cancel lands while the card is being charged, whichever finishes last
sorts it out: the charge sees the cancelled order and refunds it, or the
webhook does.

### Delivery, and correcting it

A declined fuel charge does not undo the delivery. Return the settlement as
now, plus the charge result, so ops sees "delivered, fuel not paid". Fuel
settled as `cash` or `mixed` is never charged to a card.

`chargeFuelForOrder` never charges a stale amount. If the total differs from
what was charged, or from what an unanswered request asked for, it returns
`amount_changed` and does nothing. `settleFuelDifference` then finds out what
really happened, and refunds the excess or charges the shortfall separately.

**Both ops routes need a guard**, because each can change the total under a
charge that is still running:

- **`delivery.js`**: refuse with a 409 when `fuel_payment_status` is
  `processing`. When it is `paid`, `partially_refunded` or `refunded`, allow
  it, but only together with the `settleFuelDifference` call above. When it is
  `settled_outside`, refuse: it was paid for some other way.
- **`status.js`, reopening a delivery**: the same three rules. Reopening clears
  the fuel total, so a paid order must be settled again or closed, and either
  way `settleFuelDifference` has to run.
- **`status.js`, un-cancelling**: refuse unless `booking_payment_status` is
  `not_charged` or `not_required`. The booking has been refunded or called
  off, and bringing the order back would deliver it unpaid.

Put the condition in the `UPDATE`'s `WHERE` as well as checking it first.

### Membership

1. Insert the row with `status = 'paused'` and `price_cents` from the offer.
   `activateMembership` inserts `'active'` today, which would give visits away
   before the first month is paid.
2. Call `startMembership`. It becomes `active` only when the first month is
   paid, and takes its cycle dates from Stripe.
3. If it fails, mark the row `cancelled` and show `message`. A new join is a
   new row. (Retrying the same row also works, and is a new attempt.)
4. On `outcome_unknown`, leave the row and call again with the same id. No
   other membership can be started for that customer until it is answered.

A card whose bank insists on approving the first payment cannot be used to
join; the message says to use another. The alternative,
`payment_behavior=default_incomplete`, leaves a subscription that can still be
paid for most of a day after the customer gave up.

`invoice.paid` is what moves a member into the next cycle. A failed renewal
makes the row `past_due`, and `activeMembership()` only counts `active`, so
that member pays the per-visit rate until the card works.

If a membership ends here while Stripe is still starting it, the subscription
is ended at Stripe. The month already paid for is **not** refunded by code; it
is listed in `paymentsToReview`.

## What is recorded

`booking_payment_status` and `fuel_payment_status`, each with an `_error`:
`not_charged`, `processing`, `paid`, `requires_action`, `failed`,
`partially_refunded`, `refunded`, `not_required`, `cancelled`,
`settled_outside`. A PaymentIntent id on the order means one was **tried**,
never that it was paid.

`payments` is the ledger: one row per attempt, written before the request goes
out. The statuses above are worked out from it.

`payment_reviews` is for a person. The order is left alone and a row lands
here when Stripe reports something that does not match:

| `reason` | What happened |
|---|---|
| `unexpected_payment` | A payment with our order id on it that we did not send |
| `amount_mismatch` | The right payment for the wrong amount |
| `refund_failed` | A refund bounced. The customer does not have the money. |
| `refund_by_hand` | Someone refunded a fuel correction or a late fee in the dashboard |
| `membership_cancelled_after_payment` | A month was paid for on a membership that had ended |
| `subscription_not_ended` | The same, and Stripe would not end it. **It is still billing.** |

Set `resolved_at` when it is dealt with.

## Idempotency

Charges, refunds and joins use keys derived from our own ids, so a repeat is
the same request. A retry after a decline confirms the **same** PaymentIntent,
which can only succeed once; if that one is dead or for the wrong amount, it is
confirmed cancelled before another is made. Requests that set a state (default
card, cancel, resume, call off) use a fresh key each time, because Stripe
replays the stored response for a repeated key.

## Setting it up

Secrets, with `wrangler pages secret put <NAME>`:

| Name | Starts with |
|---|---|
| `STRIPE_SECRET_KEY` | `sk_test_` / `sk_live_` |
| `STRIPE_PUBLISHABLE_KEY` | `pk_test_` / `pk_live_`. Same mode as the secret key, or the card screen stays off. |
| `STRIPE_WEBHOOK_SECRET` | `whsec_` |

`paymentsReady(env)` is the one switch: both keys present, both real, both the
same mode. Anything that is not a prefix and a long random string counts as a
placeholder. The webhook answers 503 until it is true.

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

### The day the keys go in

Deliveries made between migration 0004 and that day are still `not_charged`,
and would show as owed. Settle them first, once, just before setting the live
key:

```sql
UPDATE orders
   SET booking_payment_status = 'settled_outside', fuel_payment_status = 'settled_outside'
 WHERE status = 'delivered' AND fuel_payment_status = 'not_charged';
```

Bookings already on the calendar were never charged for the visit. Their fuel
will be charged; their fees will not be, unless `chargeBookingForOrder` is
called for each. A customer among them with no card on file has to add one.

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
- [ ] Cancel early and late: the refund matches `cancellation_refund_cents` both times.
- [ ] Correct the gallons down, then up, on a paid delivery.
- [ ] Join with a card that needs authentication: told to use another card, and
      no subscription in Stripe.
- [ ] Give a subscription an end date in the dashboard, then resume in the app:
      does the date clear? If not, the app says to call.
- [ ] Refund by hand in the dashboard: the order shows it.
- [ ] Join, cancel, resume, cancel: check Stripe agrees at each step.
- [ ] Renewal, failed renewal and a 31st signup, using a Stripe test clock.
- [ ] Resend an event from the dashboard: `duplicate: true`, nothing changes.

## Known gaps

- A fuel charge needing the bank's approval has no customer screen to approve
  it on. It shows as unpaid; replacing the card and retrying is the way out.
- A 500 from Stripe is stored under its key for a day, so a charge that got one
  stays unanswered until its webhook arrives or a person looks it up.
- Stripe anchors cycles in UTC. Someone who joins in the evening Pacific time
  near a month's end can renew a day earlier than their anniversary.
- Not built: Apple Pay and Google Pay, several saved cards, emailed invoices, tax.
