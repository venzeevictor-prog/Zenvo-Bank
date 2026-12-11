import express from 'express';
import { Router } from 'express';
import { z } from 'zod';
import { query, withTx } from '../../database/pool.js';
import { requireUser } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { badRequest, conflict, notFound, unprocessable } from '../../utils/errors.js';
import { formatDb } from '../../utils/money.js';
import { getBalances, publicBalances } from '../ledger/ledger.service.js';
import { setPin, verifyPin } from '../auth/auth.service.js';
import * as passwordReset from '../auth/password-reset.service.js';
import { audit } from '../../services/audit.js';

export const publicRouter = Router();
publicRouter.get('/available-currencies', async (_req, res) => {
  const { rows } = await query('SELECT code, name, symbol, decimals FROM currencies WHERE enabled = true ORDER BY code');
  res.json({ currencies: rows });
});
publicRouter.get('/currencies', async (_req, res) => {
  const { rows } = await query('SELECT code, name, symbol, decimals FROM currencies WHERE enabled = true ORDER BY code');
  res.json({ currencies: rows });
});
publicRouter.get('/countries', async (_req, res) => {
  const { rows } = await query(
    `SELECT code, name, calling_code, default_currency FROM countries WHERE onboarding_enabled ORDER BY name`);
  res.json({ countries: rows });
});

export const customerRouter = Router();
customerRouter.use(requireUser);

const page = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0) });
const maskName = (n) => n.split(/\s+/).map(p => p[0] + '*'.repeat(Math.max(2, p.length - 1))).join(' ');

customerRouter.get('/session', async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.email, u.status, u.country_code, u.preferred_language, u.display_currency, u.kyc_status,
            u.email_verified_at IS NOT NULL AS email_verified, u.tx_pin_hash IS NOT NULL AS has_pin, u.must_change_password, p.full_name
       FROM users u JOIN user_profiles p ON p.user_id = u.id WHERE u.id = $1`, [req.user.id]);
  res.json(rows[0]);
});

customerRouter.get('/me', async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.email, u.status, u.country_code, u.preferred_language, u.display_currency, u.kyc_status,
            u.email_verified_at IS NOT NULL AS email_verified, u.tx_pin_hash IS NOT NULL AS has_pin, u.must_change_password, p.full_name, p.profile_photo_updated_at
       FROM users u JOIN user_profiles p ON p.user_id = u.id WHERE u.id = $1`, [req.user.id]);
  res.json(rows[0]);
});

customerRouter.get('/me/profile-photo', async (req, res) => {
  const photo = (await query('SELECT profile_photo_data, profile_photo_mime FROM user_profiles WHERE user_id=$1', [req.user.id])).rows[0];
  if (!photo?.profile_photo_data) throw notFound('Profile picture not found');
  res.set('Content-Type', photo.profile_photo_mime).set('Cache-Control', 'private, no-store').set('X-Content-Type-Options', 'nosniff').send(photo.profile_photo_data);
});

customerRouter.put('/me/profile-photo', express.raw({ type: '*/*', limit: '3mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length < 1) throw badRequest('empty_photo', 'Choose a profile picture first');
  const mime = String(req.get('content-type') || '').split(';')[0].toLowerCase();
  const data = req.body;
  const valid = {
    'image/jpeg': data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
    'image/png': data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])),
    'image/webp': data.length >= 12 && data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP'
  };
  if (!Object.hasOwn(valid, mime) || !valid[mime]) throw badRequest('invalid_profile_photo', 'Use a valid JPEG, PNG or WebP image');
  await withTx(async client => {
    await client.query('UPDATE user_profiles SET profile_photo_data=$2, profile_photo_mime=$3, profile_photo_updated_at=now() WHERE user_id=$1', [req.user.id, data, mime]);
    await audit(client, { actorType: 'customer', actorId: req.user.id, action: 'customer.profile_photo_updated', entityType: 'user', entityId: req.user.id, ip: req.ip, details: { mime, bytes: data.length } });
  });
  const updated = (await query('SELECT profile_photo_updated_at FROM user_profiles WHERE user_id=$1', [req.user.id])).rows[0];
  res.json({ updated: true, profile_photo_updated_at: updated.profile_photo_updated_at });
});

