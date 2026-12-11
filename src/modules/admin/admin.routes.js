import express, { Router } from 'express';
import { z } from 'zod';
import { query, withTx } from '../../database/pool.js';
import { requirePermission, requireStaff } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { audit, notify } from '../../services/audit.js';
import { sendTransactionEmail } from '../../services/transaction-email.js';
import { sendMail } from '../../services/mailer.js';
import { badRequest, forbidden, notFound, conflict } from '../../utils/errors.js';
import { formatDb } from '../../utils/money.js';
import { getBalances, lockCustomerAccounts, publicBalances, ensureSystemAccount, createFinancialTransaction, postJournal } from '../ledger/ledger.service.js';
import * as adj from '../accounting/adjustments.service.js';
import { hashSecret, openCustomerAccount } from '../auth/auth.service.js';

export const adminRouter = Router();
adminRouter.use(requireStaff);

const page = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) });

const isSuperAdmin = (staff) => staff.roleCodes?.has('super_admin') || staff.roleCodes?.has('operations_admin');
adminRouter.get('/email/status', async (req, res) => {
  if (!isSuperAdmin(req.staff)) throw forbidden('Only an authorized administrator can inspect email delivery settings');
  res.json({
    configured: Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL),
    apiKeyConfigured: Boolean(process.env.RESEND_API_KEY),
    senderConfigured: Boolean(process.env.RESEND_FROM_EMAIL),
    appUrlConfigured: Boolean(process.env.APP_BASE_URL && process.env.APP_BASE_URL.startsWith('https://')),
    sender: process.env.RESEND_FROM_EMAIL || null,
    appUrl: process.env.APP_BASE_URL || null
  });
});
adminRouter.post('/email/test', async (req, res) => {
  if (!isSuperAdmin(req.staff)) throw forbidden('Only an authorized administrator can send an email delivery test');
  const result = await sendMail({ to: req.staff.email, template: 'system-test' });
  res.status(result.sent ? 200 : 503).json({
    sent: result.sent,
    reason: result.reason || null,
    message: result.sent ? 'Test email sent to your staff email address.' : 'Email delivery failed. Check the Resend settings and server logs.'
  });
});


// Customer identities and their first account are created by authorized staff only.
const createCustomerSchema = z.object({
  email: z.email().max(254),
  fullName: z.string().trim().min(2).max(120),
  countryCode: z.string().length(2).transform(v => v.toUpperCase()),
  initialPassword: z.string().min(12).max(128),
  phone: z.string().regex(/^\+[1-9]\d{6,14}$/).optional(),
  nationality: z.string().length(2).transform(v => v.toUpperCase()).optional()
});
adminRouter.post('/customers', requirePermission('customers.create'), validate(createCustomerSchema), async (req, res) => {
  const input = req.validated;
  const created = await withTx(async client => {
    const country = (await client.query(
      'SELECT code, default_currency FROM countries WHERE code = $1 AND onboarding_enabled = true',
      [input.countryCode])).rows[0];
    if (!country) throw badRequest('country_unavailable', 'Customer onboarding is not enabled for this country');
    let user;
    try {
      user = (await client.query(
        `INSERT INTO users (email, password_hash, status, country_code, display_currency, phone, must_change_password)
         VALUES ($1,$2,'active',$3,$4,$5,true)
         RETURNING id, email, status, country_code, display_currency`,
        [input.email.toLowerCase(), await hashSecret(input.initialPassword), country.code, country.default_currency, input.phone ?? null])).rows[0];
    } catch (error) {
      if (error.code === '23505') throw conflict('email_in_use', 'A customer with this email already exists');
      throw error;
    }
    await client.query('INSERT INTO user_profiles (user_id, full_name, nationality) VALUES ($1,$2,$3)',
      [user.id, input.fullName, input.nationality ?? null]);
    const account = await openCustomerAccount(client, user.id, country.default_currency);
    await client.query("UPDATE customer_accounts SET status = 'active' WHERE id = $1", [account.id]);
    await audit(client, { actorType: 'staff', actorId: req.staff.id, action: 'customer.created_by_staff',
      entityType: 'user', entityId: user.id, ip: req.ip, details: { countryCode: country.code, accountId: account.id } });
    return { user, account: { ...account, status: 'active' } };
  });
  res.status(201).json({ ...created, mustChangePassword: true });
});

