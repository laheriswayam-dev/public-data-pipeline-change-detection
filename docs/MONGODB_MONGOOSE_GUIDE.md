# DataGuard — MongoDB & Mongoose Architectural Guide

This guide explains the NoSQL database concepts implemented in **DataGuard** using **MongoDB** and **Mongoose**, grounded directly in the real application source files.

---

## 1. Why DataGuard Uses Two Databases (Polyglot Persistence)

DataGuard separates raw, unpredictable supplier inputs from approved, strictly structured catalogue records:

| Layer | Database | Purpose |
|---|---|---|
| **Raw Supplier Archive & Schema Snapshots** | **MongoDB + Mongoose** (`dataguard_raw`) | Archives every incoming supplier file (`SourceBatch`) and every raw incoming row (`RawSourceRecord`) before cleaning. Supplier files frequently arrive with renamed columns (`product_type`), dropped columns (`size`), added columns (`brand`, `warehouse_code`), or currency strings (`"₹4,899"`). MongoDB document storage with `Schema.Types.Mixed` preserves these flexible payloads immutably without lossy normalization. |
| **Approved Curated Catalogue, Quarantine & Pipeline History** | **SQLite** (`data/dataguard.db` via `node:sqlite`) | Enforces relational integrity (`UNIQUE product_id`, numeric INR pricing, validated categories including `Shoes`, standard sizes `XS`–`XL`), quarantine remediation workflow, and deterministic CSV/JSON/Markdown exports. |

Curated SQLite products are **never duplicated** in MongoDB. Instead, each MongoDB `SourceBatch` links cleanly to its SQLite execution via `pipelineRunId`.

---

## 2. Core MongoDB & Mongoose Concepts in DataGuard

1. **Schema (`mongoose.Schema`):** Defines the shape, types, defaults, validation rules, and indexes of documents stored in a collection.
   - `src/mongodb/models/SourceBatch.js` defines `sourceBatchSchema`
   - `src/mongodb/models/RawSourceRecord.js` defines `rawSourceRecordSchema`
2. **Model (`mongoose.model`):** A compiled JavaScript constructor built from a Schema that provides query and persistence methods (`create`, `insertMany`, `find`, `findById`, `findByIdAndUpdate`, `findByIdAndDelete`).
3. **Document:** A single JSON-like BSON record stored inside a collection (for example, one archived supplier file in `sourcebatches`, or one original product row in `rawsourcerecords`).
4. **Collection:** A group of MongoDB documents analogous to a table in SQL, without forcing rigid identical columns on embedded `Mixed` payloads (`sourcebatches` and `rawsourcerecords`).
5. **ObjectId (`Schema.Types.ObjectId`):** MongoDB's globally unique 12-byte primary identifier (`_id`). `RawSourceRecord.batchId` stores an `ObjectId` referencing `SourceBatch._id` so raw rows are linked cleanly to their parent batch without embedding unbounded arrays inside one document.
6. **Validation:** Mongoose automatically validates required fields, enum values (`fileFormat: ['csv', 'json']`, `archiveStatus: ['ARCHIVED', 'LINKED_TO_RUN', 'TEST_UNPROCESSED']`), and numeric bounds (`rowCount >= 0`, `rowNumber >= 1`) before writing to MongoDB.
7. **Mixed Type (`Schema.Types.Mixed`):** Explicitly opts out of strict field stripping for a sub-document. Used on `RawSourceRecord.payload` and `SourceBatch.detectedSchema` so unexpected columns (`brand`, `warehouse_code`, `warehouse_zone`), renamed columns (`product_type`), and raw formatting (`"₹4,899"`, `null`) are preserved verbatim.
8. **CRUD (Create, Read, Update, Delete):** Implemented in `src/mongodb/archiveService.js` with strict immutability and history-protection guards.

---

## 3. Actual Mongoose Operations in DataGuard

### 1. Connect using `mongoose.connect()` (`src/mongodb/connection.js`)
```js
await mongoose.connect(uri, {
  serverSelectionTimeoutMS: timeoutMs,
  connectTimeoutMS: timeoutMs,
  socketTimeoutMS: 10000,
  maxPoolSize: 10,
  autoIndex: true
});
```
Connection attempts reuse a single in-flight promise, fail gracefully without interrupting SQLite if MongoDB is offline, and redact URIs from error messages so credentials are never logged.

