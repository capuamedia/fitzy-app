# Payments

The Stripe integration is **inert**. Until both Stripe keys are set every
function returns `{ ok: false, disabled: true }`, calls nothing and writes
nothing. It is not wired into booking, delivery, cancel or membership. This
file says where each call goes and what to do with every answer.

| File | What it is |
|---|---|
| `functions/_shared/stripe.js` | Talks to Stripe. No database. |
| `functions/_shared/payments.js` | Charges an order, records the outcome. **Call this one.** |
| `functions/_shared/stripe-events.js` | What each webhook event changes |
| `functions/api/stripe/webhook.js` | `POST /api/stripe/webhook`, the only route without a session |
| `functions/api/payments/*` | `config`, `setup-intent`, `method` for the card screen |
| `public/app/payment.html` | The card screen |
| `migrations/0004_payments.sql`, `0007_payments_integrity.sql`, `0008_membership_changes.sql` | Columns, the `payments` ledger and the rules it keeps |
| `tests/payments.test.mjs`, `payments-fuzz`, `membership-fuzz` | `node --test tests/*.test.mjs` |

**Apply 0007 and 0008 before deploying this code.** The order screen reads a
view from 0007, and the ops list reads columns from 0008.

## Six rules for calling these

1. **Only call functions in `payments.js`.** Never build a charge or a refund
   from `stripe.js`, and never write to `payments` or to a `_payment_status`
   column.
2. **Never loop.** One call per click or per request. If the answer is
   `outcome_unknown`, stop: the job finds out (see below).
3. **Never undo anything on `outcome_unknown`.** It is not a failure. Do not
   cancel the order, do not tell the customer it failed, do not try another way.
4. **A thrown error is `outcome_unknown`.** These functions return refusals; they
   throw only when the database does, and that can be after the card was charged.
   Never cancel a booking, a join or anything else in a `catch`. Answer "we are
   still confirming this" and leave it to the job.
5. **Commit your own change first, then call.** Every function reads the order
   from the database.
6. **These functions trust the id you pass.** The route must already have
   checked that it belongs to the signed-in user, or that the caller is the owner.

Calling something twice is harmless. It never charges twice, and says
`already: true` when there was nothing to do.

## Every answer, and what to do

Check `disabled`, then `ok`, then `outcome_unknown`, then `error`. `message` is
always safe to show a customer.

### It is fine (`ok: true`)

| `status` | From | Meaning | Caller | Customer or ops sees |
|---|---|---|---|---|
| `succeeded` | any charge or refund | The money moved, now or (`already: true`) before | Continue | Paid, or refunded |
| `settled` | `settleFuelDifference` | What is held is already right | Continue | Paid |
| `active` | `startMembership` | The first month is paid | Continue | Member |
| `not_required` | booking, fuel | Zero total, fuel paid in cash, or a booking let go on key day | Continue | Nothing about a card |
| `below_minimum` | booking, fuel, late fee | Under 50 cents, which Stripe will not charge. Let go. | Continue | Nothing |
| `settled_outside` | booking, fuel, cancel | Dealt with before payments were on | Continue | Nothing |
| `nothing_charged` | cancel, abandon | The booking was never paid. The pending charge is dead. | Continue | "Nothing was charged" |
| `settled` | `settleIfCancelled` | Every part of a cancelled order is as it should be. `booking` and `fuel` have the details. | Continue | The cancelled order |
| `ending` | `cancelMembershipAtPeriodEnd` | **Stripe has confirmed** it will not renew | Say it is cancelled, and until when | "Your membership ends on..." |
| `renewing` | `resumeMembership` | Stripe has confirmed it will renew | Continue | Renews on... |
| `ended` | `cancelMembershipAtPeriodEnd` | It was over already, or had never started. The row is `cancelled`. | Continue | No membership |
| `nothing_due` | cancel, late fee | Paid, and the terms return nothing; or no fee is owed | Continue | The cancellation terms |

### Nothing has gone wrong yet

