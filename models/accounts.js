// Accounting data: stock ledger, sales, settlements, bank ledger, expenses and the return/cancel inbox.
const mongoose = require('mongoose');
const { Schema } = mongoose;

// One document. Nothing is automatic until startedAt is set ("Start accounts" in the app).
const AccountSettings = mongoose.model(
  'AccountSettings',
  new Schema(
    {
      key: { type: String, default: 'default', unique: true },
      startedAt: Date,
      openingBalance: { type: Number, default: 0 },
      feePercent: { type: Number, default: 0 }, // Flipkart commission and fees taken out of each settlement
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
      costPrice: { type: Number, default: 0 },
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

// One row per shipped order.
const Sale = mongoose.model(
  'Sale',
  new Schema(
    {
      shipmentId: { type: String, unique: true, index: true },
      orderId: String,
      shippedAt: { type: Date, index: true },
      amount: Number,
      items: [{ sku: String, title: String, quantity: Number, price: Number, cost: Number }],
      voided: { type: Boolean, default: false }, // returned or cancelled before the money came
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
      category: String, // settlement | return_debit | cancel_debit | expense | investment | withdrawal | other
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

module.exports = { AccountSettings, InventoryItem, StockMove, Sale, Settlement, BankTxn, Expense, PendingAction };