// Additional currency accounts are also provisioned by authorized staff, never self-opened by customers.
adminRouter.post('/customers/:id/accounts', requirePermission('customers.create'),
  validate(z.object({ currency: z.string().length(3).transform(v => v.toUpperCase()) }),), async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) throw notFound('Customer not found');
    const account = await withTx(async client => {
      const user = (await client.query(
        "SELECT id FROM users WHERE id=$1 AND deleted_at IS NULL AND status <> 'closed' FOR UPDATE", [req.params.id])).rows[0];
      if (!user) throw notFound('Customer not found');
      const currency = (await client.query('SELECT code FROM currencies WHERE code=$1 AND enabled=true', [req.validated.currency])).rows[0];
      if (!currency) throw badRequest('currency_unavailable', 'This currency is not enabled');
      try {
        const created = await openCustomerAccount(client, user.id, currency.code);
        await client.query("UPDATE customer_accounts SET status='active',updated_at=now() WHERE id=$1", [created.id]);
        await audit(client, { actorType: 'staff', actorId: req.staff.id, action: 'customer.currency_account_created',
          entityType: 'customer_account', entityId: created.id, ip: req.ip, details: { userId: user.id, currency: currency.code } });
        return { ...created, status: 'active' };
      } catch (error) {
        if (error.code === '23505') throw conflict('currency_account_exists', 'Customer already has an account in this currency');
        throw error;
      }
    });
    res.status(201).json({ account });
  });

// Super Admin directory: show every administrator and assigned role without exposing credentials.
adminRouter.get('/staff', async (req, res) => {
  if (!isSuperAdmin(req.staff)) throw forbidden('Only an authorized administrator can view the administrator directory');
  const { rows } = await query(`
    SELECT s.id, s.email, s.full_name, s.status, s.created_at,
           COALESCE((
             SELECT array_agg(r.code ORDER BY r.code)
               FROM staff_role_assignments a JOIN roles r ON r.id = a.role_id
              WHERE a.staff_id = s.id
           ), ARRAY[]::text[]) AS roles,
           (SELECT creator.full_name FROM staff_role_assignments a
              LEFT JOIN staff_users creator ON creator.id = a.granted_by
             WHERE a.staff_id = s.id ORDER BY a.created_at ASC LIMIT 1) AS created_by_name,
           (SELECT creator.email FROM staff_role_assignments a
              LEFT JOIN staff_users creator ON creator.id = a.granted_by
             WHERE a.staff_id = s.id ORDER BY a.created_at ASC LIMIT 1) AS created_by_email
      FROM staff_users s
     ORDER BY s.created_at DESC, s.email ASC
  `);
  res.json({ staff: rows });
});

// Only a Super Admin may create staff/admin identities. The app cannot create another Super Admin.
adminRouter.post('/staff', async (req, res) => {
  if (!isSuperAdmin(req.staff)) throw forbidden('Only an authorized administrator can create administrators');
  const input = z.object({
    email: z.email().trim().max(254).transform(v => v.toLowerCase()), fullName: z.string().trim().min(2).max(120),
    password: z.string().min(14).max(128),
    role: z.enum(['operations_admin','accountant','accounting_approver','support_agent','support_supervisor','compliance_officer','fraud_analyst','auditor'])
  }).parse(req.body);
  const created = await withTx(async client => {
    let staff;
    try {
      staff = (await client.query(
        'INSERT INTO staff_users (email, full_name, password_hash) VALUES ($1,$2,$3) RETURNING id,email,full_name,status',
        [input.email.toLowerCase(), input.fullName, await hashSecret(input.password)])).rows[0];
    } catch (error) {
      if (error.code === '23505') throw conflict('staff_email_in_use', 'A staff user with this email already exists');
      throw error;
    }
    const assignment = await client.query(
      'INSERT INTO staff_role_assignments (staff_id, role_id, granted_by) SELECT $1,id,$2 FROM roles WHERE code = $3 RETURNING role_id',
      [staff.id, req.staff.id, input.role]);
    if (!assignment.rowCount) throw badRequest('invalid_role', 'The selected staff role is unavailable');
    await audit(client, { actorType: 'staff', actorId: req.staff.id, action: 'staff.created',
      entityType: 'staff_user', entityId: staff.id, ip: req.ip, details: { role: input.role } });
    return staff;
  });
  res.status(201).json({ staff: created, role: input.role });
});

// ----- International transfer instructions -----
adminRouter.get('/international-transfers', requirePermission('ledger.read'), async(_req,res)=>{
  const {rows}=await query(`SELECT r.id,r.beneficiary_name,r.beneficiary_iban,r.beneficiary_swift,r.bank_name,r.bank_country,r.destination_currency,r.source_amount,r.source_currency,r.purpose,r.status,r.created_at,r.financial_transaction_id,ft.reference AS transaction_reference,u.email,p.full_name
    FROM international_transfer_requests r JOIN users u ON u.id=r.user_id JOIN user_profiles p ON p.user_id=u.id LEFT JOIN financial_transactions ft ON ft.id=r.financial_transaction_id
    ORDER BY r.created_at DESC LIMIT 200`);
  res.json({requests:rows});
});

