// Fetches and stores each listing's Flipkart category hierarchy and vertical (from the product page),
// and aggregates orders, units, revenue, cancellations, returns, and traffic by vertical & sub-category.
const { Listing, Shipment, Return } = require('../models');
const config = require('../config');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Convert CamelCase or snake_case Flipkart taxonomy tokens into readable names. */
function humanize(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((w) => {
      if (w.toLowerCase() === 'and') return '&';
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
}

function cleanBreadcrumbs(rawList, brandName) {
  const list = (rawList || []).map((x) => String(x || '').trim()).filter(Boolean);
  if (list[0] && list[0].toLowerCase() === 'home') list.shift();
  if (list.length >= 2) {
    const last = list[list.length - 1];
    const b = String(brandName || '').trim().toLowerCase();
    if (b && last.toLowerCase().startsWith(b + ' ')) {
      list.pop();
    } else if (list.length >= 3 && list[list.length - 1].toLowerCase().includes(list[list.length - 2].toLowerCase())) {
      list.pop();
    }
  }
  return list;
}

/** Parse Flipkart product HTML for vertical, category tree, breadcrumbs, and og:image. */
function parseProductPageMeta(html) {
  if (!html) return {};
  const meta = {};

  const imgMatch = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html);
  if (imgMatch) {
    meta.imageUrl = imgMatch[1].replace('/image/300/300/', '/image/200/200/');
  }

  let brandName = '';
  let ldCat = '';
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1]);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of arr) {
        if (item && item['@type'] === 'Product') {
          if (item.category && typeof item.category === 'string') ldCat = item.category;
          if (item.brand?.name) brandName = item.brand.name;
        }
      }
    } catch {}
  }

  let tr = null;
  let deliveryVertical = '';
  let rawBreadcrumbs = [];

  const at = html.indexOf('window.__INITIAL_STATE__');
  if (at >= 0) {
    const s = html.indexOf('{', at);
    const e = html.indexOf(';</script>', s);
    if (s >= 0 && e > s) {
      try {
        const st = JSON.parse(html.slice(s, e));
        const slots = st?.multiWidgetState?.widgetsData?.slots || [];
        const bslot = slots.find(
          (x) =>
            x?.slotData?.widget?.type === 'ATLAS_BREADCRUMB' ||
            x?.slotData?.widget?.tracking?.widgetType === 'atlas_breadcrumb' ||
            x?.slotData?.widget?.data?.dlsData?.horizontalListData_0
        );
        if (bslot) {
          tr = bslot?.slotData?.widget?.tracking || null;
          const items = bslot?.slotData?.widget?.data?.dlsData?.horizontalListData_0?.value || [];
          rawBreadcrumbs = items.map((x) => x?.value?.label_4?.value?.text).filter(Boolean);
        }
        if (!tr || !deliveryVertical) {
          const walk = (n) => {
            if (Array.isArray(n)) return n.forEach(walk);
            if (!n || typeof n !== 'object') return;
            if (!tr && n.vertical && (n.subCategory || n.superCategory || n.category)) {
              tr = n;
            }
            if (!deliveryVertical && n.widgetType === 'atlas_delivery_v3' && n.vertical) {
              deliveryVertical = n.vertical;
            }
            if (!brandName && n.bd && typeof n.bd === 'string') {
              brandName = n.bd;
            }
            for (const v of Object.values(n)) walk(v);
          };
          walk(st?.multiWidgetState || st);
        }
      } catch {}
    }
  }

  const verticalRaw = tr?.vertical || '';
  const verticalSlug = ldCat || deliveryVertical || '';
  const vertical = humanize(verticalRaw || verticalSlug);
  const superCategory = humanize(tr?.superCategory || '');
  const category = humanize(tr?.category || '');
  const subCategory = humanize(tr?.subCategory || '');
  const breadcrumbs = cleanBreadcrumbs(rawBreadcrumbs, brandName);
  const categoryPath = breadcrumbs.length
    ? breadcrumbs.join(' › ')
    : [superCategory, category, subCategory].filter(Boolean).join(' › ');

  return {
    ...(meta.imageUrl ? { imageUrl: meta.imageUrl } : {}),
    vertical: vertical || undefined,
    verticalRaw: verticalRaw || undefined,
    verticalSlug: verticalSlug || undefined,
    superCategory: superCategory || undefined,
    category: category || undefined,
    subCategory: subCategory || undefined,
    breadcrumbs,
    categoryPath: categoryPath || undefined,
  };
}

