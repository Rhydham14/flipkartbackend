// Builds notification events (orders, labels, auto-sales, returns, inventory alerts, unmapped SKUs, tasks)
// and dispatches remote Expo push notifications to registered mobile devices.
const { Shipment, Listing, ChangeLog, Task, PushDevice, PushSent } = require('../models');
const A = require('../models/accounts');
const acc = require('./accounts');
const autoSales = require('./autoSales');
const { istDay } = require('./digest');

const TO_PACK = ['APPROVED', 'PACKING_IN_PROGRESS'];
const READY = ['PACKED', 'READY_TO_DISPATCH'];
const DAY_MS = 864e5;
const rs = (n) => '₹' + Math.round(n || 0).toLocaleString('en-IN');

async function buildNotifications({ since } = {}) {
  const now = Date.now();
  const minWindow = now - 7 * DAY_MS;
  const parsed = since ? new Date(since) : null;
  const from = new Date(
    Math.max(parsed && !Number.isNaN(parsed.getTime()) ? parsed.getTime() : now - DAY_MS, minWindow)
  );

  const settings = await acc.getSettings();
  const accountsOn = acc.isStarted(settings);

  const [changes, listingChanges, toPack, readyToPrint, openTasks, recentSales, recentReturns, invAlerts, oosListings, unmapped] =
    await Promise.all([
      ChangeLog.find({
        kind: 'order',
        at: { $gt: from },
        $or: [{ text: /^New order/ }, { from: { $exists: true }, to: { $in: READY } }],
      })
        .sort({ at: -1 })
        .limit(40)
        .lean(),
      ChangeLog.find({
        kind: 'listing',
        at: { $gt: from },
        to: 'ACTIVE',
      })
        .sort({ at: -1 })
        .limit(30)
        .lean(),
      Shipment.countDocuments({ state: { $in: TO_PACK } }),
      Shipment.countDocuments({ state: { $in: READY } }),
      Task.find({ day: istDay(), done: { $ne: true } }).select('title priority link').lean(),
      accountsOn
        ? A.Sale.find({ source: 'auto_flipkart', voided: false, createdAt: { $gt: from } })
            .sort({ createdAt: -1 })
            .limit(30)
            .lean()
        : [],
      accountsOn
        ? A.Sale.find({ voided: true, returnId: { $exists: true, $ne: null }, updatedAt: { $gt: from } })
            .sort({ updatedAt: -1 })
            .limit(20)
            .lean()
        : [],
      accountsOn
        ? A.InventoryItem.find({
            $or: [
              { stock: { $lte: 0 } },
              { reorderLevel: { $gt: 0 }, $expr: { $lte: ['$stock', '$reorderLevel'] } },
            ],
          })
            .sort({ stock: 1 })
            .limit(20)
            .lean()
        : [],
      Listing.find({ status: 'ACTIVE', stock: { $lte: 0 } })
        .select('sku title stock syncedAt updatedAt')
        .limit(15)
        .lean(),
      accountsOn ? autoSales.getUnmappedDelivered() : { orders: [], unmappedSkus: [] },
    ]);

  const events = [];

  for (const c of changes) {
    const isNew = /^New order/.test(c.text || '');
    events.push({
      id: String(c._id),
      type: isNew ? 'new_order' : 'label_ready',
      title: isNew ? 'New order' : 'Label ready to print',
      text: isNew ? String(c.text).replace(/^New order\s*/, '') : c.text,
      at: c.at,
      link: '/orders?group=todo',
    });
  }

  for (const c of listingChanges) {
    events.push({
      id: `listing-live:${c._id}`,
      type: 'listing_live',
      title: c.from ? 'Listing passed QC & is active' : 'New active listing on Flipkart',
      text: c.text,
      at: c.at,
      link: c.ref ? `/products?q=${encodeURIComponent(c.ref)}` : '/products',
    });
  }

  for (const s of recentSales) {
    const summary = (s.items || []).map((i) => `${i.title || i.sku} ×${i.quantity}`).join(', ');
    events.push({
      id: `sale:${s._id}`,
      type: 'sale_recorded',
      title: 'Sale recorded',
      text: `${s.orderId || s.shipmentId} · ${summary} (${rs(s.amount)})`,
      at: s.createdAt || s.shippedAt,
      link: '/accounts/sales',
    });
  }

  for (const r of recentReturns) {
    events.push({
      id: `ret:${r._id}:${r.returnId}`,
      type: 'return_recorded',
      title: 'Return processed',
      text: `${r.orderId || r.shipmentId} returned & restocked (${rs(r.returnAmount || r.amount)})`,
      at: r.updatedAt || r.returnedAt || new Date(),
      link: '/accounts/sales',
    });
  }

  for (const item of invAlerts) {
    const out = (item.stock || 0) <= 0;
    events.push({
      id: `inv:${item.sku}:${item.stock}`,
      type: 'inventory_alert',
      title: out ? 'Out of stock (Accounts)' : 'Low stock alert',
      text: `${item.title || item.sku} (${item.sku}) has ${item.stock} left`,
      at: item.updatedAt || new Date(),
      link: '/accounts/inventory',
    });
  }

  for (const lst of oosListings) {
    events.push({
      id: `lst-oos:${lst.sku}`,
      type: 'inventory_alert',
      title: 'Flipkart listing out of stock',
      text: `${lst.title || lst.sku} (${lst.sku}) has 0 stock on Flipkart`,
      at: lst.syncedAt || lst.updatedAt || new Date(),
      link: '/products',
    });
  }

  if (unmapped.orders?.length > 0) {
    const skuSig = (unmapped.unmappedSkus || []).map((s) => `${s.flipkartSku}:${s.orderCount}`).join('|');
    const latest = unmapped.orders[0]?.deliveredAt || new Date();
    events.push({
      id: `unmapped:${skuSig}`,
      type: 'unmapped_sku',
      title: 'Unmapped delivered SKU',
      text: `${unmapped.orders.length} delivered order(s) need OG SKU mapping`,
      at: latest,
      link: '/accounts/sales?tab=unmapped',
    });
  }

  events.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  const rank = { high: 0, medium: 1, low: 2 };
  openTasks.sort((a, b) => (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1));

  return {
    now: new Date(now).toISOString(),
    events: events.slice(0, 60),
    pending: {
      toPack,
      readyToPrint,
      lowStock: invAlerts.length + oosListings.length,
      unmappedSkus: unmapped.orders?.length || 0,
    },
    tasks: {
      open: openTasks.length,
      high: openTasks.filter((t) => t.priority === 'high').length,
      items: openTasks.slice(0, 5).map((t) => ({ title: t.title, priority: t.priority, link: t.link || '/tasks' })),
    },
  };
}

