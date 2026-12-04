import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../database/pool.js';
import { requireUser } from '../../middleware/auth.js';
import { notFound, badRequest } from '../../utils/errors.js';
import { formatDb } from '../../utils/money.js';

export const statementsRouter = Router();
statementsRouter.use(requireUser);

const dateOnly = z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/);
const paramsSchema = z.object({
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  direction: z.enum(['credit', 'debit']).optional(),
  type: z.string().trim().min(2).max(40).optional(),
});

function csv(value) {
  let s = String(value ?? '');
  // Prevent spreadsheet formula execution when a statement is opened in Excel/Sheets.
  if (/^[=+@\\-\\t\\r]/.test(s)) s = "'" + s;
  return '"' + s.replaceAll('"', '""') + '"';
}

statementsRouter.get('/accounts/:id/statement.csv', async (req, res) => {
  if (!z.uuid().safeParse(req.params.id).success) throw notFound('Account not found');
  const parsed = paramsSchema.safeParse(req.query);
  if (!parsed.success) throw badRequest('invalid_statement_filter', 'Invalid statement filters');
  const { from = null, to = null, direction = null, type = null } = parsed.data;
  if (from && to && from > to) throw badRequest('invalid_date_range', 'The from date must be on or before the to date');

  const account = (await query(
    'SELECT id, ledger_account_id, currency FROM customer_accounts WHERE id = $1 AND user_id = $2',
    [req.params.id, req.user.id])).rows[0];
  if (!account) throw notFound('Account not found');

  const decimals = (await query('SELECT decimals FROM currencies WHERE code = $1', [account.currency])).rows[0].decimals;
  const { rows } = await query(
    `SELECT t.reference, t.type, t.status, t.description, t.currency, t.is_test, t.created_at,
            CASE p.direction WHEN 'C' THEN 'credit' ELSE 'debit' END AS direction, p.amount
       FROM ledger_postings p
       JOIN journal_entries j ON j.id = p.journal_entry_id
       JOIN financial_transactions t ON t.id = j.financial_transaction_id
      WHERE p.ledger_account_id = $1
        AND ($2::date IS NULL OR t.created_at >= $2::date)
        AND ($3::date IS NULL OR t.created_at < ($3::date + INTERVAL '1 day'))
        AND ($4::text IS NULL OR (CASE p.direction WHEN 'C' THEN 'credit' ELSE 'debit' END) = $4)
        AND ($5::text IS NULL OR t.type = $5)
      ORDER BY t.created_at ASC, p.id ASC LIMIT 10000`,
    [account.ledger_account_id, from, to, direction, type]);

  const lines = [
    ['Date (UTC)', 'Reference', 'Type', 'Status', 'Direction', 'Amount', 'Currency', 'Description', 'Test transaction'],
    ...rows.map(r => [new Date(r.created_at).toISOString(), r.reference, r.type, r.status, r.direction,
      formatDb(r.amount, decimals), r.currency, r.description, r.is_test ? 'YES' : 'NO']),
  ];
  const body = lines.map(row => row.map(csv).join(',')).join('\\r\\n') + '\\r\\n';
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="zenvobank-statement-${account.currency}.csv"`,
    'Cache-Control': 'no-store',
  });
  res.send(body);
});
