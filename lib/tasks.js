// Today's tasks.
//  - "rule" tasks are worked out directly from your saved Flipkart data. They appear when the situation exists and are
//    marked resolved automatically when it no longer does.
//  - "ai" tasks are planned by Gemini after reading a summary of the whole store, once a day or when you ask.
//  - "me" tasks are ones you add yourself.
const { Task, SyncState, GeminiConfig } = require('../models');
const { buildDigest, istDay, TODO } = require('./digest');
const gem = require('./gemini');

const HUB = require('../config').flipkartSellerHubUrl;
const AREAS = ['orders', 'returns', 'stock', 'listings', 'pricing', 'growth', 'research', 'account', 'other'];
const LINKS = ['/', '/orders', '/orders?sla=overdue', '/orders?sla=due24', '/orders?group=todo', '/returns', '/products', '/suggestions', '/traffic', '/settings'];
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ---------- tasks computed from data ----------
function ruleTasks(d) {
  const t = [];
  const add = (key, title, detail, extra) => t.push({ key, title, detail, source: 'rule', where: 'app', ...extra });

  const todo = d.ordersToHandle;
  const late = todo.filter((o) => o.hoursUntilDispatchDeadline !== null && o.hoursUntilDispatchDeadline < 0);
  const soon = todo.filter((o) => o.hoursUntilDispatchDeadline !== null && o.hoursUntilDispatchDeadline >= 0 && o.hoursUntilDispatchDeadline < 24);
  const rest = todo.filter((o) => ['APPROVED', 'PACKING_IN_PROGRESS'].includes(o.state) && !late.includes(o) && !soon.includes(o));

  if (late.length) add('late', `Send ${plural(late.length, 'order')} that ${late.length === 1 ? 'is' : 'are'} already late`, 'Late dispatch can hurt your seller rating. Pack and hand these over first.', { area: 'orders', priority: 'high', link: '/orders?sla=overdue', evidence: late.slice(0, 4).map((o) => `${o.order} (${Math.abs(o.hoursUntilDispatchDeadline)}h late)`).join(', ') });
  if (soon.length) add('due24', `Send ${plural(soon.length, 'order')} due within 24 hours`, 'These must leave today to stay on time.', { area: 'orders', priority: 'high', link: '/orders?sla=due24', evidence: soon.slice(0, 4).map((o) => `${o.order} (${o.hoursUntilDispatchDeadline}h left)`).join(', ') });
  if (rest.length) add('pack', `Pack ${plural(rest.length, 'new order')}`, 'New orders waiting to be packed.', { area: 'orders', priority: 'medium', link: '/orders?group=todo', evidence: rest.slice(0, 4).map((o) => o.order).join(', ') });

  const packed = todo.filter((o) => o.state === 'PACKED');
  if (packed.length) add('ready', `Mark ${plural(packed.length, 'packed order')} ready for pickup`, 'Packed but not yet marked ready, so the courier will not collect them.', { area: 'orders', priority: 'high', link: '/orders?group=todo', evidence: packed.slice(0, 4).map((o) => o.order).join(', ') });
  const handover = todo.filter((o) => o.state === 'READY_TO_DISPATCH');
  if (handover.length) add('handover', `Hand ${plural(handover.length, 'order')} to the courier`, 'Ready for pickup. Print the courier manifest from Orders if you use one.', { area: 'orders', priority: 'medium', link: '/orders', evidence: handover.slice(0, 4).map((o) => o.order).join(', ') });
  const failed = todo.filter((o) => o.state === 'FORM_FAILED');
  if (failed.length) add('formfailed', `Fix ${plural(failed.length, 'order')} whose label form failed`, 'Flipkart could not create the label for these orders.', { area: 'orders', priority: 'high', link: '/orders?group=todo', evidence: failed.slice(0, 4).map((o) => o.order).join(', ') });

  const openRet = d.returns.filter((r) => !/complete|closed|reject|cancel|refund/i.test(r.status || ''));
  if (openRet.length) add('returns', `Review ${plural(openRet.length, 'open return')}`, 'Customer returns that still need your action.', { area: 'returns', priority: 'high', link: '/returns', evidence: openRet.slice(0, 3).map((r) => `${r.product} (${String(r.status || '').toLowerCase().replace(/_/g, ' ')})`).join(', ') });

  const live = d.listings.filter((l) => l.status === 'ACTIVE');
  const oos = live.filter((l) => l.stock === 0);
  const running = live.filter((l) => l.stock > 0 && l.unitsSoldLast30Days > 0 && l.stock < l.unitsSoldLast30Days); // less left than sold in the last 30 days
  if (oos.length) add('oos', `Restock ${plural(oos.length, 'product')} that ${oos.length === 1 ? 'is' : 'are'} live with zero stock`, 'Live listings with no stock lose ranking and miss sales.', { area: 'stock', priority: 'high', link: '/products', evidence: oos.slice(0, 5).map((l) => l.sku).join(', ') });
  if (running.length) add('lowstock', `Restock ${plural(running.length, 'product')} with less stock than sold last month`, 'Stock left is lower than the units sold in the last 30 days.', { area: 'stock', priority: 'medium', link: '/products', evidence: running.slice(0, 5).map((l) => `${l.sku} (${l.stock} left, ${l.unitsSoldLast30Days} sold in 30 days)`).join(', ') });

  const sf = d.salesFacts;
  if (sf && sf.activeListingsWithNoOrdersInLast30Days > 0) {
    const n = sf.activeListingsWithNoOrdersInLast30Days;
    const names = sf.skusWithNoOrdersInLast30Days.slice(0, 6).join(', ') + (n > 6 ? ` and ${n - 6} more` : '');
    const since = sf.daysSinceLastOrder;
    add('nosales30', `${plural(n, 'live product')} had no orders in the last 30 days`, `${names}. ${since === null ? '' : `The last order was ${since} day${since === 1 ? '' : 's'} ago. `}Look at these products' price, stock and status in the app.`, { area: 'listings', priority: since !== null && since >= 7 ? 'medium' : 'low', link: '/products', evidence: `${n} of ${sf.activeListings} live products, 0 orders in 30 days` });
  }

  if (d.syncStatus.problem) add('syncerr', 'Check the Flipkart connection', 'The last automatic check from Flipkart reported a problem, so some data may be out of date.', { area: 'account', priority: 'medium', link: '/settings', evidence: String(d.syncStatus.problem).slice(0, 140) });

  const days = d.trafficReport ? Math.floor((Date.now() - new Date(d.trafficReport.importedAt)) / 864e5) : null;
  if (days === null || days >= 7) add('traffic', 'Download the latest traffic report from Seller Hub', days === null ? 'No traffic report has been imported yet.' : `The last report is ${days} days old.`, { area: 'growth', priority: 'low', where: 'hub', link: '/traffic', evidence: days === null ? 'No report imported' : `Imported ${days} days ago` });

  return t;
}

