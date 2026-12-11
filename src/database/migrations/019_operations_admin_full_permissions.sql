-- Operations Administrators receive the same permission set as Super Administrators.
-- This runs after all permission-adding migrations so future permissions are included
-- whenever this migration is applied to a fresh database.
INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, p.code
  FROM roles r
 CROSS JOIN permissions p
 WHERE r.code = 'operations_admin'
ON CONFLICT DO NOTHING;
