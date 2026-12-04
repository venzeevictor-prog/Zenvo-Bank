import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, registerCustomer, createStaff, setLimits, balanceOf } from '../helpers.js';

test('customer cash/bank deposit notice is not credited until staff verification and approval', async (t) => {
  const server = await startServer();
  t.after(server.close);
  await setLimits('NGN', '0', '0'); // force the safe two-approver default for this isolated scenario
  const customer = await registerCustomer(server.base);
  const accountant = await createStaff(server.base, ['accountant']);
  const approver = await createStaff(server.base, ['accounting_approver']);
  const secondApprover = await createStaff(server.base, ['accounting_approver']);
  const accountId = customer.account.id;
  const before = await balanceOf(customer.client, accountId);

  const payload = {
    customerAccountId: accountId,
    amount: '1250.00',
    method: 'bank_transfer',
    depositorName: 'Ada Okafor',
    sourceBank: 'Example Bank',
    sourceReference: 'TRF-2026-00125',
    depositDate: '2026-12-04',
    note: 'Incoming transfer'
  };
  const submitted = await customer.client.post('/api/v1/deposit-notices', payload, { 'idempotency-key': 'deposit-notice-001' });
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.notice.status, 'pending_review');
  assert.deepEqual(await balanceOf(customer.client, accountId), before);

  const replay = await customer.client.post('/api/v1/deposit-notices', payload, { 'idempotency-key': 'deposit-notice-001' });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);

  const otherCustomer = await registerCustomer(server.base);
  const reusedReference = await otherCustomer.client.post('/api/v1/deposit-notices', {
    ...payload, customerAccountId: otherCustomer.account.id
  }, { 'idempotency-key': 'deposit-notice-002' });
  assert.equal(reusedReference.status, 409, 'the same bank reference cannot be credited to a second customer');

  const verified = await accountant.client.post(
    '/api/v1/admin/deposit-notices/' + submitted.body.notice.id + '/verify',
    { verificationNote: 'Matched the incoming transfer against the bank statement.' }
  );
  assert.equal(verified.status, 200);
  assert.equal(verified.body.notice.status, 'awaiting_approval');
  assert.deepEqual(await balanceOf(customer.client, accountId), before);

  const approved = await approver.client.post(
    '/api/v1/admin/adjustments/' + verified.body.adjustment.id + '/approve',
    { comment: 'Independent second-person approval after bank verification.' }
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.body.adjustment.status, 'pending_approval');
  const finalApproval = await secondApprover.client.post(
    '/api/v1/admin/adjustments/' + verified.body.adjustment.id + '/approve',
    { comment: 'Second independent approval under the default dual-control policy.' }
  );
  assert.equal(finalApproval.status, 200);
  assert.equal(finalApproval.body.adjustment.status, 'posted');
  const after = await balanceOf(customer.client, accountId);
  assert.notDeepEqual(after, before);
  const notices = await customer.client.get('/api/v1/deposit-notices');
  assert.equal(notices.body.notices[0].status, 'posted');
});
