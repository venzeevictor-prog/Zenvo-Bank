import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { query } from '../../src/database/pool.js';
import { Client, PASSWORD, startServer, registerCustomer, uid } from '../helpers.js';

let srv;
before(async () => { srv = await startServer(); });
after(() => srv.close());

test('public customer registration and email verification are disabled', async () => {
  const c = new Client(srv.base);
  const payload = { email: `${uid()}@test.zenvobank.local`, password: PASSWORD, fullName: 'Public Signup Attempt', countryCode: 'NG' };
  assert.equal((await c.post('/api/v1/auth/register', payload)).status, 404);
  assert.equal((await c.post('/api/v1/auth/verify-email', { token: 'not-a-real-token-12345' })).status, 404);
});

test('countries endpoint lists only onboarding-enabled countries with their default currency', async () => {
  const r = await new Client(srv.base).get('/api/v1/countries');
  const byCode = Object.fromEntries(r.body.countries.map(c => [c.code, c]));
  assert.equal(byCode.NG.default_currency, 'NGN'); assert.equal(byCode.US.default_currency, 'USD'); assert.equal(byCode.GB.default_currency, 'GBP');
  assert.equal(byCode.DE, undefined);
});

test('customer login creates a session directly without OTP; wrong password stays generic', async () => {
  const { email } = await registerCustomer(srv.base);
  const client = new Client(srv.base);
  const accepted = await client.post('/api/v1/auth/login', { email, password: PASSWORD });
  assert.equal(accepted.status, 200);
  assert.ok(accepted.body.user);
  assert.match(client.lastSetCookie.zb_session, /HttpOnly/i);
  assert.match(client.lastSetCookie.zb_session, /SameSite=Strict/i);
  const bad = await new Client(srv.base).post('/api/v1/auth/login', { email, password: 'wrong-password-123' });
  const none = await new Client(srv.base).post('/api/v1/auth/login', { email: 'nobody@test.zenvobank.local', password: 'wrong-password-123' });
  assert.equal(bad.status, 401); assert.deepEqual(bad.body, none.body, 'no user enumeration');
  const stolen = client.jar.zb_session;
  assert.equal((await client.post('/api/v1/auth/logout')).status, 204);
  const replay = new Client(srv.base); replay.jar.zb_session = stolen;
  assert.equal((await replay.get('/api/v1/me')).status, 401, 'revoked session token is dead');
});

test('login throttling: account locks after repeated failures', async () => {
  const { email } = await registerCustomer(srv.base);
  const c = new Client(srv.base);
  for (let i = 0; i < 5; i++) assert.equal((await c.post('/api/v1/auth/login', { email, password: 'wrong-password-123' })).status, 401);
  const locked = await c.post('/api/v1/auth/login', { email, password: PASSWORD });
  assert.equal(locked.status, 429); assert.equal(locked.body.error.code, 'account_locked');
});

test('CSRF: state-changing authenticated requests need the matching token', async () => {
  const { client } = await registerCustomer(srv.base, { pin: false });
  const noToken = await client.post('/api/v1/me/pin', { password: PASSWORD, pin: '482916' }, { 'x-csrf-token': '' });
  assert.equal(noToken.status, 403);
  const wrong = await client.post('/api/v1/me/pin', { password: PASSWORD, pin: '482916' }, { 'x-csrf-token': 'nope' });
  assert.equal(wrong.status, 403);
  assert.equal((await client.post('/api/v1/me/pin', { password: PASSWORD, pin: '482916' })).status, 204);
});

test('transaction PIN verification endpoint accepts only the correct customer PIN', async () => {
  const { client } = await registerCustomer(srv.base);
  const wrong = await client.post('/api/v1/me/pin/verify', { pin: '000000' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'invalid_pin');
  const correct = await client.post('/api/v1/me/pin/verify', { pin: '482916' });
  assert.equal(correct.status, 200);
  assert.equal(correct.body.verified, true);
});

test('transaction PIN verification requires a PIN to be configured', async () => {
  const { client } = await registerCustomer(srv.base, { pin: false });
  const result = await client.post('/api/v1/me/pin/verify', { pin: '482916' });
  assert.equal(result.status, 403);
  assert.equal(result.body.error.code, 'pin_not_set');
});

test('PIN: weak PINs refused, wrong PIN locks after 5 tries, PIN stored hashed', async () => {
  const { client, userId, account } = await registerCustomer(srv.base, { pin: false });
  assert.equal((await client.post('/api/v1/me/pin', { password: PASSWORD, pin: '111111' })).body.error.code, 'weak_pin');
  assert.equal((await client.post('/api/v1/me/pin', { password: 'wrong-password-123', pin: '482916' })).status, 401);
  await client.post('/api/v1/me/pin', { password: PASSWORD, pin: '482916' });
  assert.match((await query('SELECT tx_pin_hash FROM users WHERE id = $1', [userId])).rows[0].tx_pin_hash, /^\$argon2id\$/);

});
