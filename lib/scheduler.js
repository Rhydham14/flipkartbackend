// Keeps the database in step with Flipkart on its own, with no browser open.
//   every minute      : orders still to handle (all time), recent shipped/delivered/cancelled, returns, all listings
//   every 15 minutes  : every order and return from the last 90 days
//   once at the start, then daily : the whole history of orders and returns, so nothing is ever left out
// Only records that actually changed are written, and each change is added to the activity feed.
// If Flipkart answers "too many requests" the schedule slows down by itself, then speeds up again.
const { Credential, SyncState } = require('../models');
const { syncShipments, syncReturns, syncListings, fillImages } = require('./sync');

const { scheduler: S } = require('../config');
const EVERY_MS = S.everyMs;
const RECENT_EVERY_MS = S.recentEveryMs;
const ALL_EVERY_MS = S.allEveryMs;
const MAX_BACKOFF_MS = S.maxBackoffMs;

let timer = null;
let inflight = null;
let delay = EVERY_MS;
let lastRecentAt = 0;
const live = { running: false, startedAt: null, scope: null };

async function runCycle({ scope, trigger = 'schedule' } = {}) {
  if (inflight) return inflight; // one cycle at a time; callers share the result
  inflight = (async () => {
    const prev = (await SyncState.findOne({ key: 'default' }).lean()) || {};
    // Which level of checking is due?
    let level = scope;
    if (!level) {
      if (!prev.lastAllAt || Date.now() - new Date(prev.lastAllAt) >= ALL_EVERY_MS) level = 'all';
      else if (Date.now() - lastRecentAt >= RECENT_EVERY_MS) level = 'recent';
      else level = 'fast';
    }
    // Loading history for the first time must not flood the activity feed.
    const quiet = level === 'all' && !prev.backfillDoneAt;

    live.running = true;
    live.startedAt = new Date();
    live.scope = level;
    const out = {};
    let rateLimited = false;
    try {
      out.orders = await syncShipments({ scope: level, quiet });
      out.returns = await syncReturns({ scope: level, quiet });
      out.listings = await syncListings({ quiet });

      const errors = [...out.orders.errors, ...out.returns.errors, ...out.listings.errors];
      rateLimited = errors.some((e) => e.status === 429);
      const changed = (out.orders.changed || 0) + (out.returns.changed || 0) + (out.listings.changed || 0);
      const set = {
        lastRunAt: new Date(),
        lastTrigger: trigger,
        lastScope: level,
        lastResult: {
          orders: { checked: out.orders.checked, changed: out.orders.changed },
          returns: { checked: out.returns.checked, changed: out.returns.changed },
          listings: { checked: out.listings.checked, changed: out.listings.changed },
        },
        lastError: errors.length ? `${errors[0].type || 'sync'}: ${errors[0].message}`.slice(0, 300) : '',
        errorCount: errors.length,
      };
      if (changed > 0) { set.lastChangeAt = new Date(); set.lastChangeCount = changed; }
      if (level === 'recent' || level === 'all') lastRecentAt = Date.now();
      // Only count a history load as done when it finished without errors.
      if (level === 'all' && !errors.length) {
        set.lastAllAt = new Date();
        if (!prev.backfillDoneAt) {
          set.backfillDoneAt = new Date();
          set.backfillTotals = { orders: out.orders.checked, returns: out.returns.checked, listings: out.listings.checked };
        }
      }
      await SyncState.updateOne({ key: 'default' }, { $set: set, $inc: { runs: 1 } }, { upsert: true });
      if (out.listings.changed || !prev.verticalsBackfilledAt) {
        fillImages()
          .then(() => SyncState.updateOne({ key: 'default' }, { $set: { verticalsBackfilledAt: new Date() } }))
          .catch(() => {});
      }
      out.autoSales = await require('./autoSales').syncFlipkartToAccounts().catch((e) => {
        console.error('[autoSales]', e.message);
        return { error: e.message };
      });
      require('./notifications').dispatchPendingPushes().catch(() => {});
    } catch (e) {
      rateLimited = e.status === 429;
      await SyncState.updateOne({ key: 'default' }, { $set: { lastRunAt: new Date(), lastError: String(e.message).slice(0, 300), errorCount: 1 } }, { upsert: true });
      out.error = e.message;
    } finally {
      live.running = false;
      live.scope = null;
    }
    delay = rateLimited ? Math.min(delay * 2, MAX_BACKOFF_MS) : EVERY_MS;
    return out;
  })().finally(() => { inflight = null; });
  return inflight;
}

async function tick() {
  try {
    if (await Credential.exists({ key: 'default' })) {
      await runCycle();
      require('./trends').dailySnapshot().catch(() => {}); // record today's public numbers (once a day, in the background)
      await require('./tasks').maybeDailyAi().catch((e) => console.error('[tasks]', e.message)); // plan today's tasks once a day
    }
  } catch (e) {
    console.error('[scheduler]', e.message);
  }
  timer = setTimeout(tick, delay);
}

function start() {
  if (timer) return;
  timer = setTimeout(tick, 3000); // first check shortly after the server starts
  console.log('Auto-sync on: checking Flipkart every ' + EVERY_MS / 1000 + 's');
}

async function status() {
  const s = (await SyncState.findOne({ key: 'default' }).lean()) || {};
  return { ...s, running: live.running, runningScope: live.scope, everyMs: delay, slowedDown: delay > EVERY_MS };
}

module.exports = { start, runCycle, status };