async function dispatchPendingPushes() {
  const devices = await PushDevice.find().select('token').lean();
  if (!devices.length) return { sent: 0 };

  const feed = await buildNotifications({ since: new Date(Date.now() - 2 * 60 * 60 * 1000) });
  const events = feed.events || [];
  if (!events.length) return { sent: 0 };

  const keys = events.map((e) => e.id);
  const already = new Set((await PushSent.find({ key: { $in: keys } }).select('key').lean()).map((x) => x.key));
  const fresh = events.filter((e) => !already.has(e.id));
  if (!fresh.length) return { sent: 0 };

  await PushSent.insertMany(
    fresh.map((e) => ({ key: e.id, at: new Date() })),
    { ordered: false }
  ).catch(() => {});

  const tokens = devices.map((d) => d.token).filter((t) => /^ExponentPushToken\[|^ExpoPushToken\[/.test(t));
  if (!tokens.length) return { sent: 0 };

  const messages = [];
  for (const ev of fresh.slice(0, 10)) {
    for (const to of tokens) {
      messages.push({
        to,
        sound: 'default',
        priority: 'high',
        title: ev.title,
        body: ev.text,
        channelId: 'seller-hub-alerts',
        data: { link: ev.link, type: ev.type, id: ev.id },
      });
    }
  }

  let sent = 0;
  const deadTokens = [];
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const resp = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(chunk),
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (resp?.ok) {
      sent += chunk.length;
      const body = await resp.json().catch(() => null);
      const receipts = Array.isArray(body?.data) ? body.data : [];
      receipts.forEach((r, idx) => {
        if (r?.status === 'error' && r?.details?.error === 'DeviceNotRegistered' && chunk[idx]?.to) {
          deadTokens.push(chunk[idx].to);
        }
      });
    }
  }
  if (deadTokens.length) {
    await PushDevice.deleteMany({ token: { $in: [...new Set(deadTokens)] } }).catch(() => {});
  }

  return { sent };
}

async function sendTestPush() {
  const devices = await PushDevice.find().select('token').lean();
  const tokens = devices.map((d) => d.token).filter((t) => /^ExponentPushToken\[|^ExpoPushToken\[/.test(t));
  if (!tokens.length) return { sent: 0, devices: 0 };
  const chunk = tokens.map((to) => ({
    to,
    sound: 'default',
    priority: 'high',
    title: 'Seller Hub Pro — Test notification',
    body: 'Device notifications are active for orders, sales, and Flipkart QC-passed listings.',
    channelId: 'seller-hub-alerts',
    data: { link: '/products', type: 'listing_live' },
  }));
  const resp = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(chunk),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  return { sent: resp?.ok ? chunk.length : 0, devices: tokens.length };
}

module.exports = { buildNotifications, dispatchPendingPushes, sendTestPush };
