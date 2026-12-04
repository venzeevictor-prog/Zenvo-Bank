# ZenvoBank — banking platform foundation + web console

Node.js (ES modules) · Express 5 · PostgreSQL via `pg` (no ORM) · Zod · Argon2id · plain HTML/CSS/JavaScript frontend.

## Current implementation

This repository contains a backend foundation and a connected web console. It is **not ready to hold or move real customer funds**.

| Area | Status |
|---|---|
| Database schema, migrations, configuration, health check, graceful shutdown | Implemented |
| Customer login, sessions, CSRF, lockout, transaction PIN | Implemented; customer identities are provisioned by staff only |
| Staff-provisioned customer identity + first account, staff-only additional currency accounts, country → default currency, test-money labelling | Implemented |
| Staff authentication + backend RBAC | Implemented; MFA is not implemented, so production staff login is blocked by design |
| Double-entry ledger, immutable postings, holds, reversals, idempotency | Implemented |
| Same-currency internal transfers with PIN step-up | Implemented |
| Staff credit/debit adjustments with reasons and approval workflow | Implemented |
| Admin customer creation/search/detail, account provisioning/restriction, ledger view, integrity report, audit logs | Implemented |
| Customer web UI: login-only access, overview, staff-provisioned accounts, saved beneficiaries, internal transfers, activity, PIN and session/security settings | Initial UI implemented and connected to API |
| Staff web UI: customer creation/search, Super Admin-only administrator creation, adjustment requests/approvals, ledger integrity | Initial UI implemented and connected to API |
| Internal beneficiary management | Implemented |
| International transfers, FX quotes, provider adapters, provider webhooks | Not implemented |
| Password reset/change, session listing and remote revocation | Implemented; production email delivery still needs a provider |
| KYC workflow/provider and phone verification | Not implemented |
| Customer/admin support chat: conversations, staff inbox, assignment, priorities, statuses, read tracking, text, image/document/video attachments, voice notes and 4-second message polling | Implemented; attachment bytes stored in PostgreSQL (8 MB max per file, 5 MB voice notes) |
| Customer cash/bank-transfer deposit notices, staff verification, approval and ledger credit | Implemented API workflow; bank details must be configured by staff |
| Signed, idempotent payment webhook inbox (no automatic settlement) | Implemented foundation; provider adapter still required |
| Outgoing local/international transfer provider adapters and bank reconciliation | Not implemented |
| Provider/bank reconciliation, transfer limits, velocity controls, sanctions screening | Not implemented |
| Production deployment and live payment-provider verification | Not tested/deployed |

## Run locally

Requirements: Node.js 20+ and PostgreSQL.

```bash
npm ci
cp .env.example .env
# Set DATABASE_URL in .env to your PostgreSQL database
npm run migrate
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-passphrase' npm run create-admin
npm run dev
```

Open `http://localhost:3000`. The same Express server serves the frontend and API.

