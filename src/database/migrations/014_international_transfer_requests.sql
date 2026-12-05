-- International bank-transfer instructions. Requests remain unposted until a licensed
-- international payment provider is integrated and confirms settlement.
CREATE TABLE international_transfer_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  source_account_id uuid NOT NULL REFERENCES customer_accounts(id),
  beneficiary_name text NOT NULL CHECK (length(beneficiary_name) BETWEEN 2 AND 140),
  beneficiary_iban text NOT NULL CHECK (length(beneficiary_iban) BETWEEN 15 AND 34),
  beneficiary_swift text CHECK (beneficiary_swift IS NULL OR length(beneficiary_swift) IN (8,11)),
  bank_name text NOT NULL CHECK (length(bank_name) BETWEEN 2 AND 140),
  bank_country char(2) NOT NULL,
  destination_currency char(3) NOT NULL REFERENCES currencies(code),
  source_amount numeric(24,8) NOT NULL CHECK (source_amount > 0),
  source_currency char(3) NOT NULL REFERENCES currencies(code),
  purpose text NOT NULL CHECK (length(purpose) BETWEEN 3 AND 500),
  status text NOT NULL DEFAULT 'pending_provider' CHECK (status IN ('pending_provider','processing','completed','rejected')),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,idempotency_key)
);
CREATE INDEX international_transfer_requests_user_idx ON international_transfer_requests(user_id,created_at DESC);
CREATE INDEX international_transfer_requests_status_idx ON international_transfer_requests(status,created_at);
