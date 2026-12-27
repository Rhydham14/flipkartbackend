// Standalone accounting engine: tracks inventory stock moves, sales/returns, expenses, bank ledger and P&L.
const A = require('../models/accounts');

const DAY = 864e5;
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fail = (status, message) => Object.assign(new Error(message), { status });
const dup = (e) => e && e.code === 11000;

const getSettings = () => A.AccountSettings.findOne({ key: 'default' }).lean();
const isStarted = (s) => !!(s && s.startedAt);

async function costOf(sku) {
  if (!sku) return 0;
  const i = await A.InventoryItem.findOne({ sku }).select('costPrice').lean();
  return i?.costPrice || 0;
}

// Record a stock movement once and update InventoryItem stock. Returns false if ref already recorded.
async function moveStock({ sku, qty, type, ref, note, title, at, unitCost, createIfMissing = true }) {
  if (!sku || !qty) return false;
  const exists = await A.InventoryItem.exists({ sku });
  if (!exists && !createIfMissing) return false;
  const resolvedCost = unitCost !== undefined ? round(unitCost) : await costOf(sku);
  try {
    await A.StockMove.create({ sku, qty, type, ref, unitCost: resolvedCost, note, at: at || new Date() });
  } catch (e) {
    if (dup(e)) return false;
    throw e;
  }
  if (exists) {
    await A.InventoryItem.updateOne({ sku }, { $inc: { stock: qty } });
  } else {
    await A.InventoryItem.updateOne({ sku }, { $inc: { stock: qty }, $setOnInsert: { title: title || sku } }, { upsert: true });
  }
  return true;
}

const manualRef = () => 'manual:' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);

// ---------- reports ----------
function parseRange(q = {}) {
  if (q.all === '1' || q.all === 'true') {
    return { from: new Date(0), to: new Date(Date.now() + DAY) };
  }
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(v + 'T00:00:00.000Z') : new Date(v));
  let to = q.to ? day(q.to) : new Date(Date.now() + DAY);
  if (Number.isNaN(to.getTime())) to = new Date(Date.now() + DAY);
  if (q.to && /^\d{4}-\d{2}-\d{2}$/.test(String(q.to))) to = new Date(to.getTime() + DAY - 1);
  let from = q.from ? day(q.from) : new Date(to.getTime() - 30 * DAY);
  if (Number.isNaN(from.getTime())) from = new Date(to.getTime() - 30 * DAY);
  return { from, to };
}

async function collect(from, to) {
  const [sales, voidedReturns, moves, damages, expenses] = await Promise.all([
    A.Sale.find({ shippedAt: { $gte: from, $lte: to }, voided: false }).select('shippedAt amount fee').lean(),
    A.Sale.find({ voided: true, $or: [{ returnedAt: { $gte: from, $lte: to } }, { returnedAt: null, shippedAt: { $gte: from, $lte: to } }] })
      .select('shippedAt returnedAt amount fee paidToBank returnAmount')
      .lean(),
    A.StockMove.find({ at: { $gte: from, $lte: to }, type: { $in: ['sale', 'return'] } }).select('at qty unitCost').lean(),
    A.StockMove.find({ at: { $gte: from, $lte: to }, type: 'damage' }).select('at qty unitCost').lean(),
    A.Expense.find({ date: { $gte: from, $lte: to } }).select('date amount').lean(),
  ]);
  const fees = sales.filter((s) => (s.fee || 0) > 0).map((s) => ({ shippedAt: s.shippedAt, fee: s.fee }));
  // Voided sales are excluded from revenue, so only net extra return deductions/fees beyond what was collected affect P&L.
  const deductions = voidedReturns
    .map((s) => {
      const collected = s.paidToBank !== false ? Math.max(0, (s.amount || 0) - (s.fee || 0)) : 0;
      const netLoss = round((s.returnAmount || 0) - collected);
      return { date: s.returnedAt || s.shippedAt, amount: netLoss };
    })
    .filter((d) => d.amount !== 0);
  return { sales, moves, damages, fees, expenses, deductions };
}