adminRouter.post('/transactions/:reference/approve', requirePermission('ledger.read'), async(req,res)=>{
  const result=await withTx(async client=>{
    const referenceRow=(await client.query('SELECT id FROM financial_transactions WHERE reference=$1',[req.params.reference])).rows[0];
    if(!referenceRow)throw notFound('Pending transaction not found');
    const transfer=(await client.query('SELECT id,status FROM international_transfer_requests WHERE financial_transaction_id=$1 FOR UPDATE',[referenceRow.id])).rows[0];
    if(!transfer)throw conflict('approval_not_supported','This pending transaction has no supported approval workflow');
    if(transfer.status!=='pending')throw conflict('transfer_not_pending','Only pending transfers can be approved');
    const tx=(await client.query('SELECT id,reference,status,user_id FROM financial_transactions WHERE id=$1 FOR UPDATE',[referenceRow.id])).rows[0];
    if(!tx||tx.status!=='pending')throw conflict('transaction_not_pending','Only pending transactions can be approved');
    await client.query("UPDATE international_transfer_requests SET status='processing',updated_at=now() WHERE id=$1",[transfer.id]);
    await client.query("UPDATE financial_transactions SET status='processing',updated_at=now() WHERE id=$1",[tx.id]);
    await notify(client,tx.user_id,'transfer','International transfer approved','Your international transfer has been approved for processing. The debit remains reserved while processing continues.');
    await audit(client,{actorType:'staff',actorId:req.staff.id,action:'transaction.pending_approved',entityType:'financial_transaction',entityId:tx.id,ip:req.ip,details:{reference:tx.reference,request_id:transfer.id,next_status:'processing'}});
    return {reference:tx.reference,status:'processing'};
  });
  res.json({transaction:result});
});

