import { Resend } from 'resend';
import { config } from '../config/index.js';
import { logger } from './logger.js';

let client;
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const shell = (title, body) => `<!doctype html><html><body style="margin:0;background:#f4f6fb;font-family:Arial,sans-serif;color:#17233d"><div style="max-width:560px;margin:32px auto;padding:32px;background:#fff;border-radius:16px"><div style="font-size:22px;font-weight:700;color:#14264a">zenvo<strong>bank</strong></div><h2 style="margin-top:28px">${title}</h2>${body}<p style="margin-top:32px;color:#718096;font-size:12px">If you did not request this, contact ZenvoBank support. Never share your password or verification code.</p></div></body></html>`;
const otpShell = (eyebrow, title, description, code, note) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:28px 12px;background:#f2f5fb;font-family:Arial,Helvetica,sans-serif;color:#17233d"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#fff;border-radius:18px;overflow:hidden"><tr><td style="padding:25px 32px;background:#101d36"><div style="font-size:25px;font-weight:800;letter-spacing:-1px;color:#fff">zenvo<span style="color:#8eafff;font-weight:500">bank</span></div><div style="margin-top:7px;color:#b8c8e8;font-size:10px;letter-spacing:2px;font-weight:700">BANKING, WITH CLARITY</div></td></tr><tr><td style="height:4px;background:#3265df"></td></tr><tr><td style="padding:36px 32px 30px"><div style="font-size:10px;letter-spacing:1.8px;font-weight:800;color:#5276d2">${eyebrow}</div><h1 style="font-size:27px;line-height:1.25;letter-spacing:-.7px;margin:13px 0;color:#14213d">${title}</h1><p style="font-size:14px;line-height:1.75;color:#65728a;margin:0 0 25px">${description}</p><div style="padding:22px 14px;text-align:center;background:#f4f7ff;border:1px solid #e4eafb;border-radius:14px"><div style="font-size:10px;letter-spacing:1.5px;color:#8491aa;font-weight:800">YOUR ONE-TIME CODE</div><div style="margin-top:12px;font-size:34px;letter-spacing:9px;font-weight:800;color:#1c3670">${escapeHtml(code)}</div></div><p style="font-size:12px;line-height:1.7;color:#78859a;margin:20px 0 0">${note}</p><div style="margin-top:27px;padding-top:20px;border-top:1px solid #edf0f5;font-size:12px;line-height:1.7;color:#7c8799">ZenvoBank will never ask you to share this code by phone, email or chat. If you did not make this request, contact our support team immediately.</div></td></tr><tr><td style="padding:19px 32px;background:#f8f9fc;color:#98a1b1;font-size:10px;line-height:1.7">OFFICIAL ZENVOBANK CORRESPONDENCE<br>© ${new Date().getFullYear()} ZenvoBank. All rights reserved.</td></tr></table></body></html>`;
function render(template, data = {}) {
  if (template === 'system-test') return { subject: 'ZenvoBank email delivery test', html: shell('Email delivery is working', '<p>This test confirms that ZenvoBank can send email through its configured delivery provider.</p><p>No account or transaction has been changed.</p>') };
  if (template === 'password-reset') return { subject: 'Reset your ZenvoBank password', html: shell('Reset your password', `<p>We received a request to reset your password.</p><p><a href="${escapeHtml(data.resetUrl)}" style="display:inline-block;padding:13px 20px;background:#1e4ed8;color:#fff;text-decoration:none;border-radius:8px">Reset password</a></p><p>This link expires in 30 minutes and can only be used once.</p>`) };
  if (template === 'staff-login-otp') return { subject: data.enrolment ? 'Activate your ZenvoBank staff security' : 'Your ZenvoBank staff sign-in code', html: otpShell('STAFF ACCOUNT SECURITY', data.enrolment ? 'Activate staff security' : 'Verify your staff sign-in', data.enrolment ? 'Use this code to enrol your staff account in mandatory email multi-factor authentication.' : 'Use this one-time code to finish signing in to the staff portal.', data.code, 'This code expires in 10 minutes and can only be used once.') };
  if (template === 'transfer-otp') return { subject: 'Authorize your ZenvoBank transfer', html: otpShell('TRANSFER AUTHORIZATION', 'Confirm your transfer', `Enter this one-time code to authorize your ${escapeHtml(data.transferType === 'international' ? 'international' : 'ZenvoBank')} transfer.`, data.code, 'This code expires in 10 minutes, is valid for these transfer details only, and can be used once.') };
  if (template === 'login-otp') return { subject: 'Your ZenvoBank login verification code', html: otpShell('CUSTOMER ACCOUNT SECURITY', 'Verify your sign-in', 'Enter this secure one-time code to finish signing in to your ZenvoBank account.', data.code, 'This code expires in 10 minutes. You have a limited number of attempts.') };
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