For tests, use a dedicated database whose name contains `test`. The reset script drops and recreates that database's `public` schema:

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5432/zenvobank_test npm test
```

GitHub Actions CI runs JavaScript syntax checks and the PostgreSQL-backed test suite on relevant pushes and pull requests.

## API

Base path: `/api/v1`. JSON requests use cookie sessions. Authenticated writes require the `X-CSRF-Token` header and an appropriate CSRF cookie. Transfer/adjustment creation also requires an `Idempotency-Key`.

Public: `GET /countries`, `GET /available-currencies`, `POST /auth/login`, `POST /auth/password/forgot`, `POST /auth/password/reset`.

Customer: `GET /deposit-instructions`, `POST /deposit-notices`, `GET /deposit-notices` (submit and track cash/bank-transfer deposit evidence); `POST /auth/logout`, `GET /me`, `POST /me/pin`, `POST /me/password`, `POST /me/display-currency`, `GET /accounts`, `GET /accounts/:id`, `GET /accounts/:id/transactions`, `GET|POST /beneficiaries`, `DELETE /beneficiaries/:id`, `GET /sessions`, `DELETE /sessions/:id`, `POST /sessions/revoke-others`, `GET /transactions/:reference`, `GET /transactions/:reference/receipt`, `GET /notifications`, `GET|POST /support/conversations`, `GET|PATCH /support/conversations/:id`, `GET|POST /support/conversations/:id/messages`, `POST /support/conversations/:id/attachments`, `GET /support/conversations/:id/messages/:messageId/attachment`, `POST /transfers/internal/lookup`, `POST /transfers/internal`.

Staff: `GET /admin/deposit-notices`, `POST /admin/deposit-notices/:id/verify|reject`, `POST /admin/deposit-receiving-accounts`, `POST /admin/auth/login`, `GET /admin/auth/me`, `POST /admin/customers` (provision customer + first bank account), `POST /admin/customers/:id/accounts` (staff-only additional currency account), `POST /admin/staff` (Super Admin only; cannot create another Super Admin), `GET /admin/customers`, `GET /admin/customers/:id`, `POST /admin/accounts/:id/status`, `GET /admin/ledger`, `GET /admin/reconciliation/ledger-integrity`, `GET|POST /admin/adjustments`, `POST /admin/adjustments/:id/approve|reject`, `GET /admin/audit-logs`, `GET /admin/support/staff`, `GET /admin/support/conversations`, `GET /admin/support/conversations/:id/messages`, `POST /admin/support/conversations/:id/messages`, `POST /admin/support/conversations/:id/attachments`, `GET /admin/support/conversations/:id/messages/:messageId/attachment`, `PATCH /admin/support/conversations/:id` (assignment, priority and status).

## Financial safety model

- Balances are derived from ledger postings; there is no editable customer balance field.
- Every journal entry must balance, validated in code and by a deferred database constraint trigger.
- Ledger postings and journal entries are immutable. Corrections use compensating entries.
- Account rows are locked before spending paths re-check available funds.
- Idempotency keys prevent duplicate transfer and adjustment submissions.
- Non-production accounts are marked as test accounts; receipts should be treated as simulated funds.
- Staff adjustments use typed counter-accounts and configurable approval thresholds. With no configured limit row, an adjustment requires two distinct independent approvers; the initiating staff member cannot approve their own adjustment.
- Customer deposits are submitted with a cash receipt or incoming bank-transfer reference. Staff must independently verify funds against cash records or the bank statement. Verification creates a normal `DEPOSIT_CONFIRMED` accounting adjustment; the ledger is credited only after its separate approval workflow posts it.
- Webhook receipt never credits customer balances. Incoming provider notifications are not a substitute for bank-statement/cash verification.
- Outgoing local/international bank rails, provider adapters, FX execution and external bank reconciliation are not connected yet. The existing internal ledger report is **not** external bank reconciliation.

## PostgreSQL TLS configuration

The PostgreSQL driver uses the explicit DATABASE_SSL settings as the source of truth. SSL query parameters such as sslmode and sslrootcert are removed from DATABASE_URL when TLS is enabled, because node-postgres otherwise lets URL parameters override the explicit TLS options.

For Railway with a provider-issued certificate, configure:
- DATABASE_SSL=true
- DATABASE_SSL_REJECT_UNAUTHORIZED=true
- DATABASE_CA_CERT with the provider CA certificate (escaped \\n line breaks are supported)

If the database provider uses a self-signed certificate and does not provide a CA chain, DATABASE_SSL_REJECT_UNAUTHORIZED=false can be used as a temporary encrypted-connection workaround. This disables server-certificate verification and is not the recommended permanent production setting.

## Deployment cautions

1. Configure PostgreSQL TLS and secrets before production.
2. Do not enable live money movement until regulated payment/FX partners, sanctions and fraud checks, transfer limits, reconciliation, incident handling, and compliance obligations are implemented and independently reviewed.
3. The enabled country and currency lists are starter data, not a legal decision about where the service may operate. Currency-account opening creates a separate empty ledger account; it does not exchange or fund money.
4. Production staff access requires MFA, which has not been implemented.
5. Password reset currently exposes a one-time token only in non-production environments for development/testing; production email delivery must be connected and verified.
6. Railway/Aiven configuration has not been deployed or verified in a live environment.