const RULE_KEYS = ['nosales30', 'late', 'due24', 'pack', 'ready', 'handover', 'formfailed', 'returns', 'oos', 'lowstock', 'syncerr', 'traffic'];

// Create today's rule tasks, keep what you ticked, and mark tasks resolved when their situation has gone away.
async function syncRuleTasks(day, digest) {
  const wanted = ruleTasks(digest);
  await Task.deleteMany({ day, source: 'rule', key: { $nin: RULE_KEYS } }); // tasks from rules that no longer exist
  const keys = new Set(wanted.map((x) => x.key));
  for (const w of wanted) {
    const old = await Task.findOne({ day, key: w.key });
    if (!old) await Task.create({ day, ...w });
    else {
      const set = { title: w.title, detail: w.detail, evidence: w.evidence, priority: w.priority, link: w.link, area: w.area };
      if (old.autoResolved) Object.assign(set, { done: false, doneAt: null, autoResolved: false }); // the problem came back
      await Task.updateOne({ _id: old._id }, { $set: set });
    }
  }
  await Task.updateMany({ day, source: 'rule', key: { $nin: [...keys] }, done: false }, { $set: { done: true, doneAt: new Date(), autoResolved: true } });
}

// ---------- tasks planned by Gemini ----------
const SYSTEM = `You plan the working day for a small Indian Flipkart seller. You are given DATA: a summary of their store taken from Flipkart (orders, deadlines, returns, listings, stock, sales, recent changes, sync status).

Write only REAL tasks for today. A task is real only when DATA shows a specific order, return or product that needs action today:
  - an order with a dispatch deadline that is late or within 24 hours, or an order stuck in a state that needs action
  - an open return that needs a decision
  - a live product (status ACTIVE) with zero stock, or with less stock than it sold in the last 30 days
  - something that went wrong in recentChanges (for example a live product that became inactive or lost stock, or a new order that has not been handled)
  - a seller cancellation in the last 3 days
  - a sync or account problem in syncStatus
  - a new-product opportunity: when popularOnFlipkartInYourCategories is present and the seller's own products are not selling (most live products have no orders in the last 30 days, see salesFacts), or when it lists a clearly popular product the seller does not sell. Make ONE task, priority "medium" if most live products have no recent orders, otherwise "low". Name up to 3 of those products with their FSN, price, rating and rating count exactly as in DATA, and say only that they are the most-rated in the seller's own categories (never call them bestsellers or trending, and never say it will improve sales). If a product has ratingsGained and daysTracked, quote them. Tell the seller they can map the best one with Map listing, and set link to "/products?map=<FSN>" using that FSN.
  - a RESEARCH opportunity: when researchLeads is present. Every lead there has MEASURED growth: the products were tracked by the app on several days and their customer rating counts really rose (totalNewRatingsAcrossThem, and ratingsGained over daysTracked for each product). Make ONE task for EACH lead (up to 3), area "research", priority "low". Quote the exact measured numbers (new ratings and days tracked) plus the product count and middle price from the lead. Say what to look into (supplier cost, margin, packaging). Describe it only as "ratings rising", never as trending, bestselling or a sales opportunity, and never promise or imply that it will sell or improve sales. Use where "other" and set link to "/products?map=<FSN>" using the first mostRated FSN.
  - a traffic problem in trafficBySku (the seller's own uploaded report): a product with at least 200 impressions and a clickRatePercent under 2 means shoppers see it but do not click. Make ONE task per such product (or one for a few, listing them) with where "hub", saying to improve its main image and title in Seller Hub, quoting the impressions and click rate.

DO NOT create tasks about: general opinions on sales performance, vague "reviewing", "checking" or "analysing", inactive products that were switched off on purpose, changing prices or titles because of competitors, or anything that is already handled. (Image and title work is allowed only for the traffic problem above.) Never pad the list. If nothing in DATA needs action today, reply with an empty list: [].

RULES
- Use only facts in DATA. Never invent orders, SKUs, numbers or events.
- Every task must name the exact SKU, order ID, return ID, FSN or search phrase from researchLeads it is about, in the title or detail, and the "evidence" must quote the number from DATA that makes it necessary.
- "where": "other" for research the seller does outside any software (finding a supplier, checking costs). "app" if this app can do it (pack and label an order, mark ready for pickup, cancel, print labels or invoices, courier manifest, change price / stock / on-off / shipping / dispatch time / GST / package, create a listing, handle returns). "hub" only for things the app cannot do and that DATA shows are needed (for example a notice or problem reported in syncStatus).
- Priority: "high" = money or seller rating at risk today; "medium" = should be done today; "low" = can wait.
- Combine items of the same kind into one task that lists the exact SKUs or orders.
- Title: imperative, at most 80 characters. Detail: 1 or 2 plain sentences.
- "link" must be one of: ${LINKS.join(' , ')}, or "/products?map=<FSN>" for a new-product task, or null (null for hub tasks).
- "area" must be one of: ${AREAS.join(' , ')}.

Reply with ONLY a JSON array (it may be empty): [{"title":"","detail":"","evidence":"","area":"","where":"app|hub","priority":"high|medium|low","link":""}]`;