async function fetchListingVertical(listing) {
  const url = listing.url || (listing.productId ? `${config.flipkartSiteUrl}/product/p/itme?pid=${encodeURIComponent(listing.productId)}` : '');
  if (!url) return null;
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN' },
    signal: AbortSignal.timeout(25000),
  });
  if (!r.ok) throw new Error(`Flipkart page returned ${r.status}`);
  const html = await r.text();
  return parseProductPageMeta(html);
}

/** Populate missing vertical/category fields (or refresh all if force=true). */
async function fillVerticals({ force = false, onProgress } = {}) {
  const filter = force
    ? {}
    : {
        $or: [
          { verticalFetchedAt: { $exists: false } },
          { verticalFetchedAt: null },
          { vertical: { $exists: false } },
          { vertical: null },
          { vertical: '' },
        ],
      };
  const todo = await Listing.find(filter).select('sku productId title url imageUrl').lean();
  let updated = 0;
  const errors = [];
  if (onProgress) onProgress({ total: todo.length, done: 0, updated: 0, current: '' });

  for (let i = 0; i < todo.length; i++) {
    const l = todo[i];
    if (onProgress) onProgress({ total: todo.length, done: i, updated, current: l.title || l.sku });
    try {
      const meta = await fetchListingVertical(l);
      const set = { verticalFetchedAt: new Date() };
      if (meta) {
        for (const k of ['vertical', 'verticalRaw', 'verticalSlug', 'superCategory', 'category', 'subCategory', 'categoryPath']) {
          if (meta[k]) set[k] = meta[k];
        }
        if (meta.breadcrumbs?.length) set.breadcrumbs = meta.breadcrumbs;
        if (!l.imageUrl && meta.imageUrl) set.imageUrl = meta.imageUrl;
        if (meta.vertical || meta.categoryPath) updated++;
      }
      await Listing.updateOne({ sku: l.sku }, { $set: set });
    } catch (e) {
      errors.push({ sku: l.sku, message: e.message });
    }
    if (onProgress) onProgress({ total: todo.length, done: i + 1, updated, current: l.title || l.sku });
    if (i < todo.length - 1) await sleep(350);
  }
  return { total: todo.length, updated, errors };
}

const job = { running: false, total: 0, done: 0, updated: 0, current: '', errors: [], finishedAt: null };

function runRefresh({ force = false } = {}) {
  if (job.running) return job;
  Object.assign(job, { running: true, total: 0, done: 0, updated: 0, current: '', errors: [], finishedAt: null });
  (async () => {
    try {
      const res = await fillVerticals({
        force,
        onProgress: (p) => Object.assign(job, p),
      });
      job.errors = res.errors;
    } catch (e) {
      job.errors.push({ sku: '', message: e.message });
    } finally {
      job.running = false;
      job.current = '';
      job.finishedAt = new Date();
    }
  })();
  return job;
}

function parseDays(daysParam) {
  if (daysParam === 'all') return { days: 'all', since: null };
  const n = Math.min(Math.max(Number(daysParam) || 30, 1), 3650);
  return { days: n, since: new Date(Date.now() - n * 864e5) };
}

/**
 * Aggregate orders, units, revenue, cancellations, returns, and traffic per Flipkart vertical and category path.
 */
