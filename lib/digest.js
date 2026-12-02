// A compact picture of the whole store (orders, returns, listings, stock, advice, traffic, sync), built only from saved
// Flipkart data. It is what the AI reads to plan the day, and what the rule-based task checks use.
const { Shipment, Return, Listing, ChangeLog, SyncState, TrafficImport, TrafficRow } = require('../models');

const IST = 5.5 * 3600e3;
const istDay = (d = Date.now()) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 10);
const istTime = (d = Date.now()) => new Date(new Date(d).getTime() + IST).toISOString().slice(11, 16);
const short = (t, n = 60) => String(t || '').slice(0, n);
const TODO = ['APPROVED', 'PACKING_IN_PROGRESS', 'PACKED', 'FORM_FAILED', 'READY_TO_DISPATCH'];

async function buildDigest({ trends = false } = {}) {
  const now = Date.now();
  const since30 = new Date(now - 30 * 864e5);
  const since60 = new Date(now - 60 * 864e5);

  const [open, recent, byState, rets, listings, changes, sync, lastTraffic, sold] = await Promise.all([
    Shipment.find({ state: { $in: TODO } }).sort({ dispatchByDate: 1 }).select('orderIds state items amount dispatchByDate orderDate').lean(),
    Shipment.find().sort({ orderDate: -1 }).limit(8).select('orderIds state items amount orderDate raw.orderItems.cancellationReason raw.orderItems.cancellationSubReason').lean(),
    Shipment.aggregate([{ $match: { orderDate: { $gte: since30 } } }, { $group: { _id: '$state', n: { $sum: 1 }, amount: { $sum: '$amount' } } }]),
    Return.find().sort({ createdAt_f: -1 }).limit(40).select('returnId orderItemId sku title status reason createdAt_f').lean(),
    Listing.find().select('sku title status sellingPrice mrp stock').lean(),
    ChangeLog.find().sort({ at: -1 }).limit(10).select('at text').lean(),
    SyncState.findOne({ key: 'default' }).lean(),
    TrafficImport.findOne().sort({ importedAt: -1 }).lean(),
    Shipment.aggregate([
      { $match: { orderDate: { $gte: since60 }, state: { $ne: 'CANCELLED' } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.sku', units: { $sum: '$items.quantity' }, units30: { $sum: { $cond: [{ $gte: ['$orderDate', since30] }, '$items.quantity', 0] } }, last: { $max: '$orderDate' } } },
    ]),
  ]);

  const soldBy = Object.fromEntries(sold.map((x) => [x._id, x]));

  // The seller's own uploaded traffic report, summed per product (only products the report names).
  const trafficRows = await TrafficRow.find({ sku: { $ne: null } }).select('sku impressions clicks addToCart orders').lean();
  const tr = new Map();
  for (const r of trafficRows) {
    const t = tr.get(r.sku) || { sku: r.sku, impressions: 0, clicks: 0, addToCart: 0, orders: 0 };
    t.impressions += r.impressions || 0; t.clicks += r.clicks || 0; t.addToCart += r.addToCart || 0; t.orders += r.orders || 0;
    tr.set(r.sku, t);
  }
  const trafficBySku = [...tr.values()].filter((t) => t.impressions > 0).sort((a, b) => b.impressions - a.impressions).slice(0, 12)
    .map((t) => ({ ...t, clickRatePercent: Math.round((t.clicks / t.impressions) * 1000) / 10 }));
  const hoursLeft = (d) => (d ? Math.round((new Date(d).getTime() - now) / 36e5) : null);
  const line = (s) => ({
    order: s.orderIds?.[0],
    items: (s.items || []).map((i) => `${i.sku} x${i.quantity}`).join(', '),
    state: s.state,
    amountInr: Math.round(s.amount || 0),
    dispatchBy: s.dispatchByDate ? new Date(s.dispatchByDate).toISOString() : null,
    hoursUntilDispatchDeadline: hoursLeft(s.dispatchByDate), // negative = already late
  });

  let trending = null;
  if (trends) {
    try { trending = await require('./trends').trendingInYourNiche(); } catch { trending = null; }
  }

  return {
    now: { indiaDate: istDay(now), indiaTime: istTime(now), weekday: new Date(now + IST).toUTCString().slice(0, 3) },
    ordersLast30DaysByState: Object.fromEntries(byState.map((x) => [x._id, { orders: x.n, amountInr: Math.round(x.amount) }])),
    ordersToHandle: open.slice(0, 25).map(line),
    ordersToHandleCount: open.length,
    latestOrders: recent.map((s) => ({ ...line(s), orderDate: s.orderDate, cancelReason: s.raw?.orderItems?.[0]?.cancellationReason })),
    returns: rets.map((x) => ({ id: x.returnId, product: short(x.title || x.sku), status: x.status, reason: x.reason, created: x.createdAt_f })),
    listings: listings.map((l) => ({
      sku: l.sku, title: short(l.title, 50), status: l.status, priceInr: l.sellingPrice, mrpInr: l.mrp, stock: l.stock,
      unitsSoldLast30Days: soldBy[l.sku]?.units30 || 0, unitsSoldLast60Days: soldBy[l.sku]?.units || 0, lastOrder: soldBy[l.sku]?.last || null,
    })),
    salesFacts: (() => {
      const live = listings.filter((l) => l.status === 'ACTIVE');
      const none30 = live.filter((l) => !(soldBy[l.sku]?.units30 > 0));
      const none60 = live.filter((l) => !(soldBy[l.sku]?.units > 0));
      const last = recent[0]?.orderDate;
      return {
        activeListings: live.length,
        activeListingsWithNoOrdersInLast30Days: none30.length,
        skusWithNoOrdersInLast30Days: none30.slice(0, 25).map((l) => l.sku),
        activeListingsWithNoOrdersInLast60Days: none60.length,
        lastOrderDate: last || null,
        daysSinceLastOrder: last ? Math.floor((now - new Date(last).getTime()) / 864e5) : null,
      };
    })(),
    ...(trending && trending.length ? { popularOnFlipkartInYourCategories: { note: 'From Flipkart public search results in the seller own categories. Popularity = number of customer ratings (a real public signal, not a sales figure). These are products the seller does NOT sell.', categories: trending } } : {}),
    ...(trafficBySku.length ? { trafficBySku } : {}),
    trafficReport: lastTraffic ? { importedAt: lastTraffic.importedAt, file: lastTraffic.fileName } : null,
    syncStatus: { lastCheckedAt: sync?.lastRunAt, problem: sync?.lastError || null },
    recentChanges: changes.map((c) => ({ at: c.at, what: c.text })),
  };
}

module.exports = { buildDigest, istDay, istTime, TODO };
