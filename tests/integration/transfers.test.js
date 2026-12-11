import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { query } from '../../src/database/pool.js';
import { startServer, registerCustomer, createStaff, setLimits, fund, PIN, uid, balanceOf, authorizeTransfer } from '../helpers.js';

let srv, staff, a, b;
const send = async (from, to, amount, over = {}, key = uid()) => {
  const payload = { sourceAccountId: from.account.id, recipientIdentifier: to.account.public_identifier, amount, ...(over.note ? { note: over.note } : {}) };
  const auth = await authorizeTransfer(from.client, 'internal', payload);
  return from.client.post('/api/v1/transfers/internal', { ...payload, pin: over.pin || PIN, ...auth, ...(over.otp ? { otp: over.otp } : {}) }, { 'idempotency-key': key });
};
before(async () => {
  srv = await startServer(); await setLimits('NGN', '1000000', '5000000');
  staff = await createStaff(srv.base, ['accountant']);
  a = await registerCustomer(srv.base); b = await registerCustomer(srv.base);
  await fund(a.account.id, '1000.00', staff.id);
});
after(() => srv.close());

test('internal transfer debits sender and credits recipient atomically with notifications, history and receipt', async () => {
  const lookup = await a.client.post('/api/v1/transfers/internal/lookup', { identifier: b.account.public_identifier });
  assert.equal(lookup.body.name, 'A** O*****'); assert.equal(lookup.body.currency, 'NGN');
  const r = await send(a, b, '250.75', { note: 'Rent' });
  assert.equal(r.status, 201); assert.equal(r.body.transaction.status, 'completed');
  assert.equal((await balanceOf(a.client, a.account.id)).available_balance, '749.25');
  assert.equal((await balanceOf(b.client, b.account.id)).available_balance, '250.75');
  const hist = await a.client.get(`/api/v1/accounts/${a.account.id}/transactions`);
  assert.equal(hist.body.transactions[0].direction, 'debit'); assert.equal(hist.body.transactions[0].amount, '250.75');
  const hb = await b.client.get(`/api/v1/accounts/${b.account.id}/transactions`);
  assert.equal(hb.body.transactions[0].direction, 'credit');
  const rc = await b.client.get(`/api/v1/transactions/${r.body.transaction.reference}/receipt`);
  assert.equal(rc.body.receipt.issuer, 'ZenvoBank'); assert.equal(rc.body.receipt.direction, 'credit');
  assert.match(rc.body.receipt.counterparty.name, /\*/, 'counterparty is masked'); assert.match(rc.body.receipt.counterparty.account, /\*\*\*\*/);
  assert.equal(Object.hasOwn(rc.body.receipt, 'notice'), false, 'customer receipts do not display a blanket test-account notice');
  assert.equal(Object.hasOwn(rc.body.receipt, 'is_test'), false, 'customer receipts do not expose internal test classification');
  const html = await b.client.get(`/api/v1/transactions/${r.body.transaction.reference}/receipt?format=html`);
  assert.match(html.body, /ZenvoBank/);
  assert.equal((await a.client.get('/api/v1/notifications')).body.notifications[0].type, 'transfer');
  assert.equal((await b.client.get('/api/v1/notifications')).body.notifications.some(n => n.title === 'Money received'), true);
});

test('transfer guards: OTP, funds, validation, same account, cross-currency and missing key', async () => {
  assert.equal((await send(a, b, '1.00', { otp: '000001' })).body.error.code, 'unauthenticated');
  assert.equal((await send(a, b, '99999.00')).body.error.code, 'insufficient_funds');
  assert.equal((await send(a, b, '0')).status, 422);
  assert.equal((await send(a, b, '1.005')).body.error.code, 'amount_precision');
  assert.equal((await send(a, a, '1.00')).body.error.code, 'same_account');
  assert.equal((await send(a, { account: { public_identifier: '0000000000' } }, '1.00')).status, 404);
  const usd = await registerCustomer(srv.base, { country: 'US' });
  assert.equal((await send(a, usd, '1.00')).body.error.code, 'cross_currency_unsupported');
  const payload = { sourceAccountId:a.account.id, recipientIdentifier:b.account.public_identifier, amount:'1.00' };
  const auth = await authorizeTransfer(a.client, 'internal', payload);
  const nokey = await a.client.post('/api/v1/transfers/internal', { ...payload, pin: PIN, ...auth });
  assert.equal(nokey.body.error.code, 'idempotency_key_required');
  const noPinAccount = await registerCustomer(srv.base, { pin: false });
  await fund(noPinAccount.account.id, '10.00', staff.id);
  assert.equal((await send(noPinAccount, a, '1.00')).body.error.code, 'pin_not_set', 'transfer PIN is mandatory even when email OTP is valid');
  assert.equal((await balanceOf(a.client, a.account.id)).ledger_balance, '750.25');
});