// Pull every complete {...} object out of text, even if the reply was cut off before the closing bracket.
function salvage(text) {
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}' && depth > 0 && --depth === 0 && start >= 0) { try { out.push(JSON.parse(text.slice(start, i + 1))); } catch {} start = -1; }
  }
  return out;
}

function parseTasks(text) {
  const clean = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let arr = null;
  try { arr = JSON.parse(clean); } catch {
    const m = /\[[\s\S]*\]/.exec(clean);
    try { arr = m ? JSON.parse(m[0]) : null; } catch { arr = null; }
  }
  if (arr && !Array.isArray(arr) && Array.isArray(arr.tasks)) arr = arr.tasks;
  if (!Array.isArray(arr)) arr = salvage(clean); // cut-off or oddly wrapped reply: keep what is complete
  if (!arr.length && !/\[\s*\]/.test(clean)) throw new Error('Gemini did not return a task list.');
  return arr
    .filter((x) => x && typeof x.title === 'string' && x.title.trim())
    .slice(0, 12)
    .map((x) => ({
      title: x.title.trim().slice(0, 100),
      detail: String(x.detail || '').trim().slice(0, 400),
      evidence: String(x.evidence || '').trim().slice(0, 300),
      area: AREAS.includes(x.area) ? x.area : 'other',
      where: ['hub', 'other'].includes(x.where) ? x.where : 'app',
      priority: ['high', 'medium', 'low'].includes(x.priority) ? x.priority : 'medium',
      link: x.where === 'hub' ? null : LINKS.includes(x.link) || /^\/products\?map=[A-Z0-9]{13,16}$/.test(String(x.link)) ? x.link : null,
    }));
}

