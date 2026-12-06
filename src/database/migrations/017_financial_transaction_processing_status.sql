-- Allow staff-approved international transfers to move from pending to processing.
-- Preserve the existing status constraint values; support both enum and text/varchar columns.
DO $$
DECLARE
  column_type text;
  enum_type text;
  c record;
  definition text;
  revised text;
  changed boolean := false;
BEGIN
  SELECT t.typtype, t.typname
    INTO column_type, enum_type
    FROM pg_attribute a
    JOIN pg_class r ON r.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
   WHERE n.nspname = current_schema()
     AND r.relname = 'financial_transactions'
     AND a.attname = 'status'
     AND NOT a.attisdropped;

  IF column_type = 'e' THEN
    EXECUTE format('ALTER TYPE %I ADD VALUE IF NOT EXISTS %L', enum_type, 'processing');
  ELSE
    FOR c IN
      SELECT conname, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
       WHERE conrelid = 'financial_transactions'::regclass
         AND contype = 'c'
         AND pg_get_constraintdef(oid) ILIKE '%status%'
    LOOP
      definition := c.definition;
      IF definition NOT ILIKE '%processing%' AND definition ILIKE '%pending%' THEN
        revised := replace(definition, '''pending''::text', '''pending''::text, ''processing''::text');
        IF revised = definition THEN
          revised := replace(definition, '''pending''', '''pending'', ''processing''');
        END IF;
        IF revised <> definition THEN
          EXECUTE format('ALTER TABLE financial_transactions DROP CONSTRAINT %I', c.conname);
          EXECUTE format('ALTER TABLE financial_transactions ADD CONSTRAINT %I %s', c.conname, revised);
          changed := true;
        END IF;
      END IF;
    END LOOP;

    -- A text status column without a restrictive check needs no schema change.
    -- If a restrictive check could not be extended safely, fail migration rather than
    -- deploy an approval route that can never persist the processing state.
    IF NOT changed AND EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conrelid = 'financial_transactions'::regclass
         AND contype = 'c'
         AND pg_get_constraintdef(oid) ILIKE '%status%'
         AND pg_get_constraintdef(oid) NOT ILIKE '%processing%'
    ) THEN
      RAISE EXCEPTION 'Could not safely extend financial_transactions status constraint to include processing';
    END IF;
  END IF;
END $$;
