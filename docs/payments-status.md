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

## Where it stands after three review rounds

**Order money (booking charge, fuel charge, corrections, cash switch, refunds, late
fee): sound under test.** The third review found no double charge, over-refund or
unlisted stuck money on orders across 40,000 generated failure sequences, and confirmed
the nine second-round findings fixed (two of them only partly, see below). None of it
has run against real Stripe.

**Membership billing: not sound.** Open, reproduced:

1. **A cancelled member keeps being billed and nobody is told.** A join succeeds at
   Stripe but the response is lost; the member presses Cancel while the row is on hold;
   our flag is set but Stripe is never told; the membership later closes on our side
   while Stripe renews it. Nothing lists it. The member can also join again, leaving
   two live subscriptions.
2. The same blind spot via an end date set in the Stripe dashboard, and via a lost
   resume response.
3. Cancel and resume have no recovery path when their outcome is unknown, though the
   docs say the reconcile job covers them.

**Other open items**

4. A late cancel of a booking whose charge never went through (card needed bank
   approval, never given) skips the $25 fee the customer was shown. Needs a client
   decision: collect it, or waive it and say so.
5. `settleIfCancelled` does not follow the documented result shape, so wiring ops
   cancel from the docs would show an error on every cancel.
6. Smaller: a failed product lookup during a join leaves a row the job cannot resolve;
   `abandonBooking` on a zero-total covered visit wipes a late fee; ops screens must
   not trust `fuel_payment_status = 'paid'` alone after a correction.

## Deploy order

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

Schema: `0004` and `0007` are frozen once applied. Further payments schema changes are
`0008` onward.