| `error` | From | Meaning | Caller | Customer or ops sees |
|---|---|---|---|---|
| `payments_disabled` (`disabled: true`) | all | No keys. Nothing was done. | Carry on as the app does today | Never "paid" |
| `authentication_required` with `requires_action: true` and a `client_secret` | booking | The bank wants the customer to approve it | Keep the order. The page calls `stripe.handleNextAction({ clientSecret })`. Asking again returns the same approval. | The bank's own screen |
| `in_flight` (`outcome_unknown: true`) | all | Another request is doing this right now | Stop. Do not call again in this request. | "That payment is already going through." |
| `outcome_unknown` | booking | We asked Stripe and did not hear. The money may have moved. | Keep the order and stop. **`reconcilePending` finds out**, not the caller. | "You're booked. We're still confirming your payment." |
| `outcome_unknown` | fuel, late fee | The same | Keep the delivery settled and stop. Pressing retry later is safe. | Ops: payment being confirmed, then `no_answer` once it is an hour old |
| `outcome_unknown` | refunds, `abandonBooking`, `settleIfCancelled` | A refund or a calling-off may or may not have gone through | The cancellation stands. Stop; the job finishes it. | "Refund due" |
| `outcome_unknown` | `startMembership` | They may be a member, and paying | Leave the row `paused` and stop. Do not insert another. | "We're still confirming your membership." |
| `not_done_yet` (`outcome_unknown: true`) | cancel or resume a membership | Stripe has **not** confirmed it. A cancel is remembered and the job keeps sending it; a resume is not. | Change nothing yourself, and do not write our own flag. Answer with an error, not a success. | `message`: "That isn't done yet. Please try again in a few minutes." **Never "cancelled".** |
| `needs_reconciling` (`outcome_unknown: true`) | `startMembership` | An earlier membership of theirs may still be running at Stripe | **Do not call again and do not insert another row.** Mark the new row `cancelled`. The job settles the earlier one. | "We are still closing an earlier membership. Please try again later." |

### It was refused, and nothing was charged

| `error` | From | Caller | Customer or ops sees |
|---|---|---|---|
| `card_declined`, or any other card code | charges, join | **Booking**: cancel the order and call `abandonBooking` (below). **Fuel, late fee**: leave it. **Join**: mark the row `cancelled`. | `message`. Ops: `fuel_unpaid`, `late_fee_unpaid`. |
| `authentication_required` **without** `client_secret` | fuel, late fee | The same as a decline. There is no screen to approve these on. | "Replace your card", then ops retries |
| `no_card` | charges, join | Send them to `/app/payment.html`. For fuel, leave it unpaid. | `message` |
| `card_needs_approval` | join | Mark the row `cancelled` | `message`: use another card |
| `order_cancelled` | booking, fuel | The order was cancelled first, or while it was being charged. It has been settled before this returns: anything taken has gone back or is recorded as due and listed. `settled` says which. Nothing to do. | The cancelled order |
| `order_changed` | booking, fuel, late fee, refunds | It kept changing under us. Reload the order. **A person** may try again; code must not. | "This order just changed. Please try again." |
| `not_settled` | fuel | Record the gallons first | Ops only |
| `order_not_cancelled` | cancel, abandon, late fee | A bug in the caller. Mark it cancelled first. | Never |
| `already_paid` | `abandonBooking` | It was paid, so its cancellation terms apply. Go through the normal cancel. | "...its cancellation terms apply." |
| `not_started` | join | We could not reach Stripe, and nothing was sent. Mark the row `cancelled`. | `message`: try again |
| `not_abandonable` | `abandonBooking` | No charge was tried and refused, or the order was cancelled on its terms. Nothing was changed. Go through the normal cancel. | "...cancellation terms, so they apply." |
| `already_member`, `membership_cancelled`, `membership_changed`, `not_waiting` | join | Mark the new row `cancelled`, unless it already is. `not_waiting` means the row is not `paused`: it was never sold, so it must not be billed. | `message` |
| `no_subscription` | cancel or resume a membership | It was given away, not sold, and nothing is on its way that could bill for it. **Only then** write our own `cancel_at_period_end`, as the app does today. Every other result, including `not_done_yet`, means leave that column alone. | The app's own words |
| `membership_cancelled` | cancel or resume a membership | It has ended. Nothing to do. | `message` |
| `membership_changed` | cancel or resume a membership | Somebody asked for the opposite at the same moment, or changed it in the dashboard. Reload and show what the row says. | `message` |
| any other code | cancel or resume a membership | Stripe refused. A cancel is still remembered, sent again by the job, and listed. | `message`, and not "cancelled" |
| `still_ending` | resume | Leave it. It has an end date set in the Stripe dashboard. | "Call us and we will do it for you." |
| `no_such_order`, `no_such_membership` | all | 404 | 404 |

