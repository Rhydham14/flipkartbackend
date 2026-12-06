// Automated sync from Flipkart Shipments (DELIVERED) & Returns (COMPLETED / DELIVERED) into Accounts.
// Uses ProductSkuMap to connect Flipkart listing SKUs to one or more OG SKUs (combos / multipacks) in InventoryItem.
const { Shipment, Return, ChangeLog } = require('../models');
const A = require('../models/accounts');
const acc = require('./accounts');

const { round } = acc;
const dup = (e) => e && e.code === 11000;

const RETURN_DONE_RE = /^(COMPLETED|DELIVERED|RETURN_COMPLETED|RETURN_DELIVERED)$/i;

function toDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function getExplicitDeliveredDate(sh) {
  const firstRaw = sh.raw?.orderItems?.[0] || {};
  return (
    toDate(firstRaw.deliveryDate || firstRaw.deliveredDate || firstRaw.deliveredAt) ||
    toDate(sh.raw?.deliveryDate || sh.raw?.deliveredDate || sh.raw?.deliveredAt)
  );
}

function getDeliveredDate(sh, deliveredLogMap) {
  return (
    getExplicitDeliveredDate(sh) ||
    toDate(deliveredLogMap?.get(sh.shipmentId)) ||
    toDate(sh.deliveredAt) ||
    toDate(sh.updatedAt) ||
    toDate(sh.syncedAt) ||
    toDate(sh.orderDate) ||
    new Date()
  );
}

async function loadDeliveredLogMap(shipments) {
  const ids = shipments.map((s) => s.shipmentId).filter(Boolean);
  const map = new Map();
  if (!ids.length) return map;
  const logs = await ChangeLog.find({ kind: 'order', ref: { $in: ids }, to: 'DELIVERED' })
    .sort({ at: 1 })
    .select('ref at')
    .lean();
  for (const l of logs) if (!map.has(l.ref)) map.set(l.ref, l.at);
  return map;
}

function getReturnDate(ret) {
  return (
    toDate(ret.raw?.completedDate || ret.raw?.deliveredDate || ret.raw?.returnCompletedDate || ret.raw?.updatedAt) ||
    toDate(ret.createdAt_f) ||
    new Date()
  );
}

function startCutoff(settings) {
  const d = new Date(settings.startedAt);
  d.setHours(0, 0, 0, 0);
  return d;
}

function normalizeMapItems(m) {
  const raw = Array.isArray(m.items) && m.items.length
    ? m.items
    : m.ogSku
      ? [{ ogSku: m.ogSku, qty: 1 }]
      : [];
  const merged = new Map();
  for (const row of raw) {
    const ogSku = String(row.ogSku || '').trim();
    const qty = Math.max(1, Math.trunc(Number(row.qty) || 1));
    if (!ogSku) continue;
    merged.set(ogSku, (merged.get(ogSku) || 0) + qty);
  }
  return [...merged.entries()].map(([ogSku, qty]) => ({ ogSku, qty }));
}

async function loadMappingContext() {
  const [items, maps] = await Promise.all([
    A.InventoryItem.find().lean(),
    A.ProductSkuMap.find().lean(),
  ]);
  const invBySku = new Map(items.map((i) => [String(i.sku).trim(), i]));
  const mapByFk = new Map();
  const mapMetaByFk = new Map();
  for (const m of maps) {
    const fk = String(m.flipkartSku || '').trim();
    const norm = normalizeMapItems(m);
    if (fk && norm.length) {
      mapByFk.set(fk, norm);
      mapMetaByFk.set(fk, m);
    }
  }
  return { invBySku, mapByFk, mapMetaByFk };
}

// Resolve a Flipkart SKU into [{ ogSku, qty }] where every ogSku exists in InventoryItem. Returns null if unmapped or invalid.
function resolveOgItems(fkSku, mapByFk, invBySku) {
  const clean = String(fkSku || '').trim();
  if (!clean) return null;
  const mapped = mapByFk.get(clean);
  if (mapped && mapped.length) {
    if (mapped.every((x) => invBySku.has(x.ogSku))) return mapped;
    return null;
  }
  if (invBySku.has(clean)) return [{ ogSku: clean, qty: 1 }];
  return null;
}

