import { Router } from 'express';
import { z } from 'zod';
import { query, withTx } from '../../database/pool.js';
import { requireUser, requireStaff, requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { audit } from '../../services/audit.js';
import { badRequest, conflict, notFound, unprocessable } from '../../utils/errors.js';
import { createAdjustment } from '../accounting/adjustments.service.js';
import { parseAmount, toUnits } from '../../utils/money.js';

export const depositCustomerRouter = Router();
export const depositStaffRouter = Router();

const noticeSchema = z.object({
  customerAccountId: z.uuid(),
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  method: z.enum(['cash_at_branch', 'bank_transfer']),
  depositorName: z.string().trim().min(2).max(120),
  sourceBank: z.string().trim().max(120).optional(),
  sourceReference: z.string().trim().min(3).max(120),
  depositDate: z.iso.date(),
  note: z.string().trim().max(500).optional(),
  evidenceRef: z.string().trim().max(300).optional()
});

depositCustomerRouter.get('/deposit-instructions', requireUser, async (_req, res) => {
  const { rows } = await query(
    'SELECT country_code, currency, bank_name, account_name, account_number, instructions FROM deposit_receiving_accounts WHERE enabled = true ORDER BY country_code, currency');
  res.json({ instructions: rows });
});

depositCustomerRouter.post('/deposit-notices', requireUser, validate(noticeSchema), async (req, res) => {
  const input = req.validated;
  const key = req.get('idempotency-key');
  if (!key || key.length < 8 || key.length > 100)
    throw badRequest('idempotency_key_required', 'Idempotency-Key header (8-100 chars) is required');
  const result = await withTx(async client => {
    const acct = (await client.query(
      'SELECT a.id, a.currency, a.status, c.decimals FROM customer_accounts a JOIN currencies c ON c.code = a.currency WHERE a.id = $1 AND a.user_id = $2 FOR UPDATE',
      [input.customerAccountId, req.user.id])).rows[0];
    if (!acct) throw notFound('Account not found');
    if (acct.status !== 'active') throw unprocessable('account_not_active', 'Only active accounts can receive deposits');
    const amount = parseAmount(input.amount, acct.decimals);
    if (input.method === 'bank_transfer' && !input.sourceBank)
      throw badRequest('source_bank_required', 'Provide the sending bank for a bank transfer');
    const duplicate = (await client.query(
      "SELECT * FROM customer_deposit_notices WHERE (user_id = $1 AND idempotency_key = $2) OR (COALESCE(source_bank, 'CASH') = COALESCE($3, 'CASH') AND source_reference = $4) LIMIT 1",
      [req.user.id, key, input.sourceBank ?? null, input.sourceReference])).rows[0];
    if (duplicate) {
      const sameAmount = (await client.query('SELECT $1::numeric = $2::numeric AS matches', [duplicate.amount, input.amount])).rows[0].matches;
      const storedDate = duplicate.deposit_date instanceof Date ? duplicate.deposit_date.toISOString().slice(0,10) : String(duplicate.deposit_date).slice(0,10);
      if (duplicate.user_id !== req.user.id || duplicate.customer_account_id !== acct.id || !sameAmount || duplicate.currency !== acct.currency || duplicate.source_reference !== input.sourceReference || duplicate.deposit_method !== input.method)
        throw conflict('deposit_reference_reused', 'This deposit reference has already been used with different details');
      if (duplicate.depositor_name !== input.depositorName || duplicate.source_bank !== (input.sourceBank ?? null) || storedDate !== input.depositDate)
        throw conflict('idempotency_key_reuse', 'This Idempotency-Key was already used with different deposit details');
      return { notice: duplicate, replayed: true };
    }
    const sourceExists = (await client.query(
      "SELECT id FROM customer_deposit_notices WHERE COALESCE(source_bank, 'CASH') = COALESCE($1, 'CASH') AND source_reference = $2",
      [input.sourceBank ?? null, input.sourceReference])).rows[0];
    if (sourceExists) throw conflict('deposit_reference_reused', 'This cash receipt or bank transfer reference has already been submitted');
    const { rows } = await client.query(
      `INSERT INTO customer_deposit_notices
        (reference, customer_account_id, user_id, amount, currency, deposit_method, depositor_name,
         source_bank, source_reference, idempotency_key, deposit_date, customer_note, evidence_ref)
       VALUES ('DEP-' || upper(substr(replace(gen_random_uuid()::text, '-', ''),1,16)),
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [acct.id, req.user.id, amount.text, acct.currency, input.method, input.depositorName,
       input.sourceBank ?? null, input.sourceReference, key, input.depositDate, input.note ?? null, input.evidenceRef ?? null]);
    await audit(client, { actorType: 'customer', actorId: req.user.id, action: 'deposit.notice_submitted',
      entityType: 'customer_deposit_notice', entityId: rows[0].id, ip: req.ip,
      details: { reference: rows[0].reference, amount: rows[0].amount, currency: rows[0].currency, method: rows[0].deposit_method } });
    return { notice: rows[0], replayed: false };
  });
  res.status(result.replayed ? 200 : 201).json(result);
});

depositCustomerRouter.get('/deposit-notices', requireUser, async (req, res) => {
  const { rows } = await query(
    `SELECT reference, customer_account_id, amount, currency, deposit_method, source_reference,
            deposit_date, status, rejection_reason, created_at, updated_at
       FROM customer_deposit_notices WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.user.id]);
  res.json({ notices: rows });
});

depositStaffRouter.get('/deposit-notices', requireStaff, requirePermission('adjustments.read'), async (req, res) => {
  const status = req.query.status ? String(req.query.status) : null;
  if (status && !['pending_review','verifying','awaiting_approval','posted','rejected'].includes(status))
    throw badRequest('invalid_status', 'Invalid deposit notice status');
  const { rows } = await query(
    `SELECT d.*, ca.public_identifier, p.full_name AS customer_name, u.email AS customer_email,
            s.full_name AS verified_by_name
       FROM customer_deposit_notices d
       JOIN customer_accounts ca ON ca.id = d.customer_account_id
       JOIN users u ON u.id = d.user_id
       JOIN user_profiles p ON p.user_id = u.id
       LEFT JOIN staff_users s ON s.id = d.verified_by
      WHERE ($1::text IS NULL OR d.status = $1)
      ORDER BY d.created_at ASC LIMIT 200`, [status]);
  res.json({ notices: rows });
});

depositStaffRouter.post('/deposit-notices/:id/verify', requireStaff, requirePermission('adjustments.create'),
  validate(z.object({ verificationNote: z.string().trim().min(5).max(500) })), async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) throw notFound('Deposit notice not found');
    const claim = await withTx(async client => {
      const row = (await client.query('SELECT * FROM customer_deposit_notices WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!row) throw notFound('Deposit notice not found');
      if (row.status !== 'pending_review') throw conflict('deposit_not_pending', 'Deposit notice is not awaiting verification');
      await client.query(`UPDATE customer_deposit_notices SET status = 'verifying', verified_by = $2, updated_at = now() WHERE id = $1`, [row.id, req.staff.id]);
      return row;
    });
    let adjustmentCreated = false;
    try {
      const result = await createAdjustment({
        staff: req.staff, idempotencyKey: 'deposit-' + claim.id, ip: req.ip,
        input: {
          customerAccountId: claim.customer_account_id, direction: 'credit', amount: String(claim.amount),
          reasonCode: 'DEPOSIT_CONFIRMED',
          explanation: 'Verified customer deposit. ' + req.validated.verificationNote,
          internalReference: claim.reference, externalReference: claim.source_reference,
          evidenceRef: claim.evidence_ref ?? undefined,
          depositNoticeId: claim.id
        }
      });
      adjustmentCreated = true;
      const adjustmentStatus = (await query('SELECT status FROM account_adjustments WHERE id = $1', [result.adjustment.id])).rows[0]?.status;
      const nextStatus = adjustmentStatus === 'posted' ? 'posted' : 'awaiting_approval';
      const { rows } = await query(
        `UPDATE customer_deposit_notices SET status = $3, adjustment_id = $2, updated_at = now()
          WHERE id = $1 AND status = 'verifying' RETURNING *`, [claim.id, result.adjustment.id, nextStatus]);
      await query(
        `INSERT INTO audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip, details)
         VALUES ('staff',$1,'deposit.notice_verified','customer_deposit_notice',$2,$3,$4::jsonb)`,
        [req.staff.id, claim.id, req.ip, JSON.stringify({ adjustmentId: result.adjustment.id, verificationNote: req.validated.verificationNote })]);
      res.json({ notice: rows[0], adjustment: result.adjustment });
    } catch (error) {
      if (!adjustmentCreated) await query(`UPDATE customer_deposit_notices SET status = 'pending_review', verified_by = NULL, updated_at = now()
        WHERE id = $1 AND status = 'verifying'`, [claim.id]).catch(() => {});
      throw error;
    }
  });


depositStaffRouter.post('/deposit-receiving-accounts', requireStaff, requirePermission('settings.manage'),
  validate(z.object({
    countryCode: z.string().length(2).transform(v => v.toUpperCase()),
    currency: z.string().length(3).transform(v => v.toUpperCase()),
    bankName: z.string().trim().min(2).max(120),
    accountName: z.string().trim().min(2).max(120),
    accountNumber: z.string().trim().min(4).max(40),
    instructions: z.string().trim().max(500).optional()
  })), async (req, res) => {
    const input = req.validated;
    const valid = await query('SELECT 1 FROM countries WHERE code = $1', [input.countryCode]);
    const currency = await query('SELECT 1 FROM currencies WHERE code = $1 AND enabled = true', [input.currency]);
    if (!valid.rowCount || !currency.rowCount) throw unprocessable('invalid_receiving_account', 'Country or currency is not enabled');
    const { rows } = await query(
      `INSERT INTO deposit_receiving_accounts(country_code,currency,bank_name,account_name,account_number,instructions)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id,country_code,currency,bank_name,account_name,account_number,instructions,enabled`,
      [input.countryCode,input.currency,input.bankName,input.accountName,input.accountNumber,input.instructions ?? null]);
    await query(`INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,ip,details)
      VALUES('staff',$1,'deposit.receiving_account_created','deposit_receiving_account',$2,$3,$4::jsonb)`,
      [req.staff.id,rows[0].id,req.ip,JSON.stringify({countryCode:input.countryCode,currency:input.currency,bankName:input.bankName})]);
    res.status(201).json({ receivingAccount: rows[0] });
  });

depositStaffRouter.post('/deposit-notices/:id/reject', requireStaff, requirePermission('adjustments.create'),
  validate(z.object({ reason: z.string().trim().min(5).max(500) })), async (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success) throw notFound('Deposit notice not found');
    const { rows } = await query(
      `UPDATE customer_deposit_notices SET status = 'rejected', rejection_reason = $2, verified_by = $3, updated_at = now()
        WHERE id = $1 AND status = 'pending_review' RETURNING *`,
      [req.params.id, req.validated.reason, req.staff.id]);
    if (!rows[0]) throw conflict('deposit_not_pending', 'Deposit notice is not awaiting review');
    await query(
      `INSERT INTO audit_logs (actor_type, actor_id, action, entity_type, entity_id, ip, details)
       VALUES ('staff',$1,'deposit.notice_rejected','customer_deposit_notice',$2,$3,$4::jsonb)`,
      [req.staff.id, req.params.id, req.ip, JSON.stringify({ reason: req.validated.reason })]);
    res.json({ notice: rows[0] });
  });
