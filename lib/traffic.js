const crypto = require('crypto');
const ExcelJS = require('exceljs');
const { Listing, TrafficRow, TrafficImport } = require('../models');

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
const SUMMARY_TITLE_RE = /^(grand\s*)?totals?$|^summary$|^overall$|^all(\s+products)?$/i;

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
  text = text.replace(/^\uFEFF/, '');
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

const cleanId = (v) => {
  const s = String(v ?? '').trim();
  if (!s || /^(-|n\/?a|null|undefined)$/i.test(s)) return undefined;
  return s;
};

const toNum = (v) => {
  if (v === '' || v === null || v === undefined) return undefined;
  const n = Number(String(v).replace(/[,₹%\s]/g, ''));
  return Number.isFinite(n) ? n : undefined;
};

const pad2 = (n) => String(n).padStart(2, '0');
const validYmd = (y, m, d) => {
  if (m < 1 || m > 12 || d < 1 || d > 31) return undefined;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined;
  return `${y}-${pad2(m)}-${pad2(d)}`;
};

const toDate = (v) => {
  if (!v) return undefined;
  if (v instanceof Date) return isNaN(v.getTime()) ? undefined : v.toISOString().slice(0, 10);
  const s = String(v).trim();
  if (!s) return undefined;
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/.exec(s);
  if (iso) return validYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  // Flipkart India exports commonly use DD-MM-YYYY or DD/MM/YYYY.
  const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:\s.*)?$/.exec(s);
  if (dmy) {
    const a = Number(dmy[1]), b = Number(dmy[2]), y = Number(dmy[3]);
    return b > 12 && a <= 12 ? validYmd(y, a, b) : validYmd(y, b, a);
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
};

async function loadListingIndex() {
  const listings = await Listing.find().select('sku productId listingId title').lean();
  const byListingId = new Map();
  const bySku = new Map();
  const byFsn = new Map();
  for (const l of listings) {
    const lid = cleanId(l.listingId);
    const sku = cleanId(l.sku);
    const fsn = cleanId(l.productId);
    if (lid) byListingId.set(lid, { ...l, listingId: lid, sku, fsn });
    if (sku) {
      const list = bySku.get(sku) || [];
      list.push({ ...l, listingId: lid, sku, fsn });
      bySku.set(sku, list);
    }
    if (fsn) {
      const list = byFsn.get(fsn) || [];
      list.push({ ...l, listingId: lid, sku, fsn });
      byFsn.set(fsn, list);
    }
  }
  return { byListingId, bySku, byFsn };
}

function canonicalizeDoc(doc, idx) {
  const out = { ...doc };
  let match = out.listingId ? idx.byListingId.get(out.listingId) : null;
  if (!match && out.sku) {
    const list = idx.bySku.get(out.sku) || [];
    if (list.length === 1) match = list[0];
  }
  if (!match && out.fsn) {
    const list = idx.byFsn.get(out.fsn) || [];
    if (list.length === 1) match = list[0];
  }
  if (match) {
    if (!out.listingId && match.listingId) out.listingId = match.listingId;
    if (!out.sku && match.sku) out.sku = match.sku;
    if (!out.fsn && match.fsn) out.fsn = match.fsn;
    if (!out.title && match.title) out.title = match.title;
  }
  return out;
}

function rowKey(doc) {
  // one SKU can have several listings, so the listing id is part of the key when present
  const id = [doc.listingId, doc.sku || doc.fsn || doc.title].filter(Boolean).join('|') || '__total__';
  return `${doc.date || ''}|${id}`;
}

function isSameProductOnDate(a, b) {
  if ((a.date || '') !== (b.date || '')) return false;
  if (a.listingId && b.listingId) return a.listingId === b.listingId;
  if (a.sku && b.sku && a.sku === b.sku) return true;
  if (a.fsn && b.fsn && a.fsn === b.fsn) return true;
  if (!a.listingId && !b.listingId && !a.sku && !b.sku && !a.fsn && !b.fsn && a.title && b.title) {
    return a.title.toLowerCase() === b.title.toLowerCase();
  }
  return false;
}

function mergeDoc(prev, next) {
  const merged = { ...prev };
  for (const k of ['sku', 'fsn', 'listingId', 'title', 'date', ...METRICS]) {
    if (next[k] !== undefined) merged[k] = next[k];
  }
  return merged;
}

function pickRowWinner(a, b) {
  const aHasLid = Boolean(a.listingId);
  const bHasLid = Boolean(b.listingId);
  if (aHasLid !== bHasLid) return aHasLid ? a : b;
  const at = a.importedAt ? new Date(a.importedAt).getTime() : 0;
  const bt = b.importedAt ? new Date(b.importedAt).getTime() : 0;
  return bt >= at ? b : a;
}

/** Remove duplicate TrafficRow documents across imports and duplicate TrafficImport entries with the same file hash. */
async function dedupeExistingTraffic(idx) {
  const rows = await TrafficRow.find().select('_id key date sku fsn listingId title importedAt').lean();
  const byDate = new Map();
  for (const r of rows) {
    const c = canonicalizeDoc(r, idx);
    const d = c.date || '';
    const list = byDate.get(d) || [];
    list.push(c);
    byDate.set(d, list);
  }

  const deleteIds = [];
  for (const list of byDate.values()) {
    const kept = [];
    for (const row of list) {
      const idxHit = kept.findIndex((k) => isSameProductOnDate(k, row));
      if (idxHit === -1) {
        kept.push(row);
      } else {
        const winner = pickRowWinner(kept[idxHit], row);
        const loser = winner === row ? kept[idxHit] : row;
        kept[idxHit] = winner;
        deleteIds.push(loser._id);
      }
    }
  }
  if (deleteIds.length) {
    await TrafficRow.deleteMany({ _id: { $in: deleteIds } });
  }

  // Also collapse duplicate TrafficImport logs that share the same file hash.
  const imports = await TrafficImport.find({ hash: { $exists: true, $nin: [null, ''] } }).sort({ importedAt: -1 }).lean();
  const seenHashes = new Set();
  const dupImpIds = [];
  for (const imp of imports) {
    if (seenHashes.has(imp.hash)) dupImpIds.push(imp._id);
    else seenHashes.add(imp.hash);
  }
  if (dupImpIds.length) {
    await TrafficImport.deleteMany({ _id: { $in: dupImpIds } });
  }

  return deleteIds.length;
}

