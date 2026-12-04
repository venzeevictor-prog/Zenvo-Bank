import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { query } from '../../src/database/pool.js';
import { startServer, registerCustomer, Client } from '../helpers.js';

let srv;
before(async () => { srv = await startServer(); });
after(() => srv.close());

test('forgot password issues a single-use reset token, changes password and revokes sessions', async () => {
  const { client, email, userId } = await registerCustomer(srv.base);
  const request = await new Client(srv.base).post('/api/v1/auth/password/forgot', { email });
  assert.equal(request.status, 200);
  assert.ok(request.body.devResetToken);
  const reset = await new Client(srv.base).post('/api/v1/auth/password/reset', {
    token: request.body.devResetToken, password: 'a-new-secure-password-123'
  });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.sessionsRevoked, true);
  assert.equal((await client.get('/api/v1/me')).status, 401);
  const reuse = await new Client(srv.base).post('/api/v1/auth/password/reset', {
    token: request.body.devResetToken, password: 'another-new-password-123'
  });
  assert.equal(reuse.status, 422);
  const hash = (await query('SELECT password_hash FROM users WHERE id=$1', [userId])).rows[0].password_hash;
  assert.match(hash, /^\$argon2id\$/);
});

test('forgot password response is generic for unknown email', async () => {
  const r = await new Client(srv.base).post('/api/v1/auth/password/forgot', { email: 'missing@test.zenvobank.local' });
  assert.equal(r.status, 200);
  assert.match(r.body.message, /If an account exists/);
  assert.equal(r.body.devResetToken, undefined);
});
