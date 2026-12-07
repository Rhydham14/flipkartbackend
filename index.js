const config = require('./config');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { login, requireAuth, enabled: authEnabled } = require('./lib/auth');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
  next();
});
app.use(cors({ origin: config.corsOrigins.length ? config.corsOrigins : true }));
app.use(express.json({ limit: config.bodyLimit }));

// Open endpoints: health check for the host, and login.
app.get('/health', (req, res) => res.json({ ok: mongoose.connection.readyState === 1 }));
app.get('/', (req, res) => res.json({ ok: true, service: 'flipkartbackend' }));
app.post('/api/auth/login', login);
app.get('/api/auth/status', (req, res) => res.json({ required: authEnabled() }));

app.use('/api', requireAuth);
app.use('/api/actions', require('./routes/actions'));
app.use('/api/traffic', require('./routes/traffic'));
app.use('/api/advice', require('./routes/advice'));
app.use('/api/gemini', require('./routes/gemini'));
app.use('/api/mapping', require('./routes/mapping'));
app.use('/api/fulfilment', require('./routes/fulfilment'));
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/accounts', require('./routes/accounts'));
app.use('/api/verticals', require('./routes/verticals'));
app.use('/api/predictions', require('./routes/predictions'));
app.use('/api', require('./routes/api'));

// Last-resort error handler: never leak stack traces in production.
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: config.isProd ? 'Server error' : err.message });
});

if (config.isProd && !authEnabled()) console.warn('WARNING: APP_PASSWORD is empty, the app is open to anyone');
if (config.isProd && !config.corsOrigins.length) console.warn('WARNING: CORS_ORIGIN is empty, any website can call this API');

let server;
mongoose
  .connect(config.mongoUri)
  .then(() => {
    console.log('MongoDB connected');
    server = app.listen(config.port, config.host, () => console.log(`API on http://${config.host}:${config.port}`));
    if (config.scheduler.enabled) require('./lib/scheduler').start();
  })
  .catch((e) => {
    console.error('MongoDB connection failed:', e.message);
    process.exit(1);
  });

const shutdown = (sig) => {
  console.log(`${sig} received, shutting down`);
  (server ? new Promise((r) => server.close(r)) : Promise.resolve())
    .then(() => mongoose.disconnect())
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
