BEGIN;
CREATE TABLE IF NOT EXISTS email_verifications (
  user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_hash    TEXT UNIQUE NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  last_sent_at  TIMESTAMPTZ
);

ALTER TABLE email_verifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON email_verifications FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON email_verifications FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON email_verifications FROM authenticated;
  END IF;
END $$;
COMMIT;
