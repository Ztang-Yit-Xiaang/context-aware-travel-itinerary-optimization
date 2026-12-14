-- Only the server connects to itinerary_private. No PostgREST grants.
BEGIN;
CREATE TABLE IF NOT EXISTS itinerary_private.traveler_accounts (
    account_id uuid PRIMARY KEY,
    username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9_-]{2,31}$'),
    password_hash text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
    created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON itinerary_private.traveler_accounts FROM PUBLIC;
ALTER TABLE itinerary_private.traveler_accounts ENABLE ROW LEVEL SECURITY;
COMMIT;
