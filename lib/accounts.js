// Accounting engine. It reads what the sync already saved (orders, returns, the change log) and keeps stock, sales,
// settlements and the bank ledger in step. Every step is safe to repeat: unique keys stop anything being counted twice.
//   order shipped      -> stock goes down, a sale is recorded, a settlement is expected SETTLEMENT_DAYS later
//   settlement is due  -> money is added to the bank balance
//   return / cancel    -> an action appears in the app asking: restock? how much to deduct from the bank?
// Nothing runs until "Start accounts" is pressed once, so old history is never counted.
const config = require('../config');
const { Shipment, Return, Listing, ChangeLog } = require('../models');
const A = require('../models/accounts');

const DAY = 864e5;
const SHIPPED = ['SHIPPED', 'PICKUP_COMPLETE'];
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fail = (status, message) => Object.assign(new Error(message), { status });
const dup = (e) => e && e.code === 11000;

const getSettings = () => A.AccountSettings.findOne({ key: 'default' }).lean();
const isStarted = (s) => !!(s && s.startedAt);

async function costOf(sku) {
  const i = await A.InventoryItem.findOne({ sku }).select('costPrice').lean();
  return i?.costPrice || 0;
}

// Change stock once. Returns false if this exact move was already made.
async function moveStock({ sku, qty, type, ref, note, title, at }) {
  if (!sku || !qty) return false;
  const unitCost = await costOf(sku);
  try {
    await A.StockMove.create({ sku, qty, type, ref, unitCost, note, at: at || new Date() });
  } catch (e) {
    if (dup(e)) return false;
    throw e;
  }
  await A.InventoryItem.updateOne({ sku }, { $inc: { stock: qty }, $setOnInsert: { title: title || sku } }, { upsert: true });
  return true;
}

const manualRef = () => 'manual:' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);

// ---------- shipped orders ----------
async function recordSale(sh, shippedAt, st) {
  if (await A.Sale.exists({ shipmentId: sh.shipmentId })) return false;
  const orderId = sh.orderIds?.[0] || sh.shipmentId;
  const items = [];
  for (const i of sh.items || []) {
    items.push({ sku: i.sku, title: i.title, quantity: i.quantity || 1, price: i.price || 0, cost: await costOf(i.sku) });
  }
  try {
    await A.Sale.create({ shipmentId: sh.shipmentId, orderId, shippedAt, amount: round(sh.amount), items });
  } catch (e) {
    if (dup(e)) return false;
    throw e;
  }
  for (const i of items) await moveStock({ sku: i.sku, qty: -i.quantity, type: 'sale', ref: sh.shipmentId, note: `Order ${orderId}`, title: i.title, at: shippedAt });

  const gross = round(sh.amount);
  const fee = round((gross * (st.feePercent || 0)) / 100);
  const days = st.settlementDays || config.settlementDays;
  try {
    await A.Settlement.create({ shipmentId: sh.shipmentId, orderId, gross, fee, net: round(gross - fee), shippedAt, expectedAt: new Date(shippedAt.getTime() + days * DAY) });
  } catch (e) {
    if (!dup(e)) throw e;
  }
  return true;
}

async function processShipped(st) {
  const events = await ChangeLog.find({
    kind: 'order',
    at: { $gte: st.startedAt },
    $or: [{ to: { $in: SHIPPED } }, { to: 'DELIVERED', from: { $ne: 'SHIPPED' } }], // delivered-after-shipped means it was shipped before
  }).sort({ at: 1 }).lean();
  let made = 0;
  for (const ev of events) {
    const sh = await Shipment.findOne({ shipmentId: ev.ref }).lean();
    if (sh && (await recordSale(sh, new Date(ev.at), st))) made++;
  }
  return made;
}

// ---------- settlements ----------
async function receiveSettlement(id, at = new Date()) {
  const s = await A.Settlement.findOneAndUpdate({ _id: id, status: 'pending' }, { status: 'received', receivedAt: at }, { new: true });
  if (!s) return null;
  await A.BankTxn.create({ date: at, type: 'credit', amount: s.net, category: 'settlement', ref: s.shipmentId, note: `Flipkart settlement for order ${s.orderId || s.shipmentId}`, auto: true });
  return s;
}

async function receiveDue(now = new Date()) {
  const due = await A.Settlement.find({ status: 'pending', expectedAt: { $lte: now } }).select('_id').lean();
  let n = 0;
  for (const s of due) if (await receiveSettlement(s._id, now)) n++;
  return n;
}

// ---------- returns and cancellations ----------
async function settlementInfo(shipmentId) {
  if (!shipmentId) return { status: 'none', net: 0 };
  const s = await A.Settlement.findOne({ shipmentId }).lean();
  return s ? { status: s.status, net: s.net } : { status: 'none', net: 0 };
}

