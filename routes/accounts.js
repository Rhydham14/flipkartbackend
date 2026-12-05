// Accounts API: inventory, sales, expenses, bank and settlements, investment, profit and loss, and the return/cancel inbox.
const express = require('express');
const config = require('../config');
const { Listing } = require('../models');
const A = require('../models/accounts');
const acc = require('../lib/accounts');

const { round, fail } = acc;
const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message }));

const money = (v, name = 'Amount') => {
  const n = round(v);
  if (!Number.isFinite(n) || n <= 0) throw fail(400, `${name} must be more than 0.`);
  return n;
};
const dateOrNow = (v) => {
  const d = v ? new Date(v) : new Date();
  if (Number.isNaN(d.getTime())) throw fail(400, 'That date is not valid.');
  return d;
};

// ---------- start / settings ----------
async function importListings() {
  const have = new Set((await A.InventoryItem.find().select('sku').lean()).map((i) => i.sku));
  const listings = await Listing.find().select('sku title stock').lean();
  let added = 0;
  for (const l of listings) {
    if (!l.sku || have.has(l.sku)) continue;
    await A.InventoryItem.create({ sku: l.sku, title: l.title || l.sku, stock: 0 });
    await acc.moveStock({ sku: l.sku, qty: Math.max(0, l.stock || 0), type: 'opening', ref: 'open:' + l.sku, note: 'Opening stock', title: l.title });
    added++;
  }
  return added;
}

r.post('/start', wrap(async (req, res) => {
  if (acc.isStarted(await acc.getSettings())) throw fail(409, 'Accounts are already started.');
  const openingBalance = round(req.body?.openingBalance);
  const feePercent = round(req.body?.feePercent);
  if (!Number.isFinite(openingBalance)) throw fail(400, 'Enter your current bank balance (0 if none).');
  if (!Number.isFinite(feePercent) || feePercent < 0 || feePercent >= 100) throw fail(400, 'Fees must be between 0 and 99 percent.');
  const imported = await importListings(); // opening stock = what Flipkart shows now
  await A.AccountSettings.findOneAndUpdate(
    { key: 'default' },
    { key: 'default', startedAt: new Date(), openingBalance, feePercent, settlementDays: config.settlementDays },
    { upsert: true }
  );
  res.json({ ok: true, imported });
}));

r.patch('/settings', wrap(async (req, res) => {
  const set = {};
  if (req.body?.feePercent !== undefined) {
    const f = round(req.body.feePercent);
    if (!Number.isFinite(f) || f < 0 || f >= 100) throw fail(400, 'Fees must be between 0 and 99 percent.');
    set.feePercent = f;
  }
  if (req.body?.openingBalance !== undefined) {
    const o = round(req.body.openingBalance);
    if (!Number.isFinite(o)) throw fail(400, 'Opening balance must be a number.');
    set.openingBalance = o;
  }
  await A.AccountSettings.updateOne({ key: 'default' }, { $set: set });
  res.json({ ok: true });
}));

r.post('/process', wrap(async (req, res) => res.json(await acc.process())));

r.get('/overview', wrap(async (req, res) => {
  const { from, to } = acc.parseRange(req.query);
  res.json({ from, to, ...(await acc.overview(from, to)) });
}));

r.get('/pnl', wrap(async (req, res) => {
  const { from, to } = acc.parseRange(req.query);
  const data = await acc.collect(from, to);
  res.json({ from, to, summary: acc.summarize(data), series: acc.series(data) });
}));

// ---------- inventory ----------
r.get('/inventory', wrap(async (req, res) => {
  const items = await A.InventoryItem.find().sort({ title: 1 }).lean();
  res.json(items.map((i) => ({ ...i, value: round(Math.max(0, i.stock) * (i.costPrice || 0)), low: i.reorderLevel > 0 && i.stock <= i.reorderLevel })));
}));

r.post('/inventory/import', wrap(async (req, res) => res.json({ added: await importListings() })));

r.post('/inventory', wrap(async (req, res) => {
  const b = req.body || {};
  const sku = String(b.sku || '').trim();
  if (!sku) throw fail(400, 'Enter the SKU.');
  if (await A.InventoryItem.exists({ sku })) throw fail(409, 'This SKU is already in your inventory.');
  const costPrice = Math.max(0, round(b.costPrice));
  await A.InventoryItem.create({ sku, title: String(b.title || sku).trim().slice(0, 200), costPrice, stock: 0, reorderLevel: Math.max(0, Math.floor(Number(b.reorderLevel) || 0)) });
  const qty = Math.floor(Number(b.stock) || 0);
  if (qty > 0) await acc.moveStock({ sku, qty, type: 'opening', ref: acc.manualRef(), note: 'Opening stock', title: b.title });
  res.json({ ok: true });
}));

