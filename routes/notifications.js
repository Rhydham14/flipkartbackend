// Feeds the notification bell: new orders, orders ready to print a label for, and today's open tasks.
// Everything comes from data the sync already saved, so this never calls Flipkart.
const express = require('express');
const { Shipment, ChangeLog, Task } = require('../models');
const { istDay } = require('../lib/digest');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message }));

const TO_PACK = ['APPROVED', 'PACKING_IN_PROGRESS'];
const READY = ['PACKED', 'READY_TO_DISPATCH']; // a label can be printed from here
const DAY_MS = 864e5;

// ?since=<ISO time>: only events after it (default: last 24 hours, never more than 7 days back).
r.get('/', wrap(async (req, res) => {
  const now = Date.now();
  const asked = new Date(String(req.query.since || ''));
  const since = new Date(Math.max(Number.isNaN(asked.getTime()) ? now - DAY_MS : asked.getTime(), now - 7 * DAY_MS));

  const [changes, toPack, readyToPrint, openTasks] = await Promise.all([
    ChangeLog.find({
      kind: 'order',
      at: { $gt: since },
      $or: [{ text: /^New order/ }, { from: { $exists: true }, to: { $in: READY } }],
    }).sort({ at: -1 }).limit(50).lean(),
    Shipment.countDocuments({ state: { $in: TO_PACK } }),
    Shipment.countDocuments({ state: { $in: READY } }),
    Task.find({ day: istDay(), done: { $ne: true } }).select('title priority link').lean(),
  ]);

  const events = changes.map((c) => {
    const isNew = /^New order/.test(c.text || '');
    return {
      id: String(c._id),
      type: isNew ? 'new_order' : 'label_ready',
      title: isNew ? 'New order' : 'Label ready to print',
      text: isNew ? String(c.text).replace(/^New order\s*/, '') : c.text,
      at: c.at,
      link: '/orders?group=todo',
    };
  });

  const rank = { high: 0, medium: 1, low: 2 };
  openTasks.sort((a, b) => (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1));
  res.json({
    now: new Date(now).toISOString(),
    events,
    pending: { toPack, readyToPrint },
    tasks: {
      open: openTasks.length,
      high: openTasks.filter((t) => t.priority === 'high').length,
      items: openTasks.slice(0, 5).map((t) => ({ title: t.title, priority: t.priority, link: t.link || '/tasks' })),
    },
  });
}));

module.exports = r;