async function processCancels(st) {
  const events = await ChangeLog.find({ kind: 'order', to: 'CANCELLED', at: { $gte: st.startedAt } }).sort({ at: 1 }).lean();
  let made = 0;
  for (const ev of events) {
    const key = 'cancel:' + ev.ref;
    if (await A.PendingAction.exists({ key })) continue;
    const sh = await Shipment.findOne({ shipmentId: ev.ref }).lean();
    if (!sh) continue;
    const sale = await A.Sale.exists({ shipmentId: ev.ref });
    const set = await settlementInfo(ev.ref);
    try {
      await A.PendingAction.create({
        key, kind: 'cancel', ref: ev.ref, shipmentId: ev.ref, orderId: sh.orderIds?.[0] || ev.ref,
        title: (sh.items || []).map((i) => i.title || i.sku).join(', '),
        items: (sh.items || []).map((i) => ({ sku: i.sku, title: i.title, quantity: i.quantity || 1, price: i.price || 0 })),
        suggestedAmount: set.status === 'received' ? set.net : 0,
        hadSale: !!sale, settlementStatus: set.status, linked: true,
      });
      made++;
    } catch (e) {
      if (!dup(e)) throw e;
    }
  }
  return made;
}

async function processReturns(st) {
  const events = await ChangeLog.find({ kind: 'return', text: /^New return/, at: { $gte: st.startedAt } }).sort({ at: 1 }).lean();
  let made = 0;
  for (const ev of events) {
    const key = 'return:' + ev.ref;
    if (await A.PendingAction.exists({ key })) continue;
    const r = await Return.findOne({ returnId: ev.ref }).lean();
    if (!r) continue;
    const raw = r.raw || {};
    const orderId = raw.orderId || raw.order_id || raw.orderItems?.[0]?.orderId;
    const sh = orderId ? await Shipment.findOne({ orderIds: String(orderId) }).lean() : null; // exact match only, never guessed
    const sale = sh ? await A.Sale.findOne({ shipmentId: sh.shipmentId }).lean() : null;
    const qty = r.quantity || 1;
    const line = sale?.items?.find((i) => i.sku === r.sku);
    let unit = line ? (line.price || 0) / (line.quantity || 1) : 0;
    if (!unit) unit = (await Listing.findOne({ sku: r.sku }).select('sellingPrice').lean())?.sellingPrice || 0;
    const set = await settlementInfo(sh?.shipmentId);
    const suggested = set.status === 'received' ? round(unit * qty * (1 - (st.feePercent || 0) / 100)) : 0;
    try {
      await A.PendingAction.create({
        key, kind: 'return', ref: ev.ref, shipmentId: sh?.shipmentId, orderId: orderId ? String(orderId) : undefined,
        title: r.title || r.sku, reason: r.reason,
        items: [{ sku: r.sku, title: r.title, quantity: qty, price: round(unit * qty) }],
        suggestedAmount: suggested, hadSale: !!sale, settlementStatus: set.status, linked: !!sh,
      });
      made++;
    } catch (e) {
      if (!dup(e)) throw e;
    }
  }
  return made;
}

// The user's answer to a return/cancel action.
async function resolveAction(id, body = {}) {
  const amount = round(body.amount);
  if (!Number.isFinite(amount) || amount < 0) throw fail(400, 'Enter the amount to deduct (0 if nothing).');
  const a = await A.PendingAction.findOneAndUpdate(
    { _id: id, status: 'open' },
    { status: 'done', resolvedAt: new Date(), resolved: { restock: !!body.restock, amount, note: String(body.note || '').slice(0, 300), quantities: body.quantities || {} } },
    { new: true }
  );
  if (!a) throw fail(409, 'This was already answered.');

  const canRestock = a.kind === 'return' || a.hadSale; // a cancelled order that never shipped never left the shelf
  if (body.restock && canRestock) {
    for (const it of a.items) {
      const asked = Number(body.quantities?.[it.sku] ?? it.quantity);
      const qty = Math.max(0, Math.min(Number.isFinite(asked) ? Math.floor(asked) : 0, it.quantity));
      if (qty > 0) await moveStock({ sku: it.sku, qty, type: a.kind === 'return' ? 'return' : 'cancel_restock', ref: a.key, note: `${a.kind === 'return' ? 'Return' : 'Cancelled order'} ${a.orderId || ''}`.trim(), title: it.title });
    }
  }
  if (amount > 0) {
    await A.BankTxn.create({
      type: 'debit', amount, category: a.kind === 'return' ? 'return_debit' : 'cancel_debit', ref: a.key, auto: false,
      note: String(body.note || '').trim() || `${a.kind === 'return' ? 'Return' : 'Cancelled order'} ${a.orderId || ''}`.trim(),
    });
  }
  // The money for this order has not come yet and now never will: drop the expected settlement and the sale's revenue.
  if (a.linked && a.shipmentId) {
    const v = await A.Settlement.findOneAndUpdate({ shipmentId: a.shipmentId, status: 'pending' }, { status: 'voided' });
    if (v) await A.Sale.updateOne({ shipmentId: a.shipmentId }, { voided: true });
  }
  return a;
}

