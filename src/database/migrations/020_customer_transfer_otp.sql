CREATE TABLE IF NOT EXISTS customer_transfer_otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  challenge_hash text NOT NULL UNIQUE,
  otp_hash text NOT NULL,
  transfer_type text NOT NULL CHECK (transfer_type IN ('internal','international')),
  payload_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_transfer_otp_user_idx
  ON customer_transfer_otp_challenges(user_id, created_at DESC);
