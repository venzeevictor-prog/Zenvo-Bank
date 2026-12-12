import 'dotenv/config';

const env = process.env;
const nodeEnv = env.NODE_ENV || 'development';
const databaseCaCert = env.DATABASE_CA_CERT
  ? env.DATABASE_CA_CERT.replace(/\\n/g, '\n')
  : undefined;

export const config = {
  env: nodeEnv,
  isProd: nodeEnv === 'production',
  isTest: nodeEnv === 'test',
  port: Number(env.PORT || 3000),
  logLevel: env.LOG_LEVEL || (nodeEnv === 'test' ? 'silent' : 'info'),
  databaseUrl: env.DATABASE_URL,
  jwtSecret: env.JWT_SECRET || env.SESSION_JWT_SECRET || env.DATABASE_URL,
  dbSsl: env.DATABASE_SSL === 'true'
    ? { rejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false', ...(databaseCaCert ? { ca: databaseCaCert } : {}) }
    : false,
  dbPoolMax: Number(env.DATABASE_POOL_MAX || 10),
  sessionTtlHours: Number(env.SESSION_TTL_HOURS || 12),
  staffSessionTtlHours: Number(env.STAFF_SESSION_TTL_HOURS || 8),
  exposeDevTokens: nodeEnv !== 'production',
  accountsAreTest: nodeEnv !== 'production',
  rateLimitEnabled: nodeEnv !== 'test',
  paymentProvider: env.PAYMENT_PROVIDER || '',
  paymentWebhookSecret: env.PAYMENT_PROVIDER_WEBHOOK_SECRET || '',
  resendApiKey: env.RESEND_API_KEY || '',
  resendFromEmail: env.RESEND_FROM_EMAIL || '',
  resendWebhookSecret: env.RESEND_WEBHOOK_SECRET || '',
  supportEmailAddress: (env.SUPPORT_EMAIL_ADDRESS || '').trim().toLowerCase(),
  appBaseUrl: (env.APP_BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
};

export function validateConfig() {
  const problems = [];
  if (!config.databaseUrl) problems.push('DATABASE_URL is required');
  if (config.isProd && !config.dbSsl) problems.push('DATABASE_SSL=true is required in production');
  if (config.isProd && !config.resendApiKey) problems.push('RESEND_API_KEY is required in production');
  if (config.isProd && !config.resendFromEmail) problems.push('RESEND_FROM_EMAIL is required in production');
  if (config.isProd && !config.appBaseUrl.startsWith('https://')) problems.push('APP_BASE_URL must be an HTTPS URL in production');
  if (problems.length) throw new Error(`Invalid configuration: ${problems.join('; ')}`);
}
