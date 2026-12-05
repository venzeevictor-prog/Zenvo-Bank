-- International transfer debit is held in a dedicated pending-settlement liability.
ALTER TABLE financial_transactions
  DROP CONSTRAINT IF EXISTS financial_transactions_type_check;
ALTER TABLE financial_transactions
  ADD CONSTRAINT financial_transactions_type_check
  CHECK (type IN ('internal_transfer','international_transfer','adjustment_credit','adjustment_debit','reversal','hold_capture'));

ALTER TABLE international_transfer_requests
  ADD COLUMN IF NOT EXISTS financial_transaction_id uuid REFERENCES financial_transactions(id);
CREATE UNIQUE INDEX IF NOT EXISTS international_transfer_financial_tx_unique
  ON international_transfer_requests(financial_transaction_id)
  WHERE financial_transaction_id IS NOT NULL;
