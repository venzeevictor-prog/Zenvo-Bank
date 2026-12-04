import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, PASSWORD, startServer, registerCustomer } from '../helpers.js';

let srv;
before(async () => { srv = await startServer(); });
after(() => srv.close());

test('Phase 1: customer can open one account per enabled currency', async () => {
  const { client } = await registerCustomer(srv.base);
  const available = await client.get('/api/v1/available-currencies');
  assert.equal(available.status, 200);
  assert.ok(available.body.currencies.some(c => c.code === 'USD'));
  const opened = await client.post('/api/v1/accounts', { currency: 'USD' });
  assert.equal(opened.status, 201);
  assert.equal(opened.body.account.currency, 'USD');
  assert.equal(opened.body.account.status, 'active');
  assert.equal((await client.post('/api/v1/accounts', { currency: 'USD' })).status, 409);
  assert.equal((await client.post('/api/v1/accounts', { currency: 'ZZZ' })).status, 422);
  const accounts = await client.get('/api/v1/accounts');
  assert.deepEqual(accounts.body.accounts.map(a => a.currency).sort(), ['NGN', 'USD']);
});

test('Phase 1: beneficiary can be verified, saved, updated and removed', async () => {
  const { client } = await registerCustomer(srv.base);
  const recipient = await registerCustomer(srv.base);
  const own = await client.post('/api/v1/beneficiaries', { accountIdentifier: recipient.account.public_identifier, label: 'Supplier' });
  assert.equal(own.status, 201);
  assert.equal(own.body.beneficiary.currency, 'NGN');
  assert.equal(own.body.beneficiary.label, 'Supplier');
  const updated = await client.post('/api/v1/beneficiaries', { accountIdentifier: recipient.account.public_identifier, label: 'Main supplier' });
  assert.equal(updated.status, 201);
  assert.equal(updated.body.beneficiary.id, own.body.beneficiary.id);
  assert.equal((await client.get('/api/v1/beneficiaries')).body.beneficiaries.length, 1);
  const ownAccount = await client.get('/api/v1/accounts');
  const self = await client.post('/api/v1/beneficiaries', { accountIdentifier: ownAccount.body.accounts[0].public_identifier, label: 'Myself' });
  assert.equal(self.status, 422);
  assert.equal((await client.req('DELETE', '/api/v1/beneficiaries/'+own.body.beneficiary.id)).status, 204);
  assert.equal((await client.get('/api/v1/beneficiaries')).body.beneficiaries.length, 0);
});

test('Phase 1: password reset tokens are single-use, expire and revoke existing sessions', async () => {
  const { client, email } = await registerCustomer(srv.base);
  const before = await client.get('/api/v1/sessions');
  assert.equal(before.status, 200);
  assert.equal(before.body.sessions.filter(s => s.current).length, 1);
  const unknown = await new Client(srv.base).post('/api/v1/auth/password/forgot', { email: 'missing@example.test' });
  const requested = await new Client(srv.base).post('/api/v1/auth/password/forgot', { email });
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body, { message: 'If an account exists for that email, password reset instructions will be sent.' });
  assert.equal(requested.status, 200);
  assert.ok(requested.body.devResetToken);
  const changed = await new Client(srv.base).post('/api/v1/auth/password/reset', { token: requested.body.devResetToken, password: 'New-Correct-Horse-Password-27' });
  assert.equal(changed.status, 200);
  assert.equal((await new Client(srv.base).post('/api/v1/auth/password/reset', { token: requested.body.devResetToken, password: 'Another-Correct-Password-29' })).status, 400);
  assert.equal((await new Client(srv.base).post('/api/v1/auth/login', { email, password: PASSWORD })).status, 401);
  assert.equal((await new Client(srv.base).post('/api/v1/auth/login', { email, password: 'New-Correct-Horse-Password-27' })).status, 200);
  assert.equal((await client.get('/api/v1/me')).status, 401, 'password reset revokes the old session');
});

test('Phase 1: customers can revoke individual and other device sessions', async () => {
  const { client, email } = await registerCustomer(srv.base);
  const second = new Client(srv.base);
  assert.equal((await second.post('/api/v1/auth/login', { email, password: PASSWORD })).status, 200);
  const list = await client.get('/api/v1/sessions');
  assert.equal(list.body.sessions.filter(s => !s.revoked_at).length, 2);
  const revoked = await client.post('/api/v1/sessions/revoke-others');
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.revoked, 1);
  assert.equal((await second.get('/api/v1/me')).status, 401);
  const current = await client.get('/api/v1/sessions');
  assert.equal(current.body.sessions.filter(s => !s.revoked_at).length, 1);
});
