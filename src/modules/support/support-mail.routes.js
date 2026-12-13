import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { logger } from '../../services/logger.js';
import { z } from 'zod';
import { Resend } from 'resend';
import { query, withTx } from '../../database/pool.js';
import { requireStaff, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { config } from '../../config/index.js';
import { badRequest, notFound, forbidden } from '../../utils/errors.js';

export const supportMailWebhookRouter = Router();
export const supportMailStaffRouter = Router();
let resend;
const client = () => (resend ??= new Resend(config.resendApiKey));
const normalizeSubject = value => String(value || '').replace(/^(?:(?:re|fw|fwd)\s*:\s*)+/i, '').trim().toLowerCase().slice(0, 500) || '(no subject)';
const parseAddress = value => {
  const raw = String(value || '').trim();
  const match = raw.match(/^(.*?)\s*<([^<>]+)>$/);
  return { name: match?.[1]?.replace(/^["']|["']$/g, '').trim() || null, email: (match?.[2] || raw).trim().toLowerCase() };
};
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const renderSupportEmail = ({ subject, message, recipient }) => {
  const safeSubject = escapeHtml(subject);
  const safeMessage = escapeHtml(message).replace(/\r?\n/g, '<br>');
  const safeRecipient = escapeHtml(recipient);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${safeSubject}</title></head>
<body style="margin:0;padding:32px 12px;background:#f2f5fa;font-family:Arial,Helvetica,sans-serif;color:#17243b;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:640px;background:#ffffff;border:1px solid #e5eaf2;border-radius:18px;overflow:hidden;">
<tr><td style="padding:25px 34px;background:#10264a;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
<td style="font-size:23px;letter-spacing:-.7px;font-weight:700;color:#ffffff;">zenvo<span style="color:#8fb5ff;">bank</span></td>
<td align="right" style="font-size:10px;letter-spacing:1.6px;font-weight:700;color:#c5d5ef;">OFFICIAL CORRESPONDENCE</td>
</tr></table></td></tr>
<tr><td style="height:4px;background:#c7a86a;font-size:0;line-height:0;">&nbsp;</td></tr>
<tr><td style="padding:36px 34px 30px;">
<div style="display:inline-block;padding:7px 11px;border-radius:20px;background:#edf3ff;color:#2453a6;font-size:10px;letter-spacing:1.2px;font-weight:700;">ZENVO BANK SUPPORT</div>
<h1 style="margin:19px 0 10px;font-size:25px;line-height:1.3;letter-spacing:-.5px;color:#142747;">${safeSubject}</h1>
<p style="margin:0 0 25px;color:#738198;font-size:13px;line-height:1.6;">A message from the ZenvoBank Support team</p>
<div style="border:1px solid #e8edf4;border-radius:12px;padding:24px;background:#fbfcfe;color:#29384f;font-size:15px;line-height:1.8;overflow-wrap:anywhere;">${safeMessage}</div>
<p style="margin:24px 0 0;color:#52627a;font-size:13px;line-height:1.7;">If you need further assistance, simply reply to this email and our support team will be glad to help.</p>
</td></tr>
<tr><td style="padding:22px 34px;background:#f7f9fc;border-top:1px solid #e8edf4;">
<p style="margin:0 0 8px;color:#203553;font-size:12px;font-weight:700;">ZenvoBank · Support</p>
<p style="margin:0;color:#7a8799;font-size:11px;line-height:1.7;">This email was sent to ${safeRecipient}. For your security, never share your password, PIN or one-time verification code by email.</p>
<p style="margin:15px 0 0;color:#9aa5b4;font-size:10px;">© ${new Date().getFullYear()} ZenvoBank. All rights reserved.</p>
</td></tr></table>
<p style="margin:17px 0 0;text-align:center;color:#9aa5b4;font-size:10px;">A more personal way to bank.</p>
</td></tr></table></body></html>`;
};
const safeThread = t => ({id:t.id,sender_email:t.sender_email,sender_name:t.sender_name,subject:t.subject,status:t.status,unread_count:t.unread_count,last_message_at:t.last_message_at,last_message:t.last_message||''});
const safeMessage = m => ({id:m.id,direction:m.direction,from_email:m.from_email,to_email:m.to_email,subject:m.subject,text_body:m.text_body,html_body:m.html_body,attachment_metadata:m.attachment_metadata,sent_status:m.sent_status,created_at:m.created_at});

supportMailWebhookRouter.post('/', async (req,res) => {
  if (!config.resendWebhookSecret || !config.resendApiKey) {
    return res.status(503).json({error:'Inbound support email is not configured'});
  }

  // Verify Svix against the exact bytes captured by express.json's verify hook.
  // This avoids SDK-version differences and never verifies re-serialized JSON.
  const payload = req.rawBody?.toString('utf8');
  const id = req.get('svix-id') || '';
  const timestamp = req.get('svix-timestamp') || '';
  const signature = req.get('svix-signature') || '';
  if (!payload || !id || !timestamp || !signature) {
    return res.status(400).json({error:'Missing raw webhook body or Svix signature headers'});
  }

  const timestampNumber = Number(timestamp);
  if (!Number.isFinite(timestampNumber) || Math.abs(Date.now() / 1000 - timestampNumber) > 300) {
    return res.status(401).json({error:'Webhook signature timestamp is invalid or expired'});
  }

  let event;
  try {
    const encodedSecret = config.resendWebhookSecret.replace(/^whsec_/, '');
    const key = Buffer.from(encodedSecret, 'base64');
    const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${payload}`).digest('base64');
    const valid = signature.split(' ').some(entry => {
      const [version, supplied] = entry.split(',');
      if (version !== 'v1' || !supplied) return false;
      const actualBuffer = Buffer.from(supplied);
      const expectedBuffer = Buffer.from(expected);
      return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
    });
    if (!valid) return res.status(401).json({error:'Webhook signature verification failed'});
    event = JSON.parse(payload);
    if (!event || typeof event.type !== 'string' || !event.data) {
      return res.status(400).json({error:'Invalid Resend webhook payload'});
    }
  } catch (error) {
    logger.warn({err:error}, 'Resend webhook signature or payload validation failed');
    return res.status(400).json({error:'Invalid Resend webhook payload or signature'});
  }

  if (event.type !== 'email.received') return res.status(200).json({received:true});
  try {
    const meta = event.data || {};
    if (!meta.email_id) return res.status(400).json({error:'Resend email.received event is missing email_id'});

    // Use Resend's Receiving REST endpoint directly. The installed resend@6.0.1
    // SDK predates reliable support for emails.receiving.get(), which can fail
    // after webhook verification even though the API key and email ID are valid.
    const receivingResponse = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(meta.email_id)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.resendApiKey}`, Accept: 'application/json' }
    });
    const receivingPayload = await receivingResponse.json().catch(() => null);
    if (!receivingResponse.ok) {
      const detail = receivingPayload?.message || receivingPayload?.error?.message || receivingResponse.statusText;
      throw new Error(`Resend Receiving API failed (${receivingResponse.status}): ${String(detail || 'Unknown error').slice(0, 500)}`);
    }
    const mail = receivingPayload?.data || receivingPayload;
    if (!mail || typeof mail !== 'object') throw new Error('Resend Receiving API returned an empty email response');
    const from = parseAddress(mail.from || meta.from);
    const subject = String(mail.subject || meta.subject || '(No subject)').slice(0,500);
    const normalized = normalizeSubject(subject);
    const recipientValues = [
      ...(Array.isArray(mail.to) ? mail.to : mail.to ? [mail.to] : []),
      ...(Array.isArray(meta.to) ? meta.to : meta.to ? [meta.to] : [])
    ];
    const recipients = [...new Set(recipientValues.map(value => parseAddress(value).email).filter(Boolean))];
    const to = recipients.join(', ') || config.supportEmailAddress || config.resendFromEmail;
    const textBody = String(mail.text || mail.text_body || '').slice(0,100000);
    const htmlBody = String(mail.html || mail.html_body || '').slice(0,200000);
    const attachments = Array.isArray(meta.attachments) ? meta.attachments : [];
    await withTx(async db => {
      const duplicate=(await db.query('SELECT 1 FROM support_mail_messages WHERE provider_email_id=$1',[meta.email_id])).rowCount;
      if (duplicate) return;
      const thread = (await db.query(
        `INSERT INTO support_mail_threads(sender_email,sender_name,subject,normalized_subject,unread_count)
         VALUES($1,$2,$3,$4,1)
         ON CONFLICT(sender_email,normalized_subject) DO UPDATE SET sender_name=COALESCE(EXCLUDED.sender_name,support_mail_threads.sender_name),
         subject=EXCLUDED.subject,status='open',unread_count=support_mail_threads.unread_count+1,last_message_at=now(),updated_at=now()
         RETURNING id`,[from.email,from.name,subject,normalized])).rows[0];
      await db.query(
        `INSERT INTO support_mail_messages(thread_id,direction,provider_email_id,provider_message_id,from_email,to_email,subject,text_body,html_body,attachment_metadata,sent_status)
         VALUES($1,'inbound',$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'received')
         ON CONFLICT(provider_email_id) DO NOTHING`,
        [thread.id,meta.email_id,mail.message_id||meta.message_id||null,from.email,to,subject,textBody,htmlBody,JSON.stringify(attachments)]);
    });
    return res.status(200).json({received:true});
  } catch (error) {
    logger.error({err:error, eventType:event.type, emailId:event.data?.email_id}, 'Failed to process verified Resend inbound email');
    return res.status(500).json({error:'Verified webhook received but inbound email could not be processed'});
  }
});

supportMailStaffRouter.use(requireStaff, (req, res, next) => {\n  // Super Admin and Operations Admin have full operational access, including the support mailbox.\n  if (req.staff.roleCodes?.has('super_admin') || req.staff.roleCodes?.has('operations_admin') || req.staff.permissions?.has('support.respond')) return next();\n  return next(forbidden('You do not have permission to access the support mailbox'));\n});
supportMailStaffRouter.get('/threads', validate(z.object({
  folder:z.enum(['inbox','sent','archived']).default('inbox'),
  q:z.string().trim().max(120).optional(),
  limit:z.coerce.number().int().min(1).max(100).default(50),
  offset:z.coerce.number().int().min(0).default(0)
}),'query'), async(req,res)=>{
  const {folder,q,limit,offset}=req.validatedQuery;
  const status=folder==='archived'?'archived':folder==='inbox'?'open':null;
  const rows=(await query(
    `SELECT t.*, (SELECT CASE WHEN m.direction='inbound' THEN m.text_body ELSE 'Sent: '||m.text_body END FROM support_mail_messages m WHERE m.thread_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
     FROM support_mail_threads t
     WHERE ($1::text IS NULL OR t.status=$1) AND ($2::text IS NULL OR t.sender_email ILIKE '%'||$2||'%' OR t.sender_name ILIKE '%'||$2||'%' OR t.subject ILIKE '%'||$2||'%')
     AND ($3::text <> 'sent' OR EXISTS(SELECT 1 FROM support_mail_messages m WHERE m.thread_id=t.id AND m.direction='outbound'))
     AND ($3::text <> 'inbox' OR EXISTS(SELECT 1 FROM support_mail_messages m WHERE m.thread_id=t.id AND m.direction='inbound'))
     ORDER BY t.last_message_at DESC LIMIT $4 OFFSET $5`,
    [status,q||null,folder,limit,offset])).rows;
  res.json({threads:rows.map(safeThread),limit,offset});
});
supportMailStaffRouter.get('/threads/:id', async(req,res)=>{
  if(!z.uuid().safeParse(req.params.id).success) throw notFound('Email conversation not found');
  const thread=(await query('SELECT * FROM support_mail_threads WHERE id=$1',[req.params.id])).rows[0];
  if(!thread) throw notFound('Email conversation not found');
  const messages=(await query('SELECT * FROM support_mail_messages WHERE thread_id=$1 ORDER BY created_at ASC,id ASC',[thread.id])).rows;
  await query("UPDATE support_mail_threads SET unread_count=0,updated_at=now() WHERE id=$1",[thread.id]);
  res.json({thread:safeThread(thread),messages:messages.map(safeMessage)});
});
supportMailStaffRouter.post('/threads/:id/reply',validate(z.object({message:z.string().trim().min(1).max(20000)})),async(req,res)=>{
  if(!z.uuid().safeParse(req.params.id).success) throw notFound('Email conversation not found');
  const thread=(await query('SELECT * FROM support_mail_threads WHERE id=$1',[req.params.id])).rows[0];
  if(!thread) throw notFound('Email conversation not found');
  if(!config.resendApiKey||!config.resendFromEmail) throw badRequest('email_not_configured','Resend sending is not configured');
  const body=req.validated.message;
  const subject=/^(re|fw|fwd):/i.test(thread.subject)?thread.subject:'Re: '+thread.subject;
  const html=renderSupportEmail({subject, message:body, recipient:thread.sender_email});
  const {data,error}=await client().emails.send({from:config.resendFromEmail,to:[thread.sender_email],replyTo:config.supportEmailAddress||config.resendFromEmail,subject,text:body,html});
  if(error||!data?.id) throw badRequest('email_send_failed',error?.message||'Resend could not send this reply');
  const saved=(await query(
    `INSERT INTO support_mail_messages(thread_id,direction,provider_email_id,from_email,to_email,subject,text_body,html_body,sent_status,staff_id)
     VALUES($1,'outbound',$2,$3,$4,$5,$6,$7,'sent',$8) RETURNING *`,
    [thread.id,data.id,config.resendFromEmail,thread.sender_email,subject,body,html,req.staff.id])).rows[0];
  await query("UPDATE support_mail_threads SET status='open',last_message_at=now(),updated_at=now() WHERE id=$1",[thread.id]);
  res.status(201).json({message:safeMessage(saved)});
});

supportMailStaffRouter.post('/send',validate(z.object({
  to:z.email().max(254),
  subject:z.string().trim().min(1).max(500),
  message:z.string().trim().min(1).max(20000)
})),async(req,res)=>{
  if(!config.resendApiKey||!config.resendFromEmail) throw badRequest('email_not_configured','Resend sending is not configured');
  const to=req.validated.to.toLowerCase(),subject=req.validated.subject,body=req.validated.message;
  const normalized=normalizeSubject(subject);
  const html=renderSupportEmail({subject, message:body, recipient:to});
  const {data,error}=await client().emails.send({from:config.resendFromEmail,to:[to],replyTo:config.supportEmailAddress||config.resendFromEmail,subject,text:body,html});
  if(error||!data?.id) throw badRequest('email_send_failed',error?.message||'Resend could not send this email');
  const thread=await withTx(async db=>{
    const t=(await db.query(
      `INSERT INTO support_mail_threads(sender_email,subject,normalized_subject,status)
       VALUES($1,$2,$3,'open')
       ON CONFLICT(sender_email,normalized_subject) DO UPDATE SET subject=EXCLUDED.subject,status='open',last_message_at=now(),updated_at=now()
       RETURNING *`,[to,subject,normalized])).rows[0];
    const m=(await db.query(
      `INSERT INTO support_mail_messages(thread_id,direction,provider_email_id,from_email,to_email,subject,text_body,html_body,sent_status,staff_id)
       VALUES($1,'outbound',$2,$3,$4,$5,$6,$7,'sent',$8) RETURNING *`,
      [t.id,data.id,config.resendFromEmail,to,subject,body,html,req.staff.id])).rows[0];
    return {thread:t,message:m};
  });
  res.status(201).json({thread:safeThread(thread.thread),message:safeMessage(thread.message)});
});

supportMailStaffRouter.patch('/threads/:id',validate(z.object({status:z.enum(['open','closed','archived'])})),async(req,res)=>{
  if(!z.uuid().safeParse(req.params.id).success) throw notFound('Email conversation not found');
  const result=await query('UPDATE support_mail_threads SET status=$2,updated_at=now() WHERE id=$1 RETURNING *',[req.params.id,req.validated.status]);
  if(!result.rowCount) throw notFound('Email conversation not found');
  res.json({thread:safeThread(result.rows[0])});
});
