const express = require('express');
const { buildPredictions, generateAiForecast } = require('../lib/predictions');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) =>
    res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message, details: e.details })
  );

r.get('/', wrap(async (req, res) => {
  res.json(await buildPredictions({ horizon: req.query.horizon }));
}));

r.post('/ai', wrap(async (req, res) => {
  res.json(await generateAiForecast({ horizon: req.body?.horizon ?? req.query.horizon }));
}));

module.exports = r;