### It was charged, but not what is owed now

| `error` | From | Caller | Customer or ops sees |
|---|---|---|---|
| `amount_changed` | `chargeFuelForOrder` | Call `settleFuelDifference(env, orderId)` **once**. It refunds the excess or charges the shortfall. | Ops: the result of that call |
| `amount_changed` | `chargeBookingForOrder` | **Do not call `settleFuelDifference`**; it does not touch the booking. Nothing in the app changes a booking total after it is paid, so stop. A person decides, in the Stripe dashboard. | Ops: `booking_amount` |
| `already_refunded` | `chargeBookingForOrder` | Never charge it again. If the customer wants the visit back, make a **new booking**. | "This charge has already been refunded." |
| `refund_refused` | refunds | Stripe said no, for example because the charge is disputed. The job will not repeat it. A person looks in the dashboard, then presses the button again or refunds another way. | Customer: "Refund delayed". Ops: `refund_blocked`, `refund_failed`. |
| `exceeds_refundable` | refunds | All that was paid has gone back and the order says more is due. `left_cents` is the difference. A person corrects the order. | Ops: `refund_blocked` |

`charged_cents` and `total_cents` come with `amount_changed`; `amount_cents` is
what this call moved.

## Who retries what

**`reconcilePending(env)`** is for a scheduled job, every 15 minutes. It asks
Stripe what became of every request that had no answer, sends refunds that are
due, calls off charges on cancelled orders, passes on membership cancellations
Stripe has not confirmed, and ends subscriptions that should not exist. It is
safe to run twice at once. **It never charges anybody, and never turns a
renewal back on.** A charge that turns out not to have happened becomes
`failed` and waits for a person; a join that did is closed. It returns `{ checked, settled, waiting, errors }`.

Nothing calls it yet. Pages has no scheduled functions, so it needs a small
Worker with a cron trigger and the same D1 binding and secrets, or an
owner-only button until there is one. **Do not switch keys on without it.**
Webhooks settle most lost answers on their own, but not all.

**`paymentsNeedingAttention(env.DB, { olderThanSeconds = 3600 })`** is the ops
list. Anything about money that is stuck is in it; if something is stuck and
is not, that is a bug. Add `orderId` for one order's page: it reads that order
and no others.

| `reason` | What it is | What to do |
|---|---|---|
| `no_answer` | A request with no answer for over an hour | Is the job running, and is the key good? Nothing is retried by hand. |
| `booking_unpaid` | On the calendar, and the booking was not paid | Contact the customer, or cancel and `abandonBooking` |
| `booking_amount` | Paid, but not the current booking total. Positive: we hold too much. | Refund or collect by hand |
| `fuel_unpaid` | Delivered, and the card has not paid all of it | Card replaced? Press retry. |
| `fuel_overpaid` | More held than the fuel came to | `settleFuelDifference`. The job does this too, unless Stripe refused. |
| `fuel_reopened` | Paid, then the delivery was reopened | Settle it again, or close it |
| `refund_due` | Cancelled, and not all of the refund has been sent | The job sends it |
| `refund_failed` | Refused, or it bounced. The customer does **not** have the money. | Dashboard, then retry |
| `refund_blocked` | What could not be returned, with the charge | As above. Closes itself when the refund goes through. |
| `late_fee_undecided` | A late cancel of a booking that was **never paid**. The amount is the whole fee. | **Nothing.** Not a debt until the client decides (see Open decisions). |
| `late_fee_unpaid` | A late fee the booking did not cover | `chargeCancellationFee`. To waive it, set `cancellation_owed_cents = 0`. |
| `cancelled_not_called_off` | Cancelled, and its charge could still be paid | The job calls it off |
| `join_failed` | A `paused` membership whose payment did not go through | Mark it `cancelled` |
| `subscription_ending` | A cancelled membership in its last hours. Stripe has agreed to end it and has not said it has. | Nothing. It clears within a day or so. |
| `subscription_not_ended` | The membership ended here and **is still billing, or may be** | The job ends it. If it stays, end it in the dashboard. |
| `cancel_unconfirmed` | A member asked to cancel and Stripe has not confirmed it. **They will be billed again** if it stays. | The job keeps sending it. If it stays, do it in the dashboard. |
| `resume_unconfirmed` | A member asked to resume and we do not know if it worked | The job finds out. If it did not, they were told to press it again. |
| `membership_cancelled_after_payment` | A month was paid for on a membership that had ended | Decide whether to refund it |
| `unexpected_payment` | A payment with our order id on it that we did not send | Dashboard |
| `amount_mismatch` | The event gave a different amount from the one we asked for | Dashboard |
| `unexpected_subscription` | An invoice was paid and no membership matches. Someone may be **paying twice**. | Dashboard, now |

