import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const appJs = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const loginHtml = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');

test('login page contains every statically referenced classList element', () => {
  const htmlIds = new Set([...loginHtml.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]));
  const selectors = [...appJs.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)\.classList\.(?:add|remove|toggle)\(/g)].map(match => match[1]);
  const missing = [...new Set(selectors)].filter(id => !htmlIds.has(id) && id !== 'home');
  assert.deepEqual(missing, [], 'A classList call targets an element missing from login.html');
});

test('shared shell tolerates the homepage element being absent on the separate login page', () => {
  assert.match(appJs, /function shell\(staff=false\)\{const home=\$\('#home'\);if\(home\)home\.classList\.add\('hidden'\)/);
  assert.match(appJs, /const appShell=\$\('#shell'\);if\(!appShell\)throw new Error/);
});

test('staff login does not show an OTP challenge', () => {
  assert.ok(appJs.includes("api('/admin/auth/login'"));
  assert.ok(appJs.includes("S.staff=await api('/admin/auth/me')"));
  assert.ok(!appJs.includes("staffMfaForm.id='staff-mfa'"));
});

test('Transfers screen uses the delegated collection handler without calling forEach on a single element', () => {
  assert.doesNotMatch(appJs, /(?<!\$)\$\('\[data-transfer-(?:mode|panel)\]'\)\.forEach/);
  assert.match(appJs, /if\(name==='transfers'\)\{\s*\$\('#view'\)\.innerHTML=await transfersView\(\);\s*\}/);
  assert.match(appJs, /if\(b\.hasAttribute\('data-transfer-mode'\)\)[\s\S]*?\$\$\('\[data-transfer-panel\]'\)\.forEach/);
});

test('static HTML, JavaScript and CSS assets are not cached across deployments', () => {
  const serverJs = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8');
  assert.match(serverJs, /maxAge:\s*0/);
  assert.match(serverJs, /setHeaders\(res, filePath\)[\s\S]*?Cache-Control', 'no-store'/);
});


test('customer and staff login pages request versioned transfer UI assets', () => {
  for (const html of [loginHtml, fs.readFileSync(path.join(root, 'public/staff-login.html'), 'utf8')]) {
    assert.match(html, /styles\.css\?v=20261211-transfer-pin-opay-v2/);
    assert.match(html, /app\.js\?v=20261211-transfer-pin-opay-v2/);
  }
});

test('international transfer screen exposes four guided stages, optional SWIFT, and no blocking provider warning', () => {
  assert.match(appJs, /steps\(\['Beneficiary','Bank details','Amount','Review'\]\)/);
  assert.match(appJs, /name="swiftCode" maxlength="11" placeholder="8 or 11 characters"/);
  assert.match(appJs, /data-transfer-step="4"[\s\S]*?Submit transfer/);
  assert.doesNotMatch(appJs, /International settlement is not connected yet/i);
});



test('staff login page preserves staff mode during session restoration', () => {
  const restore = appJs.slice(appJs.indexOf('async function restoreSession(){'), appJs.indexOf("\n$('[data-auth]')"));
  assert.match(restore, /const staffPage=location\.pathname\.startsWith\('\/staff\/'\)/);
  assert.match(restore, /S\.mode=staffPage\?'staff':'customer'/);
  assert.match(restore, /if\(staffPage\)\{[\s\S]*?api\('\/admin\/auth\/me'\)[\s\S]*?authScreen\('login'\);\s*return;/);
  assert.doesNotMatch(restore.slice(0, restore.indexOf("if(staffPage)")), /api\('\/session'\)/);
});

test('customer transactions open receipts with PNG download and native image sharing', () => {
  assert.match(appJs, /data-transaction-reference=/);
  assert.match(appJs, /openTransactionReceipt\(txRow\.dataset\.transactionReference\)/);
  assert.match(appJs, /api\('\/transactions\/'.*\/receipt/);
  assert.match(appJs, /data-receipt-download/);
  assert.match(appJs, /data-receipt-share/);
  assert.match(appJs, /canvas\.toDataURL\('image\/png'\)/);
  assert.match(appJs, /navigator\.share\(\{files:\[file\]/);
  assert.match(appJs, /data-receipt-close/);
  assert.match(appJs, /a\.download='ZenvoBank-receipt-/);
});


test('staff password login loads the permission-bearing profile before rendering admin controls', () => {
  assert.match(appJs, /S\.staff=await api\('\/admin\/auth\/me'\);shell\(true\);await view\('staff-overview'\)/);
});

test('customer admin detail retains delete, suspend, date editing and pending approval actions', () => {
  assert.match(appJs, /data-delete-customer=/);
  assert.match(appJs, /data-suspend-customer=/);
  assert.match(appJs, /data-save-effective-date=/);
  assert.match(appJs, /data-approve-pending-transaction=/);
  assert.match(appJs, /data-approve-international=/);
});

test('password reset emails link directly to the customer login recovery screen', () => {
  const resetService = fs.readFileSync(path.join(root, 'src/modules/auth/password-reset.service.js'), 'utf8');
  assert.match(resetService, /new URL\(config\.appBaseUrl\)\.origin\}\/login\?resetToken=/);
  assert.match(appJs, /resetToken&&!staffPage[\s\S]*?authScreen\('reset'\)/);
});

test('Super Admin has a protected administrator directory and email delivery test', () => {
  const adminRoutes = fs.readFileSync(path.join(root, 'src/modules/admin/admin.routes.js'), 'utf8');
  const mailer = fs.readFileSync(path.join(root, 'src/services/mailer.js'), 'utf8');
  assert.match(loginHtml, /data-view="staff-admins"/);
  assert.match(appJs, /api\('\/admin\/staff'\)/);
  assert.match(adminRoutes, /adminRouter\.get\('\/staff'[\s\S]*?isSuperAdmin\(req\.staff\)/);
  assert.match(adminRoutes, /adminRouter\.post\('\/email\/test'[\s\S]*?sendMail/);
  assert.match(mailer, /template === 'system-test'/);
});
