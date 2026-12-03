const crypto = require('crypto');

const key = () => {
  const k = require('../config').encryptionKey;
  if (!k || k.length !== 64) throw new Error('ENCRYPTION_KEY must be 64 hex chars (see server/.env)');
  return Buffer.from(k, 'hex');
};

exports.encrypt = (text) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('hex')).join(':');
};

exports.decrypt = (payload) => {
  const [iv, tag, enc] = payload.split(':').map((h) => Buffer.from(h, 'hex'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
};
