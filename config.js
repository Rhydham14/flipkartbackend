// Every setting the server needs comes from the environment (server/.env locally, the host's settings in production).
// Required values stop the server at start-up with a clear message instead of failing later.
require('dotenv').config();

const missing = [];
const str = (name, fallback) => {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback === undefined) missing.push(name);
  return fallback;
};
const num = (name, fallback) => {
  const v = Number(str(name, String(fallback)));
  if (!Number.isFinite(v)) throw new Error(`${name} must be a number`);
  return v;
};
const bool = (name, fallback) => ['1', 'true', 'yes', 'on'].includes(String(str(name, String(fallback))).toLowerCase());
const list = (name, fallback) => str(name, fallback).split(',').map((s) => s.trim()).filter(Boolean);

const isProd = str('NODE_ENV', 'development') === 'production';

const config = {
  isProd,
  host: str('HOST', '0.0.0.0'),
  port: num('PORT', 5000),
  trustProxy: num('TRUST_PROXY', isProd ? 1 : 0),
  mongoUri: str('MONGODB_URI'),
  encryptionKey: str('ENCRYPTION_KEY'),

  // Login gate. In production APP_PASSWORD and SESSION_SECRET are required.
  appPassword: str('APP_PASSWORD', isProd ? undefined : ''),
  sessionSecret: str('SESSION_SECRET', isProd ? undefined : 'dev-only-secret'),
  sessionHours: num('SESSION_HOURS', 24 * 7),
  loginMaxAttempts: num('LOGIN_MAX_ATTEMPTS', 10),
  loginWindowMinutes: num('LOGIN_WINDOW_MINUTES', 15),

  // Browser origins allowed to call the API (the Vercel URL). Empty = any origin (only sensible in development).
  corsOrigins: list('CORS_ORIGIN', ''),
  bodyLimit: str('BODY_LIMIT', '2mb'),

  flipkartBaseUrl: str('FLIPKART_BASE_URL', 'https://api.flipkart.net'),
  flipkartSellerHubUrl: str('FLIPKART_SELLER_HUB_URL', 'https://seller.flipkart.com/'),
  flipkartSiteUrl: str('FLIPKART_SITE_URL', 'https://www.flipkart.com'),
  geminiBaseUrl: str('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta'),

  // Accounts: automatic stock, sales and bank updates (still off until 'Start accounts' is pressed in the app)
  accountsEnabled: bool('ACCOUNTS_ENABLED', true),
  settlementDays: num('SETTLEMENT_DAYS', 15), // days after shipping that Flipkart pays

  scheduler: {
    enabled: bool('SCHEDULER_ENABLED', true),
    everyMs: num('SYNC_EVERY_SECONDS', 60) * 1000,
    recentEveryMs: num('SYNC_RECENT_EVERY_MINUTES', 15) * 60 * 1000,
    allEveryMs: num('SYNC_ALL_EVERY_HOURS', 24) * 60 * 60 * 1000,
    maxBackoffMs: num('SYNC_MAX_BACKOFF_MINUTES', 10) * 60 * 1000,
  },
};

if (missing.length) {
  console.error(`Missing required environment variables: ${missing.join(', ')} (see .env.example)`);
  process.exit(1);
}
if (!/^[0-9a-fA-F]{64}$/.test(config.encryptionKey)) {
  console.error('ENCRYPTION_KEY must be 64 hex characters');
  process.exit(1);
}
if (isProd && config.sessionSecret.length < 32) {
  console.error('SESSION_SECRET must be at least 32 characters');
  process.exit(1);
}

module.exports = config;
