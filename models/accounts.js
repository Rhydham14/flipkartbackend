// Standalone accounting data: stock ledger, sales, bank ledger, expenses, and Gemini config.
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
      bankSettlement: { type: Number, default: 0 }, // expected net price/settlement per unit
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
      type: String, // opening | sale | return | purchase | adjust | damage
      ref: String,
      unitCost: { type: Number, default: 0 },
      note: String,
      at: { type: Date, default: Date.now, index: true },
    });
    s.index({ type: 1, ref: 1, sku: 1 }, { unique: true });
    return s;
  })()
);

// One row per recorded sale.
const Sale = mongoose.model(
  'Sale',
  new Schema(
    {
      ref: { type: String, unique: true, index: true },
      orderId: String,
      shippedAt: { type: Date, index: true },
      amount: Number,
      fee: { type: Number, default: 0 },
      paidToBank: Boolean,
      txnId: String,
      returnTxnId: String,
      note: String,
      items: [{ sku: String, title: String, quantity: Number, price: Number, cost: Number }],
      voided: { type: Boolean, default: false }, // returned
      returnedAt: Date,
      returnAmount: Number,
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
      category: String, // sale | stock_purchase | return_debit | expense | investment | withdrawal | other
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

const GeminiConfig = mongoose.model(
  'GeminiConfig',
  new Schema(
    {
      key: { type: String, default: 'default', unique: true },
      apiKeyEnc: String,
      textModel: String,
      imageModel: String,
      textModels: [String],
      imageModels: [String],
      verifiedAt: Date,
    },
    { timestamps: true }
  )
);

module.exports = { AccountSettings, InventoryItem, StockMove, Sale, BankTxn, Expense, GeminiConfig };
