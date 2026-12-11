import { Router } from 'express';
import { z } from 'zod';
import { requireUser } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { badRequest, notFound, unprocessable } from '../../utils/errors.js';
import { query, withTx } from '../../database/pool.js';
import { audit, notify } from '../../services/audit.js';
import { sendTransactionEmail } from '../../services/transaction-email.js';
import { parseAmount } from '../../utils/money.js';
import { requestTransferOtp, consumeTransferOtp } from './transfer-otp.service.js';
import { verifyPin } from '../auth/auth.service.js';
import { internalTransfer, lookupRecipient } from './internal.service.js';
import { createFinancialTransaction, ensureSystemAccount, getBalances, lockCustomerAccounts, postJournal } from '../ledger/ledger.service.js';

export const transfersRouter = Router();
transfersRouter.use(requireUser);

transfersRouter.post('/internal/lookup', validate(z.object({ identifier: z.string().regex(/^\d{10}$/) })), async (req, res) => {
  res.json(await lookupRecipient(req.validated.identifier));
});

const internalPayloadSchema = z.object({
  sourceAccountId: z.uuid(),
  recipientIdentifier: z.string().regex(/^\d{10}$/),
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  note: z.string().max(140).optional(),

});
const schema = internalPayloadSchema.extend({ pin: z.string().regex(/^\d{6}$/), otpChallengeId: z.string().min(20).max(200), otp: z.string().regex(/^\d{6}$/) });
transfersRouter.post('/internal', validate(schema), async (req, res) => {
  const key = req.get('idempotency-key');
  if (!key || key.length < 8 || key.length > 100) throw badRequest('idempotency_key_required', 'Idempotency-Key header (8-100 chars) is required');
  const { otpChallengeId, otp, pin, ...rest } = req.validated;
  await verifyPin(req.user.id, pin);
  await consumeTransferOtp(req.user.id, 'internal', rest, otpChallengeId, otp, req.ip);
  const result = await internalTransfer({ user: req.user, ...rest, idempotencyKey: key, ip: req.ip });
  res.status(result.replayed ? 200 : 201).json(result);
});


