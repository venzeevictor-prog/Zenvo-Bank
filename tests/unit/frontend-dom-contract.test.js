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

test('staff MFA form exists before any login flow can display it', () => {
  assert.match(appJs, /staffMfaForm\.id='staff-mfa'[\s\S]*?\$\('#login-otp'\)\.after\(staffMfaForm\)[\s\S]*?restoreSession\(\);/);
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
    assert.match(html, /styles\.css\?v=20261206-transaction-receipts-v1/);
    assert.match(html, /app\.js\?v=20261206-transaction-receipts-v1/);
  }
});

test('international transfer screen exposes four guided stages, optional SWIFT, and no blocking provider warning', () => {
  assert.match(appJs, /steps\(\['Beneficiary','Bank details','Amount','Review'\]\)/);
  assert.match(appJs, /name="swiftCode" maxlength="11" placeholder="8 or 11 characters"/);
  assert.match(appJs, /data-transfer-step="4"[\s\S]*?Submit transfer/);
  assert.doesNotMatch(appJs, /International settlement is not connected yet/i);
});


test('staff login page preserves staff mode during session restoration', () => {
  const restore = appJs.slice(appJs.indexOf('async function restoreSession(){'), appJs.indexOf("\\n$$('[data-auth]')"));
  assert.match(restore, /const staffPage=location\.pathname\.startsWith\('\/staff\/'\)/);
  assert.match(restore, /S\.mode=staffPage\?'staff':'customer'/);
  assert.match(restore, /if\(staffPage\)\{[\s\S]*?api\('\/admin\/auth\/me'\)[\s\S]*?authScreen\('login'\);return;/);
  assert.doesNotMatch(restore.slice(0, restore.indexOf("if(staffPage)")), /api\('\/session'\)/);
});


test('customer transactions open receipts with PNG download and native image sharing', () => {
  assert.match(appJs, /data-transaction-reference=/);
  assert.match(appJs, /openTransactionReceipt\(txRow\.dataset\.transactionReference\)/);
  assert.match(appJs, /\/transactions\/'.*\/receipt/);
  assert.match(appJs, /data-receipt-download/);
  assert.match(appJs, /data-receipt-share/);
  assert.match(appJs, /canvas\.toBlob/);
  assert.match(appJs, /navigator\.share\(\{files:\[file\]/);
  assert.match(appJs, /a\.download='ZenvoBank-receipt-/);
});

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

test('staff MFA form exists before any login flow can display it', () => {
  assert.match(appJs, /staffMfaForm\.id='staff-mfa'[\s\S]*?\$\('#login-otp'\)\.after\(staffMfaForm\)[\s\S]*?restoreSession\(\);/);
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
    assert.match(html, /styles\.css\?v=20261206-transaction-receipts-v1/);
    assert.match(html, /app\.js\?v=20261206-transaction-receipts-v1/);
  }
});

test('international transfer screen exposes four guided stages, optional SWIFT, and no blocking provider warning', () => {
  assert.match(appJs, /steps\(\['Beneficiary','Bank details','Amount','Review'\]\)/);
  assert.match(appJs, /name="swiftCode" maxlength="11" placeholder="8 or 11 characters"/);
  assert.match(appJs, /data-transfer-step="4"[\s\S]*?Submit transfer/);
  assert.doesNotMatch(appJs, /International settlement is not connected yet/i);
});


test('staff login page preserves staff mode during session restoration', () => {
  const restore = appJs.slice(appJs.indexOf('async function restoreSession(){'), appJs.indexOf("\\n$$('[data-auth]')"));
  assert.match(restore, /const staffPage=location\.pathname\.startsWith\('\/staff\/'\)/);
  assert.match(restore, /S\.mode=staffPage\?'staff':'customer'/);
  assert.match(restore, /if\(staffPage\)\{[\s\S]*?api\('\/admin\/auth\/me'\)[\s\S]*?authScreen\('login'\);return;/);
  assert.doesNotMatch(restore.slice(0, restore.indexOf("if(staffPage)")), /api\('\/session'\)/);
});


test('customer transactions open receipts with PNG download and native image sharing', () => {
  assert.match(appJs, /data-transaction-reference=/);
  assert.match(appJs, /openTransactionReceipt\(txRow\.dataset\.transactionReference\)/);
  assert.match(appJs, /\/transactions\/'.*\/receipt/);
  assert.match(appJs, /data-receipt-download/);
  assert.match(appJs, /data-receipt-share/);
  assert.match(appJs, /canvas\.toBlob/);
  assert.match(appJs, /navigator\.share\(\{files:\[file\]/);
  assert.match(appJs, /a\.download='ZenvoBank-receipt-/);
});

test('customer transactions open receipts with PNG download and native image sharing', () => {
  assert.match(appJs, /data-transaction-reference=/);
  assert.match(appJs, /openTransactionReceipt\\(txRow\\.dataset\\.transactionReference\\)/);
  assert.match(appJs, /api\\('\\/transactions\\/'.*\\/receipt/);
  assert.match(appJs, /data-receipt-download/);
  assert.match(appJs, /data-receipt-share/);
  assert.match(appJs, /canvas\\.toDataURL\\('image\\/png'\\)/);
  assert.match(appJs, /navigator\\.share\\(\\{files:\\[file\\]/);
  assert.match(appJs, /data-receipt-close/);
  assert.match(appJs, /a\\.download='ZenvoBank-receipt-/);
});
