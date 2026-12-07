// Next Order Prediction engine combining Hub (Shipments, Returns, Listings, Traffic, Advice)
// and Accounts (InventoryItem, ProductSkuMap, Sale, BankTxn, Expense).
const { Shipment, Return, Listing, TrafficRow, Advice } = require('../models');
const A = require('../models/accounts');
const acc = require('./accounts');
const autoSales = require('./autoSales');
const gemini = require('./gemini');

const DAY = 864e5;
const IST_OFFSET = 5.5 * 3600e3;
const { round } = acc;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function istDayStr(ms) {
  return new Date(ms + IST_OFFSET).toISOString().slice(0, 10);
}

function dayShortLabel(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${d} ${MONTH_NAMES[dt.getUTCMonth()]}`;
}

function weekdayOfYmd(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function parseHorizon(raw) {
  const n = Number(raw);
  if (n === 14) return 14;
  if (n === 30) return 30;
  return 7;
}

function nextOrderTiming(avgGapDays, daysSinceLast, dailyRate) {
  if (dailyRate <= 0 && avgGapDays === null) {
    return { nextOrderInDays: null, nextOrderLabel: 'No recent orders' };
  }
  const gap = avgGapDays !== null ? avgGapDays : dailyRate > 0 ? 1 / dailyRate : null;
  if (gap === null) return { nextOrderInDays: null, nextOrderLabel: 'Low signal' };
  const remaining = Math.round((gap - (daysSinceLast ?? 0)) * 10) / 10;
  if (remaining <= 0.5) return { nextOrderInDays: 0, nextOrderLabel: remaining < -1 ? 'Due now' : 'Expected today' };
  if (remaining <= 1.5) return { nextOrderInDays: 1, nextOrderLabel: 'Tomorrow' };
  const daysInt = Math.ceil(remaining);
  return { nextOrderInDays: daysInt, nextOrderLabel: `In ~${daysInt}d` };
}

async function buildPredictions({ horizon: rawHorizon = 7 } = {}) {
  const horizon = parseHorizon(rawHorizon);
  const now = Date.now();
  const since90 = new Date(now - 90 * DAY);
  const since60 = new Date(now - 60 * DAY);
  const since30 = new Date(now - 30 * DAY);
  const since14 = new Date(now - 14 * DAY);
  const since7 = new Date(now - 7 * DAY);

  const [
    shipments90,
    returns90,
    listings,
    trafficRows,
    advices,
    accountSettings,
    inventoryItems,
    skuMaps,
    sales60,
    expenses30,
  ] = await Promise.all([
    Shipment.find({ orderDate: { $gte: since90 } })
      .select('shipmentId state orderDate amount quantity items city raw.orderItems.paymentType')
      .sort({ orderDate: 1 })
      .lean(),
    Return.find({ createdAt_f: { $gte: since90 } })
      .select('sku orderItemId quantity status createdAt_f')
      .lean(),
    Listing.find()
      .select('sku listingId productId title imageUrl sellingPrice mrp stock status vertical categoryPath')
      .lean(),
    TrafficRow.find().select('sku fsn listingId date impressions clicks addToCart orders').lean(),
    Advice.find().select('sku stats.competitorMedian stats.competitors').lean(),
    acc.getSettings(),
    A.InventoryItem.find().lean(),
    A.ProductSkuMap.find().lean(),
    A.Sale.find({ shippedAt: { $gte: since60 }, voided: false }).select('amount fee items shippedAt').lean(),
    A.Expense.find({ date: { $gte: since30 } }).select('amount').lean(),
  ]);

  const accountsStarted = acc.isStarted(accountSettings);
  const bankBalance = accountsStarted ? await acc.bankBalance(accountSettings) : 0;

  // Build Accounts lookup maps (OG inventory + Flipkart -> OG combo mappings)
  const invBySku = new Map(inventoryItems.map((i) => [String(i.sku).trim(), i]));
  const mapByFk = new Map();
  const mapMetaByFk = new Map();
  for (const m of skuMaps) {
    const fk = String(m.flipkartSku || '').trim();
    const norm = autoSales.normalizeMapItems(m);
    if (fk && norm.length) {
      mapByFk.set(fk, norm);
      mapMetaByFk.set(fk, m);
    }
  }

  // Realized average settlement per FK SKU from Accounts Sales (60d)
  const realizedByFk = new Map();
  for (const s of sales60) {
    for (const it of s.items || []) {
      const fk = String(it.flipkartSku || it.sku || '').split(',')[0].trim();
      const qty = Math.max(1, Number(it.orderQty) || Number(it.quantity) || 1);
      if (!fk || !(it.price > 0)) continue;
      const cur = realizedByFk.get(fk) || { sum: 0, qty: 0 };
      cur.sum += it.price;
      cur.qty += qty;
      realizedByFk.set(fk, cur);
    }
  }

  // Traffic aggregation per product ID (sku / fsn / listingId)
  const trafficByKey = new Map();
  for (const r of trafficRows) {
    for (const k of new Set([r.sku, r.fsn, r.listingId].filter(Boolean))) {
      const cur = trafficByKey.get(k) || { impressions: 0, clicks: 0, addToCart: 0, orders: 0 };
      cur.impressions += r.impressions || 0;
      cur.clicks += r.clicks || 0;
      cur.addToCart += r.addToCart || 0;
      cur.orders += r.orders || 0;
      trafficByKey.set(k, cur);
    }
  }
  const trafficTotals = trafficRows.reduce(
    (a, r) => {
      a.impressions += r.impressions || 0;
      a.clicks += r.clicks || 0;
      a.addToCart += r.addToCart || 0;
      a.orders += r.orders || 0;
      return a;
    },
    { impressions: 0, clicks: 0, addToCart: 0, orders: 0 }
  );

  // Competitor price map from Advice
  const adviceBySku = new Map();
  for (const ad of advices) {
    const comps = Array.isArray(ad.stats?.competitors) ? ad.stats.competitors : [];
    const med = ad.stats?.competitorMedian ?? null;
    adviceBySku.set(ad.sku, { competitorMedian: med, competitorCount: comps.length });
  }

  // Returns by SKU (90d)
  const returnsBySku = new Map();
  for (const ret of returns90) {
    const sku = String(ret.sku || '').trim();
    if (!sku) continue;
    returnsBySku.set(sku, (returnsBySku.get(sku) || 0) + Math.max(1, Number(ret.quantity) || 1));
  }

  // Process Shipments (90d)
  const liveShipments = shipments90.filter((s) => s.state !== 'CANCELLED');
  const cancelledCount = shipments90.length - liveShipments.length;
  const cancelRate = shipments90.length ? cancelledCount / shipments90.length : 0;

  // Daily actual buckets (last 90d in IST)
  const dayStats = new Map();
  const weekdayTotals = Array.from({ length: 7 }, () => ({ orders: 0, units: 0, days: 0 }));
  const cityCounts = new Map();
  let prepaidOrders = 0;
  let codOrders = 0;

  // Determine observation span (up to 60 days from first order in window)
  const firstOrderMs = liveShipments[0]?.orderDate ? new Date(liveShipments[0].orderDate).getTime() : now;
  const activeSpanDays = clamp(Math.ceil((now - firstOrderMs) / DAY) + 1, 1, 90);

  // Pre-seed last 60 days for weekday denominator accuracy
  const span60 = Math.min(60, activeSpanDays);
  for (let i = span60 - 1; i >= 0; i--) {
    const ymd = istDayStr(now - i * DAY);
    weekdayTotals[weekdayOfYmd(ymd)].days += 1;
  }

  const skuAgg = new Map();
  for (const s of liveShipments) {
    const ms = new Date(s.orderDate).getTime();
    const ymd = istDayStr(ms);
    const cur = dayStats.get(ymd) || { date: ymd, orders: 0, units: 0, revenue: 0 };
    cur.orders += 1;
    cur.units += s.quantity || 1;
    cur.revenue += s.amount || 0;
    dayStats.set(ymd, cur);

    if (ms >= since60.getTime()) {
      const wd = weekdayOfYmd(ymd);
      weekdayTotals[wd].orders += 1;
      weekdayTotals[wd].units += s.quantity || 1;
    }

    if (ms >= since60.getTime() && s.city) {
      const c = String(s.city).trim();
      cityCounts.set(c, (cityCounts.get(c) || 0) + 1);
    }

    const pt = s.raw?.orderItems?.[0]?.paymentType;
    if (pt === 'PREPAID') prepaidOrders++;
    else if (pt === 'COD') codOrders++;

    for (const it of s.items || []) {
      const sku = String(it.sku || '').trim();
      if (!sku) continue;
      const qty = Math.max(1, Number(it.quantity) || 1);
      const rev = Number(it.price) || 0;
      const entry = skuAgg.get(sku) || {
        sku,
        title: it.title || sku,
        orders7: 0,
        orders14: 0,
        orders30: 0,
        orders60: 0,
        orders90: 0,
        units7: 0,
        units14: 0,
        units30: 0,
        units60: 0,
        units90: 0,
        revenue30: 0,
        orderDays: [],
        lastOrderMs: 0,
      };
      entry.orders90 += 1;
      entry.units90 += qty;
      if (ms >= since60.getTime()) {
        entry.orders60 += 1;
        entry.units60 += qty;
      }
      if (ms >= since30.getTime()) {
        entry.orders30 += 1;
        entry.units30 += qty;
        entry.revenue30 += rev;
      }
      if (ms >= since14.getTime()) {
        entry.orders14 += 1;
        entry.units14 += qty;
      }
      if (ms >= since7.getTime()) {
        entry.orders7 += 1;
        entry.units7 += qty;
      }
      entry.orderDays.push(ms);
      if (ms > entry.lastOrderMs) entry.lastOrderMs = ms;
      skuAgg.set(sku, entry);
    }
  }

  // Overall store rates
  const orders7 = liveShipments.filter((s) => new Date(s.orderDate).getTime() >= since7.getTime()).length;
  const orders14 = liveShipments.filter((s) => new Date(s.orderDate).getTime() >= since14.getTime()).length;
  const orders30 = liveShipments.filter((s) => new Date(s.orderDate).getTime() >= since30.getTime()).length;
  const orders60 = liveShipments.filter((s) => new Date(s.orderDate).getTime() >= since60.getTime()).length;
  const units30 = liveShipments.filter((s) => new Date(s.orderDate).getTime() >= since30.getTime()).reduce((a, s) => a + (s.quantity || 1), 0);
  const rev30 = liveShipments.filter((s) => new Date(s.orderDate).getTime() >= since30.getTime()).reduce((a, s) => a + (s.amount || 0), 0);

  const d7 = Math.min(7, activeSpanDays);
  const d14 = Math.min(14, activeSpanDays);
  const d30 = Math.min(30, activeSpanDays);
  const d60 = Math.min(60, activeSpanDays);

  const rate7 = orders7 / d7;
  const rate14 = orders14 / d14;
  const rate30 = orders30 / d30;
  const rate60 = orders60 / d60;

  const baseDailyOrders = round(0.45 * rate7 + 0.30 * rate14 + 0.15 * rate30 + 0.10 * rate60);
  const prior23 = Math.max(1, d30 - d7);
  const priorRate = orders30 > orders7 && d30 > d7 ? (orders30 - orders7) / prior23 : rate30;
  const rawMomentum = priorRate > 0 ? rate7 / priorRate : rate7 > 0 ? 1.15 : 1;
  const momentumFactor = round(clamp(0.6 + 0.4 * rawMomentum, 0.78, 1.32));
  const adjustedDailyOrders = round(baseDailyOrders * momentumFactor);

  // Weekday pattern multipliers (60d)
  const overall60Rate = orders60 / Math.max(1, span60);
  const weekdayPattern = WEEKDAYS.map((name, wd) => {
    const info = weekdayTotals[wd];
    const avgOrders = info.days ? round(info.orders / info.days) : 0;
    const factor = overall60Rate > 0 ? clamp(avgOrders / overall60Rate, 0.65, 1.45) : 1;
    return { weekday: wd, name, avgOrders, totalOrders: info.orders, factor: round(factor) };
  });

  const avgUnitsPerOrder = orders30 > 0 ? units30 / orders30 : liveShipments.length ? liveShipments.reduce((a, s) => a + (s.quantity || 1), 0) / liveShipments.length : 1;
  const avgOrderValue = orders30 > 0 ? rev30 / orders30 : liveShipments.length ? liveShipments.reduce((a, s) => a + (s.amount || 0), 0) / liveShipments.length : 0;

  // Build daily history (last 14 days) + forecast (next `horizon` days)
  const historyDays = [];
  for (let i = 13; i >= 0; i--) {
    const ymd = istDayStr(now - i * DAY);
    const st = dayStats.get(ymd) || { orders: 0, units: 0, revenue: 0 };
    historyDays.push({
      date: ymd,
      label: dayShortLabel(ymd),
      weekday: WEEKDAYS[weekdayOfYmd(ymd)],
      actualOrders: st.orders,
      predictedOrders: null,
      units: st.units,
      revenue: round(st.revenue),
      isForecast: false,
    });
  }

  const forecastDays = [];
  let forecastOrdersSum = 0;
  for (let i = 1; i <= horizon; i++) {
    const ymd = istDayStr(now + i * DAY);
    const wd = weekdayOfYmd(ymd);
    const factor = weekdayPattern[wd]?.factor || 1;
    const predOrders = round(adjustedDailyOrders * factor);
    forecastOrdersSum += predOrders;
    forecastDays.push({
      date: ymd,
      label: dayShortLabel(ymd),
      weekday: WEEKDAYS[wd],
      actualOrders: null,
      predictedOrders: predOrders,
      units: round(predOrders * avgUnitsPerOrder),
      revenue: round(predOrders * avgOrderValue),
      weekdayFactor: factor,
      isForecast: true,
    });
  }

  // SKU-level predictions combining Hub + Accounts
  const listingBySku = new Map(listings.map((l) => [String(l.sku).trim(), l]));
  const allSkus = new Set([...listings.map((l) => String(l.sku).trim()), ...skuAgg.keys()]);
  const ogDemandMap = new Map(); // ogSku -> { ogSku, title, stock, costPrice, reorderLevel, dailyUnits, fkSources: Set }

  const skuPredictions = [];
  for (const sku of allSkus) {
    const l = listingBySku.get(sku);
    const agg = skuAgg.get(sku);
    const isActive = !l || l.status === 'ACTIVE';
    if (!isActive && !(agg?.orders90 > 0)) continue;

    const u7 = agg?.units7 || 0;
    const u14 = agg?.units14 || 0;
    const u30 = agg?.units30 || 0;
    const u60 = agg?.units60 || 0;
    const o30 = agg?.orders30 || 0;
    const o90 = agg?.orders90 || 0;

    // Order gap statistics
    let avgGapDays = null;
    if (agg && agg.orderDays.length >= 2) {
      const sortedMs = [...agg.orderDays].sort((a, b) => a - b);
      const span = Math.max(1, (sortedMs[sortedMs.length - 1] - sortedMs[0]) / DAY);
      avgGapDays = round(span / (sortedMs.length - 1));
    }
    const daysSinceLast = agg?.lastOrderMs ? round((now - agg.lastOrderMs) / DAY) : null;

    // Traffic signal for this SKU
    const tr = trafficByKey.get(sku) || (l?.productId && trafficByKey.get(l.productId)) || (l?.listingId && trafficByKey.get(l.listingId)) || null;
    const ctr = tr && tr.impressions > 0 ? round((tr.clicks / tr.impressions) * 100) : null;
    const convRate = tr && tr.clicks > 0 ? round((tr.orders / tr.clicks) * 100) : null;

    // Weighted daily unit & order velocity
    const unitRate = 0.45 * (u7 / d7) + 0.30 * (u14 / d14) + 0.15 * (u30 / d30) + 0.10 * (u60 / d60);
    const orderRate = 0.45 * ((agg?.orders7 || 0) / d7) + 0.30 * ((agg?.orders14 || 0) / d14) + 0.15 * (o30 / d30) + 0.10 * ((agg?.orders60 || 0) / d60);

    // Small traffic uplift only for active SKUs with strong recent clicks / ATC but low recorded orders
    let trafficBoost = 1;
    if (tr && tr.clicks >= 40 && unitRate === 0 && isActive) {
      trafficBoost = 1; // kept separate as trafficSignal
    } else if (tr && tr.clicks >= 80 && tr.addToCart > 0) {
      trafficBoost = 1.08;
    }

    const skuMom = u30 > u7 && d30 > d7 ? clamp((u7 / d7) / ((u30 - u7) / Math.max(1, d30 - d7)), 0.8, 1.3) : 1;
    const dailyUnits = round(unitRate * (0.7 + 0.3 * skuMom) * trafficBoost);
    const dailyOrders = round(orderRate * (0.7 + 0.3 * skuMom) * trafficBoost);

    // Predicted orders/units for horizon
    const predictedOrders = round(dailyOrders * horizon);
    const predictedUnits = round(dailyUnits * horizon);

    // Trend label
    let trend = 'steady';
    if (o90 === 0 && tr && tr.clicks >= 30) trend = 'traffic_signal';
    else if (o90 === 0) trend = 'quiet';
    else if (u7 / d7 > (u30 / d30) * 1.2 && u7 >= 2) trend = 'rising';
    else if (u30 > 0 && u7 / d7 < (u30 / d30) * 0.65) trend = 'cooling';

    const confidence = o90 >= 10 ? 'high' : o90 >= 3 ? 'medium' : 'low';
    const timing = nextOrderTiming(avgGapDays, daysSinceLast, dailyOrders);

    // Returns
    const retCount = returnsBySku.get(sku) || 0;
    const returnRate = o90 > 0 ? round(retCount / o90) : 0;

    // Accounts resolution: ProductSkuMap -> InventoryItem
    const targets = autoSales.resolveOgItems(sku, mapByFk, invBySku);
    const mapMeta = mapMetaByFk.get(sku);
    let unitCost = 0;
    let unitSettlement = 0;
    let warehouseStock = null;
    const ogItems = [];

    if (targets && targets.length) {
      let maxFulfillable = Infinity;
      let invSettleSum = 0;
      for (const t of targets) {
        const inv = invBySku.get(t.ogSku);
        if (!inv) continue;
        const perUnitCost = inv.costPrice || 0;
        const perUnitSettle = inv.bankSettlement || 0;
        unitCost += perUnitCost * t.qty;
        invSettleSum += perUnitSettle * t.qty;
        const canFulfill = Math.floor(Math.max(0, inv.stock || 0) / t.qty);
        if (canFulfill < maxFulfillable) maxFulfillable = canFulfill;
        ogItems.push({ ogSku: t.ogSku, title: inv.title || t.ogSku, qty: t.qty, stock: inv.stock || 0, costPrice: perUnitCost });

        // Accumulate OG demand across all mapped Flipkart SKUs
        const ogCur = ogDemandMap.get(t.ogSku) || {
          ogSku: t.ogSku,
          title: inv.title || t.ogSku,
          stock: inv.stock || 0,
          costPrice: perUnitCost,
          reorderLevel: inv.reorderLevel || 0,
          dailyUnits: 0,
          fkSkus: new Set(),
        };
        ogCur.dailyUnits += dailyUnits * t.qty;
        ogCur.fkSkus.add(sku);
        ogDemandMap.set(t.ogSku, ogCur);
      }
      warehouseStock = Number.isFinite(maxFulfillable) ? maxFulfillable : 0;
      if (mapMeta && typeof mapMeta.bankSettlement === 'number' && mapMeta.bankSettlement > 0) {
        unitSettlement = mapMeta.bankSettlement;
      } else if (invSettleSum > 0) {
        unitSettlement = invSettleSum;
      }
    }

    const realized = realizedByFk.get(sku);
    if (!unitSettlement && realized && realized.qty > 0) {
      unitSettlement = round(realized.sum / realized.qty);
    }
    const sellingPrice = l?.sellingPrice ?? (o30 > 0 ? round(agg.revenue30 / Math.max(1, u30)) : 0);
    if (!unitSettlement && sellingPrice > 0) {
      // Fallback estimate if no bankSettlement saved yet
      unitSettlement = round(sellingPrice * 0.78);
    }

    unitCost = round(unitCost);
    unitSettlement = round(unitSettlement);
    const unitProfit = round(unitSettlement - unitCost);
    const flipkartStock = l?.stock ?? null;
    const effectiveStock =
      warehouseStock !== null && flipkartStock !== null
        ? Math.min(warehouseStock, flipkartStock)
        : warehouseStock !== null
          ? warehouseStock
          : flipkartStock;

    const daysOfStockLeft =
      effectiveStock !== null && dailyUnits > 0 ? Math.round((effectiveStock / dailyUnits) * 10) / 10 : null;

    let stockoutRisk = 'ok';
    if (dailyUnits > 0 && effectiveStock !== null) {
      if (effectiveStock <= 0 || (daysOfStockLeft !== null && daysOfStockLeft <= 3)) stockoutRisk = 'critical';
      else if (daysOfStockLeft !== null && daysOfStockLeft <= horizon) stockoutRisk = 'warning';
    }

    const targetStock = Math.ceil(dailyUnits * (horizon + 7));
    const recommendedRestockUnits = effectiveStock !== null ? Math.max(0, targetStock - effectiveStock) : 0;
    const predictedRevenue = round(predictedUnits * sellingPrice);
    const predictedSettlement = round(predictedUnits * unitSettlement);
    const predictedProfit = round(predictedUnits * unitProfit);

    const adv = adviceBySku.get(sku);

    if (predictedUnits > 0 || o90 > 0 || (tr && tr.impressions > 0)) {
      skuPredictions.push({
        sku,
        title: l?.title || agg?.title || sku,
        imageUrl: l?.imageUrl || null,
        vertical: l?.vertical || 'Uncategorized',
        status: l?.status || 'UNKNOWN',
        sellingPrice,
        sold7d: u7,
        sold14d: u14,
        sold30d: u30,
        sold60d: u60,
        orders30d: o30,
        orders90d: o90,
        dailyUnits,
        dailyOrders,
        predictedOrders,
        predictedUnits,
        predictedRevenue,
        predictedSettlement,
        predictedProfit,
        avgGapDays,
        daysSinceLast,
        ...timing,
        confidence,
        trend,
        returnRate,
        retCount,
        traffic: tr ? { ...tr, ctr, convRate } : null,
        competitorMedian: adv?.competitorMedian ?? null,
        ogMapped: ogItems.length > 0,
        ogItems,
        flipkartStock,
        warehouseStock,
        effectiveStock,
        daysOfStockLeft,
        stockoutRisk,
        recommendedRestockUnits,
        unitCost,
        unitSettlement,
        unitProfit,
      });
    }
  }

  skuPredictions.sort((a, b) => b.predictedUnits - a.predictedUnits || b.orders90d - a.orders90d || (b.traffic?.clicks || 0) - (a.traffic?.clicks || 0));

  // OG Inventory Restock Alerts (Accounts-level view combining combos!)
  const ogRestockAlerts = [...ogDemandMap.values()]
    .map((x) => {
      const dailyUnits = round(x.dailyUnits);
      const daysLeft = dailyUnits > 0 ? Math.round((Math.max(0, x.stock) / dailyUnits) * 10) / 10 : null;
      const neededForHorizon = Math.ceil(dailyUnits * (horizon + 7));
      const recommendedBuyUnits = Math.max(0, neededForHorizon - Math.max(0, x.stock));
      const estimatedBuyCost = round(recommendedBuyUnits * (x.costPrice || 0));
      let urgency = 'ok';
      if (dailyUnits > 0) {
        if (x.stock <= 0 || (daysLeft !== null && daysLeft <= 3)) urgency = 'critical';
        else if (daysLeft !== null && daysLeft <= horizon) urgency = 'warning';
      }
      return {
        ogSku: x.ogSku,
        title: x.title,
        stock: x.stock,
        costPrice: x.costPrice,
        dailyUnits,
        daysLeft,
        recommendedBuyUnits,
        estimatedBuyCost,
        urgency,
        fkSkus: [...x.fkSkus],
      };
    })
    .filter((x) => x.dailyUnits > 0)
    .sort((a, b) => (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999));

  // Vertical breakdown forecast
  const vertMap = new Map();
  for (const sp of skuPredictions) {
    const v = sp.vertical || 'Uncategorized';
    const cur = vertMap.get(v) || { vertical: v, predictedOrders: 0, predictedUnits: 0, predictedRevenue: 0, predictedProfit: 0, skus: 0 };
    cur.predictedOrders = round(cur.predictedOrders + sp.predictedOrders);
    cur.predictedUnits = round(cur.predictedUnits + sp.predictedUnits);
    cur.predictedRevenue = round(cur.predictedRevenue + sp.predictedRevenue);
    cur.predictedProfit = round(cur.predictedProfit + sp.predictedProfit);
    cur.skus += 1;
    vertMap.set(v, cur);
  }
  const verticalForecast = [...vertMap.values()]
    .filter((v) => v.predictedUnits > 0)
    .sort((a, b) => b.predictedUnits - a.predictedUnits)
    .slice(0, 8);

  // Totals & Accounts Financial Impact
  const expectedOrders = Math.round(forecastOrdersSum * 10) / 10;
  const lowOrders = Math.max(0, Math.floor(expectedOrders - Math.max(1, Math.sqrt(Math.max(1, expectedOrders)) * 1.28)));
  const highOrders = Math.ceil(expectedOrders + Math.max(1, Math.sqrt(Math.max(1, expectedOrders)) * 1.28));
  const tomorrowOrders = forecastDays[0]?.predictedOrders ?? 0;

  const expectedUnits = round(expectedOrders * avgUnitsPerOrder);
  const expectedGrossRevenue = round(expectedOrders * avgOrderValue);
  const skuSettlementSum = round(skuPredictions.reduce((a, s) => a + s.predictedSettlement, 0));
  const skuProfitSum = round(skuPredictions.reduce((a, s) => a + s.predictedProfit, 0));

  const returnRate90 = liveShipments.length
    ? clamp(returns90.length / liveShipments.length, 0, 0.5)
    : 0;
  const expectedReturns = round(expectedOrders * returnRate90);

  const expensesLast30d = round(expenses30.reduce((a, e) => a + (e.amount || 0), 0));
  const proratedExpenses = round((expensesLast30d / 30) * horizon);
  const expectedNetAfterExpenses = round(skuProfitSum - proratedExpenses);
  const totalRestockCost = round(ogRestockAlerts.reduce((a, x) => a + x.estimatedBuyCost, 0));

  const ptTotal = prepaidOrders + codOrders;
  const prepaidShare = ptTotal > 0 ? round((prepaidOrders / ptTotal) * 100) : null;
  const codShare = ptTotal > 0 ? round((codOrders / ptTotal) * 100) : null;

  const topCities = [...cityCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([city, orders]) => ({ city, orders }));

  return {
    horizon,
    generatedAt: new Date(),
    summary: {
      tomorrowOrders,
      expectedOrders,
      lowOrders,
      highOrders,
      expectedUnits,
      expectedGrossRevenue,
      expectedSettlement: skuSettlementSum || round(expectedGrossRevenue * 0.78),
      expectedProductProfit: skuProfitSum,
      proratedExpenses,
      expectedNetAfterExpenses,
      dailyOrderRate: adjustedDailyOrders,
      momentumFactor,
      trend: momentumFactor >= 1.08 ? 'rising' : momentumFactor <= 0.92 ? 'cooling' : 'steady',
      cancelRate: round(cancelRate * 100),
      returnRate: round(returnRate90 * 100),
      expectedReturns,
      prepaidShare,
      codShare,
    },
    accounts: {
      started: accountsStarted,
      bankBalance,
      expensesLast30d,
      totalRestockCost,
      coveredByBank: accountsStarted ? bankBalance >= totalRestockCost : null,
      criticalRestockCount: ogRestockAlerts.filter((x) => x.urgency === 'critical').length,
      warningRestockCount: ogRestockAlerts.filter((x) => x.urgency === 'warning').length,
      unmappedActiveSkus: skuPredictions.filter((s) => !s.ogMapped && s.predictedUnits > 0).length,
    },
    timeline: [...historyDays, ...forecastDays],
    weekdayPattern,
    verticalForecast,
    topCities,
    ogRestockAlerts,
    skuPredictions: skuPredictions.slice(0, 60),
    dataCoverage: {
      shipments90d: shipments90.length,
      returns90d: returns90.length,
      activeListings: listings.filter((l) => l.status === 'ACTIVE').length,
      totalListings: listings.length,
      trafficRows: trafficRows.length,
      trafficImpressions: trafficTotals.impressions,
      trafficClicks: trafficTotals.clicks,
      ogInventoryCount: inventoryItems.length,
      skuMappingsCount: skuMaps.length,
      sales60d: sales60.length,
    },
  };
}

async function generateAiForecast({ horizon = 7 } = {}) {
  const pred = await buildPredictions({ horizon });
  const compact = {
    horizonDays: pred.horizon,
    summary: pred.summary,
    accounts: pred.accounts,
    topWeekdays: [...pred.weekdayPattern].sort((a, b) => b.avgOrders - a.avgOrders).slice(0, 3),
    topVerticals: pred.verticalForecast.slice(0, 5),
    topPredictedSkus: pred.skuPredictions.slice(0, 10).map((s) => ({
      sku: s.sku,
      title: String(s.title || '').slice(0, 45),
      sold30d: s.sold30d,
      predictedUnits: s.predictedUnits,
      nextOrderLabel: s.nextOrderLabel,
      trend: s.trend,
      effectiveStock: s.effectiveStock,
      daysOfStockLeft: s.daysOfStockLeft,
      unitProfit: s.unitProfit,
      trafficClicks: s.traffic?.clicks || 0,
      returnRate: s.returnRate,
    })),
    urgentRestocks: pred.ogRestockAlerts.filter((r) => r.urgency !== 'ok').slice(0, 8),
  };

  const system = `You are a Flipkart seller analytics & inventory advisor.
Given real computed Hub (orders, returns, listings, traffic) and Accounts (OG warehouse stock, restock cost, bank balance, settlement profit, expenses) metrics, return STRICT JSON only with keys:
- "headline": 1 short sentence predicting the next ${pred.horizon} days.
- "summary": 2-3 sentences interpreting demand momentum, profit, and stock readiness.
- "opportunities": array of 2-4 short actionable strings (mentioning real SKUs/verticals/numbers from the payload).
- "risks": array of 2-4 short risk strings (stockouts, returns, unmapped SKUs, or cash coverage).
- "actionPlan": array of 3-5 concrete next steps the seller should do today.
Never invent numbers not present in the payload.`;

  const { text, model } = await gemini.chat({
    system,
    messages: [{ role: 'user', text: JSON.stringify(compact) }],
    json: true,
  });

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const m = /\{[\s\S]*\}/.exec(text);
    parsed = m ? JSON.parse(m[0]) : { headline: text.slice(0, 200), summary: text, opportunities: [], risks: [], actionPlan: [] };
  }

  return {
    model,
    generatedAt: new Date(),
    headline: String(parsed.headline || ''),
    summary: String(parsed.summary || ''),
    opportunities: Array.isArray(parsed.opportunities) ? parsed.opportunities.map(String) : [],
    risks: Array.isArray(parsed.risks) ? parsed.risks.map(String) : [],
    actionPlan: Array.isArray(parsed.actionPlan) ? parsed.actionPlan.map(String) : [],
  };
}

module.exports = { buildPredictions, generateAiForecast };
