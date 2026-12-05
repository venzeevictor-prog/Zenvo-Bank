import { Router } from 'express';
import { z } from 'zod';
import { requireUser } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { badRequest, notFound, unprocessable } from '../../utils/errors.js';
import { query, withTx } from '../../database/pool.js';
import { parseAmount } from '../../utils/money.js';
import { verifyPin } from '../auth/auth.service.js';
import { internalTransfer, lookupRecipient } from './internal.service.js';

export const transfersRouter = Router();
transfersRouter.use(requireUser);

transfersRouter.post('/internal/lookup', validate(z.object({ identifier: z.string().regex(/^ZB\d{10}$/) })), async (req, res) => {
  res.json(await lookupRecipient(req.validated.identifier));
});

const schema = z.object({
  sourceAccountId: z.uuid(),
  recipientIdentifier: z.string().regex(/^ZB\d{10}$/),
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  note: z.string().max(140).optional(),
  pin: z.string().regex(/^\d{6}$/),
});
transfersRouter.post('/internal', validate(schema), async (req, res) => {
  const key = req.get('idempotency-key');
  if (!key || key.length < 8 || key.length > 100) throw badRequest('idempotency_key_required', 'Idempotency-Key header (8-100 chars) is required');
  const { pin, ...rest } = req.validated;
  await verifyPin(req.user.id, pin); // step-up authentication
  const result = await internalTransfer({ user: req.user, ...rest, idempotencyKey: key, ip: req.ip });
  res.status(result.replayed ? 200 : 201).json(result);
});


const internationalSchema = z.object({
  sourceAccountId: z.uuid(),
  beneficiaryName: z.string().trim().min(2).max(140),
  iban: z.string().trim().min(15).max(34).regex(/^[A-Za-z0-9 ]+$/),
  swiftCode: z.string().trim().optional().or(z.literal('')),
  bankName: z.string().trim().min(2).max(140),
  bankCountry: z.string().length(2).transform(v=>v.toUpperCase()),
  destinationCurrency: z.string().length(3).transform(v=>v.toUpperCase()),
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  purpose: z.string().trim().min(3).max(500),
  pin: z.string().regex(/^\d{6}$/),
});
transfersRouter.get('/international', async(req,res)=>{
  const {rows}=await query(`SELECT id,beneficiary_name,bank_name,bank_country,destination_currency,source_amount,source_currency,purpose,status,created_at
    FROM international_transfer_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`,[req.user.id]);
  res.json({requests:rows});
});
transfersRouter.post('/international', validate(internationalSchema), async(req,res)=>{
  const key=req.get('idempotency-key');
  if(!key||key.length<8||key.length>100) throw badRequest('idempotency_key_required','Idempotency-Key header (8-100 chars) is required');
  const {pin,...input}=req.validated;
  await verifyPin(req.user.id,pin);
  const iban=input.iban.replace(/\s+/g,'').toUpperCase();
  const swift=(input.swiftCode||'').replace(/\s+/g,'').toUpperCase()||null;
  if(swift&&!/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(swift)) throw badRequest('invalid_swift','Enter a valid 8 or 11 character SWIFT/BIC code, or leave it blank');
  const result=await withTx(async client=>{
    const account=(await client.query(`SELECT a.id,a.currency,a.status,c.decimals FROM customer_accounts a JOIN currencies c ON c.code=a.currency
      WHERE a.id=$1 AND a.user_id=$2 FOR UPDATE`,[input.sourceAccountId,req.user.id])).rows[0];
    if(!account) throw notFound('Source account not found');
    if(account.status!=='active') throw unprocessable('account_not_active','Your source account is not active');
    const amount=parseAmount(input.amount,account.decimals);
    const country=(await client.query('SELECT 1 FROM countries WHERE code=$1',[input.bankCountry])).rowCount;
    if(!country) throw badRequest('invalid_bank_country','Select a valid bank country');
    const currency=(await client.query('SELECT 1 FROM currencies WHERE code=$1 AND enabled=true',[input.destinationCurrency])).rowCount;
    if(!currency) throw badRequest('invalid_destination_currency','Destination currency is not supported');
    const inserted=await client.query(`INSERT INTO international_transfer_requests
      (user_id,source_account_id,beneficiary_name,beneficiary_iban,beneficiary_swift,bank_name,bank_country,destination_currency,source_amount,source_currency,purpose,idempotency_key)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT(user_id,idempotency_key) DO NOTHING
      RETURNING id,beneficiary_name,bank_name,bank_country,destination_currency,source_amount,source_currency,purpose,status,created_at`,
      [req.user.id,account.id,input.beneficiaryName,iban,swift,input.bankName,input.bankCountry,input.destinationCurrency,amount.text,account.currency,input.purpose,key]);
    if(inserted.rows[0]) return inserted.rows[0];
    const prior=(await client.query('SELECT id,beneficiary_name,bank_name,bank_country,destination_currency,source_amount,source_currency,purpose,status,created_at FROM international_transfer_requests WHERE user_id=$1 AND idempotency_key=$2',[req.user.id,key])).rows[0];
    if(!prior) throw badRequest('duplicate_request','Could not save this transfer request');
    return prior;
  });
  res.status(201).json({request:result,settlement:'pending_provider',message:'International transfer instruction saved. Funds have not been debited and no payment has been sent.'});
});
