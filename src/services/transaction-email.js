import { query } from '../database/pool.js';
import { sendMail } from './mailer.js';
import { logger } from './logger.js';

export async function sendTransactionEmail({ accountId, direction, amount, currency, reference, description }) {
  try {
    const { rows } = await query(`SELECT u.email FROM customer_accounts a JOIN users u ON u.id = a.user_id WHERE a.id = $1 AND u.deleted_at IS NULL`, [accountId]);
    if (!rows[0]?.email) {
      logger.error({ accountId, reference }, 'Transaction email not sent: customer email address not found');
      return { sent: false, reason: 'customer_email_not_found' };
    }
    const result = await sendMail({ to: rows[0].email, template: 'transaction-alert', data: { direction, amount, currency, reference, description } });
    if (!result.sent) logger.error({ accountId, reference, reason: result.reason }, 'Transaction email was not delivered');
    return result;
  } catch (error) {
    logger.error({ accountId, reference, error: error.message }, 'Transaction email notification failed');
    return { sent: false, reason: 'delivery_failed' };
  }
}
