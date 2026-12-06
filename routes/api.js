const express = require('express');
const { Credential, Shipment, Return, Listing, SyncState, ChangeLog, ApiLog } = require('../models');
const { encrypt } = require('../lib/crypto');
const { requestToken, saveToken, getCreds, fk, fkOk } = require('../lib/flipkart');
const { upsertShipments } = require('../lib/sync');
const scheduler = require('../lib/scheduler');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) =>
    res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message, details: e.details })
  );

// ---------- one-time setup ----------
r.get('/setup/status', wrap(async (req, res) => {
  const c = await Credential.findOne({ key: 'default' });
  res.json({
    configured: !!c,
    appId: c?.appId,
    tokenExpiresAt: c?.tokenExpiresAt,
    lastVerifiedAt: c?.lastVerifiedAt,
  });
}));

r.post('/setup', wrap(async (req, res) => {
  const { appId, appSecret } = req.body || {};
  if (!appId || !appSecret) return res.status(400).json({ error: 'Application ID and Secret are required' });
  let token;
  try {
    token = await requestToken(appId.trim(), appSecret.trim());
  } catch (e) {
    return res.status(401).json({
      error: 'Flipkart rejected these credentials',
      details: e.response?.data || e.message,
    });
  }
  const c = (await Credential.findOne({ key: 'default' })) || new Credential({ key: 'default' });
  c.appId = appId.trim();
  c.appSecretEnc = encrypt(appSecret.trim());
  c.lastVerifiedAt = new Date();
  await saveToken(c, token);
  res.json({ ok: true, tokenExpiresAt: c.tokenExpiresAt });
}));

r.delete('/setup', wrap(async (req, res) => {
  await Credential.deleteMany({});
  res.json({ ok: true });
}));

// ---------- sync ----------
// The server checks Flipkart every minute by itself (lib/scheduler.js). These are for the app.
r.post('/sync', wrap(async (req, res) => {
  await getCreds();
  const out = await scheduler.runCycle({ scope: req.body?.scope === 'all' ? 'all' : 'recent', trigger: 'manual' });
  if (out.error) return res.status(502).json({ error: out.error });
  res.json(out);
}));
r.get('/changes', wrap(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 30, 200);
  const f = req.query.kind ? { kind: String(req.query.kind) } : {};
  res.json(await ChangeLog.find(f).sort({ at: -1 }).limit(limit).lean());
}));
r.get('/sync/status', wrap(async (req, res) => res.json(await scheduler.status())));

// The listing settings the edit screen shows (tax, shipping fees, dispatch time, package), taken from Flipkart's own record.
const detailsOf = (x = {}) => {
  const pkg = (x.packages || [])[0] || {};
  return {
    hsn: x.tax?.hsn || '',
    taxCode: x.tax?.tax_code || '',
    shipping: { local: x.shipping_fees?.local ?? 0, zonal: x.shipping_fees?.zonal ?? 0, national: x.shipping_fees?.national ?? 0 },
    dispatchSla: x.fulfillment?.dispatch_sla ?? '',
    package: { name: pkg.name || '', length: pkg.dimensions?.length ?? '', breadth: pkg.dimensions?.breadth ?? '', height: pkg.dimensions?.height ?? '', weight: pkg.weight ?? '', fragile: !!pkg.handling?.fragile },
  };
};

