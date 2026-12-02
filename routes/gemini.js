const express = require('express');
const { GeminiConfig, Listing, Shipment, Advice } = require('../models');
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

// Compact, customer-free snapshot of the store, only sent when the seller turns "Include my store data" on.
async function storeSummary() {
  const since = new Date(Date.now() - 30 * 864e5);
  const [byStatus, top, low, orders, advice, recent] = await Promise.all([
    Listing.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    Shipment.aggregate([
      { $match: { orderDate: { $gte: since }, state: { $ne: 'CANCELLED' } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.sku', title: { $first: '$items.title' }, units: { $sum: '$items.quantity' }, revenue: { $sum: '$items.price' } } },
      { $sort: { revenue: -1 } },
      { $limit: 5 },
    ]),
    Listing.find({ status: 'ACTIVE', stock: { $lte: 10 } }).select('sku title stock').limit(8).lean(),
    Shipment.aggregate([
      { $match: { orderDate: { $gte: since } } },
      { $group: { _id: '$state', n: { $sum: 1 }, amount: { $sum: '$amount' } } },
    ]),
    Advice.find().select('sku title price suggestions').limit(16).lean(),
    Shipment.find().sort({ orderDate: -1 }).limit(8).select('orderIds orderDate state amount items').lean(),
  ]);
  const lines = [];
  lines.push('Listings by status: ' + byStatus.map((s) => `${s._id}=${s.n}`).join(', '));
  lines.push('Orders in last 30 days by state: ' + (orders.map((s) => `${s._id}=${s.n} (₹${Math.round(s.amount)})`).join(', ') || 'none'));
  if (recent.length) {
    lines.push(
      'Most recent orders (newest first): ' +
        recent.map((o) => `${o.orderDate ? o.orderDate.toISOString().slice(0, 10) : '?'} ${o.state} ${(o.items || []).map((i) => `${i.sku} x${i.quantity}`).join('+')} ₹${Math.round(o.amount || 0)}`).join('; ')
    );
  }
  if (top.length) lines.push('Top products (30 days): ' + top.map((t) => `${t._id} "${String(t.title).slice(0, 50)}" ${t.units} units ₹${Math.round(t.revenue)}`).join('; '));
  if (low.length) lines.push('Low stock: ' + low.map((l) => `${l.sku}=${l.stock}`).join(', '));
  const tips = advice.flatMap((a) => (a.suggestions || []).filter((s) => ['warn', 'tip'].includes(s.level)).slice(0, 2).map((s) => `${a.sku}: ${s.area}: ${s.text}`)).slice(0, 12);
  if (tips.length) lines.push('Current app suggestions:\n- ' + tips.join('\n- '));
  return lines.join('\n').slice(0, 5000);
}

const SYSTEM = `You are the assistant inside "Seller Hub Pro", a dashboard for a small Indian Flipkart seller who is not technical.
Use simple words and short answers. Use Indian rupees (₹). Be practical and honest.
You cannot change anything in their Flipkart account; they make changes in the app or in Seller Hub.
Never invent numbers or facts about their store. If store data was not provided below, say you do not have it and tell them to switch on "Include my store data".
When writing product titles or descriptions, follow normal Flipkart listing practice and never make claims the seller cannot support.`;

r.post('/chat', wrap(async (req, res) => {
  const messages = (req.body?.messages || []).filter((m) => m && m.text).slice(-20);
  if (!messages.length) return res.status(400).json({ error: 'Type a question first.' });
  let system = SYSTEM;
  if (req.body?.includeStore) system += '\n\nSTORE DATA (from the seller\'s own account, no customer details):\n' + (await storeSummary());
  res.json(await gem.chat({ messages, system }));
}));

const ASPECT = { '1:1': 'square (1:1)', '4:5': 'portrait (4:5)', '16:9': 'wide landscape (16:9)', '9:16': 'tall vertical (9:16)' };
r.post('/image', wrap(async (req, res) => {
  const prompt = String(req.body?.prompt || '').trim();
  if (prompt.length < 3) return res.status(400).json({ error: 'Describe the image you want.' });
  const aspect = ASPECT[req.body?.aspect] || ASPECT['1:1'];
  let reference;
  if (req.body?.sku) {
    const l = await Listing.findOne({ sku: req.body.sku }).select('imageUrl').lean();
    if (l?.imageUrl) {
      const url = l.imageUrl.replace('/image/200/200/', '/image/416/416/');
      const resp = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (resp.ok) reference = { mimeType: resp.headers.get('content-type') || 'image/jpeg', data: Buffer.from(await resp.arrayBuffer()).toString('base64') };
    }
  }
  const full = `${prompt}\n\nFormat: ${aspect} image. ${reference ? 'Use the attached photo as the product reference and keep the product itself looking exactly the same.' : ''} Do not add any text, watermarks or logos unless asked.`;
  res.json(await gem.image({ prompt: full, reference }));
}));

module.exports = r;
