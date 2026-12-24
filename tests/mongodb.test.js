const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');

const { DataGuardDB } = require('../src/db');
const { createServer } = require('../server');
const { parseDatasetSource, inferSchemaProfile } = require('../src/pipeline');
const {
  connectMongo,
  disconnectMongo,
  getMongoStatus,
  sanitizeErrorMessage,
  normalizeMongoUriCredentials
} = require('../src/mongodb/connection');
const { SourceBatch } = require('../src/mongodb/models/SourceBatch');
const { RawSourceRecord } = require('../src/mongodb/models/RawSourceRecord');
const archiveService = require('../src/mongodb/archiveService');

function createTempSQLiteDB() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataguard-mongo-integration-test-'));
  const db = new DataGuardDB({ dbPath: ':memory:', outputDir: tmpDir });
  return { db, tmpDir };
}

function buildDisposableMongoUri() {
  const base = (process.env.MONGODB_URI && process.env.MONGODB_URI.trim())
    || 'mongodb://127.0.0.1:27017/dataguard_raw';
  const u = new URL(base);
  u.pathname = `/dataguard_raw_test_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  return u.toString();
}

// ============================================================================
// PART 1: MONGOOSE SCHEMAS, FLEXIBLE PAYLOADS, SAFETY GUARDS & OFFLINE HANDLING
// ============================================================================

test('Mongo Test 1: Connection status is honest, URL-encodes special password characters, and never leaks MONGODB_URI or credentials', () => {
  const status = getMongoStatus();
  assert.equal(typeof status.connected, 'boolean');
  assert.equal(typeof status.state, 'string');
  assert.ok(status.database_name);
  assert.ok(status.target);
  assert.equal('uri' in status, false);
  assert.equal('MONGODB_URI' in status, false);

  const encoded = normalizeMongoUriCredentials(
    'mongodb+srv://laheriswayam_db_user:P@ss:w#rd/1?%@cluster0.p49apv4.mongodb.net/dataguard_raw?retryWrites=true&w=majority'
  );
  assert.equal(
    encoded,
    'mongodb+srv://laheriswayam_db_user:P%40ss%3Aw%23rd%2F1%3F%25@cluster0.p49apv4.mongodb.net/dataguard_raw?retryWrites=true&w=majority'
  );

  const redacted = sanitizeErrorMessage(
    new Error('Auth failed for mongodb+srv://admin:SuperSecretPass@cluster0.example.mongodb.net/dataguard_raw')
  );
  assert.ok(!redacted.includes('SuperSecretPass'));
  assert.ok(redacted.includes('[REDACTED_MONGODB_URI]'));
});

test('Mongo Test 2: Mongoose SourceBatch schema validates required fields, enums, bounds, and indexes', async () => {
  const validBatch = new SourceBatch({
    sourceName: 'Dataset 3: clothing_schema_drift.csv',
    originalFilename: 'clothing_schema_drift.csv',
    fileFormat: 'csv',
    rowCount: 8,
    detectedSchema: { columnOrder: ['product_id', 'product_type', 'price', 'brand'], columns: {} },
    schemaFingerprint: 'abcd1234ef567890',
    pipelineRunId: 34,
    archiveStatus: 'LINKED_TO_RUN',
    contentHash: 'a'.repeat(64)
  });
  await validBatch.validate();

  const invalidFormat = new SourceBatch({
    sourceName: 'Bad Format',
    originalFilename: 'bad.xlsx',
    fileFormat: 'xlsx',
    rowCount: -3,
    detectedSchema: {},
    schemaFingerprint: 'fp',
    contentHash: 'hash'
  });
  let err = null;
  try {
    await invalidFormat.validate();
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.ok(err.errors.fileFormat);
  assert.ok(err.errors.rowCount);

  const indexFields = SourceBatch.schema.indexes().map(([spec]) => Object.keys(spec));
  assert.ok(indexFields.some((keys) => keys.includes('importedAt')));
  assert.ok(indexFields.some((keys) => keys.includes('contentHash')));
  assert.ok(indexFields.some((keys) => keys.includes('sourceName')));
});

test('Mongo Test 3: Mongoose RawSourceRecord enforces ObjectId batchId reference and rowNumber >= 1', async () => {
  const fakeBatchId = new mongoose.Types.ObjectId();
  const validRec = new RawSourceRecord({
    batchId: fakeBatchId,
    rowNumber: 1,
    payload: { product_id: 'CL-2026-301', price: '₹4,899' }
  });
  await validRec.validate();
  assert.ok(validRec.batchId instanceof mongoose.Types.ObjectId);

  const invalidRec = new RawSourceRecord({
    rowNumber: 0
  });
  let err = null;
  try {
    await invalidRec.validate();
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.ok(err.errors.batchId);
  assert.ok(err.errors.rowNumber);
  assert.ok(err.errors.payload);
});

test('Mongo Test 4 & 5: Flexible Schema.Types.Mixed payload preserves renamed columns, currency strings, nulls, and unknown supplier fields untouched', async () => {
  const batchId = new mongoose.Types.ObjectId();
  const driftedRawRow = {
    product_id: 'CL-2026-302',
    product_name: 'Handstitched Leather Chelsea Boots',
    product_type: 'Footwear',
    color: 'Black',
    price: '₹6,499',
    currency: 'INR',
    updated_at: '2026-05-08',
    brand: 'VeloceCraft',
    warehouse_zone: 'WEST-1',
    missing_col: null,
    supplier_meta: { batch_tag: 'AW26', fragile: false }
  };

  const docs = archiveService.buildRawRecordDocuments(batchId, [driftedRawRow]);
  assert.equal(docs.length, 1);

  const rawModelDoc = new RawSourceRecord(docs[0]);
  await rawModelDoc.validate();

  // Mutating original object afterward must not mutate archived payload copy
  driftedRawRow.brand = 'MUTATED';
  assert.equal(rawModelDoc.payload.brand, 'VeloceCraft');
  assert.equal(rawModelDoc.payload.product_type, 'Footwear');
  assert.equal(rawModelDoc.payload.price, '₹6,499');
  assert.equal(rawModelDoc.payload.warehouse_zone, 'WEST-1');
  assert.equal(rawModelDoc.payload.missing_col, null);
  assert.deepEqual(rawModelDoc.payload.supplier_meta, { batch_tag: 'AW26', fragile: false });
});

test('Mongo Test 6: Schema snapshot and fingerprint capture exact columns/types and change on schema drift', () => {
  const baselineCsv = fs.readFileSync(path.join(__dirname, '..', 'datasets', 'clothing_baseline.csv'), 'utf8');
  const driftCsv = fs.readFileSync(path.join(__dirname, '..', 'datasets', 'clothing_schema_drift.csv'), 'utf8');

  const pBase = parseDatasetSource(baselineCsv, 'csv');
  const profBase = inferSchemaProfile(pBase.headers, pBase.records);
  const snapBase = archiveService.buildDetectedSchemaSnapshot(profBase);
  const fpBase = archiveService.computeSchemaFingerprint(profBase);

  const pDrift = parseDatasetSource(driftCsv, 'csv');
  const profDrift = inferSchemaProfile(pDrift.headers, pDrift.records);
  const snapDrift = archiveService.buildDetectedSchemaSnapshot(profDrift);
  const fpDrift = archiveService.computeSchemaFingerprint(profDrift);

  assert.equal(snapBase.columnCount, 8);
  assert.ok(snapDrift.columnOrder.includes('product_type'));
  assert.ok(snapDrift.columnOrder.includes('brand'));
  assert.equal(snapDrift.columns.price.type, 'string');
  assert.notEqual(fpBase, fpDrift);
});

test('Mongo Test 9: Mongo unavailable error handling reports failure honestly and never pretends archival succeeded', async () => {
  // Force disconnect and point to an unreachable local port so test is deterministic
  await disconnectMongo();
  const prevUri = process.env.MONGODB_URI;
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:27099/dataguard_unreachable_test';
  try {
    const res = await archiveService.archiveIncomingSource({
      sourceName: 'Offline Test Batch',
      originalFilename: 'offline.csv',
      fileFormat: 'csv',
      content: 'product_id,price\nCL-1,100',
      records: [{ product_id: 'CL-1', price: 100 }],
      schemaProfile: inferSchemaProfile(['product_id', 'price'], [{ product_id: 'CL-1', price: 100 }])
    });
    assert.equal(res.archived, false);
    assert.equal(res.status, 'UNAVAILABLE');
    assert.ok(typeof res.error === 'string' && res.error.length > 0);
  } finally {
    if (prevUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = prevUri;
  }
});

test('Mongo Test 10: SQLite curated records and upload inspection remain unaffected when MongoDB is unavailable', async () => {
  await disconnectMongo();
  const prevUri = process.env.MONGODB_URI;
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:27099/dataguard_unreachable_test';
  const { db } = createTempSQLiteDB();
  db.runPreparedSource('clothing_baseline');
  const curatedBefore = db.listCuratedRecords().length;

  const { server } = createServer(db);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const csv = [
      'product_id,product_name,category,size,color,price,currency,updated_at,extra_tag',
      'CL-2026-951,Canvas Trainer,Shoes,M,Ivory,2999,INR,2026-09-01,TAG-A'
    ].join('\n');

    const res = await fetch(`http://localhost:${port}/api/uploads/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'offline_upload.csv', format: 'csv', content: csv })
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.run.total_records, 1);
    assert.equal(body.run.valid_combined, 0); // Still manual approval required
    assert.equal(body.mongo_archive.archived, false);
    assert.equal(body.mongo_archive.status, 'UNAVAILABLE');
    // SQLite curated records completely untouched
    assert.equal(db.listCuratedRecords().length, curatedBefore);

    const statusRes = await fetch(`http://localhost:${port}/api/mongo/status`).then((r) => r.json());
    assert.equal(statusRes.mongo.connected, false);
  } finally {
    server.close();
    if (prevUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = prevUri;
  }
});

