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

Three rounds of fixes, two independent reviews. The second review's nine
findings are fixed on `lane3`, each with a regression test (`R1` to `R9` in
`tests/payments.test.mjs`) and a randomized test that goes looking for more
(`tests/payments-fuzz.test.mjs`). **No independent review has seen those fixes**,
nothing has been run against real Stripe, and nothing calls `reconcilePending`,
which has to run on a schedule.

What each one was, and what stops it now:

1. **One payment counted twice, then refunded.** The PaymentIntent id is written
   down before it is charged, news of it goes to the latest attempt only, and a
   unique index allows one collected row per payment.
2. **An error on a retry read as proof of failure.** Only what Stripe says about
   the payment, refund or subscription itself closes an attempt.
3. **An old, refunded payment marking a new charge paid.** The order's intent
   pointer is no longer used to decide anything.
4. **Refunds that could never be made.** Taken from every charge with something
   left, each up to its own amount. What cannot be returned is listed.
5. **Refunds made by hand ignored.** Recorded as ledger rows and counted.
6. **Two at once.** A charge or refund is claimed only if nothing has happened to
   that money since it was worked out.
7. **Dead ends.** `paymentsNeedingAttention` and `reconcilePending`.
8. **Orphaned subscriptions.** Noted before anything is asked of Stripe, and
   ended by the job.
9. **Wording.** The receipt says how much was paid and how much was not.

## Before keys go in

- Migration `0007` applied, **before** the code that reads it is deployed.
- A third independent review clean.
- `reconcilePending` running on a schedule, and `paymentsNeedingAttention` on the
  ops dashboard.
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
