import crypto from 'node:crypto';
import { query, withTx } from '../../database/pool.js';
import { audit } from '../../services/audit.js';
import { sendMail } from '../../services/mailer.js';
import { config } from '../../config/index.js';
import { AppError, unauthorized } from '../../utils/errors.js';
import { hashToken, newToken } from '../../middleware/auth.js';

const MAX_ATTEMPTS = 5;
const RESEND_SECONDS = 60;
const makeCode = () => String(crypto.randomInt(100000, 1000000));

export async function createStaffLoginChallenge(staff, ip, userAgent) {
  const challengeId = newToken();
  const otp = makeCode();
  await withTx(async client => {
    await client.query('UPDATE staff_login_otp_challenges SET used_at = now() WHERE staff_id = $1 AND used_at IS NULL', [staff.id]);
    await client.query(`INSERT INTO staff_login_otp_challenges
      (staff_id, challenge_hash, otp_hash, expires_at, last_sent_at, ip, user_agent)
      VALUES ($1,$2,$3,now() + interval '10 minutes',now(),$4,$5)`,
      [staff.id, hashToken(challengeId), hashToken(otp), ip || null, (userAgent || '').slice(0,300)]);
    await audit(client, { actorType: 'staff', actorId: staff.id, action: staff.mfa_enabled ? 'staff.login_otp_requested' : 'staff.mfa_enrolment_started', entityType: 'staff_user', entityId: staff.id, ip });
  });
  const delivery = await sendMail({ to: staff.email, template: 'staff-login-otp', data: { code: otp, enrolment: !staff.mfa_enabled } });
  if (!delivery.sent && config.isProd) {
    await query("UPDATE staff_login_otp_challenges SET used_at = now() WHERE challenge_hash = $1 AND used_at IS NULL", [hashToken(challengeId)]);
    throw new AppError(503, 'mfa_delivery_failed', 'We could not send your staff verification code. Check the Resend configuration and try again.');
  }
  return { mfaRequired: true, mfaEnrolment: !staff.mfa_enabled, challengeId, ...(config.exposeDevTokens ? { devOtp: otp } : {}) };
}

export async function verifyStaffLoginChallenge({ challengeId, otp }, ip) {
  return withTx(async client => {
    const { rows } = await client.query(`SELECT c.*, st.email, st.full_name, st.status, st.mfa_enabled
      FROM staff_login_otp_challenges c JOIN staff_users st ON st.id = c.staff_id
      WHERE c.challenge_hash = $1 AND c.used_at IS NULL AND c.expires_at > now()
      FOR UPDATE OF c, st`, [hashToken(challengeId)]);
    const c = rows[0];
    if (!c || c.status !== 'active' || c.attempts >= MAX_ATTEMPTS) return { invalid: true };
    if (hashToken(String(otp)) !== c.otp_hash) {
      await client.query('UPDATE staff_login_otp_challenges SET attempts = attempts + 1 WHERE id = $1', [c.id]);
      return { invalid: true };
    }
    await client.query('UPDATE staff_login_otp_challenges SET used_at = now() WHERE id = $1', [c.id]);
    if (!c.mfa_enabled) await client.query('UPDATE staff_users SET mfa_enabled = true WHERE id = $1', [c.staff_id]);
    await audit(client, { actorType: 'staff', actorId: c.staff_id, action: c.mfa_enabled ? 'staff.login_mfa_verified' : 'staff.mfa_enrolled', entityType: 'staff_user', entityId: c.staff_id, ip });
    return { staff: { id: c.staff_id, email: c.email, full_name: c.full_name } };
  }).then(result => {
    if (result.invalid) throw unauthorized('Verification code is invalid, expired or has exceeded its attempts');
    return result.staff;
  });
}

export async function resendStaffLoginChallenge(challengeId) {
  const otp = makeCode();
  const result = await withTx(async client => {
    const { rows } = await client.query(`SELECT c.id, c.last_sent_at, st.email FROM staff_login_otp_challenges c
      JOIN staff_users st ON st.id = c.staff_id
      WHERE c.challenge_hash = $1 AND c.used_at IS NULL AND c.expires_at > now() AND st.status = 'active'
      FOR UPDATE OF c`, [hashToken(challengeId)]);
    const c = rows[0];
    if (!c) throw unauthorized('Verification request is invalid or expired');
    const remaining = RESEND_SECONDS - Math.floor((Date.now() - new Date(c.last_sent_at).getTime()) / 1000);
    if (remaining > 0) throw new AppError(429, 'otp_resend_cooldown', `Wait ${remaining} seconds before requesting another code`);
    await client.query(`UPDATE staff_login_otp_challenges SET otp_hash=$2, attempts=0,
      expires_at=now()+interval '10 minutes', last_sent_at=now() WHERE id=$1`, [c.id, hashToken(otp)]);
    return c.email;
  });
  const delivery = await sendMail({ to: result, template: 'staff-login-otp', data: { code: otp, enrolment: false } });
  if (!delivery.sent && config.isProd) {
    await query("UPDATE staff_login_otp_challenges SET used_at = now() WHERE challenge_hash = $1 AND used_at IS NULL", [hashToken(challengeId)]);
    throw new AppError(503, 'mfa_delivery_failed', 'Verification email could not be delivered');
  }
  return { sent: true, ...(config.exposeDevTokens ? { devOtp: otp } : {}) };
}
