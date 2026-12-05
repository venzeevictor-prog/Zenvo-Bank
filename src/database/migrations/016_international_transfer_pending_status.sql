-- Use a neutral pending state in customer and staff screens.
ALTER TABLE international_transfer_requests
  DROP CONSTRAINT IF EXISTS international_transfer_requests_status_check;
UPDATE international_transfer_requests SET status='pending' WHERE status='pending_provider';
ALTER TABLE international_transfer_requests
  ALTER COLUMN status SET DEFAULT 'pending',
  ADD CONSTRAINT international_transfer_requests_status_check
    CHECK (status IN ('pending','processing','completed','rejected'));
