// Accounting data: stock ledger, sales, bank ledger and expenses (standalone, independent from Flipkart Hub).
const mongoose = require('mongoose');
const { Schema } = mongoose;

// One document. Nothing is recorded until startedAt is set ("Start accounts" in the app).
const AccountSettings = mongoose.model(
  'AccountSettings',
  new Schema(
    {
      key: { type: String, default: 'default', unique: true },
      startedAt: Date,
      openingBalance: { type: Number, default: 0 },
      feePercent: { type: Number, default: 0 },
      settlementDays: Number,
    },
    { timestamps: true }
  )
);

const InventoryItem = mongoose.model(
  'InventoryItem',
  new Schema(
    {
      sku: { type: String, unique: true, index: true },
      title: String,
      costPrice: { type: Number, default: 0 }, // purchase cost per unit
      bankSettlement: { type: Number, default: 0 }, // expected bank settlement per unit
      stock: { type: Number, default: 0 },
      reorderLevel: { type: Number, default: 0 },
    },
    { timestamps: true }
  )
);

// Every change to stock. qty is signed (sales negative). unitCost is the cost at that moment, so profit stays correct if the cost changes later.
const StockMove = mongoose.model(
  'StockMove',
  (() => {
    const s = new Schema({
      sku: { type: String, index: true },
      qty: Number,
      type: String, // opening | sale | return | cancel_restock | purchase | adjust | damage
      ref: String,
      unitCost: { type: Number, default: 0 },
      note: String,
      at: { type: Date, default: Date.now, index: true },
    });
    s.index({ type: 1, ref: 1, sku: 1 }, { unique: true }); // an order can only move stock once
    return s;
  })()
);

// One row per recorded sale.
const Sale = mongoose.model(
  'Sale',
  new Schema(
    {
      shipmentId: { type: String, unique: true, index: true },
      orderId: String,
      shippedAt: { type: Date, index: true },
      amount: Number,
      expectedAmount: Number,
      settlementConfirmed: Boolean, // false on newly synced Flipkart orders until seller confirms/adjusts
      settlementAdjusted: { type: Boolean, default: false },
      settlementUpdatedAt: Date,
      fee: Number, // optional fees/charges on the sale (undefined on legacy synced sales)
      paidToBank: Boolean,
      txnId: String,
      returnTxnId: String,
      note: String,
      items: [{ sku: String, flipkartSku: String, orderQty: Number, comboQty: Number, title: String, quantity: Number, price: Number, cost: Number }],
      source: { type: String, default: 'manual' }, // manual | auto_flipkart
      orderItemIds: [String],
      returnId: String,
      voided: { type: Boolean, default: false }, // returned or cancelled
      returnedAt: Date,
      returnAmount: Number,
    },
    { timestamps: true }
  )
);

// Money Flipkart is expected to pay for a shipped order.
const Settlement = mongoose.model(
  'Settlement',
  new Schema(
    {
      shipmentId: { type: String, unique: true, index: true },
      orderId: String,
      gross: Number,
      fee: Number,
      net: Number,
      shippedAt: Date,
      expectedAt: { type: Date, index: true },
      status: { type: String, default: 'pending', index: true }, // pending | received | voided
      receivedAt: Date,
    },
    { timestamps: true }
  )
);

// The bank account ledger. Balance = opening balance + credits - debits.
const BankTxn = mongoose.model(
  'BankTxn',
  new Schema(
    {
      date: { type: Date, default: Date.now, index: true },
      type: { type: String, enum: ['credit', 'debit'] },
      amount: Number,
      category: String, // sale | settlement | stock_purchase | return_debit | cancel_debit | expense | investment | withdrawal | other
      ref: String,
      note: String,
      auto: { type: Boolean, default: false },
    },
    { timestamps: true }
  )
);

const Expense = mongoose.model(
  'Expense',
  new Schema(
    {
      date: { type: Date, default: Date.now, index: true },
      category: String,
      amount: Number,
      vendor: String,
      note: String,
      txnId: String, // the bank entry made for it, if paid from the bank
    },
    { timestamps: true }
  )
);

// A return or cancellation that needs an answer (restock? how much to deduct?) before it is closed.
const PendingAction = mongoose.model(
  'PendingAction',
  new Schema(
    {
      key: { type: String, unique: true, index: true }, // return:<id> or cancel:<shipmentId>
      kind: String, // return | cancel
      ref: String,
      shipmentId: String,
      orderId: String,
      title: String,
      reason: String,
      items: [{ sku: String, title: String, quantity: Number, price: Number }],
      suggestedAmount: { type: Number, default: 0 },
      hadSale: Boolean, // stock was already taken off for this order
      settlementStatus: String, // pending | received | none
      linked: Boolean, // matched to its order exactly
      status: { type: String, default: 'open', index: true },
      resolved: Schema.Types.Mixed,
      resolvedAt: Date,
    },
    { timestamps: true }
  )
);

// Maps a Flipkart listing SKU to one or more canonical OG SKUs in InventoryItem (supports single items, multipacks, and combos).
const ProductSkuMap = mongoose.model(
  'ProductSkuMap',
  new Schema(
    {
      flipkartSku: { type: String, unique: true, index: true },
      ogSku: { type: String, index: true }, // legacy single-SKU field; kept for backwards compatibility
      items: [
        {
          ogSku: { type: String, required: true },
          qty: { type: Number, default: 1, min: 1 },
        },
      ],
      bankSettlement: Number, // optional expected settlement per 1 Flipkart unit (overrides Inventory)
      note: String,
    },
    { timestamps: true }
  )
);

// Reusable combo presets (e.g. "Pack of 3": 2x square + 1x circle) to speed up mapping new Flipkart SKUs.
const ComboTemplate = mongoose.model(
  'ComboTemplate',
  new Schema(
    {
      name: { type: String, required: true, trim: true, unique: true },
      items: [
        {
          ogSku: { type: String, required: true },
          qty: { type: Number, default: 1, min: 1 },
        },
      ],
      bankSettlement: Number, // optional expected settlement per 1 Flipkart unit (overrides Inventory)
      note: String,
    },
    { timestamps: true }
  )
);

module.exports = { AccountSettings, InventoryItem, StockMove, Sale, Settlement, BankTxn, Expense, PendingAction, ProductSkuMap, ComboTemplate };
