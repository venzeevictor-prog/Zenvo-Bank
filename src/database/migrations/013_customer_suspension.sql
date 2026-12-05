-- Suspended customers cannot sign in to banking, but their existing session is
-- retained for the isolated support-only session and live support chat.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;
ALTER TABLE users ADD CONSTRAINT users_status_check
  CHECK (status IN ('pending_verification','active','restricted','suspended','closed'));

INSERT INTO permissions (code,description)
VALUES ('customers.suspend','Suspend and reactivate customer banking access')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id,permission_code)
SELECT id,'customers.suspend' FROM roles WHERE code='super_admin'
ON CONFLICT DO NOTHING;
