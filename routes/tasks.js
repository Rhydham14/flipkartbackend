const express = require('express');
const { Task } = require('../models');
const tasks = require('../lib/tasks');
const { istDay } = require('../lib/digest');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message }));
const fail = (status, message) => Object.assign(new Error(message), { status });

r.get('/', wrap(async (req, res) => res.json(await tasks.today())));

// For the menu badge and the dashboard: how many open tasks, and how many are urgent.
r.get('/count', wrap(async (req, res) => {
  const t = await tasks.today();
  const open = t.tasks.filter((x) => !x.done);
  res.json({ open: open.length, high: open.filter((x) => x.priority === 'high').length, total: t.tasks.length });
}));

// Ask Gemini to read the whole store and plan today.
r.post('/generate', wrap(async (req, res) => {
  if (!(await tasks.geminiReady())) throw fail(412, 'Add your Gemini key in Settings first.');
  try {
    const out = await tasks.generateAi();
    res.json({ ok: true, ...out });
  } catch (e) {
    const { SyncState } = require('../models');
    await SyncState.updateOne({ key: 'default' }, { $set: { tasksAiError: String(e.message).slice(0, 300) } }, { upsert: true });
    throw e;
  }
}));

// Add your own task for today.
r.post('/', wrap(async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 100);
  if (!title) throw fail(400, 'Write the task first.');
  const task = await Task.create({
    day: istDay(), key: 'me:' + Date.now(), title, detail: String(b.detail || '').trim().slice(0, 400), source: 'me', area: 'other',
    where: b.where === 'hub' ? 'hub' : 'app', priority: ['high', 'medium', 'low'].includes(b.priority) ? b.priority : 'medium',
  });
  res.json(task);
}));

r.patch('/:id', wrap(async (req, res) => {
  const done = !!req.body?.done;
  const t = await Task.findByIdAndUpdate(req.params.id, { $set: { done, doneAt: done ? new Date() : null, autoResolved: false } }, { new: true });
  if (!t) throw fail(404, 'Task not found.');
  res.json(t);
}));

r.delete('/:id', wrap(async (req, res) => {
  const t = await Task.findById(req.params.id);
  if (!t) throw fail(404, 'Task not found.');
  if (t.source !== 'me') throw fail(400, 'Only tasks you added yourself can be deleted. Tick the others as done instead.');
  await t.deleteOne();
  res.json({ ok: true });
}));

module.exports = r;
