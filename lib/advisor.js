// Listing advisor: compares each active listing with real competitors on Flipkart's public search results.
// Every suggestion carries the evidence (real numbers) it is based on. Nothing here is invented data.
const { Listing, Shipment, MarketCache, Advice, MarketSnapshot } = require('../models');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const CACHE_MS = 3 * 864e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STOP = new Set(('for and with of the a an in to by from on at is as or pack set combo pcs pc piece pieces unit units multicolor multi color colour ' +
  'free size cm mm inch inches ml l g kg gm black white red blue green pink yellow grey gray brown orange purple').split(' '));

// ---------- market fetch ----------
async function fetchSearch(query) {
  const r = await fetch(require('../config').flipkartSiteUrl + '/search?q=' + encodeURIComponent(query), {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN' },
    signal: AbortSignal.timeout(25000),
  });
  if (!r.ok) throw new Error(`Flipkart search returned ${r.status}`);
  const html = await r.text();
  const at = html.indexOf('window.__INITIAL_STATE__');
  const s = html.indexOf('{', at);
  const e = html.indexOf(';</script>', s);
  if (at < 0 || s < 0 || e < 0) throw new Error('Flipkart search page had an unexpected layout');
  const state = JSON.parse(html.slice(s, e));
  const items = [];
  const seen = new Set();
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    if (n.titles && n.pricing && n.id && !seen.has(n.id)) {
      seen.add(n.id);
      items.push({
        pid: n.id,
        listingId: n.listingId,
        title: n.titles.title,
        brand: n.titles.superTitle,
        subtitle: n.titles.subtitle,
        price: n.pricing.finalPrice?.value ?? (n.pricing.prices || []).find((x) => !x.strikeOff)?.value,
        mrp: n.pricing.mrp?.value ?? (n.pricing.prices || []).find((x) => x.strikeOff)?.value,
        discount: n.pricing.totalDiscount,
        rating: n.rating?.average,
        ratingCount: n.rating?.count,
        reviewCount: n.rating?.reviewCount,
        assured: (n.productCardTagDetails || []).some((t) => t.type === 'F_ASSURED'),
        inStock: n.availability?.displayState === 'IN_STOCK',
      });
    }
    for (const v of Object.values(n)) walk(v);
  };
  walk(state);
  if (!items.length) throw new Error('No products found on the Flipkart search page');
  return items;
}

const istDay = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

// Remember today's rating counts and prices for every product in a fresh search, so growth can be measured later.
async function snapshot(query, items) {
  const day = istDay();
  const ops = items.filter((i) => i.pid).map((i) => ({
    updateOne: { filter: { pid: i.pid, day }, update: { $set: { title: String(i.title).slice(0, 120), price: i.price, rating: i.rating, ratingCount: i.ratingCount || 0, query } }, upsert: true },
  }));
  if (ops.length) await MarketSnapshot.bulkWrite(ops, { ordered: false }).catch(() => {});
}

async function market(query, force) {
  const hit = await MarketCache.findOne({ query }).lean();
  if (hit && !force && Date.now() - hit.fetchedAt < CACHE_MS) return hit.items;
  const items = await fetchSearch(query);
  await MarketCache.updateOne({ query }, { items, fetchedAt: new Date() }, { upsert: true });
  await snapshot(query, items);
  await sleep(1500); // be gentle: one request at a time with a pause
  return items;
}

// ---------- text helpers ----------
const tokens = (t) =>
  String(t || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, '')).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));

// Total pieces in the listing. "Pcs of 24 ... Pack of 2" means 2 packs of 24 = 48; the same number twice means just that number;
// anything ambiguous returns null so we never compare on a guess.
const packOf = (...texts) => {
  const t = texts.filter(Boolean).join(' ');
  const pcs = /(?:pcs|pc|pieces|piece|pics) of (\d+)|(\d+)\s*(?:pcs|pc|pieces|piece|pics|clips|pegs)(?![a-z])/i.exec(t);
  const pk = /(?:pack|set) of (\d+)/i.exec(t);
  const n1 = pcs ? Number(pcs[1] || pcs[2]) : null;
  const n2 = pk ? Number(pk[1]) : null;
  if (n1 && n2) return n1 === n2 ? n1 : n2 <= 5 && n1 > n2 ? n1 * n2 : null;
  if (!n1 && n2 && n2 <= 5) return null;
  return n1 || n2 || null;
};