adminRouter.post('/international-transfers/:id/approve', requirePermission('ledger.read'), async(req,res)=>{
  if(!z.uuid().safeParse(req.params.id).success)throw notFound('International transfer not found');
  const result=await withTx(async client=>{
    const transfer=(await client.query('SELECT * FROM international_transfer_requests WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
    if(!transfer)throw notFound('International transfer not found');
    if(transfer.status!=='pending')throw conflict('transfer_not_pending','Only pending transfers can be approved');
    const tx=(await client.query('SELECT id,reference,status,user_id FROM financial_transactions WHERE id=$1 FOR UPDATE',[transfer.financial_transaction_id])).rows[0];
    if(!tx||tx.status!=='pending')throw conflict('transaction_not_pending','The related debit is not pending');
    await client.query("UPDATE international_transfer_requests SET status='processing',updated_at=now() WHERE id=$1",[transfer.id]);
    await client.query("UPDATE financial_transactions SET status='processing',updated_at=now() WHERE id=$1",[tx.id]);
    await notify(client,tx.user_id,'transfer','International transfer approved','Your international transfer has been approved for processing. The debit remains reserved while processing continues.');
    await audit(client,{actorType:'staff',actorId:req.staff.id,action:'transaction.pending_approved',entityType:'financial_transaction',entityId:tx.id,ip:req.ip,details:{reference:tx.reference,request_id:transfer.id,next_status:'processing'}});
    return {reference:tx.reference,status:'processing'};
  });
  res.json({transaction:result});
});

adminRouter.post('/international-transfers/:id/reject', requirePermission('ledger.read'), validate(z.object({reason:z.string().trim().min(10).max(500)})), async(req,res)=>{
  if(!z.uuid().safeParse(req.params.id).success)throw notFound('International transfer not found');
  const result=await withTx(async client=>{
    const request=(await client.query("SELECT * FROM international_transfer_requests WHERE id=$1 FOR UPDATE",[req.params.id])).rows[0];
    if(!request)throw notFound('International transfer not found');
    if(request.status==='rejected')return {replayed:true,status:'rejected'};
    if(!['pending','processing'].includes(request.status))throw conflict('transfer_not_rejectable','Only pending transfers can be rejected and refunded');
    if(!request.financial_transaction_id)throw conflict('transfer_not_debited','This request has no debit to refund');
    const original=(await client.query('SELECT * FROM financial_transactions WHERE id=$1 FOR UPDATE',[request.financial_transaction_id])).rows[0];
    if(!original||original.status!=='pending')throw conflict('pending_debit_missing','The pending debit cannot be reversed');
    const account=(await lockCustomerAccounts(client,[request.source_account_id]))[request.source_account_id];
    const pendingLedger=await ensureSystemAccount(client,'INTERNATIONAL_PENDING',request.source_currency);
    const refund=await createFinancialTransaction(client,{
      type:'reversal',status:'completed',currency:request.source_currency,amount:request.source_amount,
      description:'Refund for rejected international transfer '+original.reference,
      staffId:req.staff.id,userId:request.user_id,toAccountId:account.id,reversesId:original.id,isTest:account.is_test,
      metadata:{reason:req.validated.reason,international_transfer_request_id:request.id}
    });
    await postJournal(client,{transactionId:refund.id,description:'Refund rejected international transfer '+original.reference,currency:request.source_currency,
      lines:[{ledgerAccountId:pendingLedger,direction:'D',amount:request.source_amount},{ledgerAccountId:account.ledger_account_id,direction:'C',amount:request.source_amount}]});
    await client.query("UPDATE financial_transactions SET status='failed',updated_at=now() WHERE id=$1",[original.id]);
    await client.query("UPDATE international_transfer_requests SET status='rejected',updated_at=now() WHERE id=$1",[request.id]);
    await notify(client,request.user_id,'transfer','International transfer rejected and refunded',`Your transfer of ${request.source_amount} ${request.source_currency} was rejected. The funds have been returned to your account.`);
    await audit(client,{actorType:'staff',actorId:req.staff.id,action:'transfer.international.rejected_refunded',entityType:'international_transfer_request',entityId:request.id,ip:req.ip,
      details:{original_reference:original.reference,refund_reference:refund.reference,reason:req.validated.reason}});
    return {replayed:false,status:'rejected',refundReference:refund.reference,accountId:account.id,amount:request.source_amount,currency:request.source_currency};
  });
  if(!result.replayed)result.email=await sendTransactionEmail({accountId:result.accountId,direction:'credit',amount:result.amount,currency:result.currency,reference:result.refundReference,description:'Refund for rejected international transfer'});
  delete result.accountId;delete result.amount;delete result.currency;
  res.json(result);
});


// ----- Customers -----
adminRouter.get('/customers', requirePermission('customers.read'),
  validate(page.extend({ q: z.string().trim().max(100).refine(value => value.length === 0 || value.length >= 2, 'Search query must be empty or at least 2 characters').default('') }), 'query'), async (req, res) => {
    const { q, limit, offset } = req.validatedQuery;
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    const { rows } = await query(
      `SELECT DISTINCT u.id, u.email, p.full_name, p.profile_photo_updated_at, u.country_code, u.status, u.kyc_status
         FROM users u JOIN user_profiles p ON p.user_id = u.id
         LEFT JOIN customer_accounts a ON a.user_id = u.id
        WHERE u.deleted_at IS NULL AND ($1 = '' OR u.id::text = $1 OR u.email ILIKE $2 OR p.full_name ILIKE $2 OR a.public_identifier = $1)
        ORDER BY p.full_name LIMIT $3 OFFSET $4`, [q, like, limit, offset]);
    res.json({ customers: rows, limit, offset });
  });

adminRouter.delete('/customers/:id', (req, _res, next) => {
  const isSuperAdmin = req.staff?.roleCodes?.has?.('super_admin') || req.staff?.roleCodes?.has?.('operations_admin') || req.staff?.roles?.includes?.('super_admin') || req.staff?.roles?.includes?.('operations_admin') || req.staff?.role_codes?.includes?.('super_admin') || req.staff?.role_codes?.includes?.('operations_admin');
  if (!isSuperAdmin && !req.staff?.permissions?.has?.('customers.delete')) throw forbidden('Missing permission: customers.delete');
  next();
}, async (req, res) => {
  if (!z.uuid().safeParse(req.params.id).success) throw notFound('Customer not found');
  await withTx(async client => {
    const customer = (await client.query(
      "SELECT id, status FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
      [req.params.id]
    )).rows[0];
    if (!customer) throw notFound('Customer not found');
    await client.query(
      "UPDATE users SET deleted_at = now(), status = 'closed' WHERE id = $1",
      [customer.id]
    );
    await client.query(
      "UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND kind = 'customer' AND revoked_at IS NULL",
      [customer.id]
    );
    await audit(client, {
      actorType: 'staff', actorId: req.staff.id, action: 'customer.deleted',
      entityType: 'user', entityId: customer.id, ip: req.ip,
      details: { previous_status: customer.status, deletion_type: 'soft_delete' }
    });
  });
  res.json({ deleted: true, customerId: req.params.id });
});

adminRouter.patch('/customers/:id/status', (req,_res,next) => {
  const isSuperAdmin=req.staff?.roleCodes?.has?.('super_admin')||req.staff?.roleCodes?.has?.('operations_admin')||req.staff?.roles?.includes?.('super_admin')||req.staff?.roles?.includes?.('operations_admin')||req.staff?.role_codes?.includes?.('super_admin')||req.staff?.role_codes?.includes?.('operations_admin');
  if(!isSuperAdmin&&!req.staff?.permissions?.has?.('customers.suspend')) throw forbidden('Missing permission: customers.suspend');
  next();
}, validate(z.object({status:z.enum(['active','suspended']),reason:z.string().trim().min(10).max(500)})), async(req,res)=>{
  if(!z.uuid().safeParse(req.params.id).success) throw notFound('Customer not found');
  const updated=await withTx(async client=>{
    const user=(await client.query("SELECT id,status FROM users WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",[req.params.id])).rows[0];
    if(!user) throw notFound('Customer not found');
    if(!['active','suspended'].includes(user.status)) throw badRequest('invalid_customer_status','Only active or suspended customers can be changed here');
    if(user.status===req.validated.status) return {id:user.id,status:user.status,unchanged:true};
    const row=(await client.query('UPDATE users SET status=$2,updated_at=now() WHERE id=$1 RETURNING id,status',[user.id,req.validated.status])).rows[0];
    await audit(client,{actorType:'staff',actorId:req.staff.id,action:req.validated.status==='suspended'?'customer.suspended':'customer.reactivated',entityType:'user',entityId:user.id,ip:req.ip,details:{previous_status:user.status,reason:req.validated.reason,support_access_preserved:true}});
    await notify(client,user.id,'security',req.validated.status==='suspended'?'Account access suspended':'Account access restored',req.validated.status==='suspended'?'Your banking access is suspended. You can still contact ZenvoBank Support through live chat.':'Your banking access has been restored.');
    return row;
  });
  res.json({customer:updated,supportAccess:updated.status==='suspended'});
});

adminRouter.get('/customers/:id', requirePermission('customers.read'), async (req, res) => {
  if (!z.uuid().safeParse(req.params.id).success) throw notFound('Customer not found');
  const u = (await query(
    `SELECT u.id, u.email, u.status, u.country_code, u.display_currency, u.kyc_status, u.email_verified_at, u.created_at, p.full_name, p.profile_photo_updated_at
       FROM users u JOIN user_profiles p ON p.user_id = u.id WHERE u.id = $1`, [req.params.id])).rows[0];
  if (!u) throw notFound('Customer not found');
  const accts = (await query(`SELECT id, public_identifier, currency, status, is_test FROM customer_accounts WHERE user_id = $1 ORDER BY created_at`, [u.id])).rows;
  const accounts = [];
  for (const a of accts) accounts.push({ ...a, balances: publicBalances(await getBalances({ query }, a.id)) });
  await query(`INSERT INTO audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip) VALUES ('staff',$1,'customer.viewed','user',$2,$3)`, [req.staff.id, u.id, req.ip]);
  res.json({ ...u, accounts });
});

// Customer profile photos are optional and uploaded by authorized staff.
adminRouter.get('/customers/:id/profile-photo', requirePermission('customers.read'), async (req, res) => {
  if (!z.uuid().safeParse(req.params.id).success) throw notFound('Customer not found');
  const photo = (await query(
    'SELECT profile_photo_data, profile_photo_mime FROM user_profiles WHERE user_id=$1',
    [req.params.id])).rows[0];
  if (!photo?.profile_photo_data) throw notFound('Customer profile photo not found');
  res.set('Content-Type', photo.profile_photo_mime)
    .set('Cache-Control', 'private, no-store')
    .set('X-Content-Type-Options', 'nosniff')
    .send(photo.profile_photo_data);
});

adminRouter.put('/customers/:id/profile-photo', requirePermission('customers.create'),
  express.raw({ type: '*/*', limit: '3mb' }), async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) throw notFound('Customer not found');
    if (!Buffer.isBuffer(req.body) || req.body.length < 1) throw badRequest('empty_photo', 'Choose a profile picture first');
    const mime = String(req.get('content-type') || '').split(';')[0].toLowerCase();
    const data = req.body;
    const signatures = {
      'image/jpeg': data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
      'image/png': data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])),
      'image/webp': data.length >= 12 && data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP'
    };
    if (!Object.hasOwn(signatures, mime) || !signatures[mime]) {
      throw badRequest('invalid_profile_photo', 'Use a valid JPEG, PNG or WebP image');
    }
    await withTx(async client => {
      const updated = await client.query(
        'UPDATE user_profiles SET profile_photo_data=$2, profile_photo_mime=$3, profile_photo_updated_at=now() WHERE user_id=$1',
        [req.params.id, data, mime]);
      if (!updated.rowCount) throw notFound('Customer not found');
      await audit(client, {
        actorType: 'staff', actorId: req.staff.id, action: 'customer.profile_photo_updated',
        entityType: 'user', entityId: req.params.id, ip: req.ip,
        details: { mimeType: mime, sizeBytes: data.length }
      });
    });
    res.json({ saved: true });
  });

