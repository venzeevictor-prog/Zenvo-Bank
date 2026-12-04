# Phase 3 payments and deposits

## Customer deposits: manual commercial-bank workflow

Customers deposit physical cash at a branch/agent or transfer funds to ZenvoBank's designated receiving bank account. Receiving account instructions are configured by authorized staff and displayed to signed-in customers:

- `GET /api/v1/deposit-instructions`
- `POST /api/v1/admin/deposit-receiving-accounts` (staff with `settings.manage`)

Customers submit a deposit notice after paying:

- `POST /api/v1/deposit-notices` (authenticated customer; CSRF + Idempotency-Key)
- `GET /api/v1/deposit-notices` (customer's own notices)

Required fields: `customerAccountId`, `amount`, `method` (`cash_at_branch` or `bank_transfer`), `depositorName`, `sourceReference`, and `depositDate`. Bank transfers also require `sourceBank`. Optional fields: `note` and `evidenceRef`.

## Staff verification and approval

1. Staff review `GET /api/v1/admin/deposit-notices`.
2. Staff independently check the physical cash receipt/cashbook or incoming bank statement, confirming the receiving account, amount, currency, depositor and transaction reference.
3. Staff verify with `POST /api/v1/admin/deposit-notices/:id/verify` and provide a verification note. Rejections use `POST /api/v1/admin/deposit-notices/:id/reject`.
4. Verification creates a `DEPOSIT_CONFIRMED` accounting adjustment. The customer balance remains unchanged while the adjustment awaits approval.
5. A different authorized approver posts it through `POST /api/v1/admin/adjustments/:id/approve`. The existing double-entry ledger, approval rules and audit trail remain authoritative. Deposits always require at least one independent approver, even below the normal small-adjustment auto-post threshold.

The generic adjustment endpoint cannot create a `DEPOSIT_CONFIRMED` credit without a staff-verified customer deposit notice. Customer requests and verification are idempotent/state-guarded. A screenshot or customer-supplied reference is not proof of settlement; staff must independently verify against bank/cash records.

## Provider webhooks

`POST /api/v1/webhooks/:provider` verifies a configured signature and stores events idempotently. Webhook receipt is only an inbound notification. It never marks a customer deposit verified, posts an adjustment, or credits a ledger account. Provider-specific signature adapters must match the provider's official specification.

## Outgoing transfers

Local and international payouts require a separate provider adapter, payee validation, sanctions/limits checks, FX quote/fee disclosure, provider-side status verification, idempotency and reconciliation. No outgoing provider rail is currently connected. Do not present an internal ZenvoBank transfer as an external bank transfer.

## Production readiness

No live provider is configured. Actual receiving bank details, cash branch/agent procedures, provider credentials, regulated partner arrangements, KYC/AML/sanctions controls, staff MFA, reconciliation, incident handling and legal/compliance review must be completed before live funds are accepted or moved.
