-- What a member asked for, and what Stripe has said, kept apart.
--
-- A review found a member who had cancelled and was still being billed. The
-- app had set cancel_at_period_end by itself and then read it back as proof
-- that Stripe knew. From here cancel_at_period_end only ever repeats what
-- Stripe last said, and these columns hold the rest.

-- The member asked to stop renewing (1) or to carry on (0), and Stripe has
-- not confirmed it. NULL when there is nothing outstanding.
ALTER TABLE memberships ADD COLUMN cancel_wanted INTEGER CHECK (cancel_wanted IN (0, 1));
ALTER TABLE memberships ADD COLUMN cancel_wanted_at TEXT;
-- New for every press, so finishing an older request cannot clear a newer one.
ALTER TABLE memberships ADD COLUMN cancel_token TEXT;

-- One request to Stripe about a membership at a time. Set before it goes out
-- and cleared after its answer is written down. Left in place, to run out by
-- itself, when there was no answer: that request may still be on its way.
ALTER TABLE memberships ADD COLUMN change_lease TEXT;
ALTER TABLE memberships ADD COLUMN change_lease_at TEXT;

-- The last day the subscription covers, once it has an end. Later than
-- cycle_end when somebody gave it an end date in the Stripe dashboard; until
-- the last cycle begins, cancel_at_period_end stays 0 and it goes on renewing.
ALTER TABLE memberships ADD COLUMN ends_on TEXT;

-- When Stripe said the subscription was over. A membership that is cancelled
-- here, has a subscription and has nothing in this column may still be billing.
ALTER TABLE memberships ADD COLUMN stripe_ended_at TEXT;

CREATE INDEX idx_memberships_unsettled ON memberships (status)
  WHERE stripe_subscription_id IS NOT NULL AND stripe_ended_at IS NULL;