// Customer transaction history for staff, with a separate auditable effective date.
adminRouter.get('/customers/:id/transactions', requirePermission('ledger.read'), async (req, res) => {
  if (!z.uuid().safeParse(req.params.id).success) throw notFound('Customer not found');
  const user = (await query('SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL', [req.params.id])).rows[0];
  if (!user) throw notFound('Customer not found');
  const { rows } = await query(
    `SELECT t.reference, t.type, t.status, t.description, t.currency, t.amount,
            t.created_at, t.effective_at, COALESCE(t.effective_at, t.created_at) AS transaction_date,
            CASE p.direction WHEN 'C' THEN 'credit' ELSE 'debit' END AS direction
       FROM financial_transactions t
       JOIN journal_entries j ON j.financial_transaction_id = t.id
       JOIN ledger_postings p ON p.journal_entry_id = j.id
       JOIN customer_accounts a ON a.ledger_account_id = p.ledger_account_id
      WHERE a.user_id = $1
      ORDER BY COALESCE(t.effective_at, t.created_at) DESC, t.created_at DESC
      LIMIT 200`, [req.params.id]);
  await query(`INSERT INTO audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip)
    VALUES ('staff',$1,'customer.transactions_viewed','user',$2,$3)`, [req.staff.id, user.id, req.ip]);
  res.json({ transactions: rows });
});