function collectOrderItemIds(sh) {
  const ids = new Set();
  for (const it of sh.items || []) if (it.orderItemId) ids.add(String(it.orderItemId));
  for (const it of sh.raw?.orderItems || []) if (it.orderItemId) ids.add(String(it.orderItemId));
  return [...ids];
}

// Split a total rupee amount across lines proportionally by weight, keeping exact sum after rounding.
function allocateAmount(total, weights) {
  const cleanTotal = round(total);
  if (!weights.length) return [];
  const weightSum = weights.reduce((a, w) => a + Math.max(0, w), 0);
  const out = [];
  let assigned = 0;
  for (let i = 0; i < weights.length; i++) {
    if (i === weights.length - 1) {
      out.push(round(cleanTotal - assigned));
    } else {
      const share = weightSum > 0 ? Math.max(0, weights[i]) / weightSum : 1 / weights.length;
      const val = round(cleanTotal * share);
      out.push(val);
      assigned = round(assigned + val);
    }
  }
  return out;
}

// Record a single delivered shipment if all of its SKUs resolve to OG SKUs (including multi-SKU combos).
async function recordDeliveredShipment(sh, { invBySku, mapByFk, mapMetaByFk, deliveredLogMap }) {
  const rawItems = sh.items || [];
  if (!rawItems.length) return { status: 'empty' };

  const expanded = [];
  for (const it of rawItems) {
    const fkSku = String(it.sku || '').trim();
    const targets = resolveOgItems(fkSku, mapByFk, invBySku);
    if (!targets) return { status: 'unmapped', missingSku: fkSku };
    const orderQty = Math.max(1, Math.trunc(Number(it.quantity) || 1));
    const mapMeta = mapMetaByFk?.get(fkSku);

    const lineUnits = targets.map((t) => orderQty * Math.max(1, Math.trunc(Number(t.qty) || 1)));
    const invLineSettlements = targets.map((t, idx) => round((invBySku.get(t.ogSku)?.bankSettlement || 0) * lineUnits[idx]));
    const invSettlementSum = round(invLineSettlements.reduce((a, v) => a + v, 0));
    const costWeights = targets.map((t, idx) => round((invBySku.get(t.ogSku)?.costPrice || 0) * lineUnits[idx]) || lineUnits[idx]);

    let lineSettlements;
    if (mapMeta && typeof mapMeta.bankSettlement === 'number' && mapMeta.bankSettlement > 0) {
      lineSettlements = allocateAmount(mapMeta.bankSettlement * orderQty, costWeights);
    } else if (invSettlementSum > 0) {
      lineSettlements = invLineSettlements;
    } else {
      lineSettlements = allocateAmount(Number(it.price) || 0, costWeights);
    }

    for (let idx = 0; idx < targets.length; idx++) {
      const t = targets[idx];
      const inv = invBySku.get(t.ogSku);
      const comboQty = Math.max(1, Math.trunc(Number(t.qty) || 1));
      const totalUnits = lineUnits[idx];
      const unitCost = round(inv.costPrice || 0);
      expanded.push({
        sku: t.ogSku,
        flipkartSku: fkSku,
        orderQty,
        comboQty,
        title: inv.title || it.title || t.ogSku,
        quantity: totalUnits,
        price: round(lineSettlements[idx] || 0),
        cost: unitCost,
      });
    }
  }

  // Merge resolved lines by OG SKU so each Sale has 1 clean row per OG product
  // (prevents duplicate StockMove / manual ReturnDialog key collisions and keeps unit counts exact).
  const byOgSku = new Map();
  for (const line of expanded) {
    const cur = byOgSku.get(line.sku);
    if (!cur) {
      byOgSku.set(line.sku, {
        ...line,
        fkParts: [`${line.flipkartSku} (${line.orderQty}×${line.comboQty})`],
        fkSkus: new Set([line.flipkartSku]),
      });
    } else {
      cur.quantity += line.quantity;
      cur.orderQty += line.orderQty;
      cur.price = round(cur.price + line.price);
      cur.fkSkus.add(line.flipkartSku);
      cur.fkParts.push(`${line.flipkartSku} (${line.orderQty}×${line.comboQty})`);
    }
  }

  const saleItems = [...byOgSku.values()].map(({ fkParts, fkSkus, ...rest }) => ({
    ...rest,
    flipkartSku: [...fkSkus].join(', '),
    comboQty: rest.orderQty > 0 && rest.quantity % rest.orderQty === 0 ? rest.quantity / rest.orderQty : rest.comboQty,
  }));

  const deliveredAt = getDeliveredDate(sh, deliveredLogMap);
  const amount = round(saleItems.reduce((a, i) => a + i.price, 0));
  const orderId = (sh.orderIds || []).filter(Boolean).join(', ') || sh.shipmentId;
  const orderItemIds = collectOrderItemIds(sh);

  let sale;
  try {
    sale = await A.Sale.create({
      shipmentId: sh.shipmentId,
      orderId,
      orderItemIds,
      shippedAt: deliveredAt,
      amount,
      expectedAmount: amount,
      settlementConfirmed: false,
      settlementAdjusted: false,
      fee: 0,
      paidToBank: true,
      source: 'auto_flipkart',
      note: 'Flipkart delivered order',
      items: saleItems,
    });
  } catch (e) {
    if (dup(e)) return { status: 'exists' };
    throw e;
  }

  for (const [ogSku, info] of byOgSku.entries()) {
    const moveNote = info.comboQty > 1 || info.fkSkus.size > 1 || !info.fkSkus.has(ogSku)
      ? `Flipkart sale ${orderId} [${info.fkParts.join(' + ')} → ${info.quantity} units]`
      : `Flipkart sale ${orderId}`;
    await acc.moveStock({
      sku: ogSku,
      qty: -info.quantity,
      type: 'sale',
      ref: sh.shipmentId,
      note: moveNote,
      title: info.title,
      at: deliveredAt,
      unitCost: info.cost,
      createIfMissing: false,
    });
  }

  if (amount > 0) {
    const existingTxn = await A.BankTxn.findOne({ ref: sh.shipmentId, category: 'sale', auto: true }).select('_id').lean();
    if (!existingTxn) {
      const txn = await A.BankTxn.create({
        date: deliveredAt,
        type: 'credit',
        amount,
        category: 'sale',
        ref: sh.shipmentId,
        note: `Flipkart sale ${orderId}`,
        auto: true,
      });
      sale.txnId = String(txn._id);
      await sale.save();
    }
  }

  return { status: 'created', sale };
}

