-- What a cancellation settled at, recorded when it happened.
--
-- The refund depends on settings (the fee, whether tips come back) that can
-- change later. Recomputing it from today's settings would rewrite what a
-- customer was told when they cancelled, so the amounts are kept.
--
-- NULL means nobody recorded it: the order was cancelled before this
-- migration, or from the ops dashboard, or was never cancelled.
--
-- refund_status: 'due' | 'not_applicable', written by the cancel endpoint.
-- The payments wiring adds 'issued' and 'failed'. No CHECK, because SQLite
-- cannot alter one later without rebuilding the table.

ALTER TABLE orders ADD COLUMN cancellation_refund_cents INTEGER;
ALTER TABLE orders ADD COLUMN cancellation_owed_cents INTEGER;
ALTER TABLE orders ADD COLUMN refund_status TEXT;
