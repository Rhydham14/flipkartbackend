const express = require('express');
const { buildVerticalAnalytics, runRefresh, job } = require('../lib/verticals');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) =>
    res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message, details: e.details })
  );

r.get('/', wrap(async (req, res) => {
  const { days = '30', sort = 'orders' } = req.query;
  res.json(await buildVerticalAnalytics({ days, sort }));
}));

r.get('/status', wrap(async (req, res) => {
  res.json({ ...job });
}));

r.post('/refresh', wrap(async (req, res) => {
  const force = !!req.body?.force;
  res.json({ ...runRefresh({ force }) });
}));

module.exports = r;