async function buildVerticalAnalytics({ days: daysParam = 30, sort = 'orders' } = {}) {
  const { days, since } = parseDays(daysParam);
  const shipQuery = since ? { orderDate: { $gte: since } } : {};
  const retQuery = since ? { createdAt_f: { $gte: since } } : {};

  const [listings, shipments, returns, tr] = await Promise.all([
    Listing.find().select('sku productId listingId title url imageUrl sellingPrice mrp status stock vertical verticalRaw verticalSlug superCategory category subCategory breadcrumbs categoryPath verticalFetchedAt').lean(),
    Shipment.find(shipQuery).select('shipmentId state orderDate amount quantity items').lean(),
    Return.find(retQuery).select('returnId orderItemId sku quantity').lean(),
    require('../routes/traffic').totals(),
  ]);

  const bySku = new Map();
  const byFsn = new Map();
  for (const l of listings) {
    bySku.set(l.sku, l);
    if (l.productId && !byFsn.has(l.productId)) byFsn.set(l.productId, l);
  }

  const orderItemToSku = new Map();
  for (const s of shipments) {
    for (const it of s.items || []) {
      if (it.orderItemId) orderItemToSku.set(String(it.orderItemId), { sku: it.sku, fsn: it.fsn });
    }
  }

  // Traffic per SKU/FSN/listingId
  const tmap = new Map();
  for (const x of tr.rows || []) {
    for (const k of new Set([x.sku, x.fsn, x.listingId].filter(Boolean))) {
      const t = tmap.get(k) || { impressions: 0, clicks: 0, addToCart: 0, orders: 0 };
      for (const m of Object.keys(t)) t[m] += x[m] || 0;
      tmap.set(k, t);
    }
  }
  const trafficOf = (l) => tmap.get(l.sku) || tmap.get(l.productId) || tmap.get(l.listingId) || null;

  const listingStats = new Map(); // sku -> { orders, units, revenue, cancelledOrders, returns, lastOrder, orderIds: Set }
  const ensureStat = (key, meta = {}) => {
    if (!listingStats.has(key)) {
      listingStats.set(key, {
        sku: key,
        title: meta.title || key,
        productId: meta.fsn || meta.productId || '',
        imageUrl: meta.imageUrl || null,
        status: meta.status || 'UNKNOWN',
        sellingPrice: meta.sellingPrice ?? null,
        stock: meta.stock ?? null,
        orders: 0,
        units: 0,
        revenue: 0,
        cancelledOrders: 0,
        returns: 0,
        lastOrder: null,
        _shipments: new Set(),
        _cancelShipments: new Set(),
      });
    }
    return listingStats.get(key);
  };

  for (const l of listings) ensureStat(l.sku, l);

  const verticalKeyOf = (l) => (l?.vertical || l?.verticalRaw || l?.verticalSlug ? humanize(l.vertical || l.verticalRaw || l.verticalSlug) : 'Not fetched yet');
  const categoryKeyOf = (l) => l?.categoryPath || [l?.superCategory, l?.category, l?.subCategory].filter(Boolean).join(' › ') || 'Not fetched yet';

  const makeBucket = (key, extra = {}) => ({
    key,
    name: key,
    verticalRaw: extra.verticalRaw || '',
    verticalSlug: extra.verticalSlug || '',
    categoryPaths: new Set(),
    subCategories: new Set(),
    superCategories: new Set(),
    listingsCount: 0,
    activeListingsCount: 0,
    totalStock: 0,
    orders: 0,
    units: 0,
    revenue: 0,
    cancelledOrders: 0,
    cancelledUnits: 0,
    returns: 0,
    impressions: 0,
    clicks: 0,
    addToCart: 0,
    lastOrder: null,
    _shipments: new Set(),
    _cancelShipments: new Set(),
    _skus: new Set(),
  });

  const vMap = new Map();
  const cMap = new Map();

  const touchBucket = (map, key, l, extra) => {
    if (!map.has(key)) map.set(key, makeBucket(key, extra));
    const b = map.get(key);
    if (l) {
      if (l.categoryPath) b.categoryPaths.add(l.categoryPath);
      if (l.subCategory) b.subCategories.add(l.subCategory);
      if (l.superCategory) b.superCategories.add(l.superCategory);
      if (l.verticalRaw && !b.verticalRaw) b.verticalRaw = l.verticalRaw;
      if (l.verticalSlug && !b.verticalSlug) b.verticalSlug = l.verticalSlug;
    }
    return b;
  };

  for (const l of listings) {
    const vKey = verticalKeyOf(l);
    const cKey = categoryKeyOf(l);
    const trf = trafficOf(l);
    for (const [map, key] of [
      [vMap, vKey],
      [cMap, cKey],
    ]) {
      const b = touchBucket(map, key, l);
      b._skus.add(l.sku);
      b.listingsCount += 1;
      if (l.status === 'ACTIVE') b.activeListingsCount += 1;
      b.totalStock += Number(l.stock) || 0;
      if (trf) {
        b.impressions += trf.impressions || 0;
        b.clicks += trf.clicks || 0;
        b.addToCart += trf.addToCart || 0;
      }
    }
  }

  let totalRevenue = 0;
  let totalUnits = 0;
  const totalOrderIds = new Set();

  for (const s of shipments) {
    const isCancelled = s.state === 'CANCELLED';
    if (!isCancelled) totalOrderIds.add(s.shipmentId);
    for (const it of s.items || []) {
      const l = (it.sku && bySku.get(it.sku)) || (it.fsn && byFsn.get(it.fsn)) || null;
      const skuKey = l?.sku || it.sku || it.fsn || 'UNKNOWN';
      const st = ensureStat(skuKey, {
        title: l?.title || it.title,
        fsn: l?.productId || it.fsn,
        imageUrl: l?.imageUrl,
        status: l?.status || 'UNLISTED',
        sellingPrice: l?.sellingPrice,
        stock: l?.stock,
      });

      const qty = Number(it.quantity) || 1;
      const price = Number(it.price) || 0;

      if (isCancelled) {
        if (!st._cancelShipments.has(s.shipmentId)) {
          st._cancelShipments.add(s.shipmentId);
          st.cancelledOrders += 1;
        }
      } else {
        totalUnits += qty;
        totalRevenue += price;
        if (!st._shipments.has(s.shipmentId)) {
          st._shipments.add(s.shipmentId);
          st.orders += 1;
        }
        st.units += qty;
        st.revenue += price;
        if (s.orderDate && (!st.lastOrder || new Date(s.orderDate) > new Date(st.lastOrder))) {
          st.lastOrder = s.orderDate;
        }
      }

      const vKey = verticalKeyOf(l);
      const cKey = categoryKeyOf(l);
      for (const [map, key] of [
        [vMap, vKey],
        [cMap, cKey],
      ]) {
        const b = touchBucket(map, key, l);
        b._skus.add(skuKey);
        if (isCancelled) {
          if (!b._cancelShipments.has(s.shipmentId)) {
            b._cancelShipments.add(s.shipmentId);
            b.cancelledOrders += 1;
          }
          b.cancelledUnits += qty;
        } else {
          if (!b._shipments.has(s.shipmentId)) {
            b._shipments.add(s.shipmentId);
            b.orders += 1;
          }
          b.units += qty;
          b.revenue += price;
          if (s.orderDate && (!b.lastOrder || new Date(s.orderDate) > new Date(b.lastOrder))) {
            b.lastOrder = s.orderDate;
          }
        }
      }
    }
  }

  for (const r of returns) {
    const ref = (r.orderItemId && orderItemToSku.get(String(r.orderItemId))) || {};
    const l = (r.sku && bySku.get(r.sku)) || (ref.sku && bySku.get(ref.sku)) || (ref.fsn && byFsn.get(ref.fsn)) || null;
    const skuKey = l?.sku || r.sku || ref.sku || ref.fsn;
    if (skuKey && listingStats.has(skuKey)) {
      listingStats.get(skuKey).returns += Number(r.quantity) || 1;
    }
    const vKey = verticalKeyOf(l);
    const cKey = categoryKeyOf(l);
    const qty = Number(r.quantity) || 1;
    if (vMap.has(vKey)) vMap.get(vKey).returns += qty;
    if (cMap.has(cKey)) cMap.get(cKey).returns += qty;
  }

  const totalOrders = totalOrderIds.size;

  const finalize = (map) => {
    const out = [];
    for (const b of map.values()) {
      const denom = b.activeListingsCount || b.listingsCount || 0;
      const placed = b.orders + b.cancelledOrders;
      const items = [...b._skus]
        .map((sku) => {
          const st = listingStats.get(sku);
          if (!st) return null;
          const { _shipments, _cancelShipments, ...rest } = st;
          return rest;
        })
        .filter(Boolean)
        .sort((a, b2) => b2.orders - a.orders || b2.revenue - a.revenue || a.title.localeCompare(b2.title));

      out.push({
        key: b.key,
        name: b.name,
        verticalRaw: b.verticalRaw || undefined,
        verticalSlug: b.verticalSlug || undefined,
        categoryPaths: [...b.categoryPaths],
        primaryCategoryPath: [...b.categoryPaths][0] || '',
        subCategories: [...b.subCategories],
        superCategories: [...b.superCategories],
        listingsCount: b.listingsCount,
        activeListingsCount: b.activeListingsCount,
        totalStock: b.totalStock,
        orders: b.orders,
        units: b.units,
        revenue: b.revenue,
        cancelledOrders: b.cancelledOrders,
        cancelledUnits: b.cancelledUnits,
        returns: b.returns,
        ordersPerListing: denom ? Number((b.orders / denom).toFixed(2)) : 0,
        unitsPerListing: denom ? Number((b.units / denom).toFixed(2)) : 0,
        revenuePerListing: denom ? Math.round(b.revenue / denom) : 0,
        avgSellingPrice: b.units ? Math.round(b.revenue / b.units) : 0,
        orderShare: totalOrders ? b.orders / totalOrders : 0,
        revenueShare: totalRevenue ? b.revenue / totalRevenue : 0,
        cancelRate: placed ? b.cancelledOrders / placed : 0,
        returnRate: b.units ? b.returns / b.units : 0,
        impressions: b.impressions,
        clicks: b.clicks,
        addToCart: b.addToCart,
        ctr: b.impressions ? b.clicks / b.impressions : null,
        lastOrder: b.lastOrder,
        listings: items,
      });
    }
    const sorters = {
      orders: (a, b) => b.orders - a.orders || b.revenue - a.revenue,
      ordersPerListing: (a, b) => b.ordersPerListing - a.ordersPerListing || b.orders - a.orders,
      revenue: (a, b) => b.revenue - a.revenue || b.orders - a.orders,
      units: (a, b) => b.units - a.units || b.orders - a.orders,
      listings: (a, b) => b.listingsCount - a.listingsCount || b.orders - a.orders,
    };
    out.sort(sorters[sort] || sorters.orders);
    return out;
  };

  const verticals = finalize(vMap);
  const categories = finalize(cMap);

  const realVerticals = verticals.filter((v) => v.name !== 'Not fetched yet');
  const pickBest = (fn) => [...realVerticals].filter((v) => v.orders > 0).sort(fn)[0] || null;
  const bestByOrders = pickBest((a, b) => b.orders - a.orders || b.revenue - a.revenue);
  const bestByOrdersPerListing = pickBest((a, b) => b.ordersPerListing - a.ordersPerListing || b.orders - a.orders);
  const bestByRevenue = pickBest((a, b) => b.revenue - a.revenue || b.orders - a.orders);

  const fetchedListings = listings.filter((l) => l.vertical || l.categoryPath).length;
  const pendingListings = listings.filter((l) => !l.verticalFetchedAt || (!l.vertical && !l.categoryPath)).length;

  return {
    days,
    hasTraffic: !!tr.has,
    summary: {
      totalVerticals: realVerticals.length,
      totalCategories: categories.filter((c) => c.name !== 'Not fetched yet').length,
      totalListings: listings.length,
      activeListings: listings.filter((l) => l.status === 'ACTIVE').length,
      fetchedListings,
      pendingListings,
      totalOrders,
      totalUnits,
      totalRevenue,
      bestByOrders: bestByOrders ? { name: bestByOrders.name, primaryCategoryPath: bestByOrders.primaryCategoryPath, orders: bestByOrders.orders, units: bestByOrders.units, revenue: bestByOrders.revenue, listingsCount: bestByOrders.listingsCount } : null,
      bestByOrdersPerListing: bestByOrdersPerListing ? { name: bestByOrdersPerListing.name, primaryCategoryPath: bestByOrdersPerListing.primaryCategoryPath, ordersPerListing: bestByOrdersPerListing.ordersPerListing, orders: bestByOrdersPerListing.orders, activeListingsCount: bestByOrdersPerListing.activeListingsCount } : null,
      bestByRevenue: bestByRevenue ? { name: bestByRevenue.name, primaryCategoryPath: bestByRevenue.primaryCategoryPath, revenue: bestByRevenue.revenue, revenueShare: bestByRevenue.revenueShare, orders: bestByRevenue.orders } : null,
    },
    verticals,
    categories,
    job: { ...job },
  };
}

module.exports = {
  humanize,
  parseProductPageMeta,
  fetchListingVertical,
  fillVerticals,
  runRefresh,
  buildVerticalAnalytics,
  job,
};
