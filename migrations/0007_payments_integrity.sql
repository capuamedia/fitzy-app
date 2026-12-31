-- Rules the payments ledger has to keep, put where code cannot forget them.
--
-- A review found one payment counted twice and then refunded in full. The
-- rows that made it possible could both be written. After this they cannot.

-- Which charge a refund came out of. A delivery corrected twice is paid by
-- more than one PaymentIntent, and each can only give back its own money.
ALTER TABLE payments ADD COLUMN refund_of TEXT;

-- 1 = somebody made this refund in the Stripe dashboard. It counts as money
-- returned. It is never taken back, so it does not count as money owed.
ALTER TABLE payments ADD COLUMN by_hand INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_payments_refund_of ON payments (refund_of) WHERE refund_of IS NOT NULL;

-- One payment, one row that says it was collected.
CREATE UNIQUE INDEX idx_payments_collected_once ON payments (stripe_id)
  WHERE status = 'succeeded'
    AND kind IN ('booking','fuel','fuel_adjustment','cancellation_fee');

-- One thing at a time. While a request about an order's booking money has no
-- answer, no second one can be started, whether it charges or refunds. The
-- same for its fuel, for its late fee, and for starting a membership.
CREATE UNIQUE INDEX idx_payments_one_open ON payments (
    COALESCE(order_id, membership_id),
    CASE kind WHEN 'refund' THEN 'booking'
              WHEN 'fuel_adjustment' THEN 'fuel'
              WHEN 'fuel_refund' THEN 'fuel'
              ELSE kind END)
  WHERE status IN ('pending','unknown') AND kind != 'membership';

-- What we hold, charge by charge. Every sum in the code starts here, so
-- there is one definition of what was collected and what was returned.
--   purse     which money: booking, fuel or cancellation_fee
--   refunded  everything returned from this charge
--   by_hand   the part of it returned in the Stripe dashboard
CREATE VIEW payment_holdings AS
SELECT c.order_id,
       CASE c.kind WHEN 'fuel_adjustment' THEN 'fuel' ELSE c.kind END AS purse,
       c.stripe_id,
       c.amount_cents AS captured,
       COALESCE((SELECT SUM(r.amount_cents) FROM payments r
                  WHERE r.refund_of = c.stripe_id AND r.status = 'succeeded'), 0) AS refunded,
       COALESCE((SELECT SUM(r.amount_cents) FROM payments r
                  WHERE r.refund_of = c.stripe_id AND r.status = 'succeeded' AND r.by_hand = 1), 0) AS by_hand
  FROM payments c
 WHERE c.status = 'succeeded'
   AND c.kind IN ('booking','fuel','fuel_adjustment','cancellation_fee');