/** Store rows of {sku|fsn|listingId|title, date, impressions, clicks, addToCart, orders}. Deduplicates within the file and across prior imports. */
async function saveDocs(docs, fileName, source, { hasId, unrecognisedColumns, hash }) {
  const idx = await loadListingIndex();
  const deduped = new Map();
  let duplicatesInFile = 0;
  let skippedSummaryRows = 0;

  for (const rawDoc of docs) {
    if (!METRICS.some((k) => rawDoc[k] !== undefined)) continue;
    const doc = canonicalizeDoc(rawDoc, idx);
    if (!doc.sku && !doc.fsn && !doc.listingId && SUMMARY_TITLE_RE.test(doc.title || '')) {
      skippedSummaryRows++;
      continue;
    }
    if (hasId && !doc.sku && !doc.fsn && !doc.listingId && !doc.title) {
      skippedSummaryRows++;
      continue;
    }

    const key = rowKey(doc);
    if (deduped.has(key)) {
      duplicatesInFile++;
      deduped.set(key, mergeDoc(deduped.get(key), doc));
    } else {
      // Check if another row in the same file represents the same product on the same date under a partial ID
      let merged = false;
      for (const [k, existing] of deduped.entries()) {
        if (isSameProductOnDate(existing, doc)) {
          duplicatesInFile++;
          const next = mergeDoc(existing, doc);
          const nextKey = rowKey(next);
          if (nextKey !== k) deduped.delete(k);
          deduped.set(nextKey, next);
          merged = true;
          break;
        }
      }
      if (!merged) deduped.set(key, doc);
    }
  }

  const uniqueDocs = [...deduped.values()];
  if (!uniqueDocs.length) throw Object.assign(new Error('No data rows were found under the column headings.'), { status: 422 });

  const importedAt = new Date();
  const dateValues = [...new Set(uniqueDocs.map((d) => d.date).filter(Boolean))];
  const existingFilter = uniqueDocs.some((d) => !d.date)
    ? { $or: [{ date: { $in: dateValues } }, { date: { $in: [null, ''] } }, { date: { $exists: false } }] }
    : { date: { $in: dateValues } };
  const existingRows = await TrafficRow.find(existingFilter).select('_id key date sku fsn listingId title').lean();

  const staleIds = new Set();
  let replacedRows = 0;
  const ops = [];

  for (const doc of uniqueDocs) {
    const key = rowKey(doc);
    let matchedSameKey = false;
    for (const ex of existingRows) {
      if (ex.key === key) {
        matchedSameKey = true;
      } else if (isSameProductOnDate(ex, doc)) {
        staleIds.add(String(ex._id));
      }
    }
    if (matchedSameKey) replacedRows++;
    ops.push({ updateOne: { filter: { key }, update: { $set: { ...doc, key, source, fileName, importedAt } }, upsert: true } });
  }

  if (staleIds.size) {
    await TrafficRow.deleteMany({ _id: { $in: [...staleIds] } });
  }
  await TrafficRow.bulkWrite(ops);

  const cleanedExisting = await dedupeExistingTraffic(idx);
  const duplicatesRemoved = duplicatesInFile + staleIds.size + cleanedExisting;
  const sortedDates = [...dateValues].sort();
  const fromDate = sortedDates[0] || null;
  const toDate = sortedDates[sortedDates.length - 1] || null;

  const existingImport = hash ? await TrafficImport.findOne({ hash }).sort({ importedAt: -1 }).lean() : null;
  const importDoc = {
    fileName,
    source,
    rows: ops.length,
    perProduct: hasId,
    unrecognisedColumns,
    hash,
    fromDate,
    toDate,
    importedAt,
  };
  if (existingImport) {
    await TrafficImport.updateOne({ _id: existingImport._id }, { $set: importDoc });
    await TrafficImport.deleteMany({ hash, _id: { $ne: existingImport._id } });
  } else {
    await TrafficImport.create(importDoc);
  }

  return {
    ...importDoc,
    duplicatesRemoved,
    duplicatesInFile,
    replacedRows,
    skippedSummaryRows,
    duplicateFile: Boolean(existingImport),
  };
}

/** Import a downloaded/uploaded report (CSV or XLSX). */
async function importReport(buffer, fileName, source) {
  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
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
      sku: cleanId(get('sku')),
      fsn: cleanId(get('fsn')),
      listingId: cleanId(get('listingId')),
      title: cleanId(get('title')),
      date: toDate(get('date')),
      impressions: toNum(get('impressions')),
      clicks: toNum(get('clicks')),
      addToCart: toNum(get('addToCart')),
      orders: toNum(get('orders')),
    });
  }
  return saveDocs(docs, fileName, source, { hasId, unrecognisedColumns: unrecognised, hash });
}

module.exports = { importReport, dedupeExistingTraffic, loadListingIndex, toDate };