// ---------- products: your full catalogue (synced from Flipkart) + your sales ----------
r.get('/products', wrap(async (req, res) => {
  const { status, q, vertical } = req.query;
  const f = {};
  if (status) f.status = status;
  if (vertical) f.vertical = vertical;
  if (q) {
    const rx = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ sku: rx }, { title: rx }, { vertical: rx }, { categoryPath: rx }];
  }
  const [listings, statuses, verticals, sales] = await Promise.all([
    Listing.find(f).sort({ title: 1 }).lean(),
    Listing.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
    Listing.aggregate([
      { $match: { vertical: { $exists: true, $nin: [null, ''] } } },
      { $group: { _id: '$vertical', count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
    ]),
    Shipment.aggregate([
      { $match: { state: { $ne: 'CANCELLED' } } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.sku',
          orders: { $addToSet: '$shipmentId' },
          units: { $sum: '$items.quantity' },
          revenue: { $sum: '$items.price' },
          lastOrder: { $max: '$orderDate' },
        },
      },
      {
        $project: {
          orders: { $size: '$orders' },
          units: 1,
          revenue: 1,
          lastOrder: 1,
        },
      },
    ]),
  ]);
  const bySku = Object.fromEntries(sales.map((x) => [x._id, x]));
  const tr = await require('./traffic').totals();
  // The report has one row per product per day: add them up per product (per SKU, FSN and listing id).
  const tmap = new Map();
  for (const x of tr.rows) {
    for (const k of new Set([x.sku, x.fsn, x.listingId].filter(Boolean))) {
      const t = tmap.get(k) || { impressions: 0, clicks: 0, addToCart: 0, orders: 0 };
      for (const m of Object.keys(t)) t[m] += x[m] || 0;
      tmap.set(k, t);
    }
  }
  const traffic = (l) => tmap.get(l.sku) || tmap.get(l.productId) || tmap.get(l.listingId) || null;
  res.json({
    hasTraffic: tr.has,
    statuses: statuses.map((s) => ({ status: s._id, count: s.count })),
    verticals: verticals.map((v) => ({ vertical: v._id, count: v.count })),
    rows: listings.map(({ raw, ...l }) => ({
      ...l,
      details: detailsOf(raw),
      traffic: traffic(l),
      orders: bySku[l.sku]?.orders || 0,
      units: bySku[l.sku]?.units || 0,
      revenue: bySku[l.sku]?.revenue || 0,
      lastOrder: bySku[l.sku]?.lastOrder,
    })),
  });
}));

