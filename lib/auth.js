// Single shared password login. A successful login returns a signed, expiring token that the
// browser sends as "Authorization: Bearer <token>" (or ?token= for links that open in a new tab).
const crypto = require('crypto');
const config = require('../config');

const sign = (data) => crypto.createHmac('sha256', config.sessionSecret).update(data).digest('base64url');
const same = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function issue() {
  const exp = Date.now() + config.sessionHours * 3600 * 1000;
  const body = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return { token: `${body}.${sign(body)}`, expiresAt: new Date(exp) };
}

function valid(token) {
  if (!token || typeof token !== 'string') return false;
  const [body, sig] = token.split('.');
  if (!body || !sig || !same(sig, sign(body))) return false;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString()).exp > Date.now();
  } catch {
    return false;
  }
}

// Simple in-memory brute-force guard per IP.
const attempts = new Map();
function tooMany(ip) {
  const now = Date.now();
  const win = config.loginWindowMinutes * 60 * 1000;
  const a = (attempts.get(ip) || []).filter((t) => now - t < win);
  attempts.set(ip, a);
  return a.length >= config.loginMaxAttempts;
}

const enabled = () => !!config.appPassword;

function login(req, res) {
  if (!enabled()) return res.json({ ...issue(), open: true });
  if (tooMany(req.ip)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  if (!same(req.body?.password || '', config.appPassword)) {
    attempts.get(req.ip).push(Date.now());
    return res.status(401).json({ error: 'Wrong password' });
  }
  attempts.delete(req.ip);
  res.json(issue());
}

function require_(req, res, next) {
  if (!enabled()) return next();
  const h = req.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : req.query.token;
  if (valid(token)) return next();
  res.status(401).json({ error: 'Login required', auth: true });
}

module.exports = { login, requireAuth: require_, enabled };