adminRouter.put('/customers/:id/transactions/:reference/effective-date', (req,_res,next)=>{const superAdmin=req.staff?.roleCodes?.has?.('super_admin')||req.staff?.roleCodes?.has?.('operations_admin');if(!superAdmin&&!req.staff?.permissions?.has?.('transactions.date_edit'))throw forbidden('Missing permission: transactions.date_edit');next();},
  validate(z.object({
    effectiveAt: z.string().datetime({ offset: true }),
    reason: z.string().trim().min(10).max(500)
  })), async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) throw notFound('Customer not found');
    const effectiveAt = new Date(req.validated.effectiveAt);
    if (!Number.isFinite(effectiveAt.getTime())) throw badRequest('invalid_effective_date', 'Enter a valid transaction date');
    const out = await withTx(async client => {
      const tx = (await client.query(
        `SELECT t.id, t.reference, t.effective_at, t.created_at
           FROM financial_transactions t
          WHERE t.reference = $1 AND EXISTS (
            SELECT 1 FROM journal_entries j
            JOIN ledger_postings p ON p.journal_entry_id = j.id
            JOIN customer_accounts a ON a.ledger_account_id = p.ledger_account_id
            WHERE j.financial_transaction_id = t.id AND a.user_id = $2
          ) FOR UPDATE`, [req.params.reference, req.params.id])).rows[0];
      if (!tx) throw notFound('Customer transaction not found');
      const previousDate = tx.effective_at ?? tx.created_at;
      const updated = (await client.query(
        'UPDATE financial_transactions SET effective_at = $2 WHERE id = $1 RETURNING reference, effective_at',
        [tx.id, effectiveAt.toISOString()])).rows[0];
      await audit(client, { actorType: 'staff', actorId: req.staff.id, action: 'transaction.effective_date_changed',
        entityType: 'financial_transaction', entityId: tx.id, ip: req.ip,
        details: { reference: tx.reference, previous_effective_date: previousDate, effective_at: updated.effective_at, reason: req.validated.reason } });
      return updated;
    });
    res.json({ transaction: out });
  });

adminRouter.post('/accounts/:id/status', requirePermission('accounts.restrict'),
  validate(z.object({ status: z.enum(['active', 'restricted']), reason: z.string().trim().min(10).max(500) })), async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) throw notFound('Account not found');
    const out = await withTx(async (client) => {
      const a = (await lockCustomerAccounts(client, [req.params.id]))[req.params.id];
      if (a.status === 'pending' || a.status === 'closed') throw badRequest('invalid_transition', `Cannot change a ${a.status} account`);
      await client.query('UPDATE customer_accounts SET status = $2, updated_at = now() WHERE id = $1', [a.id, req.validated.status]);
      await audit(client, { actorType: 'staff', actorId: req.staff.id, action: `account.${req.validated.status}`, entityType: 'customer_account', entityId: a.id, ip: req.ip,
        details: { from: a.status, reason: req.validated.reason } });
      if (req.validated.status === 'restricted') await notify(client, a.user_id, 'security', 'Account restricted', 'Your account has been restricted. Please contact support.');
      return { id: a.id, status: req.validated.status };
    });
    res.json(out);
  });