// ---------- dashboard (computed from real synced data only) ----------
r.get('/dashboard', wrap(async (req, res) => {
  let days;
  if (req.query.days === 'all') {
    const first = await Shipment.findOne({ orderDate: { $ne: null } }).sort({ orderDate: 1 }).select('orderDate').lean();
    days = first ? Math.ceil((Date.now() - first.orderDate.getTime()) / 864e5) + 1 : 30;
    days = Math.min(Math.max(days, 7), 3650);
  } else {
    days = Math.min(Number(req.query.days) || 30, 3650);
  }
  const since = new Date(Date.now() - days * 864e5);
  const now = new Date();
  const in24 = new Date(Date.now() + 864e5);
  const active = { state: { $nin: ['CANCELLED', 'DELIVERED', 'SHIPPED', 'RETURNED', 'RETURN_REQUESTED'] }, type: 'preDispatch' };

  const [byState, totals, trend, topSkus, overdue, dueSoon, returnsByStatus, returnCount, lastSync] = await Promise.all([
    Shipment.aggregate([{ $match: { orderDate: { $gte: since } } }, { $group: { _id: '$state', count: { $sum: 1 }, amount: { $sum: '$amount' } } }, { $sort: { count: -1 } }]),
    Shipment.aggregate([
      { $match: { orderDate: { $gte: since }, state: { $ne: 'CANCELLED' } } },
      { $group: { _id: null, revenue: { $sum: '$amount' }, shipments: { $sum: 1 }, units: { $sum: '$quantity' } } },
    ]),
    Shipment.aggregate([
      { $match: { orderDate: { $gte: since }, state: { $ne: 'CANCELLED' } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$orderDate' } }, orders: { $sum: 1 }, revenue: { $sum: '$amount' } } },
      { $sort: { _id: 1 } },
    ]),
    Shipment.aggregate([
      { $match: { orderDate: { $gte: since }, state: { $ne: 'CANCELLED' } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.sku', title: { $first: '$items.title' }, units: { $sum: '$items.quantity' }, revenue: { $sum: '$items.price' } } },
      { $sort: { revenue: -1 } },
      { $limit: 10 },
    ]),
    Shipment.countDocuments({ ...active, dispatchByDate: { $lt: now } }),
    Shipment.countDocuments({ ...active, dispatchByDate: { $gte: now, $lt: in24 } }),
    Return.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
    Return.countDocuments({ createdAt_f: { $gte: since } }),
    Shipment.findOne().sort({ syncedAt: -1 }).select('syncedAt'),
  ]);

  // Day-by-day figures in India time, for this period and the one before it (for the comparison charts).
  const IST = 'Asia/Kolkata';
  const perDay = await Shipment.aggregate([
    { $match: { orderDate: { $gte: new Date(Date.now() - 2 * days * 864e5 - 864e5) } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$orderDate', timezone: IST } },
        placed: { $sum: 1 },
        cancelled: { $sum: { $cond: [{ $eq: ['$state', 'CANCELLED'] }, 1, 0] } },
        shipped: { $sum: { $cond: [{ $in: ['$state', ['SHIPPED', 'DELIVERED']] }, 1, 0] } },
        revenue: { $sum: { $cond: [{ $eq: ['$state', 'CANCELLED'] }, 0, '$amount'] } },
        units: { $sum: { $cond: [{ $eq: ['$state', 'CANCELLED'] }, 0, '$quantity'] } },
      },
    },
  ]);
  const dayMap = Object.fromEntries(perDay.map((d) => [d._id, d]));
  const istToday = new Date(Date.now() + 5.5 * 3600e3);
  const fill = (from, to) => {
    const out = [];
    for (let i = from; i >= to; i--) {
      const date = new Date(istToday.getTime() - i * 864e5).toISOString().slice(0, 10);
      const d = dayMap[date] || {};
      out.push({ date, placed: d.placed || 0, cancelled: d.cancelled || 0, shipped: d.shipped || 0, revenue: d.revenue || 0, units: d.units || 0 });
    }
    return out;
  };
  const daily = fill(days - 1, 0);
  const prevDaily = fill(2 * days - 1, days);

  const topImgs = Object.fromEntries((await Listing.find({ sku: { $in: topSkus.map((x) => x._id) }, imageUrl: { $ne: null } }).select('sku imageUrl').lean()).map((x) => [x.sku, x.imageUrl]));
  const verticalSummary = await require('../lib/verticals').buildVerticalAnalytics({ days: req.query.days === 'all' ? 'all' : days, sort: 'orders' }).catch(() => null);
  const t = totals[0] || { revenue: 0, shipments: 0, units: 0 };
  const cancelled = byState.find((s) => s._id === 'CANCELLED')?.count || 0;
  const all = byState.reduce((a, s) => a + s.count, 0);
  res.json({
    days,
    revenue: t.revenue,
    shipments: t.shipments,
    units: t.units,
    avgOrderValue: t.shipments ? t.revenue / t.shipments : 0,
    cancelRate: all ? cancelled / all : 0,
    returnCount,
    returnRate: t.shipments ? returnCount / t.shipments : 0,
    overdue,
    dueSoon,
    byState,
    daily,
    prevDaily,
    trend: trend.map((x) => ({ date: x._id, orders: x.orders, revenue: x.revenue })),
    topSkus: topSkus.map((x) => ({ sku: x._id, title: x.title, units: x.units, revenue: x.revenue, image: topImgs[x._id] })),
    topVerticals: (verticalSummary?.verticals || []).filter((v) => v.name !== 'Not fetched yet').slice(0, 6).map(({ listings: _l, ...rest }) => rest),
    returnsByStatus,
    traffic: await (async () => { const { rows, ...t } = await require('./traffic').totals(); return t.has ? t : null; })(),
    lastSyncedAt: (await SyncState.findOne({ key: 'default' }).select('lastRunAt').lean())?.lastRunAt || lastSync?.syncedAt || null,
  });
}));

// ---------- orders ----------
r.get('/orders', wrap(async (req, res) => {
  const { state, states: stateList, q, type, sla, from, to, page = 1, limit = 25, format } = req.query;
  const f = {};
  if (state) f.state = state;
  if (stateList) f.state = { $in: String(stateList).split(',') };
  if (type) f.type = type;
  if (q) {
    const rx = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ shipmentId: rx }, { orderIds: rx }, { 'items.sku': rx }, { 'items.title': rx }, { city: rx }, { pincode: rx }];
  }
  if (from || to) f.orderDate = { ...(from && { $gte: new Date(from) }), ...(to && { $lte: new Date(to) }) };
  if (sla === 'overdue') Object.assign(f, { type: 'preDispatch', state: { $nin: ['CANCELLED'] }, dispatchByDate: { $lt: new Date() } });
  if (sla === 'due24') Object.assign(f, { type: 'preDispatch', dispatchByDate: { $gte: new Date(), $lt: new Date(Date.now() + 864e5) } });

  const proj = '-raw';
  if (format === 'csv') {
    const rows = await Shipment.find(f).sort({ orderDate: -1 }).limit(20000).select(proj).lean();
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['shipmentId', 'orderIds', 'state', 'orderDate', 'dispatchByDate', 'skus', 'quantity', 'amount', 'city', 'pincode'];
    const lines = rows.map((s) =>
      [s.shipmentId, s.orderIds.join(' '), s.state, s.orderDate?.toISOString(), s.dispatchByDate?.toISOString(), s.items.map((i) => i.sku).join(' '), s.quantity, s.amount, s.city, s.pincode].map(esc).join(',')
    );
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="orders.csv"');
    return res.send([head.join(','), ...lines].join('\n'));
  }
  const [rows, total, states] = await Promise.all([
    Shipment.find(f).sort({ orderDate: -1 }).skip((page - 1) * limit).limit(Number(limit)).select(proj).lean(),
    Shipment.countDocuments(f),
    Shipment.distinct('state'),
  ]);
  const skuList = [...new Set(rows.flatMap((o) => o.items.map((i) => i.sku)).filter(Boolean))];
  const imgs = await Listing.find({ sku: { $in: skuList }, imageUrl: { $ne: null } }).select('sku imageUrl').lean();
  const images = Object.fromEntries(imgs.map((x) => [x.sku, x.imageUrl]));
  res.json({ rows, total, states, images, page: Number(page), limit: Number(limit) });
}));

// Live detail from Flipkart (also refreshes cache)
r.get('/orders/:id', wrap(async (req, res) => {
  const resp = await fkOk({ path: `/sellers/v3/shipments/${encodeURIComponent(req.params.id)}` });
  const list = resp.data.shipments || [];
  const existing = await Shipment.findOne({ shipmentId: req.params.id }).select('type');
  await upsertShipments(list, existing?.type);
  res.json(resp.data);
}));

// Labels / invoices stream straight from Flipkart
const stream = (suffix) =>
  wrap(async (req, res) => {
    const resp = await fk({ path: `/sellers/v3/shipments/${encodeURIComponent(req.params.id)}/${suffix}`, responseType: 'arraybuffer' });
    res.status(resp.status);
    if (resp.headers['content-type']) res.setHeader('Content-Type', resp.headers['content-type']);
    res.send(Buffer.from(resp.data));
  });
r.get('/orders/:id/labels', stream('labels'));
r.get('/orders/:id/invoices', stream('invoices'));

// ---------- returns ----------
r.get('/returns', wrap(async (req, res) => {
  const { status, q, page = 1, limit = 25 } = req.query;
  const f = {};
  if (status) f.status = status;
  if (q) {
    const rx = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ returnId: rx }, { orderItemId: rx }, { sku: rx }, { title: rx }, { reason: rx }];
  }
  const [rows, total, statuses] = await Promise.all([
    Return.find(f).sort({ createdAt_f: -1 }).skip((page - 1) * limit).limit(Number(limit)).lean(),
    Return.countDocuments(f),
    Return.distinct('status'),
  ]);
  res.json({ rows, total, statuses });
}));

// ---------- API explorer: any documented Seller API call ----------
r.post('/explorer', wrap(async (req, res) => {
  const { method = 'GET', path, params, body } = req.body || {};
  if (!path || !/^\/(sellers|oauth-service)\//.test(path))
    return res.status(400).json({ error: 'path must start with /sellers/ or /oauth-service/' });
  const started = Date.now();
  const resp = await fk({ method, path, params, data: body });
  res.json({ status: resp.status, ms: Date.now() - started, data: resp.data });
}));

r.get('/logs', wrap(async (req, res) => {
  res.json(await ApiLog.find().sort({ createdAt: -1 }).limit(100).lean());
}));

module.exports = r;