Rows from `payment_reviews` stay until somebody closes them:
`UPDATE payment_reviews SET resolved_at = datetime('now') WHERE reason = ? AND stripe_id = ?`.
`unpaidFuel(env.DB)` is the fuel part with names and phone numbers.

### Showing one order's fuel: `fuelState`

**Do not trust `fuel_payment_status = 'paid'` on its own.** It is written when a
payment function runs, so after ops corrects the gallons it says `paid` until
the difference is settled. `fuelState(env.DB, orderId)` works it out from the
money. Null if there is no such order.

```
{ state, total_cents, held_cents, owed_cents, over_cents }
```

| `state` | Meaning |
|---|---|
| `paid` | The card has paid what the fuel came to |
| `owed` | It has not, and `owed_cents` is the difference. Not tried yet. |
| `failed` | The same, and the last try was refused |
| `over` | `over_cents` is due back to the customer |
| `processing` | A charge or refund has no answer. The figures may be about to change. |
| `nothing_due` | Paid in cash, or not delivered. Nothing is held. |
| `not_settled` | No gallons recorded yet |
| `reopened` | Paid, then reopened. `held_cents` is waiting for a new total. |
| `settled_outside` | Dealt with before payments were on |

## Wiring

| When | Call | Where |
|---|---|---|
| Booking placed | `chargeBookingForOrder(env, orderId)` | `api/booking/index.js`, after the insert batch |
| That payment failed | cancel the order as below, then `abandonBooking(env, orderId)` | same route |
| Order cancelled by the customer | `refundBookingForCancellation(env, orderId)` | `settleCancellation` in `_shared/orders.js` |
| ...and it left a balance | `chargeCancellationFee(env, orderId)` | same place, if the client wants it collected |
| Order cancelled by ops | `settleIfCancelled(env, orderId)` | `api/ops/orders/[id]/status.js`, after its update |
| Marked `no_access` | `settleFuelDifference(env, orderId)` | same place |
| Delivery settled | `chargeFuelForOrder(env, orderId)`, and on `amount_changed` one `settleFuelDifference` | `api/ops/orders/[id]/delivery.js`, after its batch |
| Ops retries a fuel charge | the same two calls | a new owner-only button and route |
| Membership joined | `startMembership(env, membershipId)` | `startMembershipBilling` in `_shared/membership.js`, after the row is inserted |
| Membership cancelled, resumed | `cancelMembershipAtPeriodEnd`, `resumeMembership` `(env, membershipId)` | `setCancelAtPeriodEnd` in `_shared/membership.js` |
| Every 15 minutes | `reconcilePending(env)` | a scheduled Worker |
| Ops dashboard | `paymentsNeedingAttention(env.DB)`, `unpaidFuel(env.DB)` | the first screen |

### Booking

Before inserting, if `paymentsReady(env)` and the total is above zero and the
user has no `stripe_payment_method_id`, send them to `/app/payment.html`.
Then insert, charge, and act on the result:

- **`ok` or `disabled`**: respond as now.
- **`requires_action`**: keep the order and return `client_secret`. The webhook
  marks it paid. Nothing expires an abandoned approval yet, and it holds its slot.
- **`outcome_unknown`**: keep the order. It reads `processing`.
- **a card code, `no_card`, or `authentication_required` without a
  `client_secret`**: the charge was refused. Free the slot as below, call
  `abandonBooking`, return 402 with `message`.
- **`order_cancelled`**: already settled. Show the cancelled order.
- **`order_changed`**: keep the order and answer 409. **Do not cancel it.**
- **`amount_changed`, `already_refunded`**: cannot happen to a new order. Keep it,
  answer 409, and leave it to a person. **Do not cancel it.**
