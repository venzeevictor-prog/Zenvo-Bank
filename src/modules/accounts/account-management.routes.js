import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { query, withTx } from '../../database/pool.js';
import { requireUser } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { audit } from '../../services/audit.js';
import { config } from '../../config/index.js';
import { badRequest, conflict, notFound, unprocessable } from '../../utils/errors.js';
import { openCustomerAccount, hashSecret } from '../auth/auth.service.js';
import { lookupRecipient } from '../transfers/internal.service.js';
import { hashToken, newToken } from '../../middleware/auth.js';

export const accountManagementRouter = Router();
const passwordResetLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 8, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'rate_limited', message: 'Too many password recovery attempts. Try again later.' } } });
const customer = Router();
customer.use(requireUser);

customer.post('/accounts', validate(z.object({ currency: z.string().length(3).transform(v => v.toUpperCase()) })), async (req, res) => {
  const account = await withTx(async client => {
    const user = (await client.query('SELECT status, email_verified_at FROM users WHERE id=$1 FOR UPDATE', [req.user.id])).rows[0];
    if (!user || user.status !== 'active' || !user.email_verified_at) throw unprocessable('account_not_eligible', 'Verify your email and activate your profile before opening another account');
    const currency = req.validated.currency;
    const enabled = (await client.query('SELECT code FROM currencies WHERE code=$1 AND enabled=true', [currency])).rows[0];
    if (!enabled) throw unprocessable('currency_unavailable', 'This currency is not currently available');
    const exists = (await client.query("SELECT id FROM customer_accounts WHERE user_id=$1 AND currency=$2 AND status <> 'closed'", [req.user.id, currency])).rows[0];
    if (exists) throw conflict('account_exists', 'You already have an open account in this currency');
    const created = await openCustomerAccount(client, req.user.id, currency);
    await client.query("UPDATE customer_accounts SET status='active' WHERE id=$1", [created.id]);
    await audit(client, { actorType:'customer', actorId:req.user.id, action:'account.currency_opened', entityType:'customer_account', entityId:created.id, ip:req.ip, details:{currency} });
    return { ...created, status:'active' };
  });
  res.status(201).json({ account });
});

customer.get('/available-currencies', async (_req, res) => {
  const { rows } = await query(
    `SELECT c.code, c.name, c.symbol, c.decimals FROM currencies c
     WHERE c.enabled=true ORDER BY c.code`);
  res.json({ currencies: rows });
});

customer.get('/beneficiaries', async (req, res) => {
  const { rows } = await query(
    'SELECT b.id, a.public_identifier AS account_identifier, b.label, p.full_name AS verified_name, a.currency, b.created_at FROM beneficiaries b JOIN customer_accounts a ON a.id=b.customer_account_id JOIN user_profiles p ON p.user_id=a.user_id WHERE b.user_id=$1 ORDER BY b.created_at DESC',
    [req.user.id]);
  res.json({ beneficiaries: rows });
});

customer.post('/beneficiaries', validate(z.object({
  accountIdentifier: z.string().regex(/^ZB\\d{10}$/),
  label: z.string().trim().min(2).max(60),
})), async (req, res) => {
  const found = await lookupRecipient(req.validated.accountIdentifier);
  const recipient = (await query("SELECT id, user_id, currency, public_identifier FROM customer_accounts WHERE public_identifier=$1 AND status='active'", [req.validated.accountIdentifier])).rows[0];
  if (!recipient) throw notFound('Recipient not found');
  if (recipient.user_id === req.user.id) throw unprocessable('own_account', 'You cannot save your own account as a beneficiary');
  const { rows } = await query(
    `INSERT INTO beneficiaries (user_id, customer_account_id, label)
     VALUES ($1,$2,$3)
     ON CONFLICT (user_id, customer_account_id) DO UPDATE SET label=EXCLUDED.label, updated_at=now()
     RETURNING id, customer_account_id, label, created_at`,
    [req.user.id, recipient.id, req.validated.label]);
  rows[0].account_identifier = recipient.public_identifier;
  rows[0].verified_name = found.name;
  rows[0].currency = recipient.currency;
  await query("INSERT INTO audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip) VALUES ('customer',$1,'beneficiary.saved','beneficiary',$2,$3)", [req.user.id, rows[0].id, req.ip]);
  res.status(201).json({ beneficiary: rows[0] });
});

