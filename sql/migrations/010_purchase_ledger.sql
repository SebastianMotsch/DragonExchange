BEGIN;
INSERT INTO wallets(user_id) SELECT id FROM users WHERE verified ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION initialize_verified_wallet() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.verified THEN INSERT INTO wallets(user_id) VALUES(NEW.id) ON CONFLICT DO NOTHING; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS users_initialize_wallet ON users;
CREATE TRIGGER users_initialize_wallet AFTER INSERT OR UPDATE OF verified ON users FOR EACH ROW EXECUTE FUNCTION initialize_verified_wallet();
ALTER TABLE wallet_ledger ADD COLUMN IF NOT EXISTS purchase_id BIGINT REFERENCES purchases(id);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_ledger_purchase_once_idx ON wallet_ledger(purchase_id,kind);
ALTER TABLE wallet_ledger DROP CONSTRAINT IF EXISTS wallet_ledger_kind_check;
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_kind_check CHECK(kind IN ('test_deposit','auction_debit','auction_credit','simulated_withdrawal','purchase_debit','purchase_credit'));
ALTER TABLE wallet_ledger DROP CONSTRAINT IF EXISTS wallet_ledger_source_check;
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_source_check CHECK(
 (kind='test_deposit' AND deposit_id IS NOT NULL AND auction_id IS NULL AND withdrawal_id IS NULL AND purchase_id IS NULL)
 OR (kind IN ('auction_debit','auction_credit') AND deposit_id IS NULL AND auction_id IS NOT NULL AND withdrawal_id IS NULL AND purchase_id IS NULL)
 OR (kind='simulated_withdrawal' AND deposit_id IS NULL AND auction_id IS NULL AND withdrawal_id IS NOT NULL AND purchase_id IS NULL)
 OR (kind IN ('purchase_debit','purchase_credit') AND deposit_id IS NULL AND auction_id IS NULL AND withdrawal_id IS NULL AND purchase_id IS NOT NULL));
COMMIT;
