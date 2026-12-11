import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { query } from '../../src/database/pool.js';
import { Client, PASSWORD, startServer, createStaff, uid, loginWithOtp, registerCustomer, fund, setLimits } from '../helpers.js';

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
  assert.match(created.body.account.public_identifier, /^\d{10}$/);
  assert.equal(created.body.mustChangePassword, true);

  const stored = (await query('SELECT must_change_password,password_hash FROM users WHERE id=$1', [created.body.user.id])).rows[0];
  assert.equal(stored.must_change_password, true);
  assert.match(stored.password_hash, /^\$argon2id\$/);

  const customer = new Client(srv.base);
  const login = await loginWithOtp(customer, email, PASSWORD);
  assert.equal(login.status, 200);
  assert.equal(login.body.user.must_change_password, true);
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

test('authorized staff can upload and view a customer profile picture; upload is audited', async () => {
  const admin = await createStaff(srv.base, ['operations_admin']);
  const created = await admin.client.post('/api/v1/admin/customers', {
    email: `${uid()}@photo.zenvobank.local`, fullName: 'Profile Photo Customer',
    countryCode: 'NG', initialPassword: PASSWORD
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const png = Buffer.from([137,80,78,71,13,10,26,10,0]);
  const cookie = Object.entries(admin.client.jar).map(([k,v]) => `${k}=${v}`).join('; ');
  const csrf = admin.client.jar.zb_staff_csrf;
  const uploaded = await fetch(srv.base + '/api/v1/admin/customers/' + created.body.user.id + '/profile-photo', {
    method: 'PUT',
    headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'image/png' },
    body: png
  });
  assert.equal(uploaded.status, 200, await uploaded.text());

  const viewed = await fetch(srv.base + '/api/v1/admin/customers/' + created.body.user.id + '/profile-photo', {
    headers: { cookie }
  });
  assert.equal(viewed.status, 200);
  assert.equal(viewed.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await viewed.arrayBuffer()), png);

  const profile = await admin.client.get('/api/v1/admin/customers/' + created.body.user.id);
  assert.ok(profile.body.profile_photo_updated_at);
  const audit = (await query(
    "SELECT 1 FROM audit_logs WHERE action='customer.profile_photo_updated' AND entity_id=$1",
    [created.body.user.id])).rowCount;
  assert.equal(audit, 1);
});

test('Operations Admin and Super Admin can create staff administrators, but cannot assign another super_admin', async () => {
  const operations = await createStaff(srv.base, ['operations_admin']);
  const denied = await operations.client.post('/api/v1/admin/staff', {
    email: `${uid()}@staff.zenvobank.local`, fullName: 'Blocked Admin',
    password: 'Long-Admin-Password-28!', role: 'accountant'
  });
  assert.equal(denied.status, 201, JSON.stringify(denied.body));
  assert.equal(denied.body.role, 'accountant');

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


test('Super Admin can change a transaction effective date without changing the original posting timestamp or balance', async () => {
  const customer = await registerCustomer(srv.base);
  const superAdmin = await createStaff(srv.base, ['super_admin']);
  await setLimits('NGN', '1000', '10000');
  const adjustment = await fund(customer.account.id, '25.00', superAdmin.id);
  const reference = (await query('SELECT reference FROM financial_transactions WHERE id = $1', [adjustment.financial_transaction_id])).rows[0].reference;
  const original = (await query('SELECT created_at FROM financial_transactions WHERE id = $1', [adjustment.financial_transaction_id])).rows[0].created_at;
  const balanceBefore = (await customer.client.get('/api/v1/accounts/' + customer.account.id)).body.balances.ledger_balance;

  const effectiveAt = '2025-01-15T12:30:00.000Z';
  const changed = await superAdmin.client.put('/api/v1/admin/customers/' + customer.userId + '/transactions/' + reference + '/effective-date', {
    effectiveAt, reason: 'Correct date based on verified supporting bank record'
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(new Date(changed.body.transaction.effective_at).toISOString(), effectiveAt);

  const history = await customer.client.get('/api/v1/accounts/' + customer.account.id + '/transactions');
  const row = history.body.transactions.find(t => t.reference === reference);
  assert.ok(row);
  assert.equal(new Date(row.created_at).toISOString(), effectiveAt);

  const after = (await query('SELECT created_at, effective_at FROM financial_transactions WHERE id = $1', [adjustment.financial_transaction_id])).rows[0];
  assert.equal(new Date(after.created_at).toISOString(), new Date(original).toISOString());
  assert.equal(new Date(after.effective_at).toISOString(), effectiveAt);
  const balanceAfter = (await customer.client.get('/api/v1/accounts/' + customer.account.id)).body.balances.ledger_balance;
  assert.equal(balanceAfter, balanceBefore);
});
