import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { query } from '../../src/database/pool.js';
import { Client, PASSWORD, startServer, createStaff, uid } from '../helpers.js';

let srv;
before(async () => { srv = await startServer(); });
after(() => srv.close());

test('authorized admin provisions customer and active bank account; first login forces password change', async () => {
  const admin = await createStaff(srv.base, ['operations_admin']);
  const email = `${uid()}@customer.zenvobank.local`;
  const created = await admin.client.post('/api/v1/admin/customers', {
    email, fullName: 'Chika Okoro', countryCode: 'NG', initialPassword: PASSWORD
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.user.status, 'active');
  assert.equal(created.body.account.currency, 'NGN');
  assert.equal(created.body.account.status, 'active');
  assert.match(created.body.account.public_identifier, /^ZB\d{10}$/);
  assert.equal(created.body.mustChangePassword, true);

  const stored = (await query('SELECT must_change_password,password_hash FROM users WHERE id=$1', [created.body.user.id])).rows[0];
  assert.equal(stored.must_change_password, true);
  assert.match(stored.password_hash, /^\$argon2id\$/);

  const customer = new Client(srv.base);
  const login = await customer.post('/api/v1/auth/login', { email, password: PASSWORD });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.mustChangePassword, true);
  assert.equal((await customer.get('/api/v1/me')).status, 403);
  const changed = await customer.post('/api/v1/me/password', {
    currentPassword: PASSWORD, newPassword: 'New-Strong-Customer-Password-28'
  });
  assert.equal(changed.status, 200);
  assert.equal((await customer.get('/api/v1/me')).status, 200);
  assert.ok([403, 404].includes((await customer.post('/api/v1/accounts', { currency: 'USD' })).status),
    'customers cannot open their own bank accounts');
  const extra = await admin.client.post('/api/v1/admin/customers/' + created.body.user.id + '/accounts', { currency: 'USD' });
  assert.equal(extra.status, 201, JSON.stringify(extra.body));
  assert.equal(extra.body.account.currency, 'USD');
});

test('only Super Admin can create staff administrators, and cannot assign another super_admin', async () => {
  const operations = await createStaff(srv.base, ['operations_admin']);
  const denied = await operations.client.post('/api/v1/admin/staff', {
    email: `${uid()}@staff.zenvobank.local`, fullName: 'Blocked Admin',
    password: 'Long-Admin-Password-28!', role: 'accountant'
  });
  assert.equal(denied.status, 403);

  const superAdmin = await createStaff(srv.base, ['super_admin']);
  const email = `${uid()}@staff.zenvobank.local`;
  const created = await superAdmin.client.post('/api/v1/admin/staff', {
    email, fullName: 'New Accountant', password: 'Long-Admin-Password-28!', role: 'accountant'
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.role, 'accountant');
  const role = (await query(
    `SELECT r.code FROM staff_role_assignments a JOIN roles r ON r.id=a.role_id
      JOIN staff_users s ON s.id=a.staff_id WHERE s.email=$1`, [email])).rows[0];
  assert.equal(role.code, 'accountant');

  const escalation = await superAdmin.client.post('/api/v1/admin/staff', {
    email: `${uid()}@staff.zenvobank.local`, fullName: 'Forbidden Super Admin',
    password: 'Long-Admin-Password-28!', role: 'super_admin'
  });
  assert.equal(escalation.status, 422);
});
