-- Phase 3: customer deposit notices and staff-controlled deposit verification.
-- No provider webhook or customer action can post a ledger credit.
CREATE TABLE deposit_receiving_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code text NOT NULL REFERENCES countries(code),
  currency char(3) NOT NULL REFERENCES currencies(code),
  bank_name text NOT NULL,
  account_name text NOT NULL,
  account_number text NOT NULL,
  instructions text,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deposit_receiving_accounts_lookup_idx ON deposit_receiving_accounts(country_code, currency) WHERE enabled = true;
CREATE TABLE customer_deposit_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  customer_account_id uuid NOT NULL REFERENCES customer_accounts(id),
  user_id uuid NOT NULL REFERENCES users(id),
  amount numeric(28,8) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL REFERENCES currencies(code),
  deposit_method text NOT NULL CHECK (deposit_method IN ('cash_at_branch','bank_transfer')),
  depositor_name text NOT NULL,
  source_bank text,
  source_reference text NOT NULL,
  idempotency_key text NOT NULL,
  deposit_date date NOT NULL,
  customer_note text,
  evidence_ref text,
  status text NOT NULL DEFAULT 'pending_review'
    CHECK (status IN ('pending_review','verifying','awaiting_approval','posted','rejected')),
  verified_by uuid REFERENCES staff_users(id),
  adjustment_id uuid REFERENCES account_adjustments(id),
  rejection_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX customer_deposit_notices_idempotency_idx ON customer_deposit_notices(user_id, idempotency_key);
CREATE UNIQUE INDEX customer_deposit_notices_source_ref_idx ON customer_deposit_notices((COALESCE(source_bank, 'CASH')), source_reference);
CREATE INDEX customer_deposit_notices_user_idx ON customer_deposit_notices(user_id, created_at DESC);
CREATE INDEX customer_deposit_notices_review_idx ON customer_deposit_notices(status, created_at ASC);
CREATE FUNCTION mark_deposit_notice_from_adjustment() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'posted' AND OLD.status <> 'posted' THEN
    UPDATE customer_deposit_notices SET status = 'posted', updated_at = now()
     WHERE adjustment_id = NEW.id AND status = 'awaiting_approval';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER account_adjustment_deposit_posted AFTER UPDATE OF status ON account_adjustments
FOR EACH ROW EXECUTE FUNCTION mark_deposit_notice_from_adjustment();
