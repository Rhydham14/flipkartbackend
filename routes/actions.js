// Write actions on the live Flipkart account (request formats from the official Seller API v3 reference).
// The UI always asks the seller to confirm before calling these.
const express = require('express');
const { Shipment, Listing } = require('../models');
const { fk, fkOk } = require('../lib/flipkart');
const { upsertShipments, saveListingBatch } = require('../lib/sync');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) =>
    res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message, details: e.details })
  );
const fail = (status, message) => Object.assign(new Error(message), { status });

// Flipkart answers per item with processingStatus / status; turn any failure into one readable message.
function assertOk(data) {
  const problems = [];
  for (const s of data?.shipments || []) {
    if (s.processingStatus && s.processingStatus !== 'SUCCESS') problems.push(`${s.shipmentId}: ${s.errorMessage || s.errorCode || 'failed'}`);
  }
  for (const [sku, v] of Object.entries(data || {})) {
    if (v && typeof v === 'object' && v.status && v.status !== 'success') {
      const errs = [...(v.errors || []), ...(v.attribute_errors || [])].map((e) => e.message || e.description || JSON.stringify(e));
      problems.push(`${sku}: ${errs.join('; ') || v.status}`);
    }
  }
  if (problems.length) throw fail(422, problems.join('\n'));
}

async function refreshShipments(ids) {
  const resp = await fk({ path: `/sellers/v3/shipments/${ids.map(encodeURIComponent).join(',')}` });
  if (resp.status === 200) {
    const existing = await Shipment.find({ shipmentId: { $in: ids } }).select('shipmentId type').lean();
    const type = existing[0]?.type;
    await upsertShipments(resp.data.shipments || [], type);
  }
}

const GST = (code) => {
  const m = /GST_(\d+)/.exec(code || '');
  return m ? Number(m[1]) : undefined;
};

// Generate label + invoice and mark the shipment as packed.
r.post('/pack', wrap(async (req, res) => {
  const { shipmentId } = req.body || {};
  const sh = await Shipment.findOne({ shipmentId }).lean();
  if (!sh) throw fail(404, 'Order not found');
  const raw = sh.raw;
  const locationId = raw.locationId;
  if (!locationId) throw fail(422, 'This order has no dispatch location from Flipkart');

  const taxItems = [];
  for (const i of raw.orderItems || []) {
    const l = await Listing.findOne({ sku: i.sku }).select('raw').lean();
    const taxRate = GST(l?.raw?.tax?.tax_code);
    if (taxRate === undefined) throw fail(422, `Cannot find the GST rate for ${i.sku}. Refresh My Products first.`);
    taxItems.push({ orderItemId: i.orderItemId, taxRate, quantity: i.quantity });
  }
  const subShipments = (raw.subShipments || []).map((s) => {
    const d = s.packages?.[0]?.dimensions || {};
    return {
      subShipment: s.subShipmentId,
      dimensions: { length: d.length, breadth: d.breadth, height: d.height, width: d.breadth },
    };
  });
  const orderIds = [...new Set((raw.orderItems || []).map((i) => i.orderId))];
  const body = {
    shipments: [{
      shipmentId, locationId, taxItems, subShipments,
      invoices: orderIds.map((orderId) => ({ orderId, invoiceDate: new Date().toISOString().slice(0, 10) })),
    }],
  };
  const resp = await fkOk({ method: 'POST', path: '/sellers/v3/shipments/labels', data: body });
  assertOk(resp.data);
  await refreshShipments([shipmentId]);
  res.json({ ok: true });
}));

// Mark ready to dispatch (tells the courier to pick up).
r.post('/dispatch', wrap(async (req, res) => {
  const ids = (req.body?.shipmentIds || []).filter(Boolean);
  if (!ids.length) throw fail(400, 'Choose at least one order');
  const rows = await Shipment.find({ shipmentId: { $in: ids } }).select('shipmentId raw.locationId').lean();
  const byLoc = {};
  for (const s of rows) (byLoc[s.raw?.locationId] ||= []).push(s.shipmentId);
  const results = [];
  for (const [locationId, shipmentIds] of Object.entries(byLoc)) {
    const resp = await fkOk({ method: 'POST', path: '/sellers/v3/shipments/dispatch', data: { shipmentIds, locationId } });
    results.push(...(resp.data.shipments || []));
  }
  await refreshShipments(ids);
  const failed = results.filter((x) => x.processingStatus && x.processingStatus !== 'SUCCESS');
  if (failed.length) throw fail(422, failed.map((x) => `${x.shipmentId}: ${x.errorMessage || x.errorCode}`).join('\n'));
  res.json({ ok: true, count: ids.length });
}));

const CANCEL_REASONS = ['cannot_procure_item', 'not_enough_inventory', 'b2b_order'];
r.post('/cancel', wrap(async (req, res) => {
  const { shipmentId, reason } = req.body || {};
  if (!CANCEL_REASONS.includes(reason)) throw fail(400, 'Choose a cancellation reason');
  const sh = await Shipment.findOne({ shipmentId }).lean();
  if (!sh) throw fail(404, 'Order not found');
  const cancellationGroupIds = [...new Set((sh.raw.orderItems || []).map((i) => i.cancellationGroupId).filter(Boolean))];
  const resp = await fkOk({
    method: 'POST',
    path: '/sellers/v3/shipments/cancel',
    data: { shipments: [{ shipmentId, locationId: sh.raw.locationId, cancellationGroupIds, reason }] },
  });
  assertOk(resp.data);
  await refreshShipments([shipmentId]);
  res.json({ ok: true });
}));

