import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const appJs = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const loginHtml = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');

test('login page contains every statically referenced classList element', () => {
  const htmlIds = new Set([...loginHtml.matchAll(/\\bid=["']([^"']+)["']/g)].map(match => match[1]));
  const selectors = [...appJs.matchAll(/\\$\\('#([A-Za-z0-9_-]+)'\\)\\.classList\\.(?:add|remove|toggle)\\(/g)].map(match => match[1]);
  const missing = [...new Set(selectors)].filter(id => !htmlIds.has(id) && id !== 'home');
  assert.deepEqual(missing, [], 'A classList call targets an element missing from login.html');
});

test('shared shell tolerates the homepage element being absent on the separate login page', () => {
  assert.match(appJs, /function shell\\(staff=false\\)\\{const home=\\$\\('#home'\\);if\\(home\\)home\\.classList\\.add\\('hidden'\\)/);
  assert.match(appJs, /const appShell=\\$\\('#shell'\\);if\\(!appShell\\)throw new Error/);
});

test('staff MFA form exists before any login flow can display it', () => {
  assert.match(appJs, /staffMfaForm\\.id='staff-mfa'[\\s\\S]*?\\$\\('#login-otp'\\)\\.after\\(staffMfaForm\\)[\\s\\S]*?restoreSession\\(\\);/);
});
