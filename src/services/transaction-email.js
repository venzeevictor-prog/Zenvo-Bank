import { query } from '../database/pool.js';
import { sendMail } from './mailer.js';

export async function sendTransactionEmail({ accountId, direction, amount, currency, reference, description }) {
  try {
    const { rows } = await query(`SELECT u.email FROM customer_accounts a JOIN users u ON u.id = a.user_id WHERE a.id = $1 AND u.deleted_at IS NULL`, [accountId]);
    if (!rows[0]?.email) return;
    await sendMail({ to: rows[0].email, template: 'transaction-alert', data: { direction, amount, currency, reference, description } });
  } catch {
    // Email delivery never rolls back or changes an already-posted financial transaction.
  }
}
