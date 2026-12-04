-- Preserve the immutable posting timestamp while allowing an audited business-effective date.
ALTER TABLE financial_transactions
  ADD COLUMN effective_at timestamptz;

CREATE INDEX financial_transactions_effective_at_idx
  ON financial_transactions (effective_at DESC)
  WHERE effective_at IS NOT NULL;

INSERT INTO permissions (code, description)
VALUES ('transactions.date_edit', 'Change the effective date displayed for a customer transaction')
ON CONFLICT (code) DO NOTHING;

-- Effective-date changes are restricted to Super Admin by default.
INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, 'transactions.date_edit'
FROM roles r
WHERE r.code = 'super_admin'
ON CONFLICT DO NOTHING;
