const crypto = require('crypto');
const { fkOk } = require('./flipkart');
const { Shipment, Return, Listing, ChangeLog } = require('../models');

const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const date = (v) => {
  if (!v) return undefined;
  const d = new Date(v);
  return isNaN(d) ? undefined : d;
};
const pretty = (s) => (s ? String(s).replace(/_/g, ' ').toLowerCase() : 'unknown');
const rs = (n) => '₹' + Math.round(n || 0).toLocaleString('en-IN');

// The start of "all time" for order and return history. Flipkart accepts very wide date windows.
const EPOCH = new Date('2016-01-01T00:00:00Z');

// ---------- change detection: only write what actually changed, and say what changed ----------
const hashOf = (doc) => crypto.createHash('sha1').update(JSON.stringify({ ...doc, syncedAt: undefined, hash: undefined })).digest('hex');

/**
 * Insert new documents and update changed ones. Unchanged documents are not written.
 * `cfg.select` lists the old fields needed to describe a change; `cfg.describe(old, doc)` returns plain-English changes.
 * `quiet` skips the activity feed (used when loading history).
 */
async function writeChanged(Model, keyField, docs, cfg = {}, quiet = false) {
  if (!docs.length) return { checked: 0, changed: 0 };
  const keys = docs.map((d) => d[keyField]);
  const existing = await Model.find({ [keyField]: { $in: keys } }).select(`${keyField} hash ${cfg.select || ''}`).lean();
  const known = new Map(existing.map((e) => [e[keyField], e]));

  let deliveredLogMap = new Map();
  if (cfg.kind === 'order') {
    const delivKeys = docs.filter((d) => d.state === 'DELIVERED' && !d.deliveredAt).map((d) => String(d[keyField]));
    if (delivKeys.length) {
      const logs = await ChangeLog.find({ kind: 'order', ref: { $in: delivKeys }, to: 'DELIVERED' }).sort({ at: 1 }).select('ref at').lean();
      for (const l of logs) if (!deliveredLogMap.has(l.ref)) deliveredLogMap.set(l.ref, l.at);
    }
  }

  const ops = [];
  const events = [];
  for (const doc of docs) {
    const hash = hashOf(doc);
    const old = known.get(doc[keyField]);
    if (old && old.hash === hash) continue;
    const setDoc = { ...doc, hash, syncedAt: new Date() };
    if (cfg.kind === 'order' && doc.state === 'DELIVERED' && !setDoc.deliveredAt) {
      setDoc.deliveredAt = deliveredLogMap.get(String(doc[keyField])) || old?.deliveredAt || new Date();
    }
    ops.push({ updateOne: { filter: { [keyField]: doc[keyField] }, update: { $set: setDoc }, upsert: true } });
    // Records stored before change tracking existed (no hash) are treated as a baseline, not as news.
    if (!quiet && cfg.describe && (!old || old.hash)) {
      for (const e of cfg.describe(old, doc)) events.push({ at: new Date(), kind: cfg.kind, ref: String(doc[keyField]), ...e });
    }
  }
  if (ops.length) await Model.bulkWrite(ops);
  if (events.length) await ChangeLog.insertMany(events).catch(() => {});
  return { checked: docs.length, changed: ops.length };
}

const add = (a, b) => ({ checked: a.checked + b.checked, changed: a.changed + b.changed });
const zero = () => ({ checked: 0, changed: 0, errors: [] });

// ---------- orders ----------
function normShipment(s, type) {
  const items = s.orderItems || [];
  const first = items[0] || {};
  const addr = s.deliveryAddress || first.deliveryAddress || {};
  const lineAmount = (i) => num(i.priceComponents?.totalPrice ?? i.priceComponents?.sellingPrice ?? i.totalPrice ?? i.sellingPrice) ?? 0;
  return {
    shipmentId: String(s.shipmentId),
    orderIds: [...new Set(items.map((i) => i.orderId).filter(Boolean))],
    state: first.status || s.status || s.state || 'UNKNOWN',
    type,
    orderDate: date(first.orderDate || s.orderDate),
    dispatchByDate: date(s.dispatchByDate || first.dispatchByDate),
    deliveredAt: date(first.deliveryDate || first.deliveredDate || first.deliveredAt || s.deliveryDate || s.deliveredDate || s.deliveredAt),
    amount: items.reduce((a, i) => a + lineAmount(i), 0),
    quantity: items.reduce((a, i) => a + (num(i.quantity) || 1), 0),
    items: items.map((i) => ({ sku: i.sku || i.skuId, fsn: i.fsn, orderItemId: i.orderItemId ? String(i.orderItemId) : undefined, title: i.title, quantity: num(i.quantity) || 1, price: lineAmount(i) })),
    city: addr.city,
    pincode: addr.pincode,
    raw: s,
  };
}

const SHIP_CFG = {
  kind: 'order',
  select: 'state orderIds items amount deliveredAt',
  describe(old, d) {
    const id = d.orderIds?.[0] || d.shipmentId;
    const what = (d.items || []).map((i) => `${i.title || i.sku} ×${i.quantity}`).join(', ');
    if (!old) return [{ text: `New order ${id}: ${what} (${rs(d.amount)})`, to: d.state }];
    if (old.state !== d.state) return [{ text: `Order ${id}: ${pretty(old.state)} → ${pretty(d.state)}`, from: old.state, to: d.state }];
    return [];
  },
};

