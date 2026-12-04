-- Phase 3 foundation: durable, idempotent inbox for signed payment-provider events.
-- Events are recorded only; this migration deliberately does not credit customer balances.
CREATE TABLE provider_webhook_events (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider            text NOT NULL CHECK (provider ~ '^[a-z0-9_-]{2,40}$'),
  provider_event_id   text NOT NULL,
  event_type          text NOT NULL,
  payload             jsonb NOT NULL,
  payload_sha256      char(64) NOT NULL,
  status              text NOT NULL DEFAULT 'received'
                      CHECK (status IN ('received','processing','processed','ignored','failed')),
  received_at         timestamptz NOT NULL DEFAULT now(),
  processed_at        timestamptz,
  processing_error    text,
  UNIQUE (provider, provider_event_id)
);
CREATE INDEX provider_webhook_events_status_idx
  ON provider_webhook_events (status, received_at)
  WHERE status IN ('received','failed');

CREATE TABLE payment_provider_configs (
  provider            text PRIMARY KEY CHECK (provider ~ '^[a-z0-9_-]{2,40}$'),
  enabled             boolean NOT NULL DEFAULT false,
  environment         text NOT NULL DEFAULT 'test' CHECK (environment IN ('test','live')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