customerRouter.post('/me/pin', validate(z.object({ password: z.string().min(1), pin: z.string().regex(/^\d{6}$/) })), async (req, res) => {
  await setPin(req.user.id, req.validated.password, req.validated.pin);
  res.status(204).end();
});

customerRouter.post('/me/pin/verify', validate(z.object({ pin: z.string().regex(/^\\d{6}$/) })), async (req, res) => {
  await verifyPin(req.user.id, req.validated.pin);
  res.json({ verified: true });
});

customerRouter.get('/accounts', async (req, res) => {
  const { rows } = await query(
    `SELECT id, public_identifier, currency, status, created_at FROM customer_accounts WHERE user_id = $1 AND status <> 'closed' ORDER BY created_at`, [req.user.id]);
  const accounts = [];
  for (const a of rows) accounts.push({ ...a, balances: publicBalances(await getBalances({ query }, a.id)) });
  res.json({ accounts });
});

async function ownAccount(req) {
  const { rows } = await query('SELECT * FROM customer_accounts WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
  if (!rows[0]) throw notFound('Account not found'); // 404 (not 403) so ids of other customers' accounts are not revealed
  return rows[0];
}
customerRouter.get('/accounts/:id', async (req, res) => {
  const a = await ownAccount(req);
  res.json({ id: a.id, public_identifier: a.public_identifier, currency: a.currency, status: a.status,
    balances: publicBalances(await getBalances({ query }, a.id)) });
});

customerRouter.get('/accounts/:id/transactions', validate(page, 'query'), async (req, res) => {
  const a = await ownAccount(req);
  const dec = (await query('SELECT decimals FROM currencies WHERE code = $1', [a.currency])).rows[0].decimals;
  const { limit, offset } = req.validatedQuery;
  const { rows } = await query(
    `SELECT t.reference, t.type, t.status, t.description, t.currency, COALESCE(t.effective_at, t.created_at) AS created_at,
            CASE p.direction WHEN 'C' THEN 'credit' ELSE 'debit' END AS direction, p.amount
       FROM ledger_postings p
       JOIN journal_entries j ON j.id = p.journal_entry_id
       JOIN financial_transactions t ON t.id = j.financial_transaction_id
      WHERE p.ledger_account_id = $1 ORDER BY COALESCE(t.effective_at, t.created_at) DESC, t.created_at DESC LIMIT $2 OFFSET $3`, [a.ledger_account_id, limit, offset]);
  res.json({ transactions: rows.map(r => ({ ...r, amount: formatDb(r.amount, dec) })), limit, offset });
});

async function ownTransaction(req) {
  const { rows } = await query(
    `SELECT t.*, COALESCE(t.effective_at, t.created_at) AS display_date, c.decimals, fa.user_id AS from_user, ta.user_id AS to_user,
            fa.public_identifier AS from_ident, ta.public_identifier AS to_ident,
            (SELECT full_name FROM user_profiles WHERE user_id = fa.user_id) AS from_name,
            (SELECT full_name FROM user_profiles WHERE user_id = ta.user_id) AS to_name,
            (SELECT beneficiary_name FROM international_transfer_requests ir WHERE ir.financial_transaction_id=t.id) AS international_beneficiary_name,
            (SELECT beneficiary_iban FROM international_transfer_requests ir WHERE ir.financial_transaction_id=t.id) AS international_beneficiary_iban,
            (SELECT bank_name FROM international_transfer_requests ir WHERE ir.financial_transaction_id=t.id) AS international_bank_name
       FROM financial_transactions t
       JOIN currencies c ON c.code = t.currency
       LEFT JOIN customer_accounts fa ON fa.id = t.from_account_id
       LEFT JOIN customer_accounts ta ON ta.id = t.to_account_id
      WHERE t.reference = $1 AND (fa.user_id = $2 OR ta.user_id = $2)`, [req.params.reference, req.user.id]);
  if (!rows[0]) throw notFound('Transaction not found');
  return rows[0];
}
function shape(t, userId) {
  const outgoing = t.from_user === userId;
  const cp = outgoing
    ? (t.international_beneficiary_name
      ? { name: t.international_beneficiary_name, ident: t.international_beneficiary_iban, bank: t.international_bank_name }
      : { name: t.to_name, ident: t.to_ident })
    : { name: t.from_name, ident: t.from_ident };
  return {
    reference: t.reference, type: t.type, status: t.status,
    direction: outgoing ? 'debit' : 'credit',
    amount: formatDb(t.amount, t.decimals), currency: t.currency, fee: formatDb('0', t.decimals),
    description: t.description, created_at: t.display_date,
    counterparty: cp.name ? {
      name: maskName(cp.name),
      account: cp.ident ? (cp.ident.length === 10 && /^\d{10}$/.test(cp.ident) ? cp.ident.slice(0, 3) + '****' + cp.ident.slice(-3) : cp.ident.slice(0, 4) + '••••' + cp.ident.slice(-4)) : undefined,
      bank: cp.bank
    } : { name: 'ZenvoBank' },
  };
}
customerRouter.get('/transactions/:reference', async (req, res) => {
  res.json(shape(await ownTransaction(req), req.user.id));
});
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
customerRouter.get('/transactions/:reference/receipt', async (req, res) => {
  const r = shape(await ownTransaction(req), req.user.id);
  if (req.query.format !== 'html') { const { is_test, ...receipt } = r; return res.json({ receipt: { issuer: 'ZenvoBank', ...receipt } }); }
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Receipt ${esc(r.reference)}</title>
<h1>ZenvoBank</h1>
<table><tr><th>Reference</th><td>${esc(r.reference)}</td></tr><tr><th>Type</th><td>${esc(r.type)}</td></tr>
<tr><th>Status</th><td>${esc(r.status)}</td></tr><tr><th>Amount</th><td>${esc(r.amount)} ${esc(r.currency)} (${esc(r.direction)})</td></tr>
<tr><th>Fee</th><td>${esc(r.fee)} ${esc(r.currency)}</td></tr><tr><th>Counterparty</th><td>${esc(r.counterparty.name)} ${esc(r.counterparty.account ?? '')}</td></tr>
<tr><th>Date (UTC)</th><td>${esc(new Date(r.created_at).toISOString())}</td></tr></table>`);
});


/* ---------- Phase 1: account management ---------- */
customerRouter.post('/me/display-currency', validate(z.object({ currency: z.string().length(3).transform(v => v.toUpperCase()) })), async (req, res) => {
  await withTx(async (client) => {
    const { rows } = await client.query("SELECT 1 FROM customer_accounts WHERE user_id = $1 AND currency = $2 AND status = 'active'", [req.user.id, req.validated.currency]);
    if (!rows[0]) throw unprocessable('currency_account_required', 'Open an active account in this currency first');
    await client.query('UPDATE users SET display_currency = $2, updated_at = now() WHERE id = $1', [req.user.id, req.validated.currency]);
    await audit(client, { actorType: 'customer', actorId: req.user.id, action: 'customer.display_currency_changed',
      entityType: 'user', entityId: req.user.id, ip: req.ip, details: { currency: req.validated.currency } });
  });
  res.json({ displayCurrency: req.validated.currency });
});

/* ---------- Phase 1: saved internal beneficiaries ---------- */
customerRouter.get('/beneficiaries', async (req, res) => {
  const { rows } = await query(
    `SELECT b.id, b.label, a.public_identifier, a.currency, a.status, p.full_name
       FROM beneficiaries b JOIN customer_accounts a ON a.id = b.customer_account_id
       JOIN user_profiles p ON p.user_id = a.user_id WHERE b.user_id = $1 ORDER BY b.created_at DESC`, [req.user.id]);
  res.json({ beneficiaries: rows.map(b => ({ id: b.id, label: b.label, account_identifier: b.public_identifier, currency: b.currency, status: b.status, verified_name: maskName(b.full_name) })) });
});
customerRouter.post('/beneficiaries', validate(z.object({
  accountIdentifier: z.string().regex(/^\d{10}$/),
  label: z.string().trim().min(2).max(60),
})), async (req, res) => {
  const beneficiary = await withTx(async (client) => {
    const target = (await client.query(
      `SELECT a.id, a.user_id, a.public_identifier, a.currency, p.full_name
         FROM customer_accounts a JOIN user_profiles p ON p.user_id = a.user_id
        WHERE a.public_identifier = $1 AND a.status = 'active'`,
      [req.validated.accountIdentifier])).rows[0];
    if (!target) throw notFound('Active recipient account not found');
    if (target.user_id === req.user.id) throw unprocessable('own_account', 'You cannot save your own account as a beneficiary');
    const { rows } = await client.query(
      `INSERT INTO beneficiaries (user_id, customer_account_id, label)
       VALUES ($1,$2,$3)
       ON CONFLICT (user_id, customer_account_id)
       DO UPDATE SET label = EXCLUDED.label, updated_at = now()
       RETURNING id, label, created_at`,
      [req.user.id, target.id, req.validated.label]);
    await audit(client, { actorType: 'customer', actorId: req.user.id, action: 'customer.beneficiary_saved',
      entityType: 'beneficiary', entityId: rows[0].id, ip: req.ip, details: { currency: target.currency } });
    return { ...rows[0], accountIdentifier: target.public_identifier, account_identifier: target.public_identifier,
      currency: target.currency, name: maskName(target.full_name), verified_name: maskName(target.full_name) };
  });
  res.status(201).json({ beneficiary });
});
customerRouter.delete('/beneficiaries/:id', async (req, res) => {
  if (!z.uuid().safeParse(req.params.id).success) throw notFound('Beneficiary not found');
  await withTx(async (client) => {
    const { rowCount } = await client.query('DELETE FROM beneficiaries WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (!rowCount) throw notFound('Beneficiary not found');
    await audit(client, { actorType: 'customer', actorId: req.user.id, action: 'customer.beneficiary_removed',
      entityType: 'beneficiary', entityId: req.params.id, ip: req.ip });
  });
  res.status(204).end();
});

/* ---------- Phase 1: session and password security ---------- */
customerRouter.get('/sessions', async (req, res) => {
  const { rows } = await query(`SELECT id, ip, user_agent, created_at, expires_at, revoked_at
    FROM user_sessions WHERE kind = 'customer' AND user_id = $1 AND expires_at > now()
    ORDER BY created_at DESC LIMIT 50`, [req.user.id]);
  res.json({ sessions: rows.map(s => ({ ...s, current: s.id === req.user.session_id })) });
});
customerRouter.post('/sessions/revoke-others', async (req, res) => {
  const revoked = await withTx(async (client) => {
    const { rowCount } = await client.query(
      "UPDATE user_sessions SET revoked_at = now() WHERE kind = 'customer' AND user_id = $1 AND id <> $2 AND revoked_at IS NULL AND expires_at > now()",
      [req.user.id, req.user.session_id]);
    await audit(client, { actorType: 'customer', actorId: req.user.id, action: 'customer.other_sessions_revoked',
      entityType: 'user', entityId: req.user.id, ip: req.ip, details: { count: rowCount } });
    return rowCount;
  });
  res.json({ revoked });
});
customerRouter.delete('/sessions/:id', async (req, res) => {
  if (!z.uuid().safeParse(req.params.id).success) throw notFound('Session not found');
  if (req.params.id === req.user.session_id) throw badRequest('current_session', 'Use Sign out to end the current session');
  await withTx(async (client) => {
    const { rowCount } = await client.query("UPDATE user_sessions SET revoked_at = now() WHERE id = $1 AND kind = 'customer' AND user_id = $2 AND revoked_at IS NULL",
      [req.params.id, req.user.id]);
    if (!rowCount) throw notFound('Active session not found');
    await audit(client, { actorType: 'customer', actorId: req.user.id, action: 'customer.session_revoked',
      entityType: 'user_session', entityId: req.params.id, ip: req.ip });
  });
  res.status(204).end();
});
customerRouter.post('/me/password', validate(z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(12).max(128) })), async (req, res) => {
  res.json(await passwordReset.changePassword(req.user.id, req.validated.currentPassword, req.validated.newPassword, req.user.session_id, req.ip));
});

customerRouter.get('/notifications', validate(page, 'query'), async (req, res) => {
  const { limit, offset } = req.validatedQuery;
  const { rows } = await query(
    'SELECT id, type, title, body, created_at, read_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3', [req.user.id, limit, offset]);
  res.json({ notifications: rows, limit, offset });
});
