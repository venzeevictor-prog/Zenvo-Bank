import express from 'express';
import { fileURLToPath } from 'node:url';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { config } from './config/index.js';
import { query } from './database/pool.js';
import { logger } from './services/logger.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import { customerAuthRouter, staffAuthRouter } from './modules/auth/auth.routes.js';
import { customerRouter, publicRouter } from './modules/accounts/accounts.routes.js';
import { transfersRouter } from './modules/transfers/transfers.routes.js';
import { statementsRouter } from './modules/statements/statements.routes.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { paymentWebhooksRouter } from './modules/payments/webhooks.routes.js';
import { depositCustomerRouter, depositStaffRouter } from './modules/payments/deposits.routes.js';
import { customerSupportRouter, staffSupportRouter } from './modules/support/support.routes.js';
import { supportMailWebhookRouter, supportMailStaffRouter } from './modules/support/support-mail.routes.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.isProd ? 1 : false); // Railway terminates TLS in front of the app
  app.use(helmet({ contentSecurityPolicy: { directives: { 'img-src': ["'self'", 'data:', 'https://images.unsplash.com'] } } }));
  app.use(express.json({ limit: '100kb', verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
  app.use(cookieParser());
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => logger.info({ method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - start }, 'request'));
    next();
  });
  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  if (config.rateLimitEnabled) app.use('/api', rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }));

  app.get('/healthz', async (_req, res) => {
    try { await query('SELECT 1'); res.json({ status: 'ok' }); }
    catch { res.status(503).json({ status: 'unavailable' }); }
  });

  // Register the specific Resend inbound route before the generic payment-provider route.
  // Otherwise POST /api/v1/webhooks/resend is consumed as provider='resend'.
  app.use('/api/v1/webhooks/resend', supportMailWebhookRouter);
  app.use('/api/v1/webhooks', paymentWebhooksRouter); // Public endpoint; authenticity is enforced by provider signature.
  app.use('/api/v1', depositCustomerRouter);
  app.use('/api/v1', publicRouter);
  app.use('/api/v1/auth', customerAuthRouter);
  app.use('/api/v1/admin/auth', staffAuthRouter);
  app.use('/api/v1/transfers', transfersRouter);
  app.use('/api/v1/admin', adminRouter);
  app.use('/api/v1/admin', depositStaffRouter);
  app.use('/api/v1/admin', staffSupportRouter);
  app.use('/api/v1/admin/mail', supportMailStaffRouter);
  app.use('/api/v1', customerSupportRouter);
  app.use('/api/v1', customerRouter);
  app.use('/api/v1', statementsRouter);

  const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
  app.get('/login', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(fileURLToPath(new URL('../public/login.html', import.meta.url)));
  });
  app.get('/webmail', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(fileURLToPath(new URL('../public/webmail.html', import.meta.url)));
  });
  app.get('/staff/login', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(fileURLToPath(new URL('../public/staff-login.html', import.meta.url)));
  });
  app.use(express.static(publicDir, {
    index: 'index.html',
    maxAge: 0,
    setHeaders(res, filePath) {
      if (/\.(?:html|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-store');
    }
  }));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
