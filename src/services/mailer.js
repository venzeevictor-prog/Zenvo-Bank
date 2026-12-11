import { Resend } from 'resend';
import { config } from '../config/index.js';
import { logger } from './logger.js';

let client;
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const shell = (title, body) => `<!doctype html><html><body style="margin:0;background:#f4f6fb;font-family:Arial,sans-serif;color:#17233d"><div style="max-width:560px;margin:32px auto;padding:32px;background:#fff;border-radius:16px"><div style="font-size:22px;font-weight:700;color:#14264a">zenvo<strong>bank</strong></div><h2 style="margin-top:28px">${title}</h2>${body}<p style="margin-top:32px;color:#718096;font-size:12px">If you did not request this, contact ZenvoBank support. Never share your password or verification code.</p></div></body></html>`;
function render(template, data = {}) {
  if (template === 'system-test') return { subject: 'ZenvoBank email delivery test', html: shell('Email delivery is working', '<p>This test confirms that ZenvoBank can send email through its configured delivery provider.</p><p>No account or transaction has been changed.</p>') };
  if (template === 'password-reset') return { subject: 'Reset your ZenvoBank password', html: shell('Reset your password', `<p>We received a request to reset your password.</p><p><a href="${escapeHtml(data.resetUrl)}" style="display:inline-block;padding:13px 20px;background:#1e4ed8;color:#fff;text-decoration:none;border-radius:8px">Reset password</a></p><p>This link expires in 30 minutes and can only be used once.</p>`) };
  if (template === 'staff-login-otp') return { subject: data.enrolment ? 'Activate your ZenvoBank staff security' : 'Your ZenvoBank staff sign-in code', html: shell(data.enrolment ? 'Activate staff security' : 'Verify your staff sign-in', `<p>${data.enrolment ? 'Use this code to enrol your staff account in mandatory email multi-factor authentication.' : 'Use this one-time code to finish signing in to the staff portal.'}</p><p style=\"font-size:32px;letter-spacing:8px;font-weight:700\">${escapeHtml(data.code)}</p><p>This code expires in 10 minutes and can only be used once.</p>`) };
  if (template === 'transfer-otp') return { subject: 'Authorize your ZenvoBank transfer', html: shell('Confirm your transfer', `<p>Enter this one-time code to authorize your ${escapeHtml(data.transferType === 'international' ? 'international' : 'ZenvoBank')} transfer.</p><p style="font-size:32px;letter-spacing:8px;font-weight:700">${escapeHtml(data.code)}</p><p>This code expires in 10 minutes, is valid for these transfer details only, and can be used once.</p>`) };
  if (template === 'login-otp') return { subject: 'Your ZenvoBank login verification code', html: shell('Verify your sign-in', `<p>Use this one-time code to finish signing in:</p><p style="font-size:32px;letter-spacing:8px;font-weight:700">${escapeHtml(data.code)}</p><p>This code expires in 10 minutes. You have a limited number of attempts.</p>`) };
  if (template === 'transaction-alert') {
    const credit = data.direction === 'credit';
    return { subject: `ZenvoBank account ${credit ? 'credited' : 'debited'}: ${data.currency} ${data.amount}`, html: shell(credit ? 'Your account was credited' : 'Your account was debited', `<p>Your account has been ${credit ? 'credited' : 'debited'}.</p><p style="font-size:24px;font-weight:700;color:${credit ? '#087443' : '#a12b36'}">${credit ? '+' : '−'}${escapeHtml(data.currency)} ${escapeHtml(data.amount)}</p><p>${escapeHtml(data.description || 'Account transaction')}</p><p>Reference: <strong>${escapeHtml(data.reference)}</strong></p><p>If you do not recognize this transaction, contact ZenvoBank immediately.</p>`) };
  }
  throw new Error(`Unknown email template: ${template}`);
}

export async function sendMail({ to, template, data = {} }) {
  if (!config.resendApiKey || !config.resendFromEmail) {
    logger.error({ template, recipient: String(to).replace(/(^.).*(@.*$)/, '$1***$2') }, 'Resend email configuration is missing; email not sent');
    return { sent: false, reason: 'email_not_configured' };
  }
  try {
    client ??= new Resend(config.resendApiKey);
    const message = render(template, data);
    const { data: sent, error } = await client.emails.send({ from: config.resendFromEmail, to: [to], subject: message.subject, html: message.html });
    if (error) throw new Error(error.message || 'Resend rejected the email');
    logger.info({ template, emailId: sent?.id }, 'Email sent through Resend');
    return { sent: true, id: sent?.id };
  } catch (error) {
    logger.error({ template, error: error.message }, 'Resend email delivery failed');
    return { sent: false, reason: 'delivery_failed' };
  }
}