test('international transfer immediately debits the source ledger while the request remains pending', async () => {
  const key=uid();
  const payload={sourceAccountId:a.account.id,beneficiaryName:'Test Beneficiary',iban:'GB82WEST12345698765432',
    swiftCode:'',bankName:'Test Bank',bankCountry:'GB',destinationCurrency:'GBP',amount:'125.50',purpose:'Supplier payment'};
  const authorization=await authorizeTransfer(a.client,'international',payload);
  const response=await a.client.post('/api/v1/transfers/international',{...payload,pin:PIN,...authorization},{'idempotency-key':key});
  assert.equal(response.status,201);
  assert.equal(response.body.request.status,'pending');
  assert.equal(response.body.transaction.status,'pending');
  assert.equal((await balanceOf(a.client,a.account.id)).available_balance,'624.75');
  const history=await a.client.get(`/api/v1/accounts/${a.account.id}/transactions`);
  assert.equal(history.body.transactions[0].direction,'debit');
  assert.equal(history.body.transactions[0].amount,'125.50');
  const replayAuthorization=await authorizeTransfer(a.client,'international',payload);
  const replay=await a.client.post('/api/v1/transfers/international',{...payload,pin:PIN,...replayAuthorization},{'idempotency-key':key});
  assert.equal(replay.status,200);
  assert.equal((await balanceOf(a.client,a.account.id)).available_balance,'624.75','idempotent replay must not debit twice');
  const rejected=await staff.client.post(`/api/v1/admin/international-transfers/${response.body.request.id}/reject`,{reason:'Beneficiary bank details could not be verified'});
  assert.equal(rejected.status,200);
  assert.equal(rejected.body.status,'rejected');
  assert.equal((await balanceOf(a.client,a.account.id)).available_balance,'750.25','rejection must return the pending debit');
  assert.equal((await a.client.get('/api/v1/accounts/'+a.account.id+'/transactions')).body.transactions[0].direction,'credit');
});
test('international transfer rejects insufficient funds without creating a pending debit', async () => {
  const payload={sourceAccountId:a.account.id,beneficiaryName:'Test Beneficiary',iban:'GB82WEST12345698765432',
    bankName:'Test Bank',bankCountry:'GB',destinationCurrency:'GBP',amount:'999999.00',purpose:'Supplier payment'};
  const authorization=await authorizeTransfer(a.client,'international',payload);
  const response=await a.client.post('/api/v1/transfers/international',{...payload,pin:PIN,...authorization},{'idempotency-key':uid()});
  assert.equal(response.body.error.code,'insufficient_funds');
  assert.equal((await balanceOf(a.client,a.account.id)).available_balance,'750.25');
});
test('restricted or unverified accounts cannot send or receive', async () => {
  const unverified = await registerCustomer(srv.base, { verify: false });
  await query("UPDATE users SET status='pending_verification' WHERE id=$1", [unverified.userId]);
  await query("UPDATE customer_accounts SET status='pending' WHERE id=$1", [unverified.account.id]);
  assert.equal((await send(unverified, b, '1.00')).body.error.code, 'account_not_active');
  assert.equal((await send(a, unverified, '1.00')).body.error.code, 'recipient_not_active');
  const ops = await createStaff(srv.base, ['operations_admin']);
  const r = await ops.client.post(`/api/v1/admin/accounts/${b.account.id}/status`, { status: 'restricted', reason: 'Fraud review in progress' });
  assert.equal(r.status, 200);
  assert.equal((await send(a, b, '1.00')).body.error.code, 'recipient_not_active');
  assert.equal((await send(b, a, '1.00')).body.error.code, 'account_not_active');
  await ops.client.post(`/api/v1/admin/accounts/${b.account.id}/status`, { status: 'active', reason: 'Review cleared by compliance' });
  assert.equal((await send(a, b, '1.00')).status, 201);
  assert.ok((await query(`SELECT 1 FROM audit_logs WHERE action = 'account.restricted' AND entity_id = $1`, [b.account.id])).rowCount === 1);
});

test('invariant 10: balances are reported at the currency precision (2 decimals for NGN)', async () => {
  const bal = await balanceOf(a.client, a.account.id);
  assert.match(bal.ledger_balance, /^\d+\.\d{2}$/);
});