const pct = (arr, p) => {
  const a = [...arr].sort((x, y) => x - y);
  if (!a.length) return null;
  const i = (a.length - 1) * p;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return a[lo] + (a[hi] - a[lo]) * (i - lo);
};
const round = (n) => Math.round(n);

// Brand = the most common first word across the seller's own titles.
function sellerBrand(listings) {
  const c = {};
  for (const l of listings) {
    const w = String(l.title || '').split(/\s+/)[0]?.toLowerCase();
    if (w) c[w] = (c[w] || 0) + 1;
  }
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

function queryFor(title, brand) {
  const words = String(title || '').replace(/\(.*?\)/g, ' ').replace(/[^A-Za-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const keep = words
    .map((w) => w.toLowerCase())
    .filter((w) => w !== brand && !STOP.has(w) && !/\d/.test(w) && w.length > 2 && !['pcs', 'pics', 'pegs'].includes(w));
  // The first 6 distinctive words describe the product type well enough for a search.
  return [...new Set(keep)].slice(0, 6).join(' ');
}

// ---------- analysis ----------
async function analyse(listing, brand, opts = {}) {
  const query = queryFor(listing.title, brand);
  const all = await market(query, opts.force);
  const qTokens = new Set(tokens(query));

  // Competitors: not the seller's own product/brand, and similar enough to the search words.
  const comps = all.filter((c) => {
    if (c.pid === listing.productId) return false;
    if (brand && String(c.brand || c.title).toLowerCase().includes(brand)) return false;
    const t = new Set(tokens(c.title));
    return [...qTokens].filter((x) => t.has(x)).length >= Math.min(2, qTokens.size);
  });

  const sales = await Shipment.aggregate([
    { $match: { orderDate: { $gte: new Date(Date.now() - 60 * 864e5) } } },
    { $unwind: '$items' },
    { $match: { 'items.sku': listing.sku } },
    { $group: { _id: '$state', units: { $sum: '$items.quantity' }, n: { $sum: 1 } } },
  ]);
  const sold = sales.filter((s) => s._id !== 'CANCELLED').reduce((a, s) => a + s.units, 0);
  const cancelled = sales.filter((s) => s._id === 'CANCELLED').reduce((a, s) => a + s.n, 0);

  const out = [];
  const add = (area, level, text, evidence) => out.push({ area, level, text, evidence });
  const myPrice = listing.sellingPrice, myMrp = listing.mrp;
  const myPack = packOf(listing.title);
  const myDisc = myMrp ? Math.round((1 - myPrice / myMrp) * 100) : null;

  const stats = { query, competitors: comps.length };

  if (comps.length < 3) {
    add('market', 'info', `Only ${comps.length} similar products were found for "${query}", so market comparisons are not reliable for this listing.`, null);
  } else {
    // ----- price -----
    // Only compare like with like. If the product kinds look too different (price far outside the market), say so
    // instead of recommending a change.
    const allPrices = comps.map((c) => c.price).filter(Boolean);
    const overallMed = allPrices.length >= 3 ? pct(allPrices, 0.5) : null;
    const far = overallMed && (myPrice > overallMed * 3 || myPrice < overallMed / 3);
    const same = myPack ? comps.filter((c) => packOf(c.title, c.subtitle) === myPack && c.price) : [];
    const unit = myPack ? comps.map((c) => ({ c, p: packOf(c.title, c.subtitle) })).filter((x) => x.p && x.c.price).map((x) => x.c.price / x.p) : [];

    if (same.length >= 4 && !far) {
      const ps = same.map((c) => c.price);
      const med = pct(ps, 0.5), p25 = pct(ps, 0.25), p75 = pct(ps, 0.75);
      Object.assign(stats, { packSize: myPack, samePackCount: same.length, median: med, p25, p75, min: Math.min(...ps), max: Math.max(...ps) });
      const ev = `${same.length} similar listings with ${myPack} pieces: lowest ₹${Math.min(...ps)}, 25th percentile ₹${round(p25)}, median ₹${round(med)}, 75th percentile ₹${round(p75)}, highest ₹${Math.max(...ps)}. Yours: ₹${myPrice}.`;
      const solid = same.length >= 6; // fewer than 6 comparable listings is only a hint
      if (myPrice > p75) add('price', 'tip', `Your price ₹${myPrice} is above the 75th percentile (₹${round(p75)}) of ${same.length} similar listings (median ₹${round(med)}).`, ev);
      else if (myPrice < p25) add('price', 'tip', `Your price ₹${myPrice} is below the 25th percentile (₹${round(p25)}) of ${same.length} similar listings (median ₹${round(med)}).`, ev);
      else add('price', 'ok', `Your price ₹${myPrice} is between the 25th and 75th percentile of ${same.length} similar listings (median ₹${round(med)}).`, ev);
    } else if (unit.length >= 5 && !far) {
      const med = pct(unit, 0.5), mine = myPrice / myPack;
      const p25 = pct(unit, 0.25), p75 = pct(unit, 0.75);
      Object.assign(stats, { packSize: myPack, perPieceMedian: med, perPieceMine: mine });
      const ev = `Per piece, ${unit.length} similar listings: 25th percentile ₹${p25.toFixed(2)}, median ₹${med.toFixed(2)}, 75th percentile ₹${p75.toFixed(2)} (full range ₹${Math.min(...unit).toFixed(2)}–₹${Math.max(...unit).toFixed(2)}). Yours: ₹${mine.toFixed(2)} per piece (₹${myPrice} for ${myPack}).`;
      if (mine > p75) add('price', 'tip', `Per piece your price (₹${mine.toFixed(2)}) is above the 75th percentile (₹${p75.toFixed(2)}) of ${unit.length} similar listings (median ₹${med.toFixed(2)}).`, ev);
      else if (mine < p25) add('price', 'tip', `Per piece your price (₹${mine.toFixed(2)}) is below the 25th percentile (₹${p25.toFixed(2)}) of ${unit.length} similar listings (median ₹${med.toFixed(2)}).`, ev);
      else add('price', 'ok', `Per piece your price (₹${mine.toFixed(2)}) is between the 25th and 75th percentile of ${unit.length} similar listings (median ₹${med.toFixed(2)}).`, ev);
    } else if (allPrices.length >= 3) {
      Object.assign(stats, { median: overallMed });
      add('price', 'info', far
        ? `Your price ₹${myPrice} is far from the others in this search (median ₹${round(overallMed)}, range ₹${Math.min(...allPrices)}–₹${Math.max(...allPrices)}), so the comparison may not apply to your product.`
        : `Pack sizes could not be matched. Similar listings have a median price of ₹${round(overallMed)} (₹${Math.min(...allPrices)}–₹${Math.max(...allPrices)}); yours is ₹${myPrice}.`, null);
    } else add('price', 'info', 'Competitor prices could not be read, so no price comparison is shown.', null);

    // ----- trust signals -----
    const rated = comps.filter((c) => c.rating && c.ratingCount);
    if (rated.length >= 3) {
      const medRating = pct(rated.map((c) => c.rating), 0.5);
      const medCount = pct(rated.map((c) => c.ratingCount), 0.5);
      const assured = comps.filter((c) => c.assured).length;
      Object.assign(stats, { medianRating: medRating, medianRatingCount: medCount, assuredShare: assured / comps.length });
      add('market', 'info', `Similar listings have a median rating of ${medRating.toFixed(1)}★ with a median of ${round(medCount)} ratings; ${assured} of ${comps.length} carry the Flipkart Assured tag.`, null);
    }

    // ----- title & keywords -----
    const ownTok = new Set(tokens(listing.title));
    const df = new Map();
    const bigr = new Map();
    for (const c of comps) {
      const brandToks = new Set(tokens(c.brand));
      const toks = tokens(String(c.title).replace(new RegExp(String(c.brand || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), ' ')).filter((t) => !brandToks.has(t));
      for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
      const ordered = toks;
      for (const b of new Set(ordered.slice(0, -1).map((w, i) => `${w} ${ordered[i + 1]}`))) bigr.set(b, (bigr.get(b) || 0) + 1);
    }
    const share = (n) => Math.round((n / comps.length) * 100);
    const terms = [...df.entries(), ...bigr.entries()]
      .filter(([, n]) => n >= Math.max(3, Math.ceil(comps.length * 0.2)))
      .map(([term, n]) => ({ term, share: share(n), inTitle: term.split(' ').every((w) => ownTok.has(w)) }))
      .sort((a, b) => b.share - a.share)
      .slice(0, 15);
    stats.keywords = terms;

    const missing = terms.filter((t) => !t.inTitle && !t.term.includes(' ')).slice(0, 5);
    if (missing.length) {
      add('keywords', 'tip', `Words used by many similar listings but not in your title: ${missing.map((t) => `"${t.term}" (${t.share}%)`).join(', ')}.`, `Based on titles of ${comps.length} similar listings.`);
    } else {
      add('keywords', 'ok', 'Your title already contains the main words used by similar listings.', `Checked against ${comps.length} similar listings.`);
    }

    const lens = comps.map((c) => String(c.title).length);
    const medLen = pct(lens, 0.5);
    const myLen = String(listing.title || '').length;
    stats.titleLength = { mine: myLen, medianMarket: medLen };
    if (myLen < medLen * 0.6) add('title', 'tip', `Your title is ${myLen} characters; the median of similar listings is ${round(medLen)}.`, `Market title length median ${round(medLen)} characters.`);
    else if (myLen > medLen * 1.6 && myLen > 120) add('title', 'tip', `Your title is ${myLen} characters; the median of similar listings is ${round(medLen)}.`, null);
    else add('title', 'ok', `Title length (${myLen} characters) is in line with the market (median ${round(medLen)}).`, null);
  }

  // ----- title quality (own data only) -----
  const words = tokens(listing.title);
  const counts = words.reduce((m, w) => ((m[w] = (m[w] || 0) + 1), m), {});
  const dup = Object.keys(counts).filter((w) => counts[w] >= 3);
  if (dup.length) add('title', 'tip', `Your title uses ${dup.map((w) => `"${w}" ${counts[w]} times`).join(', ')}.`, `Title: "${listing.title}"`);
  if (!myPack) add('title', 'tip', 'Your title does not state a pack size or quantity.', null);
  if (brand && !String(listing.title).toLowerCase().includes(brand)) add('title', 'tip', 'Your brand name is not in the title.', null);

  // ----- description -----
  const kw = (stats.keywords || []).filter((k) => !k.term.includes(' ')).slice(0, 6).map((k) => k.term);
  add('description', 'info', 'The Seller API does not return your description, so it cannot be checked here.', null);

  // ----- own performance -----
  if (sold === 0) add('sales', 'warn', 'No orders in the last 60 days for this active listing.', null);
  else add('sales', 'info', `${sold} unit(s) sold in the last 60 days${cancelled ? `, ${cancelled} cancelled order(s)` : ''}.`, null);
  if (listing.stock === 0) add('stock', 'warn', 'Stock is 0 while this listing is live.', null);

  const rank = { warn: 0, tip: 1, info: 2, ok: 3 };
  out.sort((a, b) => rank[a.level] - rank[b.level]);

  return {
    sku: listing.sku,
    title: listing.title,
    imageUrl: listing.imageUrl,
    price: myPrice,
    mrp: myMrp,
    stock: listing.stock,
    soldLast60d: sold,
    stats,
    suggestions: out,
    competitors: comps.slice(0, 12).map(({ pid, title, price, mrp, discount, rating, ratingCount, assured }) => ({ pid, title, price, mrp, discount, rating, ratingCount, assured })),
    createdAt: new Date(),
  };
}

// ---------- background run over all active listings ----------
const job = { running: false, total: 0, done: 0, current: '', errors: [], finishedAt: null };

async function runAll({ force = false, skus } = {}) {
  if (job.running) return job;
  Object.assign(job, { running: true, total: 0, done: 0, current: '', errors: [], finishedAt: null });
  (async () => {
    try {
      const all = await Listing.find().select('-raw').lean();
      const brand = sellerBrand(all);
      const todo = all.filter((l) => l.status === 'ACTIVE' && (!skus || skus.includes(l.sku)));
      job.total = todo.length;
      for (const l of todo) {
        job.current = l.title;
        try {
          const a = await analyse(l, brand, { force });
          await Advice.updateOne({ sku: l.sku }, a, { upsert: true });
        } catch (e) {
          job.errors.push({ sku: l.sku, message: e.message });
        }
        job.done++;
      }
    } finally {
      job.running = false;
      job.current = '';
      job.finishedAt = new Date();
    }
  })();
  return job;
}

module.exports = { runAll, job, analyse, queryFor, packOf, tokens, market, sellerBrand };