const sum = (rows, f) => rows.reduce((a, r) => a + (f(r) || 0), 0);
function summarize(d) {
  const revenue = round(sum(d.sales, (r) => r.amount));
  const cogs = round(sum(d.moves, (m) => -m.qty * (m.unitCost || 0))); // sales add cost, restocked returns take it back
  const stockLoss = round(sum(d.damages || [], (m) => -m.qty * (m.unitCost || 0))); // damaged or lost inventory write-offs
  const fees = round(sum(d.fees, (r) => r.fee));
  const expenses = round(sum(d.expenses, (r) => r.amount));
  const returnsAndPenalties = round(sum(d.deductions, (r) => r.amount));
  const grossProfit = round(revenue - cogs);
  const netProfit = round(grossProfit - fees - expenses - returnsAndPenalties - stockLoss);
  return { revenue, cogs, grossProfit, fees, expenses, returnsAndPenalties, stockLoss, netProfit, orders: d.sales.length };
}

const monthOf = (d) => new Date(d).toISOString().slice(0, 7);
function series(d) {
  const keys = new Set();
  const dateOf = { sales: 'shippedAt', moves: 'at', damages: 'at', fees: 'shippedAt', expenses: 'date', deductions: 'date' };
  for (const [k, f] of Object.entries(dateOf)) (d[k] || []).forEach((r) => keys.add(monthOf(r[f])));
  return [...keys].sort().map((m) => {
    const part = {};
    for (const [k, f] of Object.entries(dateOf)) part[k] = (d[k] || []).filter((r) => monthOf(r[f]) === m);
    return { month: m, ...summarize(part) };
  });
}

async function bankSummary(st) {
  const rows = await A.BankTxn.find().select('type amount').lean();
  const totalCredits = round(sum(rows.filter((r) => r.type === 'credit'), (r) => r.amount));
  const totalDebits = round(sum(rows.filter((r) => r.type === 'debit'), (r) => r.amount));
  const balance = round((st?.openingBalance || 0) + totalCredits - totalDebits);
  return { balance, totalCredits, totalDebits };
}

async function bankBalance(st) {
  return (await bankSummary(st)).balance;
}

async function overview(from, to) {
  const [st, data, items, inv, recentSales] = await Promise.all([
    getSettings(),
    collect(from, to),
    A.InventoryItem.find().select('stock costPrice reorderLevel').lean(),
    A.BankTxn.find({ category: { $in: ['investment', 'withdrawal'] } }).select('type amount category').lean(),
    A.Sale.find().sort({ shippedAt: -1 }).limit(5).lean(),
  ]);
  return {
    started: isStarted(st),
    settings: st ? { startedAt: st.startedAt, openingBalance: st.openingBalance } : null,
    balance: await bankBalance(st),
    summary: summarize(data),
    series: series(data),
    stockValue: round(sum(items, (i) => Math.max(0, i.stock) * (i.costPrice || 0))),
    lowStock: items.filter((i) => i.reorderLevel > 0 && i.stock <= i.reorderLevel).length,
    investment: {
      invested: round(sum(inv.filter((r) => r.category === 'investment'), (r) => r.amount)),
      withdrawn: round(sum(inv.filter((r) => r.category === 'withdrawal'), (r) => r.amount)),
    },
    recentSales: recentSales.map((s) => ({
      _id: s._id,
      orderId: s.orderId || s.ref,
      shippedAt: s.shippedAt,
      amount: s.amount,
      voided: !!s.voided,
      itemsCount: (s.items || []).reduce((a, i) => a + (i.quantity || 1), 0),
      itemsSummary: (s.items || []).map((i) => `${i.title || i.sku} ×${i.quantity}`).join(', '),
    })),
  };
}

module.exports = { getSettings, isStarted, costOf, moveStock, manualRef, parseRange, collect, summarize, series, bankSummary, bankBalance, overview, round, fail };
