// More fulfilment actions from the official Seller API v3 reference: courier manifest, label only, self-ship,
// and return handling. Formats follow Flipkart's Order Management API Reference.
const express = require('express');
const { Shipment, Return } = require('../models');
const { fk, fkOk } = require('../lib/flipkart');
const { upsertShipments, syncReturns } = require('../lib/sync');

const r = express.Router();
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message, details: e.details }));
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v) => String(v ?? '').trim();
const isDate = (v) => /^\d{4}-\d{2}-\d{2}/.test(text(v));

// Flipkart answers each item with processingStatus SUCCESS or FAILURE. Turn any failure into one readable message.
function assertProcessed(data) {
  const problems = [];
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    if (n.processingStatus && n.processingStatus !== 'SUCCESS') {
      problems.push(`${n.returnId || n.shipmentId || 'item'}: ${n.errorMessage || n.errorCode || 'failed'}`);
    }
    Object.values(n).forEach(walk);
  };
  walk(data);
  if (problems.length) throw fail(422, problems.join('\n'));
}

async function locationOf(shipmentIds) {
  const s = await Shipment.findOne({ shipmentId: { $in: shipmentIds } }).select('raw.locationId').lean();
  return s?.raw?.locationId;
}

// ---------- courier pickup: handover counts and manifest ----------
r.get('/handover', wrap(async (req, res) => {
  const locationId = text(req.query.locationId) || (await Shipment.findOne({ 'raw.locationId': { $exists: true } }).select('raw.locationId').lean())?.raw?.locationId;
  if (!locationId) throw fail(412, 'No dispatch location found yet. Sync your orders first.');
  const resp = await fkOk({ path: '/sellers/v3/shipments/handover/counts', params: { locationId } });
  const list = Array.isArray(resp.data) ? resp.data : resp.data ? [resp.data] : [];
  res.json({ locationId, groups: list });
}));

