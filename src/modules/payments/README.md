# Payment provider integration boundary

Phase 3 starts with a durable webhook inbox. The inbox verifies an HMAC-SHA256
signature over the exact raw HTTP body, rejects invalid signatures, and stores
provider event IDs idempotently. A repeated event with the same ID and payload
is acknowledged as a duplicate; reuse of an ID with different content is rejected.

## Important settlement boundary

Webhook receipt is **not** proof that funds have settled. This endpoint never
credits a customer account, creates a ledger posting, or marks a deposit paid.
A provider-specific adapter and a separately reviewed settlement worker must
validate the provider's event semantics, amount, currency, merchant/account
reference, transaction status, and replay state before creating a staff-review
deposit adjustment or an explicitly authorized settlement journal entry.

## Current generic contract

- Route: `POST /api/v1/webhooks/:provider`
- Provider name must match `PAYMENT_PROVIDER`.
- Header: `x-zenvobank-signature`, lowercase/uppercase hex HMAC-SHA256.
- Signed bytes: exact request body.
- JSON body must contain `id` (or `event_id`) and `type` (or `event`).
- The provider-specific adapter must implement the provider's official signature
  algorithm and map it to this internal contract. Do not configure this generic
  HMAC contract directly unless the provider's official webhook scheme matches it.

## Environment

Set `PAYMENT_PROVIDER` and `PAYMENT_PROVIDER_WEBHOOK_SECRET` only after the
provider-specific adapter is implemented and its signature scheme is verified.
Keep test and live credentials separate. Never commit credentials.

## Still required before live payments

1. Select the first provider and implement its official API adapter and signature
   verification (e.g. payment initialization, status verification, refunds).
2. Create customer payment intents tied to owned account IDs and immutable
   expected amount/currency.
3. Implement asynchronous event processing with strict amount/currency/reference
   matching and idempotent settlement.
4. Add provider reconciliation, timeout handling, refunds, dispute handling,
   limits, fraud controls, and operational alerts.
5. Complete provider merchant onboarding, legal/compliance review, and live
   end-to-end tests. Never use the test-money accounts for real settlement.