async function processCompletedReturns(cutoff, { invBySku, mapByFk }) {
  const returns = await Return.find({ status: RETURN_DONE_RE }).lean();
  if (!returns.length) return 0;

  let processed = 0;
  for (const ret of returns) {
    const retDate = getReturnDate(ret);
    if (retDate < cutoff) continue;
    if (!ret.returnId) continue;

    if (await A.Sale.exists({ returnId: ret.returnId })) continue;

    let sale = null;
    if (ret.orderItemId) {
      sale = await A.Sale.findOne({ orderItemIds: String(ret.orderItemId), voided: false });
      if (!sale) {
        const sh = await Shipment.findOne({ 'raw.orderItems.orderItemId': String(ret.orderItemId) }).select('shipmentId').lean();
        if (sh) sale = await A.Sale.findOne({ shipmentId: sh.shipmentId, voided: false });
      }
    }
    if (!sale && ret.raw?.orderId) {
      sale = await A.Sale.findOne({ orderId: String(ret.raw.orderId), voided: false });
    }
    if (!sale) continue;

    const retFkSku = String(ret.sku || '').trim();
    const retOrderUnits = Math.max(1, Math.trunc(Number(ret.quantity) || 1));
    const resolvedTargets = resolveOgItems(retFkSku, mapByFk, invBySku);

    // Build expected restock units per OG SKU: if ret.sku resolves to a combo (e.g. 2x A + 1x B), multiply by retOrderUnits.
    const desiredBySku = new Map();
    if (resolvedTargets && resolvedTargets.length) {
      for (const t of resolvedTargets) {
        desiredBySku.set(t.ogSku, (desiredBySku.get(t.ogSku) || 0) + retOrderUnits * t.qty);
      }
    }

    // Aggregate sale items by OG SKU so StockMove (type+ref+sku) stays unique and restock never exceeds sold units.
    const saleBySku = new Map();
    for (const it of sale.items || []) {
      if (!it.sku) continue;
      const cur = saleBySku.get(it.sku) || { qty: 0, price: 0, title: it.title };
      cur.qty += Math.max(1, Math.trunc(Number(it.quantity) || 1));
      cur.price = round(cur.price + (it.price || 0));
      saleBySku.set(it.sku, cur);
    }

    let returnAmount = 0;
    for (const [ogSku, info] of saleBySku.entries()) {
      let restockQty = 0;
      if (desiredBySku.size > 0) {
        if (!desiredBySku.has(ogSku)) continue;
        restockQty = Math.min(info.qty, desiredBySku.get(ogSku));
      } else {
        restockQty = info.qty;
      }
      if (restockQty <= 0) continue;

      await acc.moveStock({
        sku: ogSku,
        qty: restockQty,
        type: 'return',
        ref: 'return:' + sale._id,
        note: `Flipkart return ${sale.orderId || ret.returnId}`,
        title: info.title,
        at: retDate,
        createIfMissing: false,
      });

      const unitPrice = info.qty > 0 ? round(info.price / info.qty) : 0;
      returnAmount = round(returnAmount + unitPrice * restockQty);
    }

    if (returnAmount <= 0 && sale.paidToBank !== false) {
      returnAmount = round(Math.max(0, (sale.amount || 0) - (sale.fee || 0)));
    }

    sale.voided = true;
    sale.returnedAt = retDate;
    sale.returnAmount = returnAmount;
    sale.returnId = ret.returnId;

    if (returnAmount > 0 && sale.paidToBank !== false) {
      const existingRetTxn = await A.BankTxn.findOne({ ref: 'return:' + sale._id, category: 'return_debit', auto: true }).select('_id').lean();
      if (!existingRetTxn) {
        const t = await A.BankTxn.create({
          date: retDate,
          type: 'debit',
          amount: returnAmount,
          category: 'return_debit',
          ref: 'return:' + sale._id,
          note: `Flipkart return ${sale.orderId || ret.returnId}`,
          auto: true,
        });
        sale.returnTxnId = String(t._id);
      }
    }

    await A.Settlement.updateOne({ shipmentId: sale.shipmentId, status: 'pending' }, { status: 'voided' });
    await sale.save();
    processed++;
  }
  return processed;
}

