// Every setting the server needs comes from the environment (.env locally, Render env vars in production).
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

  geminiBaseUrl: str('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta'),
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
