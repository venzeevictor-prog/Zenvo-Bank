import { Router } from 'express';
import express from 'express';
import { z } from 'zod';
import { query, withTx } from '../../database/pool.js';
import { requireUser, requireSupportUser, requireStaff, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { badRequest, forbidden, notFound, unprocessable } from '../../utils/errors.js';
import { audit, notify } from '../../services/audit.js';
import { broadcastSupportMessage } from './support.realtime.js';

export const customerSupportRouter = Router();
export const staffSupportRouter = Router();
customerSupportRouter.use(requireSupportUser);
customerSupportRouter.get('/support/session', (req,res) => res.json({ id:req.user.id, email:req.user.email, status:req.user.status, supportOnly:Boolean(req.user.supportOnly) }));
staffSupportRouter.use(requireStaff, requirePermission('support.respond'));

const page = z.object({ limit:z.coerce.number().int().min(1).max(100).default(30), offset:z.coerce.number().int().min(0).default(0) });
const id = z.string().uuid();
const safeMessage = (m, isStaff = false) => ({ id:m.id, conversation_id:m.conversation_id, sender_type:m.sender_type, sender_id:m.sender_id,
  body:m.body, message_type:m.message_type, attachment_name:m.attachment_name, attachment_mime:m.attachment_mime,
  attachment_size:m.attachment_size, attachment_url:(m.attachment_data || m.has_attachment) ? (isStaff ? '/api/v1/admin/support/conversations/' : '/api/v1/support/conversations/')+m.conversation_id+'/messages/'+m.id+'/attachment' : null,
  created_at:m.created_at, read_at:m.read_at });
const messageSelect = `SELECT id,conversation_id,sender_type,sender_id,body,message_type,attachment_name,attachment_mime,attachment_size,attachment_data,created_at,read_at FROM support_messages`;

async function ownedConversation(conversationId,userId,staff=false) {
  const sql = staff ? 'SELECT * FROM support_conversations WHERE id=$1' : 'SELECT * FROM support_conversations WHERE id=$1 AND user_id=$2';
  const params = staff ? [conversationId] : [conversationId,userId];
  const row=(await query(sql,params)).rows[0];
  if(!row) throw notFound('Support conversation not found');
  return row;
}
async function messagesFor(conversationId, senderType) {
  await query('UPDATE support_messages SET read_at=now() WHERE conversation_id=$1 AND sender_type<>$2 AND read_at IS NULL',[conversationId,senderType]);
  const rows=(await query(messageSelect+' WHERE conversation_id=$1 ORDER BY created_at ASC,id ASC LIMIT 300',[conversationId])).rows;
  return rows.map(m => safeMessage(m, senderType === 'staff'));
}
async function insertMessage(client,{conversationId,senderType,senderId,body='',type='text',name=null,mime=null,data=null}) {
  const row=(await client.query(
    `INSERT INTO support_messages(conversation_id,sender_type,sender_id,body,message_type,attachment_name,attachment_mime,attachment_size,attachment_data)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING id,conversation_id,sender_type,sender_id,body,message_type,attachment_name,attachment_mime,attachment_size,(attachment_data IS NOT NULL) AS has_attachment,created_at,read_at`,
    [conversationId,senderType,senderId,body,type,name,mime,data?.length??null,data])).rows[0];
  await client.query('UPDATE support_conversations SET updated_at=now(),last_message_at=now(),status=CASE WHEN $2=\'customer\' AND status IN (\'resolved\',\'closed\') THEN \'open\' WHEN $2=\'customer\' THEN \'open\' ELSE status END WHERE id=$1',[conversationId,senderType]);
  return row;
}

customerSupportRouter.get('/support/conversations',validate(page,'query'),async(req,res)=>{
  const {limit,offset}=req.validatedQuery;
  const rows=(await query(`SELECT c.*, (SELECT count(*)::int FROM support_messages m WHERE m.conversation_id=c.id AND m.sender_type='staff' AND m.read_at IS NULL) AS unread_count,
    (SELECT body FROM support_messages m WHERE m.conversation_id=c.id ORDER BY created_at DESC LIMIT 1) AS last_message
    FROM support_conversations c WHERE c.user_id=$1 ORDER BY c.last_message_at DESC LIMIT $2 OFFSET $3`,[req.user.id,limit,offset])).rows;
  res.json({conversations:rows,limit,offset});
});
customerSupportRouter.post('/support/conversations',validate(z.object({subject:z.string().trim().min(3).max(140),category:z.enum(['general','account','transaction','security','technical','other']).default('general'),message:z.string().trim().min(1).max(5000)})),async(req,res)=>{
  const created=await withTx(async client=>{
    const c=(await client.query(`INSERT INTO support_conversations(user_id,subject,category) VALUES($1,$2,$3) RETURNING *`,[req.user.id,req.validated.subject,req.validated.category])).rows[0];
    const m=await insertMessage(client,{conversationId:c.id,senderType:'customer',senderId:req.user.id,body:req.validated.message});
    await audit(client,{actorType:'customer',actorId:req.user.id,action:'support.conversation_created',entityType:'support_conversation',entityId:c.id,ip:req.ip});
    return {conversation:c,message:safeMessage(m, false)};
  });
  res.status(201).json(created);
});
customerSupportRouter.patch('/support/conversations/:id',validate(z.object({status:z.enum(['open','resolved'])})),async(req,res)=>{
  if(!id.safeParse(req.params.id).success) throw notFound('Support conversation not found');
  const current=await ownedConversation(req.params.id,req.user.id);
  const row=(await query('UPDATE support_conversations SET status=$3,updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING *',[current.id,req.user.id,req.validated.status])).rows[0];
  res.json({conversation:row});
});
customerSupportRouter.get('/support/conversations/:id/messages',async(req,res)=>{
  if(!id.safeParse(req.params.id).success) throw notFound('Support conversation not found');
  await ownedConversation(req.params.id,req.user.id);
  res.json({messages:await messagesFor(req.params.id,'customer')});
});
customerSupportRouter.post('/support/conversations/:id/messages',validate(z.object({message:z.string().trim().min(1).max(5000)})),async(req,res)=>{
  if(!id.safeParse(req.params.id).success) throw notFound('Support conversation not found');
  const c=await ownedConversation(req.params.id,req.user.id);
  if(c.status==='closed') throw unprocessable('conversation_closed','This conversation is closed. Reopen it before sending a message.');
  const m=await withTx(async client=>{
    const out=await insertMessage(client,{conversationId:c.id,senderType:'customer',senderId:req.user.id,body:req.validated.message});
    await audit(client,{actorType:'customer',actorId:req.user.id,action:'support.message_sent',entityType:'support_conversation',entityId:c.id,ip:req.ip});
    return out;
  });
  const message=safeMessage(m,false);broadcastSupportMessage(c.id,message);
  res.status(201).json({message});
});

staffSupportRouter.get('/support/staff',async(_req,res)=>{
 const rows=(await query(`SELECT DISTINCT st.id,st.full_name,st.email FROM staff_users st
   JOIN staff_role_assignments a ON a.staff_id=st.id JOIN roles r ON r.id=a.role_id
   WHERE st.status='active' AND r.code IN ('support_agent','support_supervisor','super_admin')
   ORDER BY st.full_name`)).rows;
 res.json({staff:rows});
});
staffSupportRouter.get('/support/conversations',validate(page.extend({status:z.enum(['open','pending','resolved','closed']).optional(),q:z.string().trim().max(120).optional()}),'query'),async(req,res)=>{
  const {limit,offset,status,q}=req.validatedQuery;
  const rows=(await query(`SELECT c.*,u.email,p.full_name,s.full_name AS assigned_staff_name,
    (SELECT count(*)::int FROM support_messages m WHERE m.conversation_id=c.id AND m.sender_type='customer' AND m.read_at IS NULL) AS unread_count,
    (SELECT body FROM support_messages m WHERE m.conversation_id=c.id ORDER BY created_at DESC LIMIT 1) AS last_message
    FROM support_conversations c JOIN users u ON u.id=c.user_id JOIN user_profiles p ON p.user_id=u.id
    LEFT JOIN staff_users s ON s.id=c.assigned_staff_id
    WHERE ($1::text IS NULL OR c.status=$1) AND ($2::text IS NULL OR c.subject ILIKE '%'||$2||'%' OR u.email ILIKE '%'||$2||'%' OR p.full_name ILIKE '%'||$2||'%')
    ORDER BY CASE c.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,c.last_message_at DESC LIMIT $3 OFFSET $4`,[status??null,q??null,limit,offset])).rows;
  res.json({conversations:rows,limit,offset});
});
staffSupportRouter.get('/support/conversations/:id/messages',async(req,res)=>{
  if(!id.safeParse(req.params.id).success) throw notFound('Support conversation not found');
  await ownedConversation(req.params.id,null,true);
  res.json({messages:await messagesFor(req.params.id,'staff')});
});
staffSupportRouter.post('/support/conversations/:id/messages',validate(z.object({message:z.string().trim().min(1).max(5000)})),async(req,res)=>{
  if(!id.safeParse(req.params.id).success) throw notFound('Support conversation not found');
  const c=await ownedConversation(req.params.id,null,true);
  if(c.status==='closed') throw unprocessable('conversation_closed','Reopen the conversation before replying.');
  const m=await withTx(async client=>{
    const out=await insertMessage(client,{conversationId:c.id,senderType:'staff',senderId:req.staff.id,body:req.validated.message});
    await client.query(`INSERT INTO notifications(user_id,type,title,body) VALUES($1,'support','Support replied', $2)`,[c.user_id,'A support agent replied to your conversation: '+c.subject]);
    await audit(client,{actorType:'staff',actorId:req.staff.id,action:'support.message_sent',entityType:'support_conversation',entityId:c.id,ip:req.ip});
    return out;
  });
  const message=safeMessage(m,true);broadcastSupportMessage(c.id,message);
  res.status(201).json({message});
});
staffSupportRouter.patch('/support/conversations/:id',validate(z.object({status:z.enum(['open','pending','resolved','closed']).optional(),priority:z.enum(['low','normal','high','urgent']).optional(),assignedStaffId:z.union([z.string().uuid(),z.null()]).optional()})),async(req,res)=>{
  if(!id.safeParse(req.params.id).success) throw notFound('Support conversation not found');
  const current=await ownedConversation(req.params.id,null,true),v=req.validated;
  const staffId=Object.hasOwn(v,'assignedStaffId')?v.assignedStaffId:current.assigned_staff_id;
  if(staffId && !(await query("SELECT 1 FROM staff_users WHERE id=$1 AND status='active'",[staffId])).rowCount) throw badRequest('invalid_assignee','Selected support agent is not active');
  const row=await withTx(async client=>{
    const out=(await client.query(`UPDATE support_conversations SET status=$2,priority=$3,assigned_staff_id=$4,updated_at=now() WHERE id=$1 RETURNING *`,
      [current.id,v.status??current.status,v.priority??current.priority,staffId])).rows[0];
    await audit(client,{actorType:'staff',actorId:req.staff.id,action:'support.conversation_updated',entityType:'support_conversation',entityId:current.id,ip:req.ip,details:v});
    return out;
  });
  res.json({conversation:row});
});

async function attachment(req,res,next) {
  const raw=express.raw({type:'*/*',limit:'8mb'});
  raw(req,res,async err=>{
    if(err) return next(err);
    try {
      if(!Buffer.isBuffer(req.body)||!req.body.length) throw badRequest('empty_attachment','Choose a file or voice note first');
      const mime=String(req.get('content-type')||'').split(';')[0].toLowerCase();
      const allowed=new Set(['image/jpeg','image/png','image/webp','application/pdf','text/plain','audio/webm','audio/ogg','audio/mp4','audio/mpeg','video/mp4','video/webm']);
      if(!allowed.has(mime)) throw unprocessable('unsupported_media','This file type is not supported');
      const isVoice=mime.startsWith('audio/');
      const max=isVoice?5*1024*1024:8*1024*1024;
      if(req.body.length>max) throw unprocessable('attachment_too_large',`Maximum ${isVoice?'5 MB for voice notes':'8 MB for files'}`);
      const name=decodeURIComponent(String(req.get('x-file-name')||'attachment').slice(0,240)).replace(/[\\/\r\n\0]/g,'_');
      const type=isVoice?'voice':mime.startsWith('image/')?'image':'file';
      const conversationId=req.params.id;
      if(!id.safeParse(conversationId).success) throw notFound('Support conversation not found');
      const isStaff=Boolean(req.staff);
      const c=await ownedConversation(conversationId,req.user?.id,isStaff);
      if(c.status==='closed') throw unprocessable('conversation_closed','Reopen the conversation before sending attachments.');
      const senderType=isStaff?'staff':'customer',senderId=isStaff?req.staff.id:req.user.id;
      const m=await withTx(async client=>{
        const out=await insertMessage(client,{conversationId,senderType,senderId,body:'',type,name,mime,data:req.body});
        await audit(client,{actorType:senderType,actorId:senderId,action:'support.attachment_sent',entityType:'support_conversation',entityId:conversationId,ip:req.ip,
          details:{message_id:out.id,message_type:type,mime,size:req.body.length}});
        if(isStaff) await client.query(`INSERT INTO notifications(user_id,type,title,body) VALUES($1,'support','Support sent an attachment',$2)`,[c.user_id,'A support agent sent an attachment in '+c.subject]);
        return out;
      });
      const message=safeMessage(m,isStaff);broadcastSupportMessage(conversationId,message);
      res.status(201).json({message});
    } catch(e){next(e)}
  });
}
customerSupportRouter.post('/support/conversations/:id/attachments',attachment);
staffSupportRouter.post('/support/conversations/:id/attachments',attachment);

async function serveAttachment(req,res,isStaff,userId) {
  if(!id.safeParse(req.params.id).success||!id.safeParse(req.params.messageId).success) throw notFound('Attachment not found');
  await ownedConversation(req.params.id,userId,isStaff);
  const m=(await query(messageSelect+' WHERE id=$1 AND conversation_id=$2',[req.params.messageId,req.params.id])).rows[0];
  if(!m?.attachment_data) throw notFound('Attachment not found');
  const safeName=String(m.attachment_name||'attachment').replace(/["\\\r\n]/g,'_');
  res.set('X-Content-Type-Options','nosniff').set('Content-Disposition',`inline; filename="${safeName}"`).type(m.attachment_mime).send(m.attachment_data);
}
customerSupportRouter.get('/support/conversations/:id/messages/:messageId/attachment',(req,res)=>serveAttachment(req,res,false,req.user.id));
staffSupportRouter.get('/support/conversations/:id/messages/:messageId/attachment',(req,res)=>serveAttachment(req,res,true,null));