- **it throws**: the same as `outcome_unknown`.

`abandonBooking` is **only for a booking whose charge was tried and never
succeeded**. It has no fee and no terms, so anywhere else it would be a way
around the late fee. It refuses a paid booking (`already_paid`), and one with
nothing to charge, never tried, or already cancelled on its terms
(`not_abandonable`). The update before it must refuse a paid one too:

```sql
UPDATE orders
   SET status = 'cancelled', cancelled_at = datetime('now'),
       cancellation_reason = 'Payment did not go through'
 WHERE id = ? AND user_id = ? AND status = 'scheduled'
   AND NOT EXISTS (SELECT 1 FROM payments p
                    WHERE p.order_id = orders.id AND p.kind = 'booking' AND p.status = 'succeeded')
```

No row changed: something else got there first, so do not call `abandonBooking`.
Read the order again and go by what it says:

- `booking_payment_status` is `paid`: it was paid after all. Respond as for `ok`.
- it is not `scheduled` any more, because ops confirmed or cancelled it: respond
  with the order as it is. If it is live and unpaid it is listed as
  `booking_unpaid`, and a person sorts it out.

### Cancel

The order must already be marked cancelled. What goes back is the order's
stored `cancellation_refund_cents`, less anything already returned, including
by hand. With none stored (an ops cancel) it is the whole booking.

`refund_status` is written for you, so `settleCancellation` must return what is
on the row **afterwards**, not the status it was given.

| Column | Meaning |
|---|---|
| `cancellation_refund_cents` | What the customer is **due**. Set once, when they cancel. |
| `booking_refunded_cents` | What has actually been **returned**, including by hand. |
| `cancellation_owed_cents` | What the **customer** still owes: a late fee bigger than the booking. Its own charge, kind `cancellation_fee`. |
| `fuel_refunded_cents` | Returned from every fuel charge on the order |

`refund_status`: `due`, `issued`, `failed` (listed for a person),
`not_applicable` (nothing was due, or nothing had been charged).

`settleIfCancelled(env, orderId)` does the booking and the fuel together, and is
what ops cancel calls. It returns null if the order is not cancelled, and
otherwise the usual result with two more fields:

```
{ ok, status, error, message, outcome_unknown, booking, fuel }
```

`booking` and `fuel` are what `refundBookingForCancellation` and
`settleFuelDifference` returned; `fuel` is null if no fuel was ever charged. The
rest is taken from the part that did not go well, one with no answer first. With
payments off it is `{ ok: false, disabled: true, booking: null, fuel: null }`.

A cancel can land while the card is being charged. Whichever finishes last
sorts it out: the charge sees the cancelled order, or the webhook does, or the
job does.

### Delivery, and correcting it

A declined fuel charge does not undo the delivery. Return the settlement as
now, plus the charge result, so ops sees "delivered, fuel not paid". Fuel
settled as `cash` or `mixed` is never charged to a card.

### Guards the two ops routes need

Each can change the total under a request that is still running. The charge
itself checks the order again before it is sent, so a missing guard cannot
charge twice; it shows ops the wrong thing and leaves refunds to sort out.
Check first for a good message, **and** put the fragment in the `WHERE` of the
`UPDATE`. In `delivery.js` that is every statement in the batch.

`delivery.js`, settling or correcting, and `status.js`, reopening a delivery:

```sql
AND fuel_payment_status NOT IN ('processing', 'settled_outside')
AND NOT EXISTS (SELECT 1 FROM payments p
                 WHERE p.order_id = orders.id
                   AND p.kind IN ('fuel', 'fuel_adjustment', 'fuel_refund')
                   AND p.status IN ('pending', 'unknown'))
```

`status.js`, un-cancelling:

```sql
AND booking_payment_status IN ('not_charged', 'not_required', 'settled_outside')
AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = orders.id)
```

Its booking has been refunded or called off, and bringing the order back would
deliver it unpaid. The message is "make a new booking".

No row changed means 409, as those routes do now. With payments off, none of
these fragments refuses anything it does not refuse today, except deliveries
marked `settled_outside`.

After a delivery is corrected, call as in the table. After one that was paid is
reopened, call nothing: what is owed is not known until it is settled again,
or closed, and those calls deal with it.

