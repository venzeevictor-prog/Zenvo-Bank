import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, registerCustomer, createStaff, setLimits, fund, uid } from '../helpers.js';

let srv, customer, recipient, staff;
before(async () => {
  srv = await startServer();
  await setLimits('NGN', '1000000', '5000000');
  staff = await createStaff(srv.base, ['accountant']);
  customer = await registerCustomer(srv.base);
  recipient = await registerCustomer(srv.base);
  await fund(customer.account.id, '1000.00', staff.id);
  await customer.client.post('/api/v1/transfers/internal', {
    sourceAccountId: customer.account.id,
    recipientIdentifier: recipient.account.public_identifier,
    amount: '125.50', pin: '482916',
  }, { 'idempotency-key': uid() });
});
after(() => srv.close());

test('customer can export an owned account statement as CSV with correct amounts', async () => {
  const r = await customer.client.get(\`/api/v1/accounts/\${customer.account.id}/statement.csv\`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.headers.get('content-disposition'), /zenvobank-statement-NGN\.csv/);
  assert.ok(r.body.includes('Date (UTC),Reference,Type,Status,Direction,Amount,Currency'));
  assert.ok(r.body.includes('1000.00'));
  assert.ok(r.body.includes('125.50'));
  assert.ok(r.body.includes('internal_transfer'));
});

test('statement filters by direction and transaction type', async () => {
  const r = await customer.client.get(\`/api/v1/accounts/\${customer.account.id}/statement.csv?direction=debit&type=internal_transfer\`);
  assert.equal(r.status, 200);
  assert.ok(r.body.includes('internal_transfer'));
  assert.ok(r.body.includes('debit'));
  assert.ok(!r.body.includes('CORRECTION_CREDIT'));
});

test('statement rejects another customer account and invalid date ranges', async () => {
  const denied = await customer.client.get(\`/api/v1/accounts/\${recipient.account.id}/statement.csv\`);
  assert.equal(denied.status, 404);
  const invalid = await customer.client.get(\`/api/v1/accounts/\${customer.account.id}/statement.csv?from=2026-12-20&to=2026-12-01\`);
  assert.equal(invalid.status, 400);
});