// ----- Ledger & reconciliation -----
adminRouter.get('/ledger', requirePermission('ledger.read'),
  validate(page.extend({ customerAccountId: z.uuid().optional(), ledgerAccountCode: z.string().max(80).optional() }), 'query'), async (req, res) => {
    const { customerAccountId, ledgerAccountCode, limit, offset } = req.validatedQuery;
    if (!customerAccountId && !ledgerAccountCode) throw badRequest('filter_required', 'Provide customerAccountId or ledgerAccountCode');
    const { rows } = await query(
      `SELECT p.id, j.id AS journal_entry_id, t.reference, t.type, t.status, t.is_test, la.code AS ledger_account, p.direction, p.amount, p.currency, j.posted_at, j.description
         FROM ledger_postings p JOIN journal_entries j ON j.id = p.journal_entry_id
         JOIN financial_transactions t ON t.id = j.financial_transaction_id JOIN ledger_accounts la ON la.id = p.ledger_account_id
        WHERE la.id = (SELECT ledger_account_id FROM customer_accounts WHERE id = $1) OR la.code = $2
        ORDER BY p.id DESC LIMIT $3 OFFSET $4`, [customerAccountId ?? null, ledgerAccountCode ?? null, limit, offset]);
    const dec = Object.fromEntries((await query('SELECT code, decimals FROM currencies')).rows.map(c => [c.code, c.decimals]));
    res.json({ postings: rows.map(r => ({ ...r, amount: formatDb(r.amount, dec[r.currency]) })), limit, offset });
  });

adminRouter.get('/reconciliation/ledger-integrity', requirePermission('reconciliation.read'), async (_req, res) => {
  const unbalanced = (await query(
    `SELECT journal_entry_id,
            SUM(amount) FILTER (WHERE direction='D') AS debits, SUM(amount) FILTER (WHERE direction='C') AS credits
       FROM ledger_postings GROUP BY journal_entry_id
     HAVING COALESCE(SUM(amount) FILTER (WHERE direction='D'),0) <> COALESCE(SUM(amount) FILTER (WHERE direction='C'),0)`)).rows;
  const trial = (await query(
    `SELECT currency, SUM(amount) FILTER (WHERE direction='D') AS debits, SUM(amount) FILTER (WHERE direction='C') AS credits
       FROM ledger_postings GROUP BY currency ORDER BY currency`)).rows;
  const negative = (await query(
    `SELECT la.code, SUM(CASE p.direction WHEN 'C' THEN p.amount ELSE -p.amount END) AS balance
       FROM ledger_accounts la JOIN ledger_postings p ON p.ledger_account_id = la.id WHERE la.is_customer
      GROUP BY la.code HAVING SUM(CASE p.direction WHEN 'C' THEN p.amount ELSE -p.amount END) < 0`)).rows;
  const orphan = (await query(
    `SELECT t.reference FROM financial_transactions t
      WHERE t.status IN ('completed','reversed') AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.financial_transaction_id = t.id)`)).rows;
  const trialBalanced = trial.every(t => t.debits === t.credits);
  res.json({ ok: !unbalanced.length && trialBalanced && !negative.length && !orphan.length,
    unbalanced_entries: unbalanced, trial_balance_by_currency: trial, negative_customer_balances: negative, completed_without_postings: orphan,
    note: 'Operational integrity check of the internal ledger. Provider/bank reconciliation is not connected yet.' });
});

// ----- Adjustments -----
const adjustmentSchema = z.object({
  customerAccountId: z.uuid(),
  direction: z.enum(['credit', 'debit']),
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  reasonCode: z.string().min(3).max(40),
  explanation: z.string().trim().min(10).max(1000),
  internalReference: z.string().trim().min(3).max(100),
  externalReference: z.string().trim().min(3).max(100).optional(),
  evidenceRef: z.string().trim().max(300).optional(),
  depositNoticeId: z.uuid().optional(),
});
const idKey = (req) => {
  const k = req.get('idempotency-key');
  if (!k || k.length < 8 || k.length > 100) throw badRequest('idempotency_key_required', 'Idempotency-Key header (8-100 chars) is required');
  return k;
};
const uuidParam = (req) => { if (!z.uuid().safeParse(req.params.id).success) throw notFound('Adjustment not found'); return req.params.id; };

adminRouter.get('/adjustment-reasons', requirePermission('adjustments.create'), async (_req, res) => {
  res.json({ reasons: (await query("SELECT code, name, direction, requires_external_reference FROM adjustment_reasons WHERE enabled = true AND code NOT IN ('DEPOSIT_CONFIRMED', 'PROMOTIONAL_CREDIT') ORDER BY direction, name")).rows });
});