async function upsertShipments(list, type) {
  const r = await writeChanged(Shipment, 'shipmentId', list.map((s) => normShipment(s, type)), SHIP_CFG);
  return r.changed;
}

// Flipkart requires a non-empty filter.states, so each status is queried on its own.
const STATES = [
  ['preDispatch', ['APPROVED', 'PACKING_IN_PROGRESS', 'PACKED', 'FORM_FAILED', 'READY_TO_DISPATCH']],
  ['postDispatch', ['SHIPPED', 'DELIVERED', 'PICKUP_COMPLETE']],
  ['cancelled', ['CANCELLED']],
];

/**
 * How far back each kind of order is checked:
 *   fast   (every minute):    orders still to handle from all time; shipped/delivered from the last 15 days; cancelled from the last 7 days
 *   recent (every 15 minutes): every status, last 90 days
 *   all    (daily, and once at the start): every status, the whole history
 */
function windowDays(scope, type) {
  if (scope === 'all') return null;
  if (scope === 'recent') return 90;
  return type === 'preDispatch' ? null : type === 'postDispatch' ? 15 : 7;
}

async function syncShipments({ scope = 'fast', quiet = false, maxPages = 1000 } = {}) {
  const to = new Date().toISOString();
  const report = zero();
  for (const [type, states] of STATES) {
    const d = windowDays(scope, type);
    const from = d === null ? EPOCH.toISOString() : new Date(Date.now() - d * 864e5).toISOString();
    for (const st of states) {
      try {
        let res = await fkOk({
          method: 'POST',
          path: '/sellers/v3/shipments/filter',
          data: { filter: { type, states: [st], orderDate: { from, to } }, pagination: { pageSize: 20 }, sort: { field: 'orderDate', order: 'desc' } },
        });
        for (let page = 0; page < maxPages; page++) {
          const r = await writeChanged(Shipment, 'shipmentId', (res.data.shipments || []).map((s) => normShipment(s, type)), SHIP_CFG, quiet);
          Object.assign(report, add(report, r), { errors: report.errors });
          if (!res.data.hasMore || !res.data.nextPageUrl) break;
          res = await fkOk({ method: 'GET', path: res.data.nextPageUrl });
        }
      } catch (e) {
        report.errors.push({ type: `${type}/${st}`, status: e.status, message: `${e.message} ${JSON.stringify(e.details?.errors || '')}` });
      }
    }
  }
  report.saved = report.changed; // older name, kept for compatibility
  return report;
}

// ---------- returns ----------
function normReturn(r) {
  return {
    returnId: String(r.returnId || r.id || r.orderItemId || r.trackingId),
    orderItemId: r.orderItemId,
    sku: r.sku || r.skuId,
    title: r.title,
    status: r.status || r.returnStatus,
    source: r.source || r.returnType,
    reason: r.reason || r.returnReason,
    quantity: num(r.quantity) || 1,
    createdAt_f: date(r.createdDate || r.createdAt || r.returnCreatedDate),
    raw: r,
  };
}

const RET_CFG = {
  kind: 'return',
  select: 'status',
  describe(old, d) {
    const what = d.title || d.sku || d.orderItemId;
    if (!old) return [{ text: `New return: ${what} (${pretty(d.status)})`, to: d.status }];
    if (old.status !== d.status) return [{ text: `Return of ${what}: ${pretty(old.status)} → ${pretty(d.status)}`, from: old.status, to: d.status }];
    return [];
  },
};

async function syncReturns({ scope = 'fast', quiet = false, maxPages = 1000 } = {}) {
  const from = scope === 'all' ? EPOCH : new Date(Date.now() - (scope === 'recent' ? 90 : 7) * 864e5);
  const createdAfter = from.toISOString().slice(0, 10);
  const report = zero();
  for (const source of ['customer_return', 'courier_return']) {
    try {
      let res = await fkOk({ path: '/sellers/v2/returns', params: { source, createdAfter } });
      for (let page = 0; page < maxPages; page++) {
        const items = (res.data.returnItems || res.data.returns || []).map((r) => {
          const doc = normReturn(r);
          if (!doc.source) doc.source = source;
          return doc;
        });
        Object.assign(report, add(report, await writeChanged(Return, 'returnId', items, RET_CFG, quiet)), { errors: report.errors });
        const next = res.data.nextUrl || res.data.nextPageUrl;
        if (!res.data.hasMore || !next) break;
        res = await fkOk({ path: next });
      }
    } catch (e) {
      report.errors.push({ type: `returns/${source}`, status: e.status, message: e.message });
    }
  }
  report.saved = report.changed;
  return report;
}