const internationalPayloadSchema = z.object({
  sourceAccountId: z.uuid(),
  beneficiaryName: z.string().trim().min(2).max(140),
  iban: z.string().trim().min(15).max(34).regex(/^[A-Za-z0-9 ]+$/),
  swiftCode: z.string().trim().optional().or(z.literal('')),
  bankName: z.string().trim().min(2).max(140),
  bankCountry: z.string().length(2).transform(v=>v.toUpperCase()),
  destinationCurrency: z.string().length(3).transform(v=>v.toUpperCase()),
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  purpose: z.string().trim().min(3).max(500),

});
const internationalSchema = internationalPayloadSchema.extend({ pin: z.string().regex(/^\d{6}$/), otpChallengeId: z.string().min(20).max(200), otp: z.string().regex(/^\d{6}$/) });
transfersRouter.post('/otp/request', validate(z.object({ type:z.enum(['internal','international']), payload:z.record(z.string(),z.unknown()) })), async(req,res)=>{
  const type=req.validated.type;
  const payload=(type==='internal'?internalPayloadSchema:internationalPayloadSchema).parse(req.validated.payload);
  const account=(await query("SELECT id FROM customer_accounts WHERE id=$1 AND user_id=$2",[payload.sourceAccountId,req.user.id])).rows[0];
  if(!account) throw notFound('Source account not found');
  res.json(await requestTransferOtp(req.user,type,payload,req.ip));
});
transfersRouter.get('/international', async(req,res)=>{
  const {rows}=await query(`SELECT id,beneficiary_name,bank_name,bank_country,destination_currency,source_amount,source_currency,purpose,status,created_at
    FROM international_transfer_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`,[req.user.id]);
  res.json({requests:rows});
});
transfersRouter.post('/international', validate(internationalSchema), async(req,res)=>{
  const key=req.get('idempotency-key');
  if(!key||key.length<8||key.length>100) throw badRequest('idempotency_key_required','Idempotency-Key header (8-100 chars) is required');
  const {otpChallengeId,otp,pin,...input}=req.validated;
  await verifyPin(req.user.id,pin);
  await consumeTransferOtp(req.user.id,'international',input,otpChallengeId,otp,req.ip);
  const iban=input.iban.replace(/\\s+/g,'').toUpperCase();
  const swift=(input.swiftCode||'').replace(/\\s+/g,'').toUpperCase()||null;
  if(swift&&!/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(swift)) throw badRequest('invalid_swift','Enter a valid 8 or 11 character SWIFT/BIC code, or leave it blank');
  const result=await withTx(async client=>{
    const account=(await client.query(`SELECT a.id,a.user_id,a.ledger_account_id,a.currency,a.status,a.is_test,c.decimals FROM customer_accounts a JOIN currencies c ON c.code=a.currency
      WHERE a.id=$1 AND a.user_id=$2 FOR UPDATE`,[input.sourceAccountId,req.user.id])).rows[0];
    if(!account) throw notFound('Source account not found');
    if(account.status!=='active') throw unprocessable('account_not_active','Your source account is not active');
    const amount=parseAmount(input.amount,account.decimals);
    const country=(await client.query('SELECT 1 FROM countries WHERE code=$1',[input.bankCountry])).rowCount;
    if(!country) throw badRequest('invalid_bank_country','Select a valid bank country');
    const currency=(await client.query('SELECT 1 FROM currencies WHERE code=$1 AND enabled=true',[input.destinationCurrency])).rowCount;
    if(!currency) throw badRequest('invalid_destination_currency','Destination currency is not supported');
    const prior=(await client.query('SELECT id,source_account_id,source_amount,source_currency,status,financial_transaction_id,beneficiary_name,beneficiary_iban,beneficiary_swift,bank_name,bank_country,destination_currency,purpose FROM international_transfer_requests WHERE user_id=$1 AND idempotency_key=$2 FOR UPDATE',[req.user.id,key])).rows[0];
    if(prior){
      if(prior.source_account_id!==account.id||parseAmount(String(prior.source_amount),account.decimals).units!==amount.units||prior.source_currency!==account.currency||
        prior.beneficiary_name!==input.beneficiaryName||prior.beneficiary_iban!==iban||prior.beneficiary_swift!==swift||
        prior.bank_name!==input.bankName||prior.bank_country!==input.bankCountry||prior.destination_currency!==input.destinationCurrency||prior.purpose!==input.purpose)
        throw badRequest('idempotency_key_reuse','This Idempotency-Key was already used for a different transfer');
      return {request:prior,replayed:true};
    }
    const balance=await getBalances(client,account.id);
    if(amount.units>balance._units.available) throw unprocessable('insufficient_funds','Insufficient available balance');
    const counter=await ensureSystemAccount(client,'INTERNATIONAL_PENDING',account.currency);
    const tx=await createFinancialTransaction(client,{
      type:'international_transfer',status:'pending',currency:account.currency,amount:amount.text,
      description:'International transfer pending · '+input.beneficiaryName,
      userId:req.user.id,fromAccountId:account.id,isTest:account.is_test,
      metadata:{beneficiary_name:input.beneficiaryName,bank_country:input.bankCountry,destination_currency:input.destinationCurrency}
    });
    await postJournal(client,{transactionId:tx.id,description:'Funds reserved for international transfer '+tx.reference,currency:account.currency,
      lines:[{ledgerAccountId:account.ledger_account_id,direction:'D',amount:amount.text},{ledgerAccountId:counter,direction:'C',amount:amount.text}]});
    const inserted=await client.query(`INSERT INTO international_transfer_requests
      (user_id,source_account_id,beneficiary_name,beneficiary_iban,beneficiary_swift,bank_name,bank_country,destination_currency,source_amount,source_currency,purpose,idempotency_key,financial_transaction_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      RETURNING id,beneficiary_name,bank_name,bank_country,destination_currency,source_amount,source_currency,purpose,status,created_at,financial_transaction_id`,
      [req.user.id,account.id,input.beneficiaryName,iban,swift,input.bankName,input.bankCountry,input.destinationCurrency,amount.text,account.currency,input.purpose,key,tx.id]);
    await notify(client,req.user.id,'transfer','International transfer pending',`Your account was debited ${amount.text} ${account.currency}. Transfer reference ${tx.reference}; settlement is pending.`);
    await audit(client,{actorType:'customer',actorId:req.user.id,action:'transfer.international.pending_debit',entityType:'financial_transaction',entityId:tx.id,ip:req.ip,
      details:{request_id:inserted.rows[0].id,reference:tx.reference,amount:amount.text,currency:account.currency}});
    return {request:inserted.rows[0],transaction:tx,replayed:false,accountId:account.id};
  });
  if(!result.replayed){
    result.email=await sendTransactionEmail({accountId:result.accountId,direction:'debit',amount:result.transaction.amount,currency:result.transaction.currency,reference:result.transaction.reference,description:'International transfer pending'});
  }
  res.status(result.replayed?200:201).json({request:result.request,transaction:result.transaction?{reference:result.transaction.reference,status:'pending',amount:result.transaction.amount,currency:result.transaction.currency}:undefined,replayed:result.replayed,message:'Your account has been debited and the transfer is pending processing.'});
});