// A task is kept only if it names something that really exists in the data it was planned from.
function grounded(task, digest) {
  const ids = new Set();
  digest.listings.forEach((l) => ids.add(String(l.sku).toLowerCase()));
  digest.ordersToHandle.forEach((o) => ids.add(String(o.order).toLowerCase()));
  digest.latestOrders.forEach((o) => ids.add(String(o.order).toLowerCase()));
  digest.returns.forEach((r) => ids.add(String(r.id).toLowerCase()));
  (digest.researchLeads || []).forEach((l) => { ids.add(String(l.searchPhrase).toLowerCase()); l.mostRated.forEach((p) => ids.add(String(p.fsn).toLowerCase())); });
  (digest.popularOnFlipkartInYourCategories?.categories || []).forEach((c) => c.mostRatedProductsYouDoNotSell.forEach((p) => ids.add(String(p.fsn).toLowerCase())));
  const hay = `${task.title} ${task.detail} ${task.evidence}`.toLowerCase();
  if ([...ids].some((id) => id && hay.includes(id))) return true;
  return task.area === 'account' && !!digest.syncStatus.problem; // a connection problem is grounded in the sync status itself
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60);

// Step 1: Gemini suggests product ideas close to what the seller sells (including seasonal demand), as search phrases.
// They are only ideas. Step 2 checks each one against Flipkart's real results and drops those without real demand.
const IDEAS_SYSTEM = `You help a small Indian Flipkart seller find product ideas worth researching.
You are given the seller's categories, what is selling, and today's date in India. Suggest up to 6 Flipkart search phrases (2 to 5 words each) for products that are CLOSE to what the seller already sells (same kind of buyers, similar making or sourcing), including products that tend to sell more in the next 6 weeks in India because of the season, festivals or weddings. Plain phrases a shopper would type. No brand names.
Reply with ONLY a JSON array of strings.`;

async function proposeIdeas(digest) {
  const lite = {
    today: digest.now,
    sellerProducts: digest.listings.map((l) => l.title),
    productsWithOrdersLast30Days: digest.listings.filter((l) => l.unitsSoldLast30Days > 0).map((l) => l.title),
  };
  const { text } = await gem.chat({ messages: [{ role: 'user', text: JSON.stringify(lite) }], system: IDEAS_SYSTEM, json: true });
  const clean = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const arr = JSON.parse(clean);
  return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string').map((x) => x.slice(0, 60)).slice(0, 6) : [];
}

