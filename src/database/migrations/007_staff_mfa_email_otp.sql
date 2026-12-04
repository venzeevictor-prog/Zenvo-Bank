-- Staff email MFA challenges. A staff member must verify a code before a session is issued.
CREATE TABLE staff_login_otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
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
CREATE INDEX staff_login_otp_staff_idx ON staff_login_otp_challenges(staff_id, created_at DESC);
CREATE INDEX staff_login_otp_expiry_idx ON staff_login_otp_challenges(expires_at) WHERE used_at IS NULL;