### Membership

1. Insert the row with `status = 'paused'` and `price_cents` from the offer.
   `activateMembership` inserts `'active'` today, which would give visits away
   before the first month is paid, and `startMembership` refuses it.
2. Call `startMembership`. The row becomes `active` only when the first month
   is paid, and takes its cycle dates from Stripe.
3. On any refusal, mark the row `cancelled` and show `message`. A new join is a
   new row.
4. On `outcome_unknown`, or if it throws, leave the row `paused` and stop. The
   job, or the invoice event, makes it `active`. Until then no other membership
   can be started for that customer.
5. **Cancel** and **resume** call their function first and write nothing of their
   own, unless it says `no_subscription`. Only `ok` may be shown as done.

A lost join is found again by the membership id on the subscription, so a stuck
one does not stay stuck. If Stripe has none, the row is closed once the request
is 23 hours old, or after two minutes if the member asked to cancel.

`cancel_at_period_end` is **what Stripe last said, never a request and never
proof**. It means this is the last cycle. What the member asked for is in
`cancel_wanted` until Stripe confirms it. A membership is only finished when
`stripe_ended_at` is set: a row that is `cancelled` without it is listed, looked
up and ended by the job, and the member cannot start another until it is.

An end date set in the Stripe dashboard is kept in `ends_on`, the last day
covered. If it is months away the membership goes on renewing until then,
`cancel_at_period_end` stays 0, and a screen that says "renews on" should say
"ends on" instead once `ends_on` is not null.

One request about a membership goes to Stripe at a time. One with no answer
holds the others off for two minutes, because it may still arrive, and they get
`not_done_yet`. A webhook in that time answers 500 and Stripe sends it again.

A card whose bank insists on approving the first payment cannot be used to
join. The alternative, `payment_behavior=default_incomplete`, leaves a
subscription that can still be paid for most of a day after the customer gave up.

`invoice.paid` is what moves a member into the next cycle. A failed renewal
makes the row `past_due`, and `activeMembership()` only counts `active`, so
that member pays the per-visit rate until the card works.

A month paid for on a membership that ended meanwhile is **not** refunded by
code; it is listed.

## What is recorded

`payments` is the ledger: one row per attempt, written before the request goes
out. `payment_holdings` is what we hold, charge by charge, and every sum starts
there. `booking_payment_status`, `fuel_payment_status`, their `_error`, the
`_refunded_cents` columns and `refund_status` are worked out from it after every
change. A PaymentIntent id on the order means one was **tried**, never that it
was paid.

`not_charged`, `processing` (a charge or refund has no answer), `paid`,
`requires_action`, `failed`, `partially_refunded`, `refunded`, `not_required`,
`cancelled`, `settled_outside`.

A refund made in the Stripe dashboard becomes a ledger row with `by_hand = 1`.
It counts as returned, and the app does not ask for that money again.

## How it avoids charging twice

- A PaymentIntent is made first and charged second, and its id is written down
  in between. One intent can only succeed once, so a lost answer is settled by
  asking about that intent, however long ago it was.
- A retry charges the **same** intent. If that one is dead or for the wrong
  amount, Stripe has to confirm it is cancelled before another is made.
- While a charge or refund has no answer, the database refuses a second one
  against the same money. It also refuses two rows that both claim one payment.
- A new charge or refund is written only if nothing has happened to that money
  since it was worked out, and if the order still says the same thing.
- A refused key, a rate limit, a timeout or a 500 is never read as "it did not
  happen".
- Refunds and joins use keys derived from our own ids, and are looked up before
  they are repeated. After 23 hours the key is not trusted, only the lookup.
- Requests that set a state (default card, cancel, resume, call off) use a
  fresh key each time, because Stripe replays the stored response for a
  repeated key.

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

In this order, on the production database, just before setting the live key.

**1. Deliveries** made since migration 0004 were paid for some other way and
would show as owed:

```sql
UPDATE orders
   SET booking_payment_status = 'settled_outside', fuel_payment_status = 'settled_outside'
 WHERE status = 'delivered' AND fuel_payment_status = 'not_charged';
```

**2. Bookings on the calendar** were never charged for the visit, and will be
listed as `booking_unpaid`. Decide for each: call `chargeBookingForOrder`, if
the customer was told, or let it go. (`not_required` and not `settled_outside`:
nobody paid, so a cancel must not promise a refund.)

