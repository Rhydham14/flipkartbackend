// "Map listing": sell an existing Flipkart catalogue product (identified by its FSN) by creating your own listing for it.
// Uses the official Listing Management API v3 "Create Listing" call (POST /sellers/listings/v3).
const express = require('express');
const { Listing } = require('../models');
const { fkOk } = require('../lib/flipkart');
const { saveListingBatch, fillImages } = require('../lib/sync');
const { parseProductPageMeta } = require('../lib/verticals');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message, details: e.details }));
const fail = (status, message) => Object.assign(new Error(message), { status });

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const FSN = /^[A-Z0-9]{13,16}$/;
const TAX_CODES = ['GST_0', 'GST_3', 'GST_5', 'GST_12', 'GST_18', 'GST_28'];

// Settings of your existing listings, offered as starting points so you do not retype tax, shipping, box size and so on.
r.get('/templates', wrap(async (req, res) => {
  const rows = await Listing.find({ status: 'ACTIVE' }).select('sku title imageUrl raw').lean();
  res.json(
    rows.map((l) => {
      const x = l.raw || {};
      const pkg = (x.packages || [])[0] || {};
      return {
        sku: l.sku,
        title: l.title,
        imageUrl: l.imageUrl,
        template: {
          hsn: x.tax?.hsn || '',
          taxCode: x.tax?.tax_code || '',
          shipping: { local: x.shipping_fees?.local ?? 0, zonal: x.shipping_fees?.zonal ?? 0, national: x.shipping_fees?.national ?? 0 },
          dispatchSla: x.fulfillment?.dispatch_sla ?? 48,
          shippingProvider: x.fulfillment?.shipping_provider || 'FLIPKART',
          procurementType: x.fulfillment?.procurement_type || 'REGULAR',
          fulfillmentProfile: x.fulfillment_profile || 'NON_FBF',
          locationId: (x.locations || [])[0]?.id || '',
          package: {
            name: pkg.name || '',
            length: pkg.dimensions?.length ?? '',
            breadth: pkg.dimensions?.breadth ?? '',
            height: pkg.dimensions?.height ?? '',
            weight: pkg.weight ?? '',
            fragile: !!pkg.handling?.fragile,
          },
          manufacturer: (x.address_label?.manufacturer_details || [])[0] || '',
          packer: (x.address_label?.packer_details || [])[0] || '',
          country: (x.address_label?.countries_of_origin || ['IN'])[0] || 'IN',
        },
      };
    })
  );
}));

// Look the product up on Flipkart's public product page so the seller can confirm it is the right one before mapping.
// An unknown FSN gives a page without any product data, which is how a wrong code is detected.
r.get('/lookup', wrap(async (req, res) => {
  const raw = String(req.query.fsn || '').trim();
  const fsn = (/[?&]pid=([A-Za-z0-9]+)/.exec(raw)?.[1] || raw).toUpperCase();
  if (!FSN.test(fsn)) throw fail(400, 'An FSN has 13 to 16 letters and numbers, for example CCPHT5G5VKNXUNNG. You can also paste the Flipkart product link.');

  const mapped = await Listing.findOne({ productId: fsn }).select('sku title').lean();
  const out = { fsn, found: false, alreadyMapped: mapped ? { sku: mapped.sku, title: mapped.title } : null };

  const page = await fetch(`${require('../config').flipkartSiteUrl}/product/p/itme?pid=${fsn}`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN' },
    signal: AbortSignal.timeout(25000),
  }).catch(() => null);
  if (!page || !page.ok) return res.json({ ...out, unreachable: true });

  const html = await page.text();
  const meta = (p) => {
    const m = new RegExp(`<meta[^>]+property=["']${p}["'][^>]+content=["']([^"']*)["']`, 'i').exec(html);
    return m ? m[1].replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"') : '';
  };
  const blocks = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => { try { return JSON.parse(m[1]); } catch { return null; } })
    .filter(Boolean)
    .flat();
  const prod = blocks.find((x) => x && (x['@type'] === 'Product' || x.offers));
  const title = prod?.name || meta('og:title');
  if (!prod && !meta('og:title')) return res.json(out); // no product data on that page: wrong FSN

  const pageMeta = parseProductPageMeta(html);
  res.json({
    ...out,
    found: true,
    title,
    image: meta('og:image'),
    url: page.url,
    price: prod?.offers?.price !== undefined ? Number(prod.offers.price) : undefined, // current price on Flipkart (best price)
    rating: prod?.aggregateRating?.ratingValue,
    ratingCount: prod?.aggregateRating?.ratingCount,
    vertical: pageMeta.vertical || null,
    verticalRaw: pageMeta.verticalRaw || null,
    categoryPath: pageMeta.categoryPath || null,
    subCategory: pageMeta.subCategory || null,
  });
}));