adminRouter.get('/adjustment-accounts', requirePermission('adjustments.create'),
  validate(page.extend({ q: z.string().trim().min(2).max(100) }), 'query'), async (req, res) => {
    const { q, limit, offset } = req.validatedQuery;
    const like = `%${q}%`;
    const { rows } = await query(
      `SELECT a.id AS account_id, a.public_identifier, a.currency, a.status AS account_status,
              u.id AS customer_id, u.email, p.full_name
         FROM customer_accounts a
         JOIN users u ON u.id = a.user_id
         JOIN user_profiles p ON p.user_id = u.id
        WHERE u.deleted_at IS NULL AND u.status = 'active' AND a.status = 'active'
          AND (u.id::text = $1 OR a.id::text = $1 OR a.public_identifier = $1
               OR u.email ILIKE $2 OR p.full_name ILIKE $2)
        ORDER BY p.full_name, a.currency LIMIT $3 OFFSET $4`,
      [q, like, limit, offset]);
    res.json({ accounts: rows, limit, offset });
  });

adminRouter.post('/adjustments', requirePermission('adjustments.create'), validate(adjustmentSchema), async (req, res) => {
  const out = await adj.createAdjustment({ staff: req.staff, input: req.validated, idempotencyKey: idKey(req), ip: req.ip });
  res.status(out.replayed ? 200 : 201).json(out);
});
adminRouter.get('/adjustments', requirePermission('adjustments.read'),
  validate(page.extend({ status: z.enum(['pending_approval', 'posted', 'rejected']).optional() }), 'query'), async (req, res) => {
    res.json({ adjustments: await adj.listAdjustments(req.validatedQuery), ...page.parse(req.query) });
  });
adminRouter.get('/adjustments/:id', requirePermission('adjustments.read'), async (req, res) => {
  res.json(await adj.getAdjustment(uuidParam(req)));
});
adminRouter.post('/adjustments/:id/approve', requirePermission('adjustments.approve'),
  validate(z.object({ comment: z.string().max(500).optional() })), async (req, res) => {
    res.json(await adj.approveAdjustment({ staff: req.staff, id: uuidParam(req), comment: req.validated.comment, ip: req.ip }));
  });
adminRouter.post('/adjustments/:id/reject', requirePermission('adjustments.approve'),
  validate(z.object({ reason: z.string().trim().min(5).max(500) })), async (req, res) => {
    res.json(await adj.rejectAdjustment({ staff: req.staff, id: uuidParam(req), reason: req.validated.reason, ip: req.ip }));
  });

adminRouter.put('/adjustment-limits/:currency', requirePermission('settings.manage'),
  validate(z.object({ autoPostLimit: z.string().regex(/^\d+(\.\d+)?$/), dualApprovalLimit: z.string().regex(/^\d+(\.\d+)?$/) })), async (req, res) => {
    const ccy = String(req.params.currency).toUpperCase();
    await withTx(async (client) => {
      const c = (await client.query('SELECT 1 FROM currencies WHERE code = $1', [ccy])).rowCount;
      if (!c) throw notFound('Currency not found');
      await client.query(
        `INSERT INTO adjustment_limits (currency, auto_post_limit, dual_approval_limit) VALUES ($1,$2,$3)
         ON CONFLICT (currency) DO UPDATE SET auto_post_limit = EXCLUDED.auto_post_limit, dual_approval_limit = EXCLUDED.dual_approval_limit, updated_at = now()`,
        [ccy, req.validated.autoPostLimit, req.validated.dualApprovalLimit]);
      await audit(client, { actorType: 'staff', actorId: req.staff.id, action: 'settings.adjustment_limits_changed', entityType: 'currency', entityId: ccy, ip: req.ip, details: req.validated });
    });
    res.json({ currency: ccy, ...req.validated });
  });

// ----- Audit -----
adminRouter.get('/audit-logs', requirePermission('audit.read'),
  validate(page.extend({ action: z.string().max(80).optional(), entityId: z.string().max(80).optional() }), 'query'), async (req, res) => {
    const { action, entityId, limit, offset } = req.validatedQuery;
    const { rows } = await query(
      `SELECT id, actor_type, actor_id, action, entity_type, entity_id, ip, details, created_at FROM audit_logs
        WHERE ($1::text IS NULL OR action = $1) AND ($2::text IS NULL OR entity_id = $2) ORDER BY id DESC LIMIT $3 OFFSET $4`,
      [action ?? null, entityId ?? null, limit, offset]);
    res.json({ logs: rows, limit, offset });
  });