async function getUnmappedDelivered() {
  const settings = await acc.getSettings();
  if (!acc.isStarted(settings)) return { orders: [], unmappedSkus: [], started: false };

  const cutoff = startCutoff(settings);
  const ctx = await loadMappingContext();
  const [shipments, existingSales] = await Promise.all([
    Shipment.find({ state: 'DELIVERED' }).sort({ deliveredAt: -1, orderDate: -1 }).lean(),
    A.Sale.find().select('shipmentId').lean(),
  ]);
  const deliveredLogMap = await loadDeliveredLogMap(shipments);
  const recorded = new Set(existingSales.map((s) => s.shipmentId));

  const orders = [];
  const skuAgg = new Map();

  for (const sh of shipments) {
    if (recorded.has(sh.shipmentId)) continue;
    const deliveredAt = getDeliveredDate(sh, deliveredLogMap);
    if (deliveredAt < cutoff) continue;

    const orderId = (sh.orderIds || []).filter(Boolean).join(', ') || sh.shipmentId;
    const items = (sh.items || []).map((it) => {
      const fkSku = String(it.sku || '').trim();
      const targets = resolveOgItems(fkSku, ctx.mapByFk, ctx.invBySku);
      return {
        flipkartSku: fkSku,
        title: it.title || fkSku,
        quantity: Math.max(1, Math.trunc(Number(it.quantity) || 1)),
        price: it.price || 0,
        mappedItems: targets,
      };
    });

    const missing = items.filter((i) => !i.mappedItems && i.flipkartSku);
    if (!missing.length) continue;

    orders.push({
      shipmentId: sh.shipmentId,
      orderId,
      deliveredAt,
      amount: sh.amount || 0,
      items,
      missingSkus: [...new Set(missing.map((m) => m.flipkartSku))],
    });

    for (const m of missing) {
      const cur = skuAgg.get(m.flipkartSku) || {
        flipkartSku: m.flipkartSku,
        title: m.title,
        orderCount: 0,
        units: 0,
        sampleOrderIds: [],
        lastDeliveredAt: deliveredAt,
      };
      cur.orderCount += 1;
      cur.units += m.quantity;
      if (orderId && !cur.sampleOrderIds.includes(orderId) && cur.sampleOrderIds.length < 3) {
        cur.sampleOrderIds.push(orderId);
      }
      if (deliveredAt > cur.lastDeliveredAt) cur.lastDeliveredAt = deliveredAt;
      skuAgg.set(m.flipkartSku, cur);
    }
  }

  return {
    started: true,
    orders,
    unmappedSkus: [...skuAgg.values()].sort((a, b) => b.orderCount - a.orderCount),
  };
}