test('Mongo Test 12 (Guard): Safe deletion policy blocks pipeline-linked or production batches and allows only TEST_UNPROCESSED unlinked batches', () => {
  // Linked to a pipeline run -> BLOCKED
  assert.throws(
    () => archiveService.assertBatchDeletable({
      originalFilename: 'clothing_baseline.csv',
      pipelineRunId: 32,
      archiveStatus: 'LINKED_TO_RUN'
    }),
    /Deletion blocked.*pipeline run #32/i
  );

  // Unlinked but status ARCHIVED -> BLOCKED
  assert.throws(
    () => archiveService.assertBatchDeletable({
      originalFilename: 'supplier.csv',
      pipelineRunId: null,
      archiveStatus: 'ARCHIVED'
    }),
    /only explicitly eligible TEST_UNPROCESSED/i
  );

  // Explicitly TEST_UNPROCESSED with pipelineRunId === null -> ALLOWED
  assert.equal(
    archiveService.assertBatchDeletable({
      originalFilename: 'disposable_test.csv',
      pipelineRunId: null,
      archiveStatus: 'TEST_UNPROCESSED'
    }),
    true
  );
});

// ============================================================================
// PART 2: LIVE MONGODB ATLAS / SERVER TEST (Tests 7, 8, 11, 12 against REAL dataguard_raw)
// Creates ONLY disposable test documents and deletes ONLY those exact _ids in finally.
// Never drops dataguard_raw and never modifies real/existing Atlas documents.
// ============================================================================

