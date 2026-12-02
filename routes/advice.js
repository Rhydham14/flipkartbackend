const express = require('express');
const { Advice } = require('../models');
const { runAll, job } = require('../lib/advisor');

const r = express.Router();
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(e.status || 500).json({ error: e.message }));

r.get('/', wrap(async (req, res) => {
  res.json({ job, items: await Advice.find().sort({ soldLast60d: -1 }).lean() });
}));
r.post('/run', wrap(async (req, res) => {
  const { force = false, skus } = req.body || {};
  await runAll({ force, skus });
  res.json(job);
}));
r.get('/status', wrap(async (req, res) => res.json(job)));

module.exports = r;