async function syncFlipkartToAccounts() {
  const settings = await acc.getSettings();
  if (!acc.isStarted(settings)) {
    return { skipped: true, salesCreated: 0, returnsProcessed: 0, unmappedCount: 0 };
  }

  const cutoff = startCutoff(settings);
  const ctx = await loadMappingContext();

  const [shipments, existingSales] = await Promise.all([
    Shipment.find({ state: 'DELIVERED' }).sort({ deliveredAt: 1, orderDate: 1 }).lean(),
    A.Sale.find({ source: 'auto_flipkart' }).select('_id shipmentId shippedAt').lean(),
  ]);
  const allRecordedIds = new Set((await A.Sale.find().select('shipmentId').lean()).map((s) => s.shipmentId));
  const autoSaleByShipment = new Map(existingSales.map((s) => [s.shipmentId, s]));
  const deliveredLogMap = await loadDeliveredLogMap(shipments);
  ctx.deliveredLogMap = deliveredLogMap;

  // Backfill deliveredAt / sale date whenever an accurate ChangeLog or explicit Flipkart delivery date exists.
  for (const sh of shipments) {
    const accurateDate = getExplicitDeliveredDate(sh) || toDate(deliveredLogMap.get(sh.shipmentId));
    if (!accurateDate) continue;
    if (!sh.deliveredAt || Math.abs(new Date(sh.deliveredAt).getTime() - accurateDate.getTime()) > 60000) {
      await Shipment.updateOne({ shipmentId: sh.shipmentId }, { $set: { deliveredAt: accurateDate } });
      sh.deliveredAt = accurateDate;
    }
    const existingAuto = autoSaleByShipment.get(sh.shipmentId);
    if (existingAuto && Math.abs(new Date(existingAuto.shippedAt).getTime() - accurateDate.getTime()) > 60000) {
      await A.Sale.updateOne({ _id: existingAuto._id }, { $set: { shippedAt: accurateDate } });
      await A.StockMove.updateMany({ ref: sh.shipmentId, type: 'sale' }, { $set: { at: accurateDate } });
      await A.BankTxn.updateMany({ ref: sh.shipmentId, category: 'sale', auto: true }, { $set: { date: accurateDate } });
    }
  }

  let salesCreated = 0;
  for (const sh of shipments) {
    if (allRecordedIds.has(sh.shipmentId)) continue;
    const deliveredAt = getDeliveredDate(sh, deliveredLogMap);
    if (deliveredAt < cutoff) continue;
    const r = await recordDeliveredShipment(sh, ctx);
    if (r.status === 'created') {
      salesCreated++;
      allRecordedIds.add(sh.shipmentId);
    }
  }

  const returnsProcessed = await processCompletedReturns(cutoff, ctx);
  const unmapped = await getUnmappedDelivered();

  return {
    skipped: false,
    salesCreated,
    returnsProcessed,
    unmappedCount: unmapped.orders.length,
    unmappedSkusCount: unmapped.unmappedSkus.length,
  };
}

module.exports = {
  syncFlipkartToAccounts,
  getUnmappedDelivered,
  normalizeMapItems,
  resolveOgItems,
  getDeliveredDate,
  allocateAmount,
};