### 2. Define a Mongoose Schema & Create the `SourceBatch` Model (`src/mongodb/models/SourceBatch.js`)
```js
const sourceBatchSchema = new Schema(
  {
    sourceName: { type: String, required: true, trim: true, index: true },
    originalFilename: { type: String, required: true, trim: true },
    fileFormat: { type: String, required: true, enum: ['csv', 'json'] },
    importedAt: { type: Date, default: Date.now, required: true, index: true },
    rowCount: { type: Number, required: true, min: 0 },
    detectedSchema: { type: Schema.Types.Mixed, required: true },
    schemaFingerprint: { type: String, required: true, trim: true },
    pipelineRunId: { type: Number, default: null, index: true },
    archiveStatus: {
      type: String,
      required: true,
      enum: ['ARCHIVED', 'LINKED_TO_RUN', 'TEST_UNPROCESSED'],
      default: 'ARCHIVED'
    },
    contentHash: { type: String, required: true, trim: true, index: true }
  },
  { collection: 'sourcebatches', minimize: false, versionKey: false }
);

const SourceBatch = mongoose.models.SourceBatch || mongoose.model('SourceBatch', sourceBatchSchema);
```

### 3. Create `RawSourceRecord` Documents with `Schema.Types.Mixed` (`src/mongodb/models/RawSourceRecord.js`)
```js
const rawSourceRecordSchema = new Schema(
  {
    batchId: { type: Schema.Types.ObjectId, ref: 'SourceBatch', required: true, index: true },
    rowNumber: { type: Number, required: true, min: 1 },
    payload: { type: Schema.Types.Mixed, required: true },
    importedAt: { type: Date, default: Date.now, required: true, index: true }
  },
  { collection: 'rawsourcerecords', minimize: false, versionKey: false }
);
rawSourceRecordSchema.index({ batchId: 1, rowNumber: 1 }, { unique: true });
```

### 4. Insert Batch & Multiple Raw Records (`src/mongodb/archiveService.js`)
```js
const batchDoc = await SourceBatch.create(batchData);
const rawDocs = buildRawRecordDocuments(batchDoc._id, records, batchDoc.importedAt);
await RawSourceRecord.insertMany(rawDocs, { ordered: true });
```
Before inserting, DataGuard checks `SourceBatch.findOne({ contentHash, fileFormat })` so re-importing an identical supplier file reuses the existing immutable batch rather than duplicating raw rows.

### 5. Read Source Batches Using `find()` (`src/mongodb/archiveService.js`)
```js
const batches = await SourceBatch.find()
  .sort({ importedAt: -1 })
  .limit(50)
  .lean();
```

### 6. Read a Specific Batch & Its Raw Rows Using `findById()` (`src/mongodb/archiveService.js`)
```js
const batch = await SourceBatch.findById(batchId).lean();
const records = await RawSourceRecord.find({ batchId: batch._id })
  .sort({ rowNumber: 1 })
  .lean();
```

### 7. Update Allowed Batch Status (`src/mongodb/archiveService.js`)
```js
const updated = await SourceBatch.findByIdAndUpdate(
  batchId,
  { $set: { pipelineRunId: Number(pipelineRunId), archiveStatus: 'LINKED_TO_RUN' } },
  { new: true, runValidators: true }
).lean();
```
*(Note: `RawSourceRecord` documents have Mongoose pre-update hooks that block in-place mutation so original supplier records remain immutable.)*

### 8. Safely Delete Only an Unprocessed Test Batch (`src/mongodb/archiveService.js`)
```js
assertBatchDeletable(existing); // Throws 403 if pipelineRunId !== null OR archiveStatus !== 'TEST_UNPROCESSED'
const deletedRows = await RawSourceRecord.deleteMany({ batchId: existing._id });
await SourceBatch.findByIdAndDelete(existing._id);
```
Batches linked to completed SQLite pipeline runs are protected from deletion to preserve full audit provenance.