async function generateAi() {
  const day = istDay();
  const digest = await buildDigest({ trends: true });
  let watching = null;
  try {
    const r = await require('./trends').researchLeads(await proposeIdeas(digest));
    watching = r.watching;
    if (r.leads.length) digest.researchLeads = r.leads;
  } catch { /* ideas are optional; the rest of the plan still works */ }
  const { text, model } = await gem.chat({ messages: [{ role: 'user', text: 'DATA:\n' + JSON.stringify(digest) }], system: SYSTEM, json: true });
  const list = parseTasks(text).filter((x) => grounded(x, digest)); // drop anything that does not name a real SKU, order or return
  // Replace earlier AI tasks that you have not ticked; keep the ones you finished.
  await Task.deleteMany({ day, source: 'ai', done: false });
  let added = 0;
  for (const x of list) {
    const key = 'ai:' + slug(x.title);
    if (await Task.exists({ day, key })) continue;
    await Task.create({ day, key, source: 'ai', ...x });
    added++;
  }
  const prev = (await SyncState.findOne({ key: 'default' }).lean()) || {};
  await SyncState.updateOne({ key: 'default' }, { $set: { tasksAiDay: day, tasksAiAt: new Date(), tasksAiError: '', tasksAiModel: model, tasksAiCount: list.length, ...(watching !== null ? { tasksAiWatching: watching } : {}), tasksAiRuns: prev.tasksAiDay === day ? (prev.tasksAiRuns || 0) + 1 : 1 } }, { upsert: true });
  return { added, found: list.length, model };
}

async function geminiReady() {
  return !!(await GeminiConfig.exists({ key: 'default', apiKeyEnc: { $exists: true, $ne: null } }));
}

/**
 * Called by the scheduler every minute. Plans the day with Gemini:
 *  - once each morning (after 7 am India time), and
 *  - again whenever something changed at Flipkart since the last plan (at most every 20 minutes, 12 times a day).
 * A failed attempt is retried after 30 minutes.
 */
async function maybeDailyAi() {
  const day = istDay();
  const hour = Number(new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(11, 13));
  if (!(await geminiReady())) return;
  const st = (await SyncState.findOne({ key: 'default' }).lean()) || {};
  if (st.tasksAiTryAt && Date.now() - new Date(st.tasksAiTryAt) < 30 * 60e3 && st.tasksAiError) return;

  const plannedToday = st.tasksAiDay === day && st.tasksAiAt;
  if (!plannedToday) {
    if (hour < 7) return;
  } else {
    if (Date.now() - new Date(st.tasksAiAt) < 20 * 60e3) return;
    if ((st.tasksAiRuns || 0) >= 12) return;
    const { ChangeLog } = require('../models');
    if (!(await ChangeLog.exists({ at: { $gt: st.tasksAiAt } }))) return; // nothing new to plan around
  }
  await SyncState.updateOne({ key: 'default' }, { $set: { tasksAiTryAt: new Date() } }, { upsert: true });
  try { await generateAi(); } catch (e) { await SyncState.updateOne({ key: 'default' }, { $set: { tasksAiError: String(e.message).slice(0, 300) } }); }
}

const RANK = { high: 0, medium: 1, low: 2 };
async function today() {
  const day = istDay();
  await syncRuleTasks(day, await buildDigest());
  const rows = await Task.find({ day }).lean();
  rows.sort((a, b) => Number(a.done) - Number(b.done) || RANK[a.priority] - RANK[b.priority] || String(a.createdAt).localeCompare(String(b.createdAt)));
  const st = (await SyncState.findOne({ key: 'default' }).lean()) || {};
  return {
    day, tasks: rows, hubUrl: HUB,
    ai: { configured: await geminiReady(), at: st.tasksAiDay === day ? st.tasksAiAt : null, count: st.tasksAiDay === day ? st.tasksAiCount ?? null : null, watching: st.tasksAiWatching ?? 0, error: st.tasksAiError || null, model: st.tasksAiModel || null },
  };
}

module.exports = { parseTasks, grounded, today, generateAi, maybeDailyAi, syncRuleTasks, ruleTasks, geminiReady };