```sql
UPDATE orders SET booking_payment_status = 'not_required'
 WHERE status NOT IN ('delivered', 'cancelled') AND booking_payment_status = 'not_charged';
```

Their fuel will be charged either way, and a customer with no card on file has
to add one.

**3. Memberships that are `active` with no subscription** were never sold:

```sql
SELECT m.id, u.first_name, u.last_name, u.phone, m.cycle_end
  FROM memberships m JOIN users u ON u.id = m.user_id
 WHERE m.status IN ('active', 'past_due', 'paused') AND m.stripe_subscription_id IS NULL;
```

Leave them alone. They keep their visits until `cycle_end` and then
`closeEndedMemberships` closes them. Do **not** start billing for one: that
person has not agreed to be charged, and `startMembership` refuses an `active`
row. Tell them, and let them join again from the app when it ends. To stop one
sooner, mark it `cancelled`.

**4. Late fees** left owing before that day will be listed as `late_fee_unpaid`.
Set `cancellation_owed_cents = 0` on any that will not be collected.

## Open decisions

**A late cancel of a booking that was never paid.** The card needed the bank's
approval, which never came, or was declined and the booking stayed. The customer
then cancels late, having been shown a $25 fee. Today the pending charge is
called off, **no fee is taken**, and ops sees `late_fee_undecided`. Either:

- **collect it**: the cancel sets `cancellation_owed_cents` to the fee when the
  booking was never paid, and calls `chargeCancellationFee`. The card may well be
  refused again, and the customer has to be told that it will be tried; or
- **waive it**: the cancel screen says there is no fee when nothing was paid, and
  `cancellation_fee_cents` is stored as 0.

Until then nobody should chase one. It is not a debt.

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
- [ ] Cancel with the network blocked: told it is not done, and the job does it.
- [ ] Join with the response lost, press cancel, then run the job: Stripe says
      the subscription is ending.
- [ ] Set an end date two months off in the dashboard, then press cancel in the
      app: which of the two does Stripe keep?
- [ ] Give a subscription an end date in the dashboard, then resume in the app:
      does the date clear? If not, the app says to call.
- [ ] Decline, replace the card, retry, with the webhook endpoint fast: one
      `succeeded` row in `payments`.
- [ ] Correct a paid delivery up, then below the first charge: two refunds, and
      Stripe holds the right amount.
- [ ] Paid by card, changed to cash, changed back to card, then corrected down.
- [ ] Refund by hand in the dashboard: the order shows it. Then correct the
      gallons, and cancel a booking that had one: neither is returned twice.
- [ ] Roll the secret key while a charge is unanswered: it is not charged again.
- [ ] Turn the webhook endpoint off, repeat some of the above, run
      `reconcilePending`: everything settles.
- [ ] Join, cancel, resume, cancel: check Stripe agrees at each step.
- [ ] Renewal, failed renewal and a 31st signup, using a Stripe test clock.
- [ ] Resend an event from the dashboard: `duplicate: true`, nothing changes.

## Known gaps

- A fuel charge needing the bank's approval has no customer screen to approve
  it on. It shows as unpaid; replacing the card and retrying is the way out.
- A 500 from Stripe is stored under its key for a day, so a **refund** or a
  join that got one stays unanswered, and listed, for up to 23 hours. A charge
  does not: it can be tried again at once.
- With no webhooks arriving, a refund made or bounced in the dashboard is not
  noticed until the next time that order's money is touched.
- The tests' fake Stripe starts a PaymentIntent as `requires_payment_method`, and
  before that it used `requires_confirmation`. Real Stripe may do either. The code
  treats them alike, but it has not been seen against real Stripe.
- `closeEndedMemberships` closes a row when its last cycle is over even while a
  resume has no answer. If the resume had worked, the job ends that subscription
  and lists the month that was paid for.
- A lost join that never reached Stripe holds up another sign-up for that
  customer for up to 23 hours, unless its membership is cancelled first.
- Stripe anchors cycles in UTC. Someone who joins in the evening Pacific time
  near a month's end can renew a day earlier than their anniversary.
- Not built: Apple Pay and Google Pay, several saved cards, emailed invoices, tax.
