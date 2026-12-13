import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config/index.js';
import { validate } from '../../middleware/validate.js';
import { clearSessionCookies, requireStaff, requireUser, requireSupportUser, setSessionCookies } from '../../middleware/auth.js';
import * as auth from './auth.service.js';
import * as passwordReset from './password-reset.service.js';
import * as loginOtp from './login-otp.service.js';
import * as staffMfa from './staff-mfa.service.js';

const limiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
  skip: () => !config.rateLimitEnabled, message: { error: { code: 'rate_limited', message: 'Too many requests' } } });

const password = z.string().min(12).max(128);
const loginSchema = z.object({ email: z.email(), password: z.string().min(1).max(128) });

export const customerAuthRouter = Router();
customerAuthRouter.use(limiter);
const registrationDisabled = (_req, res) => res.status(404).json({
  error: { code: 'registration_disabled', message: 'Customer accounts are opened by ZenvoBank staff' }
});
customerAuthRouter.all('/register', registrationDisabled);
customerAuthRouter.all('/verify-email', registrationDisabled);
customerAuthRouter.post('/password/forgot', validate(z.object({ email: z.email().max(254) })), async (req, res) => {
  res.json(await passwordReset.requestPasswordReset(req.validated.email, req.ip));
});
customerAuthRouter.post('/password/reset', validate(z.object({ token: z.string().min(20).max(200), password })), async (req, res) => {
  res.json(await passwordReset.resetPassword(req.validated.token, req.validated.password, req.ip));
});
customerAuthRouter.post('/login', validate(loginSchema), async (req, res) => {
  const result = await auth.loginCustomer(req.validated, req.ip, req.get('user-agent'));
  if (result.supportOnly) {
    setSessionCookies(res, 'customer', result.session.token, result.session.ttlMs);
    res.json({ user: result.user, supportOnly: true, suspensionReason: result.suspensionReason });
    return;
  }
  const challenge = await loginOtp.createLoginChallenge(result.user, req.ip, req.get('user-agent'));
  res.json(challenge);
});
customerAuthRouter.post('/login/otp/resend', validate(z.object({ challengeId: z.string().min(20).max(200) })), async (req, res) => {
  res.json(await loginOtp.resendLoginOtp(req.validated.challengeId));
});
customerAuthRouter.post('/login/otp/verify', validate(z.object({
  challengeId: z.string().min(20).max(200), otp: z.string().regex(/^\d{6}$/)
})), async (req, res) => {
  const { user, session } = await loginOtp.verifyLoginOtp(req.validated, req.ip, req.get('user-agent'));
  setSessionCookies(res, 'customer', session.token, session.ttlMs);
  res.json({ user });
});
customerAuthRouter.post('/logout', requireSupportUser, async (req, res) => {
  await auth.logout(req.user.session_id);
  clearSessionCookies(res, 'customer');
  res.status(204).end();
});

export const staffAuthRouter = Router();
staffAuthRouter.use(limiter);
staffAuthRouter.post('/login', validate(loginSchema), async (req, res) => {
  const result = await auth.loginStaff(req.validated, req.ip, req.get('user-agent'));
  setSessionCookies(res, 'staff', result.session.token, result.session.ttlMs);
  res.json({ staff: result.staff });
});
staffAuthRouter.post('/login/mfa/verify', validate(z.object({ challengeId: z.string().min(20).max(200), otp: z.string().regex(/^\d{6}$/) })), async (req, res) => {
  const staff = await staffMfa.verifyStaffLoginChallenge(req.validated, req.ip);
  const session = await auth.createSession('staff', staff.id, req.ip, req.get('user-agent'), config.staffSessionTtlHours);
  setSessionCookies(res, 'staff', session.token, session.ttlMs);
  res.json({ staff });
});
staffAuthRouter.post('/login/mfa/resend', validate(z.object({ challengeId: z.string().min(20).max(200) })), async (req, res) => {
  res.json(await staffMfa.resendStaffLoginChallenge(req.validated.challengeId));
});
staffAuthRouter.post('/logout', requireStaff, async (req, res) => {
  await auth.logout(req.staff.session_id);
  clearSessionCookies(res, 'staff');
  res.status(204).end();
});
staffAuthRouter.get('/me', requireStaff, (req, res) => {
  const { id, email, full_name, permissions, roleCodes } = req.staff;
  res.json({ id, email, full_name, permissions: [...permissions].sort(), roles: [...roleCodes].sort() });
});
