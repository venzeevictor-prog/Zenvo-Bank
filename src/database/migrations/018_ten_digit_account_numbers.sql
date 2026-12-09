-- Convert legacy ZB-prefixed identifiers to plain 10-digit account numbers.
-- The account UUID and ledger links remain unchanged.
WITH numbered_accounts AS (
  SELECT id,
         (1000000000 + row_number() OVER (ORDER BY created_at, id))::text AS account_number
    FROM customer_accounts
)
UPDATE customer_accounts AS account
   SET public_identifier = numbered_accounts.account_number,
       updated_at = now()
  FROM numbered_accounts
 WHERE account.id = numbered_accounts.id;

UPDATE ledger_accounts AS ledger
   SET code = 'CUST-' || account.public_identifier,
       name = 'Customer account ' || account.public_identifier
  FROM customer_accounts AS account
 WHERE ledger.id = account.ledger_account_id;

ALTER TABLE customer_accounts
  ADD CONSTRAINT customer_accounts_public_identifier_10_digits
  CHECK (public_identifier ~ '^[0-9]{10}$');
