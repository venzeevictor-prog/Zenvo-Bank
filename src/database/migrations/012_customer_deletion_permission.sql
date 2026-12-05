-- Allow Super Admin to soft-delete customer records.
-- Financial history and ledger postings are retained for audit and reconciliation.
INSERT INTO permissions (code, description)
VALUES ('customers.delete', 'Soft-delete customer accounts and revoke their sessions')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, 'customers.delete'
FROM roles r
WHERE r.code = 'super_admin'
ON CONFLICT DO NOTHING;
