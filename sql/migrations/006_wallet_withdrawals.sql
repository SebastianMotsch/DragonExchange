BEGIN;
CREATE TABLE IF NOT EXISTS wallet_withdrawals (
 id UUID PRIMARY KEY,
 user_id INTEGER NOT NULL REFERENCES users(id),
 amount_cents INTEGER NOT NULL CHECK(amount_cents BETWEEN 100 AND 50000),
 currency TEXT NOT NULL DEFAULT 'usd' CHECK(currency='usd'),
 status TEXT NOT NULL DEFAULT 'succeeded' CHECK(status='succeeded'),
 simulated BOOLEAN NOT NULL DEFAULT true CHECK(simulated),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE wallet_withdrawals ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet_ledger ADD COLUMN IF NOT EXISTS withdrawal_id UUID UNIQUE REFERENCES wallet_withdrawals(id);
DO $$ BEGIN
IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='wallet_ledger' AND column_name='purchase_id') THEN
ALTER TABLE wallet_ledger DROP CONSTRAINT IF EXISTS wallet_ledger_kind_check;
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_kind_check CHECK(kind IN ('test_deposit','auction_debit','auction_credit','simulated_withdrawal'));
ALTER TABLE wallet_ledger DROP CONSTRAINT IF EXISTS wallet_ledger_source_check;
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_source_check CHECK(
 (kind='test_deposit' AND deposit_id IS NOT NULL AND auction_id IS NULL AND withdrawal_id IS NULL)
 OR (kind IN ('auction_debit','auction_credit') AND deposit_id IS NULL AND auction_id IS NOT NULL AND withdrawal_id IS NULL)
 OR (kind='simulated_withdrawal' AND deposit_id IS NULL AND auction_id IS NULL AND withdrawal_id IS NOT NULL));
END IF;
END $$;
COMMIT;
