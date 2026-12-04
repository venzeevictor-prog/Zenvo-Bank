# Phase 3 payments and deposits

## Customer deposits: manual commercial-bank workflow

Customers deposit physical cash at a branch/agent or transfer money to ZenvoBank's designated bank account. They then submit a deposit request:

- `POST /api/v1/deposits` (authenticated customer; CSRF + Idempotency-Key)
- `GET /api/v1/deposits` (customer's own requests)

Required request fields: `customerAccountId`, `method` (`cash` or `bank_transfer`), `amount`, and `externalReference` (cash receipt number or bank transfer reference). Optional: `senderName`, `evidenceRef`, `note`.

Staff workflow:

1. Authorized staff review the submitted request in `GET /api/v1/admin/deposits`.
2. Staff independently check the physical cash receipt/cashbook or incoming bank statement, confirming beneficiary account, amount, currency, sender and transaction reference.
3. Staff verify with `POST /api/v1/admin/deposits/:id/verify` and provide a verification note. Rejections use `POST /api/v1/admin/deposits/:id/reject`.
4. Verification creates a `DEPOSIT_CONFIRMED` adjustment using the existing accounting approval rules. It does **not** credit the customer account immediately.
5. A separate authorized approver posts the adjustment via the existing `POST /api/v1/admin/adjustments/:id/approve` workflow. The adjustment's audit trail and double-entry journal are authoritative.

The customer request and staff verification are idempotent/state-guarded. Customers cannot verify their own deposits or create ledger credits. Staff must never rely on a screenshot alone when a bank statement/cash record can be checked. The `externalReference` is a reconciliation key, not proof of settlement.

## Provider webhooks

`POST /api/v1/webhooks/:provider` verifies a configured signature and stores events idempotently. Webhook receipt is only an inbound notification. It never marks a customer deposit verified, posts an adjustment, or credits a ledger account. Provider-specific signature adapters must match the provider's official specification.

## Outgoing transfers

Local and international payouts require a separate provider adapter, payee validation, sanctions/limits checks, FX quote/fee disclosure, provider-side status verification, idempotency and reconciliation. No outgoing provider rail is currently connected. Do not present an internal ZenvoBank transfer as an external bank transfer.

## Production readiness

No live provider is configured. Bank account details, cash branch/agent procedures, provider credentials, regulated partner arrangements, KYC/AML/sanctions controls, staff MFA, reconciliation, incident handling and legal/compliance review must be completed before live funds are accepted or moved.