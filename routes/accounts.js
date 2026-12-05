// Standalone Accounts API: inventory, manual sales & returns, expenses, bank, investment, and profit & loss.
const express = require('express');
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
r.post('/start', wrap(async (req, res) => {
  if (acc.isStarted(await acc.getSettings())) throw fail(409, 'Accounts are already started.');
  const openingBalance = round(req.body?.openingBalance);
  if (!Number.isFinite(openingBalance)) throw fail(400, 'Enter your current bank balance (0 if none).');
  await A.AccountSettings.findOneAndUpdate(
    { key: 'default' },
    { key: 'default', startedAt: new Date(), openingBalance },
    { upsert: true }
  );
  res.json({ ok: true });
}));

r.patch('/settings', wrap(async (req, res) => {
  const set = {};
  if (req.body?.openingBalance !== undefined) {
    const o = round(req.body.openingBalance);
    if (!Number.isFinite(o)) throw fail(400, 'Opening balance must be a number.');
    set.openingBalance = o;
  }
  if (Object.keys(set).length) await A.AccountSettings.updateOne({ key: 'default' }, { $set: set });
  res.json({ ok: true });
}));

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
  res.json(items.map((i) => {
    const cost = i.costPrice || 0;
    const settlement = i.bankSettlement || 0;
    const unitProfit = round(settlement - cost);
    return {
      ...i,
      costPrice: cost,
      bankSettlement: settlement,
      unitProfit,
      value: round(Math.max(0, i.stock) * cost),
      low: i.reorderLevel > 0 && i.stock <= i.reorderLevel,
    };
  }));
}));

r.post('/inventory', wrap(async (req, res) => {
  const b = req.body || {};
  const sku = String(b.sku || '').trim();
  if (!sku) throw fail(400, 'Enter the SKU.');
  if (await A.InventoryItem.exists({ sku })) throw fail(409, 'This SKU is already in your inventory.');
  const costPrice = round(b.costPrice || 0);
  if (!Number.isFinite(costPrice) || costPrice < 0) throw fail(400, 'Purchase cost must be 0 or more.');
  const bankSettlement = round(b.bankSettlement || 0);
  if (!Number.isFinite(bankSettlement) || bankSettlement < 0) throw fail(400, 'Bank settlement must be 0 or more.');
  const title = String(b.title || sku).trim().slice(0, 200);
  await A.InventoryItem.create({ sku, title, costPrice, bankSettlement, stock: 0, reorderLevel: Math.max(0, Math.floor(Number(b.reorderLevel) || 0)) });
  const qty = Math.floor(Number(b.stock) || 0);
  if (qty > 0) {
    const ref = acc.manualRef();
    const at = dateOrNow(b.date);
    await acc.moveStock({ sku, qty, type: 'opening', ref, note: 'Opening stock', title, at, unitCost: costPrice });
    const purchaseTotal = round(qty * costPrice);
    if (b.paidFromBank === true && purchaseTotal > 0) {
      await A.BankTxn.create({
        date: at,
        type: 'debit',
        amount: purchaseTotal,
        category: 'stock_purchase',
        ref,
        note: `Stock purchase: ${title} ×${qty}`,
        auto: true,
      });
    }
  }
  res.json({ ok: true });
}));

r.patch('/inventory/:sku', wrap(async (req, res) => {
  const set = {};
  if (req.body?.costPrice !== undefined) {
    const c = round(req.body.costPrice);
    if (!Number.isFinite(c) || c < 0) throw fail(400, 'Purchase cost must be 0 or more.');
    set.costPrice = c;
  }
  if (req.body?.bankSettlement !== undefined) {
    const bs = round(req.body.bankSettlement);
    if (!Number.isFinite(bs) || bs < 0) throw fail(400, 'Bank settlement must be 0 or more.');
    set.bankSettlement = bs;
  }
  if (req.body?.reorderLevel !== undefined) set.reorderLevel = Math.max(0, Math.floor(Number(req.body.reorderLevel) || 0));
  if (req.body?.title !== undefined) set.title = String(req.body.title).trim().slice(0, 200);
  const out = await A.InventoryItem.findOneAndUpdate({ sku: req.params.sku }, { $set: set }, { new: true });
  if (!out) throw fail(404, 'No such product.');
  res.json(out);
}));

