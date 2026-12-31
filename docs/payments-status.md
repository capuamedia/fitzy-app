# Payments: switched off, NOT ready for live keys

Last updated 2026-12-31.

The Stripe code (`functions/_shared/stripe.js`, `payments.js`, `stripe-events.js`,
`functions/api/stripe/webhook.js`, `functions/api/payments/*`) is in `main` but does
nothing until real Stripe keys are set. With keys absent, placeholder or mismatched it
makes no request to Stripe, writes no payment row, and the webhook answers 503. Three
independent reviews have each re-checked that.

**Wired, and off until keys are set:**

- Booking: a card is needed when there is something to pay, and the total is charged.
- Delivery: settling, correcting, switching to cash, reopening, closing as no access,
  and an owner-only retry.
- Customer cancel: the refund, any fuel already paid, and the late fee on a covered visit.
- The attention list on the ops queue, and payment states on the ops order screen.

**Not wired:**

- Membership: join, cancel and resume.
- The refund when ops cancels an order. It shows on the attention list instead.
- Resuming a bank approval after leaving the booking page. The order screen tells the
  customer to call or text.

**No Stripe key of any kind goes on the production database yet.**

## Where it stands after four review rounds

**Order money (booking charge, fuel charge, corrections, cash switch, refunds, late
fee): sound under test, and wired.** Two independent reviews found no double charge,
over-refund or unlisted stuck money, and the fourth re-checked that the wired flows did
not regress. None of it has run against real Stripe.

**Membership billing engine (`payments.js`): sound under test, NOT wired.** The fourth
review ran 128,000 generated membership histories against it with no hard failure, and
confirmed the cancelled-member, dashboard-end-date and cancel/resume-recovery defects
fixed.

**Membership wiring: blocked.** The reviewer wired a private copy literally from the
instructions and reproduced members billed after being told they had cancelled, paid
months lost, and free visits. Before `functions/_shared/membership.js`,
`functions/api/membership/*`, the membership screens and `booking.js` are changed:

1. Cancel and resume routes must ALWAYS call the payment function when payments are on
   (today `cancel.js` and `resume.js` skip it when our own flag already says so), and
   must answer "no membership" when the row is gone instead of a 500. The page must
   offer Cancel whenever a cancel is not confirmed.
2. `closeEndedMemberships` and `activeMembership` must change together to one rule:
   the last covered day is `ends_on` if set; otherwise `cycle_end` if the membership is
   cancelling or has no subscription; otherwise there is none. Closing on `cycle_end`
   alone destroys a paid month when a member cancels on renewal day before the
   renewal webhook arrives. The `cancel_wanted` test must be `IS NOT 0`, not `!= 0`.
3. Join: insert as `paused` and call `startMembership`, but keep `active` for local
   test mode; mark a refused join `cancelled` only with
   `AND status = 'paused' AND stripe_subscription_id IS NULL`; `billingMode` needs a
   live value or the page never offers a join.
4. **Client decision:** visits booked into a cycle that has not been paid for. Today a
   renewing member can book next cycle's visits at $0 and then cancel; the visits stay
   free. Options: charge them per visit, cancel them with the membership, or do not
   cover a visit until its cycle is paid.
5. **Client decision:** a member who cancels while the current period is unpaid
   (past due, or in the hour Stripe holds the renewal invoice) is still charged for
   that month. Options: end the subscription immediately, or tell the member one more
   charge is coming.

**Other open items**

- **Client decision:** a late cancel of a booking whose charge never went through
  skips the $25 fee. It is listed for ops as "not a debt until decided".
- "Pause collection" set in the Stripe dashboard gives free months unlisted. Fix
  before live keys.
- A dashboard change whose webhook never arrives is noticed only when that membership
  is next touched or two days after its cycle ends.
- `docs/payments.md` opens by saying nothing is wired; booking, delivery settlement
  and customer cancel are.

## Deploy order

`migrations/0008_membership_changes.sql` adds seven columns and changes no rows. Nothing
reads them while keys are absent, but apply it with the others: it becomes essential
before any key is set and before membership wiring ships (after which a missing 0008
would break every quote and booking).

`migrations/0007_payments_integrity.sql` must be applied before this code is deployed,
even with payments off. The customer order screen reads a view it creates; without it,
a late cancel that leaves a balance is saved but answers 500 and that order's screen
then fails. Applying 0007 early is harmless. It fails cleanly if the payments ledger
already has conflicting rows; production should have none
(`SELECT COUNT(*) FROM payments`).

## Before test keys (non-production database only)

- Booking, delivery settlement and customer cancel are wired and can be tried in Stripe
  test mode now. Membership and ops cancel stay unwired until items 1–3 and 5 are
  fixed and reviewed.
- A thrown error from a charge function means "outcome unknown", never "failed": a
  route must not cancel a booking in a `catch`.

## Before live keys

- Items 1–6 closed, with a clean independent review of membership.
- The Stripe test-mode checklist in `docs/payments.md` completed against real Stripe.
- `reconcilePending` running on a schedule. Pages has no scheduled functions, so this
  is likely a small separate Worker. Budget: up to ~860 D1 queries and ~160 Stripe
  requests per run at the default limit of 20 rows; the Workers Free plan allows 50
  subrequests per invocation, so use a paid plan or a lower limit.
- Done: `paymentsNeedingAttention` is shown in ops, hidden until key day (it lists unpaid
  orders before then).
- The key-day SQL in `docs/payments.md` run, and decisions made on bookings already on
  the calendar and existing members.
- On key day, pause settling during the switch and rerun the key-day SQL before anyone
  uses ops. A delivery settled between the SQL and the keys going live reads as unpaid,
  and Retry would charge the card for fuel that was already paid for.
- A delivery reopened before the switch and settled after it is billed in full as a new
  settlement. If the customer had already paid, settle it as cash.
- Attorney wording in place for charging the saved card after delivery and for
  automatic renewal.

Schema: `0004`, `0007` and `0008` are frozen once applied. Further payments schema
changes are `0009` onward.
