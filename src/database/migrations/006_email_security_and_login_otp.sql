-- Email OTP challenges for customer login. OTP values and challenge IDs are stored only as hashes.
CREATE TABLE customer_login_otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  challenge_hash text NOT NULL UNIQUE,
  otp_hash text NOT NULL,
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL,
  last_sent_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  ip inet,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_login_otp_user_idx ON customer_login_otp_challenges(user_id, created_at DESC);
CREATE INDEX customer_login_otp_expiry_idx ON customer_login_otp_challenges(expires_at) WHERE used_at IS NULL;