// Add stock you bought/returned, or remove damaged/lost/corrected units. qty can be positive or negative.
r.post('/inventory/:sku/adjust', wrap(async (req, res) => {
  const b = req.body || {};
  const qty = Math.trunc(Number(b.qty));
  if (!Number.isFinite(qty) || qty === 0) throw fail(400, 'Enter how many units to add (or a negative number to remove).');
  const item = await A.InventoryItem.findOne({ sku: req.params.sku }).lean();
  if (!item) throw fail(404, 'No such product.');
  const type = ['purchase', 'return', 'adjust', 'damage'].includes(b.type) ? b.type : 'adjust';
  const at = dateOrNow(b.date);
  const ref = acc.manualRef();
  const note = String(b.note || '').slice(0, 200);

  let unitCost = item.costPrice || 0;
  let purchaseTotal = round(Math.abs(qty) * unitCost);
  if (type === 'purchase' && qty > 0 && b.amount !== undefined && b.amount !== '') {
    purchaseTotal = round(b.amount);
    if (!Number.isFinite(purchaseTotal) || purchaseTotal < 0) throw fail(400, 'Purchase amount must be 0 or more.');
    unitCost = round(purchaseTotal / qty);
  }

  await acc.moveStock({ sku: item.sku, qty, type, ref, note, title: item.title, at, unitCost });

  if (type === 'purchase' && qty > 0 && b.paidFromBank === true && purchaseTotal > 0) {
    await A.BankTxn.create({
      date: at,
      type: 'debit',
      amount: purchaseTotal,
      category: 'stock_purchase',
      ref,
      note: note || `Stock purchase: ${item.title || item.sku} ×${qty}`,
      auto: true,
    });
  }

  res.json(await A.InventoryItem.findOne({ sku: item.sku }).lean());
}));

r.delete('/inventory/:sku/moves/:moveId', wrap(async (req, res) => {
  const move = await A.StockMove.findOne({ _id: req.params.moveId, sku: req.params.sku });
  if (!move) throw fail(404, 'No such stock entry.');
  if (!String(move.ref || '').startsWith('manual:')) throw fail(400, 'Entries linked to a sale must be deleted from Sales.');
  await A.InventoryItem.updateOne({ sku: move.sku }, { $inc: { stock: -move.qty } });
  await A.BankTxn.deleteMany({ ref: move.ref, category: 'stock_purchase', auto: true });
  await move.deleteOne();
  res.json({ ok: true });
}));

r.delete('/inventory/:sku', wrap(async (req, res) => {
  const item = await A.InventoryItem.findOneAndDelete({ sku: req.params.sku });
  if (!item) throw fail(404, 'No such product.');
  res.json({ ok: true });
}));

r.get('/inventory/:sku/moves', wrap(async (req, res) => res.json(await A.StockMove.find({ sku: req.params.sku }).sort({ at: -1 }).limit(100).lean())));

// ---------- sales & returns ----------
r.get('/sales', wrap(async (req, res) => {
  const { from, to } = acc.parseRange(req.query);
  const sales = await A.Sale.find({ shippedAt: { $gte: from, $lte: to } }).sort({ shippedAt: -1 }).limit(1000).lean();
  const legacyIds = sales.filter((s) => typeof s.fee !== 'number').map((s) => s.shipmentId);
  const sets = legacyIds.length
    ? new Map((await A.Settlement.find({ shipmentId: { $in: legacyIds } }).select('shipmentId fee status').lean()).map((s) => [s.shipmentId, s]))
    : new Map();
  const rows = sales.map((s) => {
    const st = sets.get(s.shipmentId);
    const cost = round((s.items || []).reduce((a, i) => a + (i.cost || 0) * (i.quantity || 1), 0));
    const fee = typeof s.fee === 'number' ? (s.voided ? 0 : s.fee) : (st && st.status !== 'voided' ? st.fee || 0 : 0);
    return { ...s, cost, fee, profit: s.voided ? 0 : round(s.amount - cost - fee) };
  });
  const live = rows.filter((x) => !x.voided);
  res.json({
    rows,
    totals: {
      orders: live.length,
      revenue: round(live.reduce((a, x) => a + x.amount, 0)),
      cost: round(live.reduce((a, x) => a + x.cost, 0)),
      fees: round(live.reduce((a, x) => a + x.fee, 0)),
      profit: round(live.reduce((a, x) => a + x.profit, 0)),
    },
  });
}));

