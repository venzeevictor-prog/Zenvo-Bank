import { Router } from 'express';
import crypto from 'node:crypto';
import { query } from '../../database/pool.js';
import { config } from '../../config/index.js';
import { AppError, badRequest, forbidden } from '../../utils/errors.js';

export const paymentWebhooksRouter = Router();

function safeEqualHex(actual, expected) {
  if (typeof actual !== 'string' || !/^[a-f0-9]{64}$/i.test(actual)) return false;
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Provider-neutral webhook inbox.
 * The provider-specific adapter must translate its documented signature scheme
 * into x-zenvobank-signature (HMAC-SHA256 over the exact raw request body).
 * Receipt is not settlement: no webhook can credit a customer ledger directly.
 */
paymentWebhooksRouter.post('/:provider', async (req, res) => {
  const provider = String(req.params.provider || '').toLowerCase();
  if (!/^[a-z0-9_-]{2,40}$/.test(provider)) throw badRequest('invalid_provider', 'Invalid payment provider');
  if (!config.paymentProvider || provider !== config.paymentProvider)
    throw new AppError(503, 'payment_provider_unavailable', 'This payment provider is not enabled');

  const secret = config.paymentWebhookSecret;
  if (!secret) throw new AppError(503, 'webhook_not_configured', 'Payment webhook verification is not configured');
  if (!Buffer.isBuffer(req.rawBody) || req.rawBody.length === 0)
    throw badRequest('raw_body_required', 'Webhook raw body is required');

  const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  if (!safeEqualHex(req.get('x-zenvobank-signature'), expected))
    throw forbidden('Invalid payment webhook signature');

  const event = req.body;
  if (!event || typeof event !== 'object' || Array.isArray(event))
    throw badRequest('invalid_event', 'Webhook body must be a JSON object');
  const eventId = String(event.id || event.event_id || '').trim();
  const eventType = String(event.type || event.event || '').trim();
  if (!eventId || eventId.length > 200 || !eventType || eventType.length > 160)
    throw badRequest('invalid_event', 'Webhook must include a valid event id and type');

  const payloadHash = crypto.createHash('sha256').update(req.rawBody).digest('hex');
  const { rows } = await query(
    `INSERT INTO provider_webhook_events
       (provider, provider_event_id, event_type, payload, payload_sha256)
     VALUES ($1,$2,$3,$4::jsonb,$5)
     ON CONFLICT (provider, provider_event_id) DO NOTHING
     RETURNING id, status, received_at`,
    [provider, eventId, eventType, JSON.stringify(event), payloadHash]);

  if (rows[0]) return res.status(202).json({ received: true, duplicate: false, eventId: rows[0].id });
  const prior = (await query(
    'SELECT id, payload_sha256 FROM provider_webhook_events WHERE provider = $1 AND provider_event_id = $2',
    [provider, eventId])).rows[0];
  if (prior?.payload_sha256 !== payloadHash)
    throw forbidden('Webhook event id was reused with a different payload');
  return res.status(200).json({ received: true, duplicate: true, eventId: prior.id });
});