// ---------- listings ----------
async function listingFor(sku) {
  const l = await Listing.findOne({ sku }).lean();
  if (!l) throw fail(404, 'Product not found');
  return l;
}

r.post('/listing/price', wrap(async (req, res) => {
  const { sku } = req.body || {};
  const mrp = Math.round(Number(req.body?.mrp));
  const sp = Math.round(Number(req.body?.sellingPrice));
  if (!(mrp > 0) || !(sp > 0)) throw fail(400, 'Enter a valid MRP and selling price');
  if (sp > mrp) throw fail(400, 'Selling price cannot be higher than MRP');
  const l = await listingFor(sku);
  const resp = await fkOk({
    method: 'POST',
    path: '/sellers/listings/v3/update/price',
    data: { [sku]: { product_id: l.productId, price: { mrp, selling_price: sp, currency: 'INR' } } },
  });
  assertOk(resp.data);
  await saveListingBatch([sku]);
  res.json({ ok: true });
}));

r.post('/listing/stock', wrap(async (req, res) => {
  const { sku } = req.body || {};
  const stock = Math.round(Number(req.body?.stock));
  if (!(stock >= 0)) throw fail(400, 'Enter a valid stock number');
  const l = await listingFor(sku);
  const loc = l.raw?.locations?.[0]?.id;
  if (!loc) throw fail(422, 'No stock location found for this product');
  const resp = await fkOk({
    method: 'POST',
    path: '/sellers/listings/v3/update/inventory',
    data: { [sku]: { product_id: l.productId, locations: [{ id: loc, inventory: stock }] } },
  });
  assertOk(resp.data);
  await saveListingBatch([sku]);
  res.json({ ok: true });
}));

r.post('/listing/status', wrap(async (req, res) => {
  const { sku, status } = req.body || {};
  if (!['ACTIVE', 'INACTIVE'].includes(status)) throw fail(400, 'Invalid status');
  const l = await listingFor(sku);
  const resp = await fkOk({
    method: 'POST',
    path: '/sellers/listings/v3/update',
    data: { [sku]: { product_id: l.productId, listing_status: status } },
  });
  assertOk(resp.data);
  await saveListingBatch([sku]);
  res.json({ ok: true });
}));

// Change more details of a listing: dispatch hours, shipping fees, GST/HSN, package size. Only the fields you send are changed.
r.post('/listing/details', wrap(async (req, res) => {
  const b = req.body || {};
  const l = await listingFor(b.sku);
  const x = l.raw || {};
  const upd = { product_id: l.productId };
  const num = (v) => Number(v);
  if (b.dispatchSla !== undefined && b.dispatchSla !== '') {
    if (!(num(b.dispatchSla) > 0)) throw fail(400, 'Enter a valid number of dispatch hours.');
    upd.fulfillment = { ...(x.fulfillment || {}), dispatch_sla: Math.round(num(b.dispatchSla)) };
  }
  if (b.shipping) {
    const sf = { local: num(b.shipping.local), zonal: num(b.shipping.zonal), national: num(b.shipping.national) };
    if (![sf.local, sf.zonal, sf.national].every((v) => Number.isFinite(v) && v >= 0)) throw fail(400, 'Enter valid shipping fees (0 if free).');
    upd.shipping_fees = { local: Math.round(sf.local), zonal: Math.round(sf.zonal), national: Math.round(sf.national), currency: 'INR' };
  }
  if (b.hsn !== undefined || b.taxCode !== undefined) {
    const hsn = String(b.hsn ?? x.tax?.hsn ?? '').trim();
    const taxCode = b.taxCode ?? x.tax?.tax_code;
    if (!/^\d{4,8}$/.test(hsn)) throw fail(400, 'The HSN code should be 4 to 8 digits.');
    if (!/^GST_\d+$/.test(String(taxCode))) throw fail(400, 'Choose a GST rate.');
    upd.tax = { hsn, tax_code: taxCode };
  }
  if (b.package) {
    const p = b.package;
    const cur = (x.packages || [])[0] || {};
    const dims = { length: num(p.length), breadth: num(p.breadth), height: num(p.height) };
    if (![...Object.values(dims), num(p.weight)].every((v) => Number.isFinite(v) && v > 0)) throw fail(400, 'Enter the package length, breadth, height and weight.');
    upd.packages = [{ ...(cur.id ? { id: cur.id } : {}), name: String(p.name || cur.name || '').trim(), dimensions: dims, weight: num(p.weight), handling: { fragile: !!p.fragile } }];
  }
  if (Object.keys(upd).length === 1) throw fail(400, 'Nothing to change.');
  const resp = await fkOk({ method: 'POST', path: '/sellers/listings/v3/update', data: { [b.sku]: upd } });
  assertOk(resp.data);
  await saveListingBatch([b.sku]);
  res.json({ ok: true });
}));

// Combined shipping labels for many orders in one PDF.
r.get('/labels', wrap(async (req, res) => {
  const ids = String(req.query.ids || '').split(',').filter(Boolean).slice(0, 100);
  if (!ids.length) throw fail(400, 'Choose at least one order');
  const resp = await fk({ path: `/sellers/v3/shipments/${ids.map(encodeURIComponent).join(',')}/labels`, responseType: 'arraybuffer' });
  res.status(resp.status);
  if (resp.headers['content-type']) res.setHeader('Content-Type', resp.headers['content-type']);
  res.send(Buffer.from(resp.data));
}));

module.exports = r;
