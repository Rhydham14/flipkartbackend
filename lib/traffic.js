const crypto = require('crypto');
const ExcelJS = require('exceljs');
const { TrafficRow, TrafficImport } = require('../models');

const norm = (h) => String(h ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Header -> field. Order matters: first match wins.
const FIELDS = [
  ['date', /date$|^day$/], // before impressions, so "Impression Date" is the date
  ['impressions', /impression|^(product|listing)views?$/],
  ['addToCart', /addtocart|atc|cartadd/],
  ['clicks', /^(clicks?|productclicks?|listingclicks?|pageviews?|productpageviews?|views?)$|clickcount/],
  ['orders', /^(orders?|ordersplaced|orderscount|buys?|purchases?|unitsordered|unitssold|units|sales)$/],
  ['sku', /^(sku|skuid|sellersku|sellerskuid)$/],
  ['fsn', /^(fsn|productid)$/],
  ['listingId', /^(listingid|lid)$/],
  ['title', /^(title|producttitle|productname|listingtitle|name)$/],
];
const METRICS = ['impressions', 'clicks', 'addToCart', 'orders'];

const mapHeaders = (row) => {
  const map = {};
  row.forEach((h, i) => {
    const n = norm(h);
    if (!n) return;
    for (const [field, rx] of FIELDS) if (rx.test(n) && map[field] === undefined) { map[field] = i; break; }
  });
  return map;
};

function parseCsv(text) {
  const rows = [];
  let row = [], cur = '', q = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

async function parseXlsx(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  let best = [];
  for (const ws of wb.worksheets) {
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (r) => {
      const vals = r.values.slice(1).map((v) => (v && typeof v === 'object' ? (v.result ?? v.text ?? '') : v ?? ''));
      rows.push(vals);
    });
    if (rows.length > best.length) best = rows;
  }
  return best;
}

const toNum = (v) => {
  if (v === '' || v === null || v === undefined) return undefined;
  const n = Number(String(v).replace(/[,₹%\s]/g, ''));
  return Number.isFinite(n) ? n : undefined;
};
const toDate = (v) => {
  if (!v) return undefined;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const d = new Date(v);
  return isNaN(d) ? undefined : d.toISOString().slice(0, 10);
};

/** Store rows of {sku|fsn|listingId|title, date, impressions, clicks, addToCart, orders}. Newer data replaces older for the same date+product. */
async function saveDocs(docs, fileName, source) {
  const ops = [];
  const importedAt = new Date();
  for (const doc of docs) {
    if (!METRICS.some((k) => doc[k] !== undefined)) continue;
    // one SKU can have several listings, so the listing id is part of the key
    const id = [doc.listingId, doc.sku || doc.fsn || doc.title].filter(Boolean).join('|') || '__total__';
    const key = `${doc.date || ''}|${id}`;
    ops.push({ updateOne: { filter: { key }, update: { $set: { ...doc, key, source, fileName, importedAt } }, upsert: true } });
  }
  if (!ops.length) throw Object.assign(new Error('No data rows were found under the column headings.'), { status: 422 });
  await TrafficRow.bulkWrite(ops);
  const hasId = docs.some((d) => d.sku || d.fsn || d.listingId || d.title);
  const summary = { fileName, source, rows: ops.length, perProduct: hasId, unrecognisedColumns: [], importedAt };
  await TrafficImport.create(summary);
  return summary;
}

/** Import a downloaded/uploaded report (CSV or XLSX). */
async function importReport(buffer, fileName, source) {
  const isXlsx = /\.xlsx$/i.test(fileName) || (buffer[0] === 0x50 && buffer[1] === 0x4b);
  const rows = isXlsx ? await parseXlsx(buffer) : parseCsv(buffer.toString('utf8'));
  if (!rows.length) throw Object.assign(new Error('The file is empty'), { status: 422 });

  // The header row is the one (among the first 20) that matches the most known columns.
  let hi = 0, best = -1;
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const m = mapHeaders(rows[i]);
    const score = Object.keys(m).length + METRICS.filter((k) => m[k] !== undefined).length * 2;
    if (score > best) { best = score; hi = i; }
  }
  const header = rows[hi];
  const map = mapHeaders(header);
  const hasMetric = METRICS.some((k) => map[k] !== undefined);
  const hasId = ['sku', 'fsn', 'listingId', 'title'].some((k) => map[k] !== undefined);
  const recognised = new Set(Object.values(map));
  const unrecognised = header.map((h, i) => (recognised.has(i) ? null : String(h).trim())).filter(Boolean);
  if (!hasMetric) {
    throw Object.assign(
      new Error('No impressions / clicks / add-to-cart / orders columns were found in this file.'),
      { status: 422, details: { columnsFound: header.map((h) => String(h).trim()).filter(Boolean) } }
    );
  }

  const docs = [];
  for (const r of rows.slice(hi + 1)) {
    const get = (k) => (map[k] === undefined ? undefined : r[map[k]]);
    docs.push({
      sku: String(get('sku') ?? '').trim() || undefined,
      fsn: String(get('fsn') ?? '').trim() || undefined,
      listingId: String(get('listingId') ?? '').trim() || undefined,
      title: String(get('title') ?? '').trim() || undefined,
      date: toDate(get('date')),
      impressions: toNum(get('impressions')),
      clicks: toNum(get('clicks')),
      addToCart: toNum(get('addToCart')),
      orders: toNum(get('orders')),
    });
  }
  const summary = await saveDocs(docs, fileName, source);
  summary.perProduct = hasId;
  summary.unrecognisedColumns = unrecognised;
  summary.hash = crypto.createHash('sha1').update(buffer).digest('hex');
  return summary;
}

module.exports = { importReport };