r.patch('/inventory/:sku', wrap(async (req, res) => {
  const set = {};
  if (req.body?.costPrice !== undefined) {
    const c = round(req.body.costPrice);
    if (!Number.isFinite(c) || c < 0) throw fail(400, 'Cost price must be 0 or more.');
    set.costPrice = c;
  }
  if (req.body?.reorderLevel !== undefined) set.reorderLevel = Math.max(0, Math.floor(Number(req.body.reorderLevel) || 0));
  if (req.body?.title !== undefined) set.title = String(req.body.title).trim().slice(0, 200);
  const out = await A.InventoryItem.findOneAndUpdate({ sku: req.params.sku }, { $set: set }, { new: true });
  if (!out) throw fail(404, 'No such product.');
  res.json(out);
}));

// Add stock you bought, or take off damaged/lost units. qty can be negative.
r.post('/inventory/:sku/adjust', wrap(async (req, res) => {
  const qty = Math.trunc(Number(req.body?.qty));
  if (!Number.isFinite(qty) || qty === 0) throw fail(400, 'Enter how many units to add (or a negative number to remove).');
  const item = await A.InventoryItem.findOne({ sku: req.params.sku }).lean();
  if (!item) throw fail(404, 'No such product.');
  const type = ['purchase', 'adjust', 'damage'].includes(req.body?.type) ? req.body.type : 'adjust';
  await acc.moveStock({ sku: item.sku, qty, type, ref: acc.manualRef(), note: String(req.body?.note || '').slice(0, 200), title: item.title });
  res.json(await A.InventoryItem.findOne({ sku: item.sku }).lean());
}));

r.get('/inventory/:sku/moves', wrap(async (req, res) => res.json(await A.StockMove.find({ sku: req.params.sku }).sort({ at: -1 }).limit(100).lean())));

// ---------- sales ----------
r.get('/sales', wrap(async (req, res) => {
  const { from, to } = acc.parseRange(req.query);
  const sales = await A.Sale.find({ shippedAt: { $gte: from, $lte: to } }).sort({ shippedAt: -1 }).limit(1000).lean();
  const sets = new Map((await A.Settlement.find({ shipmentId: { $in: sales.map((s) => s.shipmentId) } }).select('shipmentId fee status expectedAt receivedAt').lean()).map((s) => [s.shipmentId, s]));
  const rows = sales.map((s) => {
    const st = sets.get(s.shipmentId);
    const cost = round(s.items.reduce((a, i) => a + (i.cost || 0) * (i.quantity || 1), 0));
    const fee = st && st.status !== 'voided' ? st.fee || 0 : 0;
    return { ...s, cost, fee, profit: s.voided ? 0 : round(s.amount - cost - fee), settlement: st ? { status: st.status, expectedAt: st.expectedAt, receivedAt: st.receivedAt } : null };
  });
  const live = rows.filter((x) => !x.voided);
  res.json({ rows, totals: { orders: live.length, revenue: round(live.reduce((a, x) => a + x.amount, 0)), cost: round(live.reduce((a, x) => a + x.cost, 0)), fees: round(live.reduce((a, x) => a + x.fee, 0)), profit: round(live.reduce((a, x) => a + x.profit, 0)) } });
}));

// ---------- expenses ----------
r.get('/expenses', wrap(async (req, res) => {
  const { from, to } = acc.parseRange(req.query);
  const rows = await A.Expense.find({ date: { $gte: from, $lte: to } }).sort({ date: -1 }).limit(1000).lean();
  const byCategory = {};
  rows.forEach((e) => { byCategory[e.category || 'Other'] = round((byCategory[e.category || 'Other'] || 0) + e.amount); });
  res.json({ rows, total: round(rows.reduce((a, e) => a + e.amount, 0)), byCategory });
}));

