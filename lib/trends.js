// "What is popular in my categories that I do not sell yet?"
// Uses Flipkart's public search results for the seller's own product categories (the same saved searches the Suggestions
// page uses). Demand is judged by how many customers rated each product: a real, public signal, though not a sales figure.
const { Listing, MarketSnapshot, WatchQuery } = require('../models');
const adv = require('./advisor');

const tokens = (q) => new Set(String(q).split(/\s+/).filter(Boolean));

/** Group the seller's listings into a few product categories, each described by a search phrase. */
async function niches(max = 4) {
  const listings = await Listing.find().select('title status').lean();
  const brand = adv.sellerBrand(listings);
  const count = new Map();
  for (const l of listings) {
    const q = adv.queryFor(l.title, brand);
    if (q) count.set(q, (count.get(q) || 0) + 1);
  }
  const picked = [];
  for (const [q, n] of [...count.entries()].sort((a, b) => b[1] - a[1])) {
    const t = tokens(q);
    const same = picked.find((p) => [...t].filter((w) => p.tokens.has(w)).length >= 2); // already covered by a similar phrase
    if (same) same.listings += n;
    else picked.push({ query: q, tokens: t, listings: n });
  }
  return { brand, niches: picked.sort((a, b) => b.listings - a.listings).slice(0, max) };
}

/** Most-rated products in each of your categories that you do not already sell. */
async function trendingInYourNiche({ perNiche = 3 } = {}) {
  const [{ brand, niches: list }, listings] = await Promise.all([niches(), Listing.find().select('productId').lean()]);
  const own = new Set(listings.map((l) => l.productId));
  const out = [];
  for (const n of list) {
    let items;
    try { items = await adv.market(n.query); } catch { continue; } // search failed: skip this category
    const want = adv.tokens(n.query);
    const related = (c) => { const t = new Set(adv.tokens(c.title)); const w = [...new Set(want)]; return w.filter((x) => t.has(x)).length >= Math.max(2, Math.ceil(w.length * 0.6)); }; // most of your category words must appear
    const picks = items
      .filter(related) // must really be the same kind of product
      .filter((c) => c.pid && !own.has(c.pid) && !(brand && String(c.brand || c.title).toLowerCase().includes(brand)))
      .filter((c) => c.ratingCount > 0 && c.rating >= 3.8 && c.price)
      .sort((a, b) => b.ratingCount - a.ratingCount)
      .slice(0, perNiche)
      .map((c) => ({ fsn: c.pid, title: String(c.title).slice(0, 70), priceInr: c.price, rating: c.rating, ratingCount: c.ratingCount, flipkartAssured: !!c.assured }));
    if (picks.length) {
      const g = await growthOf(picks.map((p) => p.fsn));
      picks.forEach((p) => Object.assign(p, g.get(p.fsn) || {}));
      out.push({ yourCategory: n.query, yourListingsInIt: n.listings, mostRatedProductsYouDoNotSell: picks });
    }
  }
  return out;
}

const istDay = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.round((new Date(b) - new Date(a)) / 864e5);

/**
 * Real growth, measured from our own daily records: how many more customer ratings a product has now than when we first
 * recorded it (within the last 3 weeks). Null until we have records from at least two different days.
 */
async function growthOf(pids) {
  const since = new Date(Date.now() - 21 * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);
  const snaps = await MarketSnapshot.find({ pid: { $in: pids }, day: { $gte: since } }).sort({ day: 1 }).lean();
  const by = new Map();
  for (const x of snaps) { if (!by.has(x.pid)) by.set(x.pid, []); by.get(x.pid).push(x); }
  const out = new Map();
  for (const [pid, list] of by) {
    const first = list[0], last = list[list.length - 1];
    if (first.day === last.day) continue;
    out.set(pid, { ratingsGained: (last.ratingCount || 0) - (first.ratingCount || 0), daysTracked: dayDiff(first.day, last.day), since: first.day });
  }
  return out;
}

/**
 * Check search phrases (ideas) against Flipkart's real public results. An idea needs real demand now (at least 2 products
 * with 100+ ratings). It is then tracked every day. It is only reported as a lead once its products have really gained
 * ratings between our own daily records. Returns { leads, watching }.
 */
async function researchLeads(queries) {
  const listings = await Listing.find().select('title productId').lean();
  const brand = adv.sellerBrand(listings);
  const own = new Set(listings.map((l) => l.productId));
  const candidates = [];
  for (const q of [...new Set(queries.map((x) => String(x).trim().toLowerCase()).filter(Boolean))].slice(0, 6)) {
    let items;
    try { items = await adv.market(q); } catch { continue; }
    const want = [...new Set(adv.tokens(q))];
    const related = items.filter((c) => { const t = new Set(adv.tokens(c.title)); return want.filter((w) => t.has(w)).length >= Math.max(1, Math.ceil(want.length * 0.5)); });
    const rated = related.filter((c) => c.pid && c.ratingCount >= 100 && c.price && !own.has(c.pid) && !(brand && String(c.brand || c.title).toLowerCase().includes(brand)));
    if (rated.length < 2) continue; // not enough real demand evidence: drop the idea
    await WatchQuery.updateOne({ query: q }, { $setOnInsert: { query: q, addedAt: new Date() } }, { upsert: true }); // track it from now on
    const prices = related.map((c) => c.price).filter(Boolean).sort((a, b) => a - b);
    candidates.push({ q, related, rated, middlePriceInr: prices[Math.floor(prices.length / 2)] ?? null });
  }

  // Also look at everything already being tracked, since a trend can only be seen over several days.
  const watched = await WatchQuery.find().lean();
  const allPids = [...new Set(candidates.flatMap((c) => c.rated.map((x) => x.pid)))];
  const growth = await growthOf(allPids);

  const leads = [];
  for (const c of candidates) {
    const mostRated = c.rated
      .sort((a, b) => b.ratingCount - a.ratingCount)
      .slice(0, 3)
      .map((x) => ({ fsn: x.pid, title: String(x.title).slice(0, 70), priceInr: x.price, rating: x.rating, ratingCount: x.ratingCount, ...(growth.get(x.pid) || {}) }));
    const rising = c.rated.map((x) => growth.get(x.pid)).filter((g) => g && g.ratingsGained > 0);
    if (!rising.length) continue; // no measured growth yet: not a trend, so no task
    leads.push({
      searchPhrase: c.q,
      productsWith100PlusRatings: c.rated.length,
      middlePriceInr: c.middlePriceInr,
      productsWhoseRatingsRoseWhileWeTrackedThem: rising.length,
      totalNewRatingsAcrossThem: rising.reduce((t, g) => t + g.ratingsGained, 0),
      mostRated,
    });
  }
  return { leads, watching: watched.length };
}

/** Once a day: record fresh numbers for every tracked idea and for your own categories, so growth can be measured. */
let snapshotRunning = false;
async function dailySnapshot() {
  if (snapshotRunning) return;
  snapshotRunning = true;
  try {
    const day = istDay();
    const queries = new Set((await WatchQuery.find().lean()).map((w) => w.query));
    for (const n of (await niches()).niches) queries.add(n.query);
    for (const q of [...queries].slice(0, 20)) {
      if (await MarketSnapshot.exists({ query: q, day })) continue; // already recorded today
      try { await adv.market(q, true); } catch { /* try again tomorrow */ }
    }
  } finally { snapshotRunning = false; }
}

module.exports = { trendingInYourNiche, researchLeads, dailySnapshot, growthOf };
