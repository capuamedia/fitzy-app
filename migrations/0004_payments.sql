-- Payments: the card on file, what happened to each charge, and a record of
-- every webhook already acted on.
--
-- Additive only. SQLite cannot alter a CHECK in place, so nothing here
-- touches an existing column's constraint. Every new status column defaults
-- to the honest answer for a row written before Stripe existed:
-- 'not_charged'. No existing order is made to look paid.

-- --------------------------------------------------------- card on file --
-- Identifiers and what a customer needs to recognise their own card. The
-- card number never reaches this app; it goes from the browser to Stripe.

ALTER TABLE users ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE users ADD COLUMN stripe_payment_method_id TEXT;
ALTER TABLE users ADD COLUMN card_brand TEXT;
ALTER TABLE users ADD COLUMN card_last4 TEXT;
-- When this card was set up (or the last one removed), in Unix seconds from
-- Stripe. An event about an older card that arrives late loses to this.
ALTER TABLE users ADD COLUMN card_set_at INTEGER;

CREATE UNIQUE INDEX idx_users_stripe_customer
  ON users (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;

-- --------------------------------------------- two charges, two statuses --
-- The booking charge and the fuel charge succeed and fail independently, so
-- they are tracked independently. One combined status could not say "the
-- delivery was paid for and the fuel was declined", which is exactly the
-- case ops has to be able to see.
--
--   not_charged         nothing has been attempted
--   processing          sent to Stripe, answer not known yet
--   paid
--   requires_action     the bank wants the customer to approve it
--   failed              declined, or no card on file; see the _error column
--   partially_refunded
--   refunded
--   not_required        nothing owed on the card (zero total, or cash)
--   cancelled           an unpaid charge that was called off
--   settled_outside     delivered before the app could take payment

ALTER TABLE orders ADD COLUMN booking_payment_status TEXT NOT NULL DEFAULT 'not_charged'
  CHECK (booking_payment_status IN ('not_charged','processing','paid','requires_action',
    'failed','partially_refunded','refunded','not_required','cancelled','settled_outside'));
ALTER TABLE orders ADD COLUMN booking_payment_error TEXT;
ALTER TABLE orders ADD COLUMN booking_refunded_cents INTEGER NOT NULL DEFAULT 0;

ALTER TABLE orders ADD COLUMN fuel_payment_status TEXT NOT NULL DEFAULT 'not_charged'
  CHECK (fuel_payment_status IN ('not_charged','processing','paid','requires_action',
    'failed','partially_refunded','refunded','not_required','cancelled','settled_outside'));
ALTER TABLE orders ADD COLUMN fuel_payment_error TEXT;
ALTER TABLE orders ADD COLUMN fuel_refunded_cents INTEGER NOT NULL DEFAULT 0;

-- Everything already delivered was paid for some other way, or was a test.
-- Left as 'not_charged' it would read as money owed, and a retry would
-- charge someone for a delivery from months ago. docs/payments.md has the
-- same statement to run again on the day the keys go in, for deliveries
-- made between this migration and then.
UPDATE orders
   SET booking_payment_status = 'settled_outside', fuel_payment_status = 'settled_outside'
 WHERE status = 'delivered';

CREATE INDEX idx_orders_fuel_payment ON orders (fuel_payment_status, delivery_date);
CREATE INDEX idx_orders_booking_pi ON orders (stripe_booking_pi)
  WHERE stripe_booking_pi IS NOT NULL;
CREATE INDEX idx_orders_fuel_pi ON orders (stripe_fuel_pi)
  WHERE stripe_fuel_pi IS NOT NULL;

-- --------------------------------------------------------------- ledger --
-- One row per attempt to move money, written BEFORE the request goes out.
-- If the connection drops mid-charge, the row still says what was attempted
-- and under which idempotency key, so a retry repeats that request instead
-- of starting a second charge.

CREATE TABLE payments (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  order_id          TEXT REFERENCES orders(id),
  membership_id     TEXT REFERENCES memberships(id),
  -- booking, fuel      the two charges on an order
  -- fuel_adjustment    more fuel than was first charged for
  -- cancellation_fee   the part of a late fee the booking did not cover
  -- refund, fuel_refund   money back, from the booking and from the fuel
  -- membership         one paid or failed monthly invoice
  -- subscription       one try at starting a membership. Not money: the
  --                    month it pays for is its own 'membership' row.
  -- All listed now because SQLite cannot add to a CHECK later.
  kind              TEXT NOT NULL CHECK (kind IN ('booking','fuel','fuel_adjustment',
                      'cancellation_fee','refund','fuel_refund','membership','subscription')),
  attempt           INTEGER NOT NULL DEFAULT 1,
  -- Always positive. `kind` says which way it moved.
  amount_cents      INTEGER NOT NULL,
  -- 'unknown' is a real outcome: we asked and never heard back.
  status            TEXT NOT NULL CHECK (status IN ('pending','unknown','requires_action',
                                                    'succeeded','failed')),
  payment_method_id TEXT,
  stripe_id         TEXT,            -- pi_, re_, in_ or sub_
  idempotency_key   TEXT NOT NULL UNIQUE,
  error_code        TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  -- Two simultaneous charges for one order both try to be the next attempt;
  -- this is what makes one of them lose.
  UNIQUE (order_id, kind, attempt)
);
CREATE INDEX idx_payments_user ON payments (user_id, created_at DESC);
CREATE UNIQUE INDEX idx_payments_subscription ON payments (membership_id, attempt)
  WHERE kind = 'subscription';
CREATE INDEX idx_payments_stripe ON payments (stripe_id) WHERE stripe_id IS NOT NULL;

-- ------------------------------------------------------ webhook receipts --
-- Stripe delivers at least once. The event id is written in the same
-- transaction as the changes it caused, so an event is either fully applied
-- and recorded, or neither.

CREATE TABLE stripe_events (
  id           TEXT PRIMARY KEY,      -- evt_
  type         TEXT NOT NULL,
  processed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- -------------------------------------------------------- needs a person --
-- Something Stripe told us that does not match what we asked for. The order
-- is left as it was and a row lands here, because guessing which side is
-- right is how a wrong amount gets marked as paid.

CREATE TABLE payment_reviews (
  id             INTEGER PRIMARY KEY,
  reason         TEXT NOT NULL,
  order_id       TEXT REFERENCES orders(id),
  membership_id  TEXT REFERENCES memberships(id),
  stripe_id      TEXT NOT NULL,
  expected_cents INTEGER,
  actual_cents   INTEGER,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at    TEXT,
  UNIQUE (reason, stripe_id)
);
