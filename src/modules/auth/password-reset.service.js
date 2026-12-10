import { query, withTx } from '../../database/pool.js';
import argon2 from 'argon2';
import { audit } from '../../services/audit.js';
import { sendMail } from '../../services/mailer.js';
import { config } from '../../config/index.js';
import { unauthorized, unprocessable } from '../../utils/errors.js';
import { hashToken, newToken } from '../../middleware/auth.js';
import { hashSecret } from './auth.service.js';

/**
 * Always returns the same public response to avoid account enumeration.
 * A real delivery provider must be configured before production use.
 */
export async function requestPasswordReset(email, ip) {
  const result = await withTx(async (client) => {
    const { rows } = await client.query(
      `SELECT id, email, status FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL`,
      [email.trim()]);
    if (!rows[0] || rows[0].status === 'closed') return null;
    const token = newToken();
    await client.query(
      `UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`,
      [rows[0].id]);
    await client.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, now() + interval '30 minutes')`,
      [rows[0].id, hashToken(token)]);
    await audit(client, { actorType: 'customer', actorId: rows[0].id,
      action: 'customer.password_reset_requested', entityType: 'user', entityId: rows[0].id, ip });
    return { email: rows[0].email, token };
  });
  if (result) await sendMail({ to: result.email, template: 'password-reset', data: { resetUrl: `${new URL(config.appBaseUrl).origin}/login?resetToken=${encodeURIComponent(result.token)}` } });
  return { message: 'If an account exists for that email, password reset instructions will be sent.', ...(result && config.exposeDevTokens ? { devResetToken: result.token } : {}) };
}

export async function resetPassword(token, password, ip) {
  return withTx(async (client) => {
    const { rows } = await client.query(
      `SELECT id, user_id FROM password_reset_tokens
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
        FOR UPDATE`, [hashToken(token)]);
    if (!rows[0]) throw unprocessable('invalid_reset_token', 'Password reset link is invalid or expired');
    const tokenRow = rows[0];
    const passwordHash = await hashSecret(password);
    await client.query(
      `UPDATE users SET password_hash = $2, must_change_password = false, failed_logins = 0, locked_until = NULL, updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL`, [tokenRow.user_id, passwordHash]);
    await client.query('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [tokenRow.user_id]);
    await client.query(`UPDATE user_sessions SET revoked_at = now()
      WHERE kind = 'customer' AND user_id = $1 AND revoked_at IS NULL`, [tokenRow.user_id]);
    await audit(client, { actorType: 'customer', actorId: tokenRow.user_id,
      action: 'customer.password_reset_completed', entityType: 'user', entityId: tokenRow.user_id, ip });
    return { reset: true, sessionsRevoked: true };
  });
}

export async function changePassword(userId, currentPassword, newPassword, currentSessionId, ip) {
  const { rows } = await query(
    'SELECT password_hash FROM users WHERE id = $1 AND deleted_at IS NULL', [userId]);
  if (!rows[0] || !(await argon2.verify(rows[0].password_hash, currentPassword).catch(() => false))) {
    throw unauthorized('Current password is incorrect');
  }
  const passwordHash = await hashSecret(newPassword);
  await withTx(async (client) => {
    await client.query('UPDATE users SET password_hash = $2, must_change_password = false, failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1', [userId, passwordHash]);
    await client.query('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [userId]);
    await client.query(`UPDATE user_sessions SET revoked_at = now()
      WHERE kind = 'customer' AND user_id = $1 AND id <> $2 AND revoked_at IS NULL`, [userId, currentSessionId]);
    await audit(client, { actorType: 'customer', actorId: userId, action: 'customer.password_changed',
      entityType: 'user', entityId: userId, ip });
  });
  return { changed: true, otherSessionsRevoked: true };
}