customer.delete('/beneficiaries/:id', validate(z.object({ id: z.uuid() }), 'params'), async (req, res) => {
  const { rowCount } = await query('DELETE FROM beneficiaries WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
  if (!rowCount) throw notFound('Beneficiary not found');
  await query("INSERT INTO audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip) VALUES ('customer',$1,'beneficiary.removed','beneficiary',$2,$3)", [req.user.id, req.params.id, req.ip]);
  res.status(204).end();
});

customer.get('/sessions', async (req, res) => {
  const { rows } = await query(
    `SELECT id, user_agent, ip, created_at, expires_at, revoked_at,
      (id=$2) AS current FROM user_sessions
     WHERE kind='customer' AND user_id=$1 ORDER BY created_at DESC LIMIT 50`,
    [req.user.id, req.user.session_id]);
  res.json({ sessions: rows });
});

customer.delete('/sessions/:id', validate(z.object({ id: z.uuid() }), 'params'), async (req, res) => {
  const { rowCount } = await query(
    "UPDATE user_sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND kind='customer' AND revoked_at IS NULL",
    [req.params.id, req.user.id]);
  if (!rowCount) throw notFound('Active session not found');
  res.status(204).end();
});

customer.post('/sessions/revoke-others', async (req, res) => {
  const result = await query(
    "UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND kind='customer' AND revoked_at IS NULL AND id<>$2",
    [req.user.id, req.user.session_id]);
  res.json({ revoked: result.rowCount });
});

// Password reset request deliberately returns the same response for known and unknown addresses.
accountManagementRouter.post('/auth/password/forgot', passwordResetLimiter, validate(z.object({ email: z.email().max(254) })), async (req, res) => {
  const email = req.validated.email.toLowerCase();
  const user = (await query("SELECT id,email FROM users WHERE lower(email)=lower($1) AND deleted_at IS NULL AND status <> 'closed'", [email])).rows[0];
  let devToken;
  if (user) {
    devToken = newToken();
    await withTx(async client => {
      await client.query('UPDATE password_reset_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [user.id]);
      await client.query("INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1,$2,now()+interval '30 minutes')", [user.id, hashToken(devToken)]);
      await audit(client, { actorType:'system', action:'customer.password_reset_requested', entityType:'user', entityId:user.id, ip:req.ip });
    });
  }
  const response = { message:'If an account exists for that email, password reset instructions will be sent.' };
  if (user && config.exposeDevTokens) response.devResetToken = devToken;
  res.json(response);
});

accountManagementRouter.post('/auth/password/reset', passwordResetLimiter, validate(z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(12).max(128),
})), async (req, res) => {
  const passwordHash = await hashSecret(req.validated.password);
  await withTx(async client => {
    const token = (await client.query(
      'SELECT id,user_id FROM password_reset_tokens WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now() FOR UPDATE',
      [hashToken(req.validated.token)])).rows[0];
    if (!token) throw badRequest('invalid_reset_token', 'Password reset link is invalid or expired');
    await client.query('UPDATE password_reset_tokens SET used_at=now() WHERE id=$1', [token.id]);
    await client.query('UPDATE users SET password_hash=$2, failed_logins=0, locked_until=NULL, updated_at=now() WHERE id=$1', [token.user_id, passwordHash]);
    await client.query("UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1 AND kind='customer' AND revoked_at IS NULL", [token.user_id]);
    await audit(client, { actorType:'customer', actorId:token.user_id, action:'customer.password_reset_completed', entityType:'user', entityId:token.user_id, ip:req.ip });
  });
  res.json({ reset:true, message:'Password updated. Sign in again on your devices.' });
});

accountManagementRouter.use(['/accounts', '/available-currencies', '/beneficiaries', '/sessions'], customer);