r.post('/manifest', wrap(async (req, res) => {
  const { vendorGroupCode, isMps = false, pickUpDate } = req.body || {};
  const locationId = text(req.body?.locationId);
  if (!text(vendorGroupCode)) throw fail(400, 'Choose which courier group to make the manifest for.');
  const param = { vendorGroupCode: text(vendorGroupCode), isMps: !!isMps };
  if (locationId) param.locationId = locationId;
  if (pickUpDate?.after && pickUpDate?.before) param.pickUpDate = { after: pickUpDate.after, before: pickUpDate.before };
  if (param.isMps && !param.pickUpDate) throw fail(400, 'A multi-pack manifest needs the pickup time window.');
  const resp = await fk({ method: 'POST', path: '/sellers/v3/shipments/manifest', data: { params: [param] }, responseType: 'arraybuffer' });
  const type = String(resp.headers['content-type'] || '');
  if (resp.status >= 400 || !/pdf|octet/i.test(type)) {
    let msg = 'Flipkart could not make the manifest.';
    try { const j = JSON.parse(Buffer.from(resp.data).toString('utf8')); msg = j.message || j.errors?.[0]?.message || j.errors?.[0]?.description || msg; } catch {}
    throw fail(resp.status >= 400 ? resp.status : 502, msg);
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="manifest.pdf"');
  res.send(Buffer.from(resp.data));
}));

// ---------- label only (no invoice). reprint=true keeps the order's status unchanged ----------
r.get('/label-only', wrap(async (req, res) => {
  const ids = text(req.query.ids).split(',').filter(Boolean).slice(0, 50);
  if (!ids.length) throw fail(400, 'Choose at least one order.');
  const reprint = req.query.reprint === 'false' ? 'false' : 'true';
  const resp = await fk({ method: 'POST', path: `/sellers/v3/shipments/${ids.map(encodeURIComponent).join(',')}/labelOnly/pdf`, params: { reprint }, responseType: 'arraybuffer' });
  if (resp.status >= 400) {
    let msg = 'Flipkart could not make the label.';
    try { const j = JSON.parse(Buffer.from(resp.data).toString('utf8')); msg = j.message || j.errors?.[0]?.message || j.errors?.[0]?.description || msg; } catch {}
    throw fail(resp.status, msg);
  }
  res.setHeader('Content-Type', resp.headers['content-type'] || 'application/pdf');
  res.send(Buffer.from(resp.data));
}));

// ---------- self-ship (you deliver the order yourself) ----------
r.post('/selfship/dispatch', wrap(async (req, res) => {
  const b = req.body || {};
  const sh = await Shipment.findOne({ shipmentId: b.shipmentId }).lean();
  if (!sh) throw fail(404, 'Order not found.');
  const locationId = sh.raw?.locationId;
  if (!locationId) throw fail(422, 'This order has no dispatch location from Flipkart.');
  if (!text(b.deliveryPartnerCode)) throw fail(400, 'Enter the delivery partner code.');
  if (!isDate(b.dispatchDate) || !isDate(b.tentativeDeliveryDate) || !isDate(b.invoiceDate)) throw fail(400, 'Enter the dispatch date, expected delivery date and invoice date.');
  const a = b.address || {};
  if (!text(a.address1) || !text(a.city)) throw fail(400, 'Enter the address you are dispatching from (address line 1 and city).');
  const body = {
    shipments: [{
      shipmentId: sh.shipmentId,
      tentativeDeliveryDate: b.tentativeDeliveryDate,
      dispatchDate: b.dispatchDate,
      deliveryPartner: text(b.deliveryPartner) || undefined,
      deliveryPartnerCode: text(b.deliveryPartnerCode),
      trackingId: text(b.trackingId) || undefined,
      locationId,
      invoice: {
        invoiceNumber: text(b.invoiceNumber) || undefined,
        invoiceDate: b.invoiceDate,
        items: (sh.raw.orderItems || []).map((i) => ({ orderItemId: i.orderItemId, quantity: i.quantity })),
      },
      dispatchLocation: {
        locationId,
        address: { address1: text(a.address1), address2: text(a.address2) || undefined, landmark: text(a.landmark) || undefined, city: text(a.city), state: text(a.state) || undefined, pincode: text(a.pincode) || undefined },
      },
    }],
  };
  const resp = await fkOk({ method: 'POST', path: '/sellers/v3/shipments/selfShip/dispatch', data: body });
  assertProcessed(resp.data);
  const fresh = await fk({ path: `/sellers/v3/shipments/${encodeURIComponent(sh.shipmentId)}` });
  if (fresh.status === 200) await upsertShipments(fresh.data.shipments || [], sh.type);
  res.json({ ok: true });
}));

r.post('/selfship/delivery', wrap(async (req, res) => {
  const { shipmentId, deliveryDate } = req.body || {};
  const locationId = await locationOf([shipmentId]);
  if (!locationId) throw fail(404, 'Order not found.');
  if (!isDate(deliveryDate)) throw fail(400, 'Enter the delivery date.');
  const resp = await fkOk({ method: 'POST', path: '/sellers/v3/shipments/selfShip/delivery', data: { shipments: [{ deliveryDate: text(deliveryDate).slice(0, 10), locationId, shipmentId }] } });
  assertProcessed(resp.data);
  const fresh = await fk({ path: `/sellers/v3/shipments/${encodeURIComponent(shipmentId)}` });
  if (fresh.status === 200) await upsertShipments(fresh.data.shipments || []);
  res.json({ ok: true });
}));

// ---------- returns ----------
// Flipkart's return record carries the location and service IDs these calls need; the seller can also type them in.
const pick = (raw, ...keys) => { for (const k of keys) if (raw?.[k] !== undefined && raw[k] !== null && raw[k] !== '') return raw[k]; return undefined; };
async function returnCtx(body) {
  const ret = await Return.findOne({ returnId: body.returnId }).lean();
  if (!ret) throw fail(404, 'Return not found.');
  const raw = ret.raw || {};
  return {
    returnId: ret.returnId,
    locationId: text(body.locationId) || pick(raw, 'locationId', 'location_id', 'sellerLocationId'),
    serviceFulfilmentId: text(body.serviceFulfilmentId) || pick(raw, 'serviceFulfilmentId', 'service_fulfilment_id', 'serviceFulfillmentId'),
  };
}
const need = (cond, msg) => { if (!cond) throw fail(422, msg); };

async function afterReturnAction(res) {
  await syncReturns({ scope: 'recent' }).catch(() => {}); // bring the new status in straight away
  res.json({ ok: true });
}

r.post('/returns/approve', wrap(async (req, res) => {
  const c = await returnCtx(req.body || {});
  need(text(req.body.comments), 'Add a short comment.');
  need(c.locationId, 'Flipkart did not include the location for this return. Enter the location ID.');
  need(c.serviceFulfilmentId, 'Flipkart did not include the service fulfilment ID for this return. Enter it.');
  const item = { returnId: c.returnId, comments: text(req.body.comments), serviceFulfilmentId: c.serviceFulfilmentId, locationId: c.locationId };
  if (isDate(req.body.serviceDate)) item.serviceDate = req.body.serviceDate.slice(0, 10);
  assertProcessed((await fkOk({ method: 'POST', path: '/sellers/v2/returns/approve', data: { returns: [item] } })).data);
  await afterReturnAction(res);
}));

r.post('/returns/reject', wrap(async (req, res) => {
  const c = await returnCtx(req.body || {});
  need(text(req.body.comments), 'Add the reason for rejecting.');
  need(isDate(req.body.serviceDate), 'Enter the service date.');
  need(c.locationId, 'Flipkart did not include the location for this return. Enter the location ID.');
  need(c.serviceFulfilmentId, 'Flipkart did not include the service fulfilment ID for this return. Enter it.');
  const item = { returnId: c.returnId, comments: text(req.body.comments), serviceDate: req.body.serviceDate.slice(0, 10), serviceFulfilmentId: c.serviceFulfilmentId, locationId: c.locationId };
  assertProcessed((await fkOk({ method: 'POST', path: '/sellers/v2/returns/reject', data: { returns: [item] } })).data);
  await afterReturnAction(res);
}));

r.post('/returns/complete', wrap(async (req, res) => {
  const c = await returnCtx(req.body || {});
  need(c.locationId, 'Flipkart did not include the location for this return. Enter the location ID.');
  assertProcessed((await fkOk({ method: 'POST', path: '/sellers/v2/returns/complete', params: { locationId: c.locationId, returnIds: c.returnId } })).data);
  await afterReturnAction(res);
}));

r.post('/returns/pickup', wrap(async (req, res) => {
  const c = await returnCtx(req.body || {});
  need(isDate(req.body.pickupDate), 'Enter the pickup date.');
  need(c.locationId, 'Flipkart did not include the location for this return. Enter the location ID.');
  const item = { pickupDate: req.body.pickupDate.slice(0, 10), returnId: c.returnId, locationId: c.locationId };
  assertProcessed((await fkOk({ method: 'POST', path: '/sellers/v2/returns/pickup', data: { returns: [item] } })).data);
  await afterReturnAction(res);
}));

r.post('/returns/pickup-attempt', wrap(async (req, res) => {
  const c = await returnCtx(req.body || {});
  need(isDate(req.body.pickupDate) && isDate(req.body.newPickupDate), 'Enter the attempted pickup date and the new pickup date.');
  need(text(req.body.reason), 'Enter why the pickup did not happen.');
  need(c.locationId, 'Flipkart did not include the location for this return. Enter the location ID.');
  const item = { pickupDate: req.body.pickupDate.slice(0, 10), reason: text(req.body.reason), returnId: c.returnId, newPickupDate: req.body.newPickupDate.slice(0, 10), locationId: c.locationId };
  assertProcessed((await fkOk({ method: 'POST', path: '/sellers/v2/returns/pickupAttempt', data: { returns: [item] } })).data);
  await afterReturnAction(res);
}));

module.exports = r;
