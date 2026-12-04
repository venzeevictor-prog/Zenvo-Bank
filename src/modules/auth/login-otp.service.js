import crypto from 'node:crypto';
import { query, withTx } from '../../database/pool.js';
import { audit } from '../../services/audit.js';
import { sendMail } from '../../services/mailer.js';
import { config } from '../../config/index.js';
import { AppError, unauthorized } from '../../utils/errors.js';
import { hashToken, newToken } from '../../middleware/auth.js';
import { createSession } from './auth.service.js';

const RESEND_SECONDS = 60;
const MAX_ATTEMPTS = 5;
const code = () => String(crypto.randomInt(100000, 1000000));

export async function createLoginChallenge(user, ip, userAgent) {
  const challengeId = newToken();
  const otp = code();
  await withTx(async (client) => {
    await client.query("UPDATE customer_login_otp_challenges SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [user.id]);
    await client.query(
      `INSERT INTO customer_login_otp_challenges (user_id, challenge_hash, otp_hash, expires_at, last_sent_at, ip, user_agent)
       VALUES ($1,$2,$3,now() + interval '10 minutes',now(),$4,$5)`,
      [user.id, hashToken(challengeId), hashToken(otp), ip || null, (userAgent || '').slice(0, 300)]);
    await audit(client, { actorType: 'customer', actorId: user.id, action: 'customer.login_otp_requested', entityType: 'user', entityId: user.id, ip });
  });
  const delivery = await sendMail({ to: user.email, template: 'login-otp', data: { code: otp } });
  if (!delivery.sent && config.isProd) {
    await query("UPDATE customer_login_otp_challenges SET used_at = now() WHERE challenge_hash = $1 AND used_at IS NULL", [hashToken(challengeId)]);
    throw new AppError(503, 'otp_delivery_failed', 'We could not send your verification code. Check the email delivery configuration and try again.');
  }
  return { otpRequired: true, challengeId, ...(config.exposeDevTokens ? { devOtp: otp } : {}) };
}

export async function resendLoginOtp(challengeId) {
  const otp = code();
  const result = await withTx(async (client) => {
    const { rows } = await client.query(
      `SELECT c.id, c.user_id, c.last_sent_at, u.email FROM customer_login_otp_challenges c
        JOIN users u ON u.id = c.user_id
       WHERE c.challenge_hash = $1 AND c.used_at IS NULL AND c.expires_at > now()
       FOR UPDATE OF c`, [hashToken(challengeId)]);
    const challenge = rows[0];
    if (!challenge) return { invalid: true };
    if (Date.now() - new Date(challenge.last_sent_at).getTime() < RESEND_SECONDS * 1000) {
      return { cooldown: Math.ceil(RESEND_SECONDS - (Date.now() - new Date(challenge.last_sent_at).getTime()) / 1000) };
    }
    await client.query(
      `UPDATE customer_login_otp_challenges SET otp_hash = $2, attempts = 0,
         expires_at = now() + interval '10 minutes', last_sent_at = now() WHERE id = $1`,
      [challenge.id, hashToken(otp)]);
    return { email: challenge.email, userId: challenge.user_id };
  });
  if (result.invalid) throw unauthorized('Login verification request is invalid or expired');
  if (result.cooldown) throw new AppError(429, 'otp_resend_cooldown', `Wait ${result.cooldown} seconds before requesting another code`);
  const delivery = await sendMail({ to: result.email, template: 'login-otp', data: { code: otp } });
  if (!delivery.sent && config.isProd) {
    await query("UPDATE customer_login_otp_challenges SET used_at = now() WHERE challenge_hash = $1 AND used_at IS NULL", [hashToken(challengeId)]);
    throw new AppError(503, 'otp_delivery_failed', 'We could not deliver the new verification code. Sign in again and retry.');
  }
  return { sent: true, ...(config.exposeDevTokens ? { devOtp: otp } : {}) };
}

export async function verifyLoginOtp({ challengeId, otp }, ip, userAgent) {
  const result = await withTx(async (client) => {
    const { rows } = await client.query(
      `SELECT c.*, u.email, u.status, u.must_change_password
         FROM customer_login_otp_challenges c JOIN users u ON u.id = c.user_id
        WHERE c.challenge_hash = $1 AND c.used_at IS NULL AND c.expires_at > now()
        FOR UPDATE OF c`, [hashToken(challengeId)]);
    const challenge = rows[0];
    if (!challenge || challenge.attempts >= MAX_ATTEMPTS) return { invalid: true };
    if (hashToken(String(otp)) !== challenge.otp_hash) {
      await client.query('UPDATE customer_login_otp_challenges SET attempts = attempts + 1 WHERE id = $1', [challenge.id]);
      return { invalid: true };
    }
    await client.query('UPDATE customer_login_otp_challenges SET used_at = now() WHERE id = $1', [challenge.id]);
    return { user: { id: challenge.user_id, email: challenge.email, status: challenge.status, mustChangePassword: Boolean(challenge.must_change_password) } };
  });
  if (result.invalid) throw unauthorized('Verification code is invalid, expired or has exceeded its attempts');
  const session = await createSession('customer', result.user.id, ip, userAgent, config.sessionTtlHours);
  await query(`INSERT INTO audit_logs (actor_type, actor_id, action, ip) VALUES ('customer',$1,'customer.login',$2)`, [result.user.id, ip]);
  return { user: result.user, session };
}