r.post('/sales', wrap(async (req, res) => {
  const b = req.body || {};
  const date = dateOrNow(b.date);
  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (rawItems.length === 0) throw fail(400, 'Add at least one product to the sale.');

  const items = [];
  for (const raw of rawItems) {
    const quantity = Math.trunc(Number(raw.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0) throw fail(400, 'Each item quantity must be at least 1.');
    const sku = String(raw.sku || '').trim();
    const inv = sku ? await A.InventoryItem.findOne({ sku }).select('title costPrice').lean() : null;
    const title = String(raw.title || inv?.title || sku || '').trim().slice(0, 200);
    if (!title) throw fail(400, 'Enter a product or SKU for each item.');
    const price = round(raw.price);
    if (!Number.isFinite(price) || price < 0) throw fail(400, 'Item amount must be 0 or more.');
    items.push({ sku: inv ? sku : sku || undefined, title, quantity, price, cost: inv?.costPrice || 0 });
  }

  const amount = b.amount !== undefined && b.amount !== '' ? money(b.amount, 'Sale amount') : money(items.reduce((a, i) => a + i.price, 0), 'Sale amount');
  const fee = round(b.fee || 0);
  if (!Number.isFinite(fee) || fee < 0) throw fail(400, 'Fees must be 0 or more.');
  const paidToBank = b.paidToBank !== false;
  const shipmentId = 'sale:' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);
  const orderId = String(b.orderId || '').trim().slice(0, 80) || shipmentId;
  const note = String(b.note || '').trim().slice(0, 300);

  const sale = await A.Sale.create({ shipmentId, orderId, shippedAt: date, amount, fee, paidToBank, note, items });

  for (const i of items) {
    if (i.sku) {
      await acc.moveStock({
        sku: i.sku,
        qty: -i.quantity,
        type: 'sale',
        ref: shipmentId,
        note: `Sale ${orderId}`,
        title: i.title,
        at: date,
        createIfMissing: false,
      });
    }
  }

  const net = round(amount - fee);
  if (paidToBank && net > 0) {
    const t = await A.BankTxn.create({
      date,
      type: 'credit',
      amount: net,
      category: 'sale',
      ref: shipmentId,
      note: note || `Sale ${orderId}`,
      auto: true,
    });
    sale.txnId = String(t._id);
    await sale.save();
  }

  res.json(sale);
}));

r.post('/sales/:id/return', wrap(async (req, res) => {
  const sale = await A.Sale.findById(req.params.id);
  if (!sale) throw fail(404, 'No such sale.');
  if (sale.voided) throw fail(409, 'This sale is already marked returned.');

  const b = req.body || {};
  const refundAmount = round(b.refundAmount ?? b.amount ?? 0);
  if (!Number.isFinite(refundAmount) || refundAmount < 0) throw fail(400, 'Refund / deduction must be 0 or more.');
  const date = dateOrNow(b.date);
  const note = String(b.note || '').trim().slice(0, 300);

  sale.voided = true;
  sale.returnedAt = date;
  sale.returnAmount = refundAmount;

  if (b.restock) {
    for (const it of sale.items || []) {
      if (!it.sku) continue;
      const asked = Number(b.quantities?.[it.sku] ?? it.quantity);
      const qty = Math.max(0, Math.min(Number.isFinite(asked) ? Math.floor(asked) : 0, it.quantity));
      if (qty > 0) {
        await acc.moveStock({
          sku: it.sku,
          qty,
          type: 'return',
          ref: 'return:' + sale._id,
          note: note || `Return ${sale.orderId || ''}`.trim(),
          title: it.title,
          at: date,
          createIfMissing: false,
        });
      }
    }
  }

  if (refundAmount > 0) {
    const t = await A.BankTxn.create({
      date,
      type: 'debit',
      amount: refundAmount,
      category: 'return_debit',
      ref: 'return:' + sale._id,
      note: note || `Return ${sale.orderId || ''}`.trim(),
      auto: true,
    });
    sale.returnTxnId = String(t._id);
  }

  await A.Settlement.updateOne({ shipmentId: sale.shipmentId, status: 'pending' }, { status: 'voided' });
  await sale.save();
  res.json(sale);
}));

r.delete('/sales/:id', wrap(async (req, res) => {
  const sale = await A.Sale.findById(req.params.id);
  if (!sale) throw fail(404, 'No such sale.');
  const refs = [sale.shipmentId, 'return:' + sale._id];
  const moves = await A.StockMove.find({ ref: { $in: refs } }).lean();
  for (const m of moves) {
    await A.InventoryItem.updateOne({ sku: m.sku }, { $inc: { stock: -m.qty } });
  }
  await A.StockMove.deleteMany({ ref: { $in: refs } });

  const txnIds = [sale.txnId, sale.returnTxnId].filter(Boolean);
  if (txnIds.length) await A.BankTxn.deleteMany({ _id: { $in: txnIds } });
  await A.BankTxn.deleteMany({ ref: { $in: refs }, auto: true });
  await A.Settlement.deleteOne({ shipmentId: sale.shipmentId, status: 'pending' });
  await sale.deleteOne();
  res.json({ ok: true });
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

// ---------- bank & investments ----------
r.get('/bank', wrap(async (req, res) => {
  const st = await acc.getSettings();
  const txns = await A.BankTxn.find().sort({ date: -1, _id: -1 }).limit(300).lean();
  res.json({ balance: await acc.bankBalance(st), openingBalance: st?.openingBalance || 0, txns });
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

module.exports = r;
