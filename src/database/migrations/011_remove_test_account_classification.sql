-- Existing customer accounts must not remain tagged as test-only.
-- Preserve all balances, journal entries, references and posting timestamps.
UPDATE customer_accounts SET is_test = false WHERE is_test = true;
UPDATE account_adjustments SET is_test = false WHERE is_test = true;
UPDATE financial_transactions SET is_test = false WHERE is_test = true;

-- Reconcile pending ordinary funding/debit requests created under the old
-- no-limits two-person default. Deposits and explicitly configured dual-control
-- thresholds remain independently approved.
UPDATE account_adjustments a
   SET approvals_required = 1, updated_at = now()
 WHERE a.status = 'pending_approval'
   AND a.reason_code <> 'DEPOSIT_CONFIRMED'
   AND NOT EXISTS (
     SELECT 1 FROM adjustment_limits l WHERE l.currency = a.currency
   );
