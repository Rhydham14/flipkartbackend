const express = require('express');
const { GeminiConfig, InventoryItem, Sale, Expense } = require('../models/accounts');
const acc = require('../lib/accounts');
const gem = require('../lib/gemini');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message }));

r.get('/status', wrap(async (req, res) => {
  const c = await GeminiConfig.findOne({ key: 'default' }).lean();
  res.json({
    configured: !!c?.apiKeyEnc,
    textModel: c?.textModel,
    imageModel: c?.imageModel,
    textModels: c?.textModels || [],
    imageModels: c?.imageModels || [],
    verifiedAt: c?.verifiedAt,
  });
}));

r.post('/key', wrap(async (req, res) => {
  const apiKey = String(req.body?.apiKey || '').trim();
  if (apiKey.length < 20) return res.status(400).json({ error: 'That does not look like a Gemini API key.' });
  const c = await gem.saveKey(apiKey);
  res.json({ ok: true, textModel: c.textModel, imageModel: c.imageModel, textModels: c.textModels, imageModels: c.imageModels });
}));

r.post('/models', wrap(async (req, res) => {
  const c = await GeminiConfig.findOne({ key: 'default' });
  if (!c) return res.status(412).json({ error: 'Add your Gemini API key first.' });
  if (req.body?.textModel && c.textModels.includes(req.body.textModel)) c.textModel = req.body.textModel;
  if (req.body?.imageModel && c.imageModels.includes(req.body.imageModel)) c.imageModel = req.body.imageModel;
  await c.save();
  res.json({ ok: true });
}));

r.delete('/key', wrap(async (req, res) => {
  await GeminiConfig.deleteMany({});
  res.json({ ok: true });
}));

// Compact summary of standalone Accounts data, only sent when the user enables "Include my accounts data".
async function accountsSummary() {
  const from = new Date(Date.now() - 30 * 864e5);
  const to = new Date();
  const [st, data, items, recentSales, expenses] = await Promise.all([
    acc.getSettings(),
    acc.collect(from, to),
    InventoryItem.find().select('sku title stock costPrice bankSettlement reorderLevel').lean(),
    Sale.find().sort({ shippedAt: -1 }).limit(8).select('orderId shippedAt amount fee voided').lean(),
    Expense.find({ date: { $gte: from, $lte: to } }).select('category amount').lean(),
  ]);
  if (!acc.isStarted(st)) return 'Accounts have not been started yet.';
  const balance = await acc.bankBalance(st);
  const sum = acc.summarize(data);
  const low = items.filter((i) => i.stock <= 0 || (i.reorderLevel > 0 && i.stock <= i.reorderLevel));
  const expByCat = {};
  expenses.forEach((e) => { expByCat[e.category || 'Other'] = Math.round((expByCat[e.category || 'Other'] || 0) + (e.amount || 0)); });
  const lines = [
    `Bank balance: ₹${Math.round(balance)} (opening: ₹${Math.round(st.openingBalance || 0)})`,
    `Last 30 days P&L: Sales ₹${Math.round(sum.revenue)} (${sum.orders} sales), COGS ₹${Math.round(sum.cogs)}, Fees ₹${Math.round(sum.fees)}, Expenses ₹${Math.round(sum.expenses)}, Returns ₹${Math.round(sum.returnsAndPenalties)}, Net Profit ₹${Math.round(sum.netProfit)}`,
    `Inventory SKUs (${items.length}): ${items.slice(0, 15).map((i) => `${i.sku}="${String(i.title || '').slice(0, 35)}" stock=${i.stock} cost=₹${i.costPrice || 0} settle=₹${i.bankSettlement || 0}`).join('; ')}`,
  ];
  if (low.length) lines.push(`Low/out of stock: ${low.map((i) => `${i.sku}=${i.stock}`).join(', ')}`);
  if (Object.keys(expByCat).length) lines.push(`Expenses by category (30d): ${Object.entries(expByCat).map(([k, v]) => `${k}=₹${v}`).join(', ')}`);
  if (recentSales.length) {
    lines.push(`Recent sales: ${recentSales.map((s) => `${s.shippedAt ? s.shippedAt.toISOString().slice(0, 10) : '?'} ${s.orderId || ''} ₹${Math.round(s.amount || 0)}${s.voided ? ' (returned)' : ''}`).join('; ')}`);
  }
  return lines.join('\n').slice(0, 5000);
}

const SYSTEM = `You are the accounting assistant inside "Accounts Pro", a simple bookkeeping app for an Indian seller.
Use simple words and short answers. Use Indian rupees (₹). Be practical and honest.
Never invent numbers or facts about their books. If accounts data was not provided below, say you do not have it and tell them to switch on "Include my accounts data".`;

r.post('/chat', wrap(async (req, res) => {
  const messages = (req.body?.messages || []).filter((m) => m && m.text).slice(-20);
  if (!messages.length) return res.status(400).json({ error: 'Type a question first.' });
  let system = SYSTEM;
  if (req.body?.includeStore) system += '\n\nACCOUNTS DATA:\n' + (await accountsSummary());
  res.json(await gem.chat({ messages, system }));
}));

const ASPECT = { '1:1': 'square (1:1)', '4:5': 'portrait (4:5)', '16:9': 'wide landscape (16:9)', '9:16': 'tall vertical (9:16)' };
r.post('/image', wrap(async (req, res) => {
  const prompt = String(req.body?.prompt || '').trim();
  if (prompt.length < 3) return res.status(400).json({ error: 'Describe the image you want.' });
  const aspect = ASPECT[req.body?.aspect] || ASPECT['1:1'];
  const full = `${prompt}\n\nFormat: ${aspect} image. Do not add any text, watermarks or logos unless asked.`;
  res.json(await gem.image({ prompt: full }));
}));

module.exports = r;
