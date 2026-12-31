# Payments: merged, switched off, NOT ready for keys

Last updated 2026-12-30.

The Stripe code in `functions/_shared/stripe.js`, `payments.js`, `stripe-events.js`,
`functions/api/stripe/webhook.js` and `functions/api/payments/*` is in `main` but does
nothing until real Stripe keys are set. With keys absent or placeholder it makes no
request to Stripe, writes no payment row, and the webhook answers 503. That was checked
across 198 key combinations by an independent review.

It is **not wired** into booking, delivery settlement, cancellation or membership, and
**no Stripe key of any kind should be set on the production database yet**. Test keys
are fine on a non-production database.

## Why not

Two independent review rounds have been run. The first found eleven defects, all since
fixed. The second, against the fixed code, reproduced these. Each one needs a fix and a
regression test before any live key:

1. **One payment counted twice, then refunded in full.** A fuel charge is declined, the
   card is replaced, ops retries, and the success webhook arrives before our own
   response. Two ledger rows both claim the same intent, the ledger says double was
   collected, and the documented next step refunds the whole legitimate charge.
2. **An error on a retry is read as proof the original failed.** A charge lands but the
   response is lost; the retry gets a 401 (for example mid key rotation); the row is
   marked failed and the next attempt uses a new idempotency key. Result: a double
   charge, a double refund, or two live subscriptions, one of them invisible.
3. **A second charge marked paid by an old, refunded intent** after a card → cash →
   card correction.
4. **Money due back that can never be refunded** after more than one gallons
   correction, because all refunds go against one intent and the cap mixes per-order
   and per-intent totals.
5. **Refunds made by hand in the Stripe dashboard are ignored** in the arithmetic, so
   the app over-refunds fuel or under-refunds a cancellation.
6. **"One refund per order" is not enforced** under a specific interleaving of a late
   cancel and a success webhook.
7. **Dead ends ops cannot see**: a lost membership join, a lost booking charge on a
   live order, a lost late fee, and a refund Stripe refuses outright leave no row in
   any review list.
8. **An orphaned subscription** when a membership is cancelled mid-join and the
   follow-up read of Stripe fails.
9. **Wrong customer wording** in two partial-payment states.

`docs/payments.md` (the call-site contract) also needs correcting before anyone wires
from it: `needs_reconciling`, `amount_changed`, `outcome_unknown` and several other
results have no stated next step, and `abandonBooking` must be limited to unpaid
bookings or it becomes a way round the late-cancellation fee.

## Before keys go in

- Findings 1–6 fixed with regression tests; 7 and 8 given a recovery path and an ops
  view; the docs corrected; a third independent review clean.
- The calls wired, with the settlement guards in `delivery.js` and `status.js` inside
  the `UPDATE` conditions.
- The Stripe test-mode checklist in `docs/payments.md` completed against real Stripe
  test mode on a non-production database, including "decline, retry, webhook first"
  and repeated gallons corrections.
- The key-day SQL in `docs/payments.md` run, and a decision made about existing
  members and unpaid bookings.
- Attorney wording in place for charging the saved card after delivery and for
  automatic renewal.

Schema: `0004_payments.sql` is frozen once applied. Any further payments schema change
is a new migration (`0007` onward).
