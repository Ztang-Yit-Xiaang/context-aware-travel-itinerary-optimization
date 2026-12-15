-- Account sessions survive a worker restart. Raw bearer tokens stay in the browser.
BEGIN;
CREATE TABLE IF NOT EXISTS itinerary_private.traveler_sessions (
    token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest) = 32),
    account_id uuid NOT NULL REFERENCES itinerary_private.traveler_accounts(account_id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS traveler_sessions_expiry ON itinerary_private.traveler_sessions (expires_at);
REVOKE ALL ON itinerary_private.traveler_sessions FROM PUBLIC;
ALTER TABLE itinerary_private.traveler_sessions ENABLE ROW LEVEL SECURITY;
COMMIT;
