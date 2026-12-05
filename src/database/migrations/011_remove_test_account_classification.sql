-- Existing customer accounts must not remain tagged as test-only.
-- Preserve all balances, journal entries, references and posting timestamps.
UPDATE customer_accounts SET is_test = false WHERE is_test = true;
UPDATE account_adjustments SET is_test = false WHERE is_test = true;
UPDATE financial_transactions SET is_test = false WHERE is_test = true;