test('Mongo Live Integration (Tests 7, 8, 11, 12): Real MongoDB insert, find, findById, run linkage, duplicate reuse, status update, and safe test-batch cleanup', async (t) => {
  const conn = await connectMongo({ timeoutMs: 8000 });

  if (!conn.connected) {
    t.skip(`Real MongoDB server not reachable (${conn.error || 'disconnected'}) — skipping live DB round-trip.`);
    return;
  }

  const createdBatchIds = [];
  const runTag = `test_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

  try {
    assert.equal(mongoose.connection.readyState, 1);
    assert.equal(mongoose.connection.name, 'dataguard_raw');

    const sampleCsv = [
      'product_id,product_name,product_type,price,currency,updated_at,brand,test_tag',
      `CL-TEST-${runTag}-1,Leather Chelsea Boots,Footwear,"₹6,499",INR,2026-09-10,VeloceCraft,${runTag}`,
      `CL-TEST-${runTag}-2,Cashmere Cardigan,Knitwear,"₹4,299",INR,2026-09-11,NordKnit,${runTag}`
    ].join('\n');
    const parsed = parseDatasetSource(sampleCsv, 'csv');
    const profile = inferSchemaProfile(parsed.headers, parsed.records);

    // 1. Archive batch + RawSourceRecord documents (Tests 2, 3, 4, 5, 6)
    const archived1 = await archiveService.archiveIncomingSource({
      sourceName: `Disposable Atlas Test (${runTag})`,
      originalFilename: `disposable_${runTag}.csv`,
      fileFormat: 'csv',
      content: sampleCsv,
      records: parsed.records,
      schemaProfile: profile
    });
    assert.equal(archived1.archived, true);
    assert.equal(archived1.reused_existing, false);
    assert.equal(archived1.row_count, 2);
    createdBatchIds.push(archived1.batch_id);

    // 2. Duplicate batch handling (Test 11) — identical content reuses existing immutable batch
    const archived2 = await archiveService.archiveIncomingSource({
      sourceName: `Disposable Atlas Test Re-run (${runTag})`,
      originalFilename: `disposable_${runTag}.csv`,
      fileFormat: 'csv',
      content: sampleCsv,
      records: parsed.records,
      schemaProfile: profile
    });
    assert.equal(archived2.archived, true);
    assert.equal(archived2.reused_existing, true);
    assert.equal(archived2.batch_id, archived1.batch_id);

    // 3. Link batch to SQLite pipeline run (Test 8)
    const linked = await archiveService.linkBatchToPipelineRun(archived1.batch_id, 999001);
    assert.equal(linked.pipelineRunId, 999001);
    assert.equal(linked.archiveStatus, 'LINKED_TO_RUN');

    // 4. Read batches with find() and findById() (Test 7)
    const listRes = await archiveService.listSourceBatches({ limit: 50 });
    assert.equal(listRes.connected, true);
    assert.ok(listRes.batches.some((b) => String(b._id) === archived1.batch_id));

    const detail = await archiveService.getSourceBatchById(archived1.batch_id);
    assert.equal(detail.records.length, 2);
    assert.equal(detail.records[0].payload.product_type, 'Footwear');
    assert.equal(detail.records[0].payload.brand, 'VeloceCraft');
    assert.equal(detail.records[0].payload.price, '₹6,499');
    assert.equal(detail.records[0].payload.test_tag, runTag);

    // Linked batch must NOT be deletable via standard safe delete (Test 12)
    await assert.rejects(
      () => archiveService.deleteEligibleTestBatch(archived1.batch_id),
      /Deletion blocked/i
    );

    // 5. Explicitly unprocessed test batch CAN be updated & safely deleted (Test 12)
    const testBatch = await archiveService.archiveIncomingSource({
      sourceName: `Disposable Unprocessed Batch (${runTag})`,
      originalFilename: `unprocessed_${runTag}.csv`,
      fileFormat: 'csv',
      content: `product_id,price,test_tag\nCL-TMP-${runTag},999,${runTag}`,
      records: [{ product_id: `CL-TMP-${runTag}`, price: 999, test_tag: runTag }],
      schemaProfile: inferSchemaProfile(['product_id', 'price', 'test_tag'], [{ product_id: `CL-TMP-${runTag}`, price: 999, test_tag: runTag }]),
      isTestBatch: true
    });
    assert.equal(testBatch.archived, true);
    createdBatchIds.push(testBatch.batch_id);

    const statusUpdated = await archiveService.updateBatchStatus(testBatch.batch_id, 'ARCHIVED');
    assert.equal(statusUpdated.archiveStatus, 'ARCHIVED');
    await archiveService.updateBatchStatus(testBatch.batch_id, 'TEST_UNPROCESSED');

    const delRes = await archiveService.deleteEligibleTestBatch(testBatch.batch_id);
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.deleted_raw_records, 1);
  } finally {
    // Clean up ONLY the exact disposable test documents created above (never touch real Atlas data!)
    try {
      if (mongoose.connection.readyState === 1 && createdBatchIds.length > 0) {
        const objectIds = createdBatchIds.map((id) => new mongoose.Types.ObjectId(id));
        await RawSourceRecord.deleteMany({ batchId: { $in: objectIds } });
        await SourceBatch.deleteMany({ _id: { $in: objectIds } });
      }
    } finally {
      await disconnectMongo();
    }
  }
});
