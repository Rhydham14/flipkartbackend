const mongoose = require('mongoose');
const { Schema } = mongoose;

// Single document holding the one-time credentials (secret + tokens encrypted).
const Credential = mongoose.model(
  'Credential',
  new Schema(
    {
      key: { type: String, default: 'default', unique: true },
      appId: String,
      appSecretEnc: String,
      accessTokenEnc: String,
      tokenExpiresAt: Date,
      lastVerifiedAt: Date,
    },
    { timestamps: true }
  )
);

const Shipment = mongoose.model(
  'Shipment',
  new Schema(
    {
      shipmentId: { type: String, unique: true, index: true },
      orderIds: [String],
      state: { type: String, index: true },
      type: String,
      orderDate: { type: Date, index: true },
      dispatchByDate: { type: Date, index: true },
      deliveredAt: { type: Date, index: true },
      amount: Number,
      quantity: Number,
      items: [{ sku: String, fsn: String, orderItemId: String, title: String, quantity: Number, price: Number }],
      city: String,
      pincode: String,
      raw: Schema.Types.Mixed,
      hash: String,
      syncedAt: Date,
    },
    { timestamps: true }
  )
);

const Return = mongoose.model(
  'Return',
  new Schema(
    {
      returnId: { type: String, unique: true, index: true },
      orderItemId: String,
      sku: String,
      title: String,
      status: { type: String, index: true },
      source: String,
      reason: String,
      quantity: Number,
      createdAt_f: Date,
      raw: Schema.Types.Mixed,
      hash: String,
      syncedAt: Date,
    },
    { timestamps: true }
  )
);

const Listing = mongoose.model(
  'Listing',
  new Schema(
    {
      sku: { type: String, unique: true, index: true },
      listingId: String,
      productId: String,
      title: String,
      url: String,
      imageUrl: String,
      mrp: Number,
      sellingPrice: Number,
      status: { type: String, index: true },
      bucket: String, // which group Flipkart returned it in (e.g. "available" or "blocked")
      stock: Number,
      dispatchHours: Number,
      vertical: { type: String, index: true },
      verticalRaw: String,
      verticalSlug: String,
      superCategory: String,
      category: String,
      subCategory: String,
      breadcrumbs: [String],
      categoryPath: String,
      verticalFetchedAt: Date,
      raw: Schema.Types.Mixed,
      hash: String,
      syncedAt: Date,
    },
    { timestamps: true }
  )
);

const TrafficRow = mongoose.model(
  'TrafficRow',
  new Schema(
    {
      key: { type: String, unique: true, index: true }, // date|product, so re-importing replaces instead of doubling
      sku: String,
      fsn: String,
      listingId: String,
      title: String,
      date: String,
      impressions: Number,
      clicks: Number,
      addToCart: Number,
      orders: Number,
      source: String,
      fileName: String,
      importedAt: Date,
    },
    { timestamps: true }
  )
);

const TrafficImport = mongoose.model(
  'TrafficImport',
  new Schema({ fileName: String, source: String, rows: Number, perProduct: Boolean, unrecognisedColumns: [String], hash: String, fromDate: String, toDate: String, importedAt: Date })
);

const MarketCache = mongoose.model(
  'MarketCache',
  new Schema({ query: { type: String, unique: true }, items: [Schema.Types.Mixed], fetchedAt: Date })
);

const Advice = mongoose.model(
  'Advice',
  new Schema(
    { sku: { type: String, unique: true, index: true }, title: String, imageUrl: String, price: Number, mrp: Number, stock: Number, soldLast60d: Number, stats: Schema.Types.Mixed, suggestions: [Schema.Types.Mixed], competitors: [Schema.Types.Mixed], createdAt: Date },
    { strict: false }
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

// What the background sync did last, so the app can show "updated 1 min ago" and know when data changed.
const SyncState = mongoose.model(
  'SyncState',
  new Schema(
    {
      key: { type: String, default: 'default', unique: true },
      lastRunAt: Date,
      lastChangeAt: Date,
      lastChangeCount: Number,
      lastScope: String,
      lastTrigger: String,
      lastResult: Schema.Types.Mixed,
      lastError: String,
      errorCount: Number,
      runs: Number,
    },
    { strict: false }
  )
);

// The activity feed: one row per real change found at Flipkart (new order, status change, price or stock change...).
const ChangeLog = mongoose.model(
  'ChangeLog',
  new Schema(
    {
      at: { type: Date, default: Date.now, index: true, expires: 60 * 60 * 24 * 90 }, // kept for 90 days
      kind: String, // order | return | listing
      ref: String,
      text: String,
      from: String,
      to: String,
    },
    { versionKey: false }
  )
);

// Today's to-do list: some computed from your data, some planned by Gemini, some added by you.
const Task = mongoose.model(
  'Task',
  new Schema(
    {
      day: { type: String, index: true }, // India date, YYYY-MM-DD
      key: String, // lets us recognise the same task again (rules: fixed keys; AI: ai:<title>)
      title: String,
      detail: String,
      evidence: String, // the data the task is based on
      area: String, // orders | returns | stock | listings | pricing | growth | account | other
      where: { type: String, default: 'app' }, // app | hub
      priority: { type: String, default: 'medium' }, // high | medium | low
      link: String, // page in this app
      source: String, // rule | ai | me
      done: { type: Boolean, default: false },
      doneAt: Date,
      autoResolved: { type: Boolean, default: false },
    },
    { timestamps: true }
  )
);
Task.schema.index({ day: 1, key: 1 }, { unique: true });

// What we observed about public Flipkart products each day, so a trend can be measured from our own records.
const MarketSnapshot = mongoose.model(
  'MarketSnapshot',
  new Schema({ pid: { type: String, index: true }, day: String, title: String, price: Number, rating: Number, ratingCount: Number, query: String })
);
MarketSnapshot.schema.index({ pid: 1, day: 1 }, { unique: true });

// Product ideas that showed real demand and are now tracked every day.
const WatchQuery = mongoose.model('WatchQuery', new Schema({ query: { type: String, unique: true }, addedAt: { type: Date, default: Date.now } }));

const ApiLog = mongoose.model(
  'ApiLog',
  new Schema(
    {
      method: String,
      path: String,
      status: Number,
      ms: Number,
      error: String,
    },
    { timestamps: true }
  )
);

const PushDevice = mongoose.model(
  'PushDevice',
  new Schema(
    {
      token: { type: String, unique: true, index: true },
      platform: String,
      lastSeenAt: { type: Date, default: Date.now },
    },
    { timestamps: true }
  )
);

const PushSent = mongoose.model(
  'PushSent',
  new Schema(
    {
      key: { type: String, unique: true, index: true },
      at: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 },
    },
    { versionKey: false }
  )
);

module.exports = { Credential, Shipment, Return, Listing, TrafficRow, TrafficImport, MarketCache, Advice, GeminiConfig, SyncState, ChangeLog, Task, MarketSnapshot, WatchQuery, ApiLog, PushDevice, PushSent };