r.post('/expenses', wrap(async (req, res) => {
  const b = req.body || {};
  const amount = money(b.amount);
  const e = await A.Expense.create({ date: dateOrNow(b.date), category: String(b.category || 'Other').trim().slice(0, 60), amount, vendor: String(b.vendor || '').trim().slice(0, 100), note: String(b.note || '').trim().slice(0, 300) });
  if (b.paidFromBank !== false) {
    const t = await A.BankTxn.create({ date: e.date, type: 'debit', amount, category: 'expense', ref: 'exp:' + e._id, note: `${e.category}${e.vendor ? ' - ' + e.vendor : ''}`, auto: true });
    e.txnId = String(t._id);
    await e.save();
  }
  res.json(e);
}));

r.delete('/expenses/:id', wrap(async (req, res) => {
  const e = await A.Expense.findByIdAndDelete(req.params.id);
  if (e?.txnId) await A.BankTxn.findByIdAndDelete(e.txnId);
  res.json({ ok: true });
}));

// ---------- bank ----------
r.get('/bank', wrap(async (req, res) => {
  const st = await acc.getSettings();
  const txns = await A.BankTxn.find().sort({ date: -1, _id: -1 }).limit(300).lean();
  res.json({ balance: await acc.bankBalance(st), openingBalance: st?.openingBalance || 0, feePercent: st?.feePercent || 0, txns });
}));

const MANUAL = ['investment', 'withdrawal', 'other'];
r.post('/bank/txn', wrap(async (req, res) => {
  const b = req.body || {};
  const category = MANUAL.includes(b.category) ? b.category : 'other';
  const type = category === 'investment' ? 'credit' : category === 'withdrawal' ? 'debit' : b.type === 'credit' ? 'credit' : 'debit';
  res.json(await A.BankTxn.create({ date: dateOrNow(b.date), type, amount: money(b.amount), category, note: String(b.note || '').trim().slice(0, 300), auto: false }));
}));

r.delete('/bank/txn/:id', wrap(async (req, res) => {
  const t = await A.BankTxn.findById(req.params.id);
  if (!t) throw fail(404, 'No such entry.');
  if (!MANUAL.includes(t.category) || t.auto) throw fail(400, 'Only entries you added by hand can be deleted.');
  await t.deleteOne();
  res.json({ ok: true });
}));

r.get('/investments', wrap(async (req, res) => {
  const rows = await A.BankTxn.find({ category: { $in: ['investment', 'withdrawal'] } }).sort({ date: -1 }).lean();
  const invested = round(rows.filter((x) => x.category === 'investment').reduce((a, x) => a + x.amount, 0));
  const withdrawn = round(rows.filter((x) => x.category === 'withdrawal').reduce((a, x) => a + x.amount, 0));
  const { from, to } = { from: new Date(0), to: new Date() };
  const net = acc.summarize(await acc.collect(from, to)).netProfit;
  res.json({ rows, invested, withdrawn, netInvested: round(invested - withdrawn), allTimeProfit: net, returnPercent: invested > 0 ? round((net / invested) * 100) : null });
}));

// ---------- settlements ----------
r.get('/settlements', wrap(async (req, res) => {
  const status = ['pending', 'received', 'voided'].includes(req.query.status) ? req.query.status : null;
  const rows = await A.Settlement.find(status ? { status } : {}).sort({ expectedAt: status === 'received' ? -1 : 1 }).limit(500).lean();
  res.json(rows);
}));

r.patch('/settlements/:id', wrap(async (req, res) => {
  const net = round(req.body?.net);
  if (!Number.isFinite(net) || net < 0) throw fail(400, 'Enter the amount you expect to receive.');
  const s = await A.Settlement.findOne({ _id: req.params.id, status: 'pending' });
  if (!s) throw fail(409, 'Only waiting settlements can be changed.');
  s.net = net;
  s.fee = round(s.gross - net);
  await s.save();
  res.json(s);
}));

r.post('/settlements/:id/receive', wrap(async (req, res) => {
  const s = await acc.receiveSettlement(req.params.id);
  if (!s) throw fail(409, 'Already received or cancelled.');
  res.json(s);
}));

// ---------- return / cancel inbox ----------
r.get('/actions', wrap(async (req, res) => {
  const status = req.query.status === 'done' ? 'done' : 'open';
  res.json(await A.PendingAction.find({ status }).sort({ createdAt: status === 'open' ? 1 : -1 }).limit(100).lean());
}));

r.post('/actions/:id/resolve', wrap(async (req, res) => res.json(await acc.resolveAction(req.params.id, req.body))));

module.exports = r;
