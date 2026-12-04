import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, PASSWORD, registerCustomer, startServer } from './helpers.js';

test('Phase 1 customer account, beneficiary, session and password workflows', async () => {
  const server = await startServer();
  try {
    const owner = await registerCustomer(server.base);
    const recipient = await registerCustomer(server.base);

    const currencies = await owner.client.get('/api/v1/available-currencies');
    assert.equal(currencies.status, 200);
    assert.ok(currencies.body.currencies.some(c => c.code === 'USD'));

    const opened = await owner.client.post('/api/v1/accounts', { currency: 'USD' });
    assert.equal(opened.status, 201);
    assert.equal(opened.body.account.currency, 'USD');
    assert.equal(opened.body.account.status, 'active');

    const duplicate = await owner.client.post('/api/v1/accounts', { currency: 'USD' });
    assert.equal(duplicate.status, 409);

    const beneficiary = await owner.client.post('/api/v1/beneficiaries', {
      accountIdentifier: recipient.account.public_identifier,
      label: 'Test recipient',
    });
    assert.equal(beneficiary.status, 201);
    assert.equal(beneficiary.body.beneficiary.accountIdentifier, recipient.account.public_identifier);

    const saved = await owner.client.get('/api/v1/beneficiaries');
    assert.equal(saved.status, 200);
    assert.equal(saved.body.beneficiaries.length, 1);
    assert.equal(saved.body.beneficiaries[0].verified_name, 'A** O*****');

    const removed = await owner.client.req('DELETE', '/api/v1/beneficiaries/' + beneficiary.body.beneficiary.id);
    assert.equal(removed.status, 204);

    const display = await owner.client.post('/api/v1/me/display-currency', { currency: 'USD' });
    assert.equal(display.status, 200);
    assert.equal((await owner.client.get('/api/v1/me')).body.display_currency, 'USD');

    const secondDevice = new Client(server.base);
    const login = await secondDevice.post('/api/v1/auth/login', { email: owner.email, password: PASSWORD });
    assert.equal(login.status, 200);
    const sessions = await owner.client.get('/api/v1/sessions');
    assert.equal(sessions.status, 200);
    assert.equal(sessions.body.sessions.length, 2);

    const revoked = await owner.client.post('/api/v1/sessions/revoke-others');
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.revoked, 1);
    assert.equal((await secondDevice.get('/api/v1/me')).status, 401);

    const changed = await owner.client.post('/api/v1/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-Secure-Password-2026' });
    assert.equal(changed.status, 200);
    assert.equal((await owner.client.get('/api/v1/me')).status, 200);
    const changedLogin = await new Client(server.base).post('/api/v1/auth/login', { email: owner.email, password: 'Changed-Secure-Password-2026' });
    assert.equal(changedLogin.status, 200);

    const resetRequest = await new Client(server.base).post('/api/v1/auth/password/forgot', { email: owner.email });
    assert.equal(resetRequest.status, 200);
    assert.ok(resetRequest.body.devResetToken);
    const reset = await new Client(server.base).post('/api/v1/auth/password/reset', {
      token: resetRequest.body.devResetToken,
      password: 'New-Secure-Password-2026',
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.reset, true);

    const newDevice = new Client(server.base);
    const newLogin = await newDevice.post('/api/v1/auth/login', {
      email: owner.email,
      password: 'New-Secure-Password-2026',
    });
    assert.equal(newLogin.status, 200);
  } finally {
    await server.close();
  }
});
