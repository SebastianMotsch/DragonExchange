BEGIN;
ALTER TABLE bids ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS bid_cancellations (
 id UUID PRIMARY KEY,
 auction_id INTEGER NOT NULL REFERENCES auctions(id),
 bidder_id INTEGER NOT NULL REFERENCES users(id),
 latest_bid_id INTEGER NOT NULL REFERENCES bids(id),
 cancelled_count INTEGER NOT NULL CHECK(cancelled_count>0),
 released_cents INTEGER NOT NULL CHECK(released_cents>=0),
 replacement_bid_id INTEGER REFERENCES bids(id),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE bid_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE auction_events DROP CONSTRAINT IF EXISTS auction_events_kind_check;
ALTER TABLE auction_events ADD CONSTRAINT auction_events_kind_check CHECK(kind IN ('AUCTION_ENDED','AUCTION_CANCELLED','AUCTION_SETTLED','BID_CANCELLED'));
CREATE OR REPLACE FUNCTION guard_auction_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (OLD.bid_count>0 OR EXISTS(SELECT 1 FROM bids WHERE auction_id=OLD.id)) AND (NEW.ends_at IS DISTINCT FROM OLD.ends_at OR NEW.starting_price_cents IS DISTINCT FROM OLD.starting_price_cents) THEN
  RAISE EXCEPTION 'Price and deadline cannot change after bidding starts' USING ERRCODE='23514';
 END IF;
 IF NEW.status='cancelled' AND OLD.bid_count>0 THEN
  RAISE EXCEPTION 'Auctions with active bids cannot be cancelled' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
COMMIT;
