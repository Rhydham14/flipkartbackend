const express = require('express');
const { TrafficRow, TrafficImport } = require('../models');
const { importReport, dedupeExistingTraffic, loadListingIndex } = require('../lib/traffic');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) =>
    res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message, details: e.details })
  );

// Upload a traffic report (CSV or XLSX) as the raw file body.
r.post('/upload', express.raw({ type: '*/*', limit: '25mb' }), wrap(async (req, res) => {
  const name = String(req.query.name || 'report.csv');
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'No file received' });
  res.json(await importReport(req.body, name, 'upload'));
}));

// Totals: per-product rows win; otherwise use whole-account total rows.
async function totals() {
  const rows = await TrafficRow.find().select('-_id -__v').lean();
  const per = rows.filter((x) => x.sku || x.fsn || x.listingId || (x.title && !/^(grand\s*)?totals?$|^summary$|^overall$/i.test(x.title.trim())));
  const use = per.length ? per : rows;
  const sum = (k) => use.reduce((a, x) => a + (x[k] || 0), 0);
  const dates = use.map((x) => x.date).filter(Boolean).sort();
  const t = { impressions: sum('impressions'), clicks: sum('clicks'), addToCart: sum('addToCart'), orders: sum('orders') };
  const updatedAt = rows.reduce((a, x) => (x.importedAt && (!a || x.importedAt > a) ? x.importedAt : a), null);
  return { rows: use, has: rows.length > 0, updatedAt, ...t, ctr: t.impressions ? t.clicks / t.impressions : null, from: dates[0], to: dates[dates.length - 1] };
}

r.get('/summary', wrap(async (req, res) => {
  const [t, rawImports] = await Promise.all([
    totals(),
    TrafficImport.find().sort({ importedAt: -1 }).limit(10).lean(),
  ]);
  const missingRange = rawImports.some((i) => !i.fromDate || !i.toDate);
  let rangeByFile = new Map();
  if (missingRange) {
    const agg = await TrafficRow.aggregate([
      { $match: { date: { $exists: true, $nin: [null, ''] }, fileName: { $exists: true, $nin: [null, ''] } } },
      { $group: { _id: '$fileName', fromDate: { $min: '$date' }, toDate: { $max: '$date' } } },
    ]);
    rangeByFile = new Map(agg.map((x) => [x._id, { fromDate: x.fromDate, toDate: x.toDate }]));
  }
  const imports = rawImports.map((i) => {
    const fallback = rangeByFile.get(i.fileName);
    return {
      ...i,
      fromDate: i.fromDate || fallback?.fromDate || null,
      toDate: i.toDate || fallback?.toDate || null,
    };
  });
  const { rows, ...rest } = t;
  res.json({ ...rest, imports });
}));

r.post('/dedupe', wrap(async (req, res) => {
  const idx = await loadListingIndex();
  const removed = await dedupeExistingTraffic(idx);
  res.json({ ok: true, removed });
}));

r.delete('/data', wrap(async (req, res) => {
  await Promise.all([TrafficRow.deleteMany({}), TrafficImport.deleteMany({})]);
  res.json({ ok: true });
}));

module.exports = r;
module.exports.totals = totals;