// Flipkart answers per SKU: { status: 'success' | ..., errors: [], attribute_errors: [] }
function assertCreated(data, sku) {
  const v = data?.[sku];
  if (!v) throw fail(502, 'Flipkart did not confirm the listing. Check My Products in a minute before trying again.');
  if (v.status !== 'success') {
    const errs = [...(v.errors || []), ...(v.attribute_errors || [])].map((e) => e.message || e.description || e.error || JSON.stringify(e));
    throw fail(422, errs.length ? errs.join('\n') : `Flipkart did not accept this listing (${v.status}).`);
  }
}

r.post('/create', wrap(async (req, res) => {
  const b = req.body || {};
  const int = (v) => Math.round(Number(v));
  const pos = (v) => Number.isFinite(Number(v)) && Number(v) > 0;
  const text = (v) => String(v ?? '').trim();

  const sku = text(b.sku);
  const fsn = text(b.fsn).toUpperCase();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(sku)) throw fail(400, 'Your SKU can use letters, numbers, dot, dash and underscore (up to 64 characters).');
  if (!FSN.test(fsn)) throw fail(400, 'The FSN is not valid.');
  if (!pos(b.mrp) || !pos(b.sellingPrice)) throw fail(400, 'Enter a valid MRP and selling price.');
  if (int(b.sellingPrice) > int(b.mrp)) throw fail(400, 'Selling price cannot be higher than MRP.');
  if (!(Number(b.stock) >= 0) || !Number.isFinite(Number(b.stock))) throw fail(400, 'Enter a valid stock number.');
  if (!text(b.locationId)) throw fail(400, 'No stock location. Pick a product to copy settings from, or enter your location ID.');
  if (!/^\d{4,8}$/.test(text(b.hsn))) throw fail(400, 'The HSN code should be 4 to 8 digits.');
  if (!TAX_CODES.includes(b.taxCode)) throw fail(400, 'Choose a GST rate.');
  if (!pos(b.dispatchSla)) throw fail(400, 'Enter how many hours you need to dispatch.');
  const p = b.package || {};
  if (!text(p.name) || !pos(p.length) || !pos(p.breadth) || !pos(p.height) || !pos(p.weight)) throw fail(400, 'Enter the package name, size (length, breadth, height) and weight.');
  if (!text(b.manufacturer) || !text(b.packer)) throw fail(400, 'Enter the manufacturer and packer details.');
  for (const k of ['local', 'zonal', 'national']) if (!(Number(b.shipping?.[k]) >= 0)) throw fail(400, 'Enter the shipping fees (0 if free).');

  if (await Listing.exists({ sku })) throw fail(409, `You already have a listing with the SKU "${sku}". Use a different SKU.`);
  const dup = await Listing.findOne({ productId: fsn }).select('sku').lean();
  if (dup) throw fail(409, `You already sell this product as "${dup.sku}". Edit that listing in My Products instead.`);

  const body = {
    [sku]: {
      product_id: fsn,
      price: { mrp: int(b.mrp), selling_price: int(b.sellingPrice), currency: 'INR' },
      tax: { hsn: text(b.hsn), tax_code: b.taxCode },
      listing_status: b.listingStatus === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      shipping_fees: { local: int(b.shipping.local), zonal: int(b.shipping.zonal), national: int(b.shipping.national), currency: 'INR' },
      fulfillment_profile: b.fulfillmentProfile || 'NON_FBF',
      fulfillment: {
        dispatch_sla: int(b.dispatchSla),
        shipping_provider: b.shippingProvider || 'FLIPKART',
        procurement_type: b.procurementType || 'REGULAR',
      },
      packages: [
        {
          name: text(p.name),
          dimensions: { length: Number(p.length), breadth: Number(p.breadth), height: Number(p.height) },
          weight: Number(p.weight),
          handling: { fragile: !!p.fragile },
        },
      ],
      locations: [{ id: text(b.locationId), status: 'ENABLED', inventory: int(b.stock) }],
      address_label: {
        manufacturer_details: [text(b.manufacturer)],
        packer_details: [text(b.packer)],
        countries_of_origin: [text(b.country) || 'IN'],
      },
    },
  };

  const resp = await fkOk({ method: 'POST', path: '/sellers/listings/v3', data: body });
  assertCreated(resp.data, sku);
  // Bring the new listing into the app straight away (it can take a moment to appear at Flipkart).
  await saveListingBatch([sku]).catch(() => {});
  fillImages().catch(() => {});
  res.json({ ok: true, sku });
}));

module.exports = r;
