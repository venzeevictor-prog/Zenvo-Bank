-- Admin-managed customer onboarding and explicit first-login password rotation.
ALTER TABLE users ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;
ALTER TABLE users ALTER COLUMN status SET DEFAULT 'active';
ALTER TABLE customer_accounts ALTER COLUMN status SET DEFAULT 'active';

INSERT INTO permissions (code, description) VALUES
  ('customers.create','Create customer identities and their first bank account')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, 'customers.create' FROM roles r WHERE r.code IN ('super_admin','operations_admin')
ON CONFLICT DO NOTHING;
