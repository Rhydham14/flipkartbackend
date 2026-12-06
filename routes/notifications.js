// Feeds the notification bell (orders, labels, auto-sales, returns, inventory alerts, unmapped SKUs, tasks)
// and stores Expo push tokens for mobile notifications.
const express = require('express');
const { PushDevice } = require('../models');
const notifs = require('../lib/notifications');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message }));

// ?since=<ISO time>: only events after it (default: last 24 hours, never more than 7 days back).
r.get('/', wrap(async (req, res) => {
  res.json(await notifs.buildNotifications({ since: req.query.since }));
}));

r.post('/register-push', wrap(async (req, res) => {
  const token = String(req.body?.token || '').trim();
  const platform = String(req.body?.platform || '').trim().slice(0, 20);
  if (!token) return res.status(400).json({ error: 'Push token is required.' });
  await PushDevice.findOneAndUpdate(
    { token },
    { $set: { token, platform, lastSeenAt: new Date() } },
    { upsert: true }
  );
  res.json({ ok: true });
}));

r.delete('/register-push', wrap(async (req, res) => {
  const token = String(req.body?.token || req.query?.token || '').trim();
  if (token) await PushDevice.deleteOne({ token });
  res.json({ ok: true });
}));

r.post('/test-push', wrap(async (req, res) => {
  res.json(await notifs.sendTestPush());
}));

module.exports = r;