// ---------- the automatic pass ----------
let inflight = null;
async function process_() {
  if (!config.accountsEnabled) return { skipped: 'disabled' };
  if (inflight) return inflight;
  inflight = (async () => {
    const st = await getSettings();
    if (!isStarted(st)) return { skipped: 'not started' };
    const sales = await processShipped(st);
    const cancels = await processCancels(st);
    const returns = await processReturns(st);
    const received = await receiveDue();
    return { sales, cancels, returns, received };
  })().finally(() => { inflight = null; });
  return inflight;
}

// ---------- reports ----------
function parseRange(q = {}) {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(v + 'T00:00:00.000Z') : new Date(v));
  let to = q.to ? day(q.to) : new Date();
  if (Number.isNaN(to.getTime())) to = new Date();
  if (q.to && /^\d{4}-\d{2}-\d{2}$/.test(String(q.to))) to = new Date(to.getTime() + DAY - 1);
  let from = q.from ? day(q.from) : new Date(to.getTime() - 30 * DAY);
  if (Number.isNaN(from.getTime())) from = new Date(to.getTime() - 30 * DAY);
  return { from, to };
}

async function collect(from, to) {
  const [sales, moves, settlements, expenses, deductions] = await Promise.all([
    A.Sale.find({ shippedAt: { $gte: from, $lte: to }, voided: false }).select('shippedAt amount').lean(),
    A.StockMove.find({ at: { $gte: from, $lte: to }, type: { $in: ['sale', 'return', 'cancel_restock'] } }).select('at qty unitCost').lean(),
    A.Settlement.find({ shippedAt: { $gte: from, $lte: to }, status: { $ne: 'voided' } }).select('shippedAt fee').lean(),
    A.Expense.find({ date: { $gte: from, $lte: to } }).select('date amount').lean(),
    A.BankTxn.find({ date: { $gte: from, $lte: to }, category: { $in: ['return_debit', 'cancel_debit'] } }).select('date amount').lean(),
  ]);
  return { sales, moves, settlements, expenses, deductions };
}

const sum = (rows, f) => rows.reduce((a, r) => a + (f(r) || 0), 0);
function summarize(d) {
  const revenue = round(sum(d.sales, (r) => r.amount));
  const cogs = round(sum(d.moves, (m) => -m.qty * (m.unitCost || 0))); // sales add cost, restocked returns take it back
  const fees = round(sum(d.settlements, (r) => r.fee));
  const expenses = round(sum(d.expenses, (r) => r.amount));
  const returnsAndPenalties = round(sum(d.deductions, (r) => r.amount));
  const grossProfit = round(revenue - cogs);
  const netProfit = round(grossProfit - fees - expenses - returnsAndPenalties);
  return { revenue, cogs, grossProfit, fees, expenses, returnsAndPenalties, netProfit, orders: d.sales.length };
}

const monthOf = (d) => new Date(d).toISOString().slice(0, 7);
function series(d) {
  const keys = new Set();
  const dateOf = { sales: 'shippedAt', moves: 'at', settlements: 'shippedAt', expenses: 'date', deductions: 'date' };
  for (const [k, f] of Object.entries(dateOf)) d[k].forEach((r) => keys.add(monthOf(r[f])));
  return [...keys].sort().map((m) => {
    const part = {};
    for (const [k, f] of Object.entries(dateOf)) part[k] = d[k].filter((r) => monthOf(r[f]) === m);
    return { month: m, ...summarize(part) };
  });
}

async function bankBalance(st) {
  const rows = await A.BankTxn.find().select('type amount').lean();
  const credits = sum(rows.filter((r) => r.type === 'credit'), (r) => r.amount);
  const debits = sum(rows.filter((r) => r.type === 'debit'), (r) => r.amount);
  return round((st?.openingBalance || 0) + credits - debits);
}

async function overview(from, to) {
  const [st, data, items, pending, inv, open] = await Promise.all([
    getSettings(),
    collect(from, to),
    A.InventoryItem.find().select('stock costPrice reorderLevel').lean(),
    A.Settlement.find({ status: 'pending' }).select('net').lean(),
    A.BankTxn.find({ category: { $in: ['investment', 'withdrawal'] } }).select('type amount category').lean(),
    A.PendingAction.countDocuments({ status: 'open' }),
  ]);
  return {
    started: isStarted(st),
    settings: st ? { startedAt: st.startedAt, openingBalance: st.openingBalance, feePercent: st.feePercent, settlementDays: st.settlementDays || config.settlementDays } : null,
    balance: await bankBalance(st),
    summary: summarize(data),
    series: series(data),
    stockValue: round(sum(items, (i) => Math.max(0, i.stock) * (i.costPrice || 0))),
    lowStock: items.filter((i) => i.reorderLevel > 0 && i.stock <= i.reorderLevel).length,
    pending: { count: pending.length, amount: round(sum(pending, (p) => p.net)) },
    investment: {
      invested: round(sum(inv.filter((r) => r.category === 'investment'), (r) => r.amount)),
      withdrawn: round(sum(inv.filter((r) => r.category === 'withdrawal'), (r) => r.amount)),
    },
    openActions: open,
  };
}

module.exports = { receiveDue, getSettings, isStarted, moveStock, manualRef, receiveSettlement, resolveAction, process: process_, parseRange, collect, summarize, series, bankBalance, overview, round, fail };