// ---------- listings ----------
const LIST_CFG = {
  kind: 'listing',
  select: 'sellingPrice mrp stock status title',
  describe(old, d) {
    const label = d.title ? `${d.title} (${d.sku})` : d.sku;
    if (!old) {
      return [
        {
          text: d.status === 'ACTIVE'
            ? `${label} passed QC and is now active on Flipkart`
            : `New product: ${label}`,
          to: d.status,
        },
      ];
    }
    const out = [];
    if (old.sellingPrice !== d.sellingPrice) out.push({ text: `Price of ${d.sku}: ${rs(old.sellingPrice)} → ${rs(d.sellingPrice)}`, from: String(old.sellingPrice), to: String(d.sellingPrice) });
    if (old.mrp !== d.mrp) out.push({ text: `MRP of ${d.sku}: ${rs(old.mrp)} → ${rs(d.mrp)}`, from: String(old.mrp), to: String(d.mrp) });
    if (old.stock !== d.stock) out.push({ text: `Stock of ${d.sku}: ${old.stock} → ${d.stock}`, from: String(old.stock), to: String(d.stock) });
    if (old.status !== d.status) {
      out.push({
        text: d.status === 'ACTIVE'
          ? `${label} passed QC and is now active on Flipkart (was ${pretty(old.status)})`
          : `${d.sku} is now ${pretty(d.status)} (was ${pretty(old.status)})`,
        from: old.status,
        to: d.status,
      });
    }
    return out;
  },
};

/** List every SKU, then fetch live details in batches of 10. */
async function syncListings({ quiet = false, maxPages = 1000 } = {}) {
  const report = zero();
  const skus = [];
  try {
    let pageId = null;
    for (let i = 0; i < maxPages; i++) {
      const res = await fkOk({ method: 'POST', path: '/sellers/listings/v3/search', data: { filters: {}, page_id: pageId } });
      for (const l of res.data.listings || []) if (l.sku_id) skus.push(l.sku_id);
      if (!res.data.has_more || !res.data.next_page_id) break;
      pageId = res.data.next_page_id;
    }
  } catch (e) {
    report.errors.push({ type: 'listings/search', status: e.status, message: e.message });
    return report;
  }
  for (let i = 0; i < skus.length; i += 10) {
    const batch = skus.slice(i, i + 10);
    try {
      Object.assign(report, add(report, await saveListingBatch(batch, true, quiet)), { errors: report.errors });
    } catch (e) {
      report.errors.push({ type: `listings/details ${batch[0]}…`, status: e.status, message: e.message });
    }
  }
  report.saved = report.changed;
  return report;
}

/** Fetch live details for up to 10 SKUs from Flipkart and store the ones that changed. */
async function saveListingBatch(batch, detail = false, quiet = false) {
  const res = await fkOk({ path: `/sellers/listings/v3/${batch.map(encodeURIComponent).join(',')}` });
  const docs = [];
  for (const [bucket, group] of Object.entries(res.data || {})) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    for (const [sku, l] of Object.entries(group)) {
      docs.push({
        sku,
        listingId: l.listing_id,
        productId: l.product_id,
        title: l.product_title,
        url: l.product_url,
        mrp: num(l.price?.mrp),
        sellingPrice: num(l.price?.selling_price),
        status: l.listing_status || (bucket !== 'available' ? bucket.toUpperCase() : undefined),
        bucket,
        stock: (l.locations || []).reduce((a, x) => a + (Number(x.inventory) || 0), 0),
        dispatchHours: num(l.fulfillment?.dispatch_sla),
        raw: l,
      });
    }
  }
  const r = await writeChanged(Listing, 'sku', docs, LIST_CFG, quiet);
  return detail ? r : r.changed;
}

/**
 * The Seller API has no images or category verticals, so read each product's main photo (og:image)
 * and Flipkart vertical / category breadcrumbs from its public Flipkart page. Done once per product and stored.
 */
async function fillImages() {
  const { parseProductPageMeta } = require('./verticals');
  const todo = await Listing.find({
    url: { $exists: true, $ne: null },
    $or: [{ imageUrl: { $exists: false } }, { imageUrl: null }, { verticalFetchedAt: { $exists: false } }, { verticalFetchedAt: null }],
  })
    .select('sku url imageUrl verticalFetchedAt')
    .lean();
  let saved = 0;
  for (const l of todo) {
    try {
      const r = await fetch(l.url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36', 'Accept-Language': 'en-IN' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) continue;
      const html = await r.text();
      const meta = parseProductPageMeta(html);
      const set = { verticalFetchedAt: new Date() };
      if (!l.imageUrl && meta.imageUrl) set.imageUrl = meta.imageUrl;
      for (const k of ['vertical', 'verticalRaw', 'verticalSlug', 'superCategory', 'category', 'subCategory', 'categoryPath']) {
        if (meta[k]) set[k] = meta[k];
      }
      if (meta.breadcrumbs?.length) set.breadcrumbs = meta.breadcrumbs;
      if (Object.keys(set).length > 1 || !l.verticalFetchedAt) {
        await Listing.updateOne({ sku: l.sku }, { $set: set });
        if (set.imageUrl || set.vertical) saved++;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return saved;
}

module.exports = { syncShipments, syncReturns, upsertShipments, syncListings, saveListingBatch, fillImages };
