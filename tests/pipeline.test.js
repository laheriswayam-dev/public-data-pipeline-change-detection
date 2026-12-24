const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { DataGuardDB } = require('../src/db');
const { disconnectMongo } = require('../src/mongodb/connection');
const {
  ALLOWED_CATEGORIES,
  MAX_UPLOAD_BYTES,
  buildSuggestedFix,
  EXPLICIT_CATEGORY_MAP,
  generateCorrectionFieldSuggestions,
  validateSingleCuratedRecord,
  validateAndParseUploadedDataset
} = require('../src/pipeline');
const { createServer } = require('../server');

function createTempDB() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataguard-clothing-test-'));
  const db = new DataGuardDB({
    dbPath: ':memory:',
    outputDir: tmpDir
  });
  return { db, tmpDir };
}

test('Stage 1: clothing_baseline.csv establishes baseline schema and combines all 15 clean product records', () => {
  const { db } = createTempDB();
  const run1 = db.runPreparedSource('clothing_baseline');

  assert.equal(run1.total_records, 15);
  assert.equal(run1.valid_combined, 15);
  assert.equal(run1.quarantined_total, 0);
  assert.equal(run1.schema_status, 'COMPATIBLE');
  assert.equal(run1.volume_shift_pct, 0);

  const curated = db.listCuratedRecords();
  assert.equal(curated.length, 15);
  assert.equal(curated[0].currency, 'INR');
});

test('Stage 2: clothing_weekly_update.csv catches missing prices, duplicate product IDs, invalid sizes, and negative prices', () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');
  const run2 = db.runPreparedSource('clothing_weekly_update');

  assert.equal(run2.total_records, 16);
  assert.equal(run2.valid_combined, 10);
  assert.equal(run2.missing_count, 2);
  assert.equal(run2.duplicate_count, 2);
  assert.equal(run2.invalid_count, 2);
  assert.equal(run2.quarantined_total, 6);
  assert.equal(db.listCuratedRecords().length, 25);
});

test('Stage 3: clothing_schema_drift.csv detects renamed category->product_type, removed size, added brand, string price, distribution shifts, and -46.7% volume drop', () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');
  const run3 = db.runPreparedSource('clothing_schema_drift');

  assert.equal(run3.total_records, 8);
  assert.equal(run3.schema_status, 'INCOMPATIBLE_DRIFT');
  assert.equal(run3.valid_combined, 0);
  assert.equal(run3.quarantined_total, 8);
  assert.equal(run3.volume_shift_pct, -46.7);

  const removedNames = run3.schema_diff.removed_fields.map((f) => f.field).sort();
  assert.deepEqual(removedNames, ['category', 'size']);

  const addedNames = run3.schema_diff.added_fields.map((f) => f.field).sort();
  assert.deepEqual(addedNames, ['brand', 'product_type']);

  const typeChangedFields = run3.schema_diff.type_changes.map((t) => t.field);
  assert.ok(typeChangedFields.includes('price'));

  assert.ok(run3.schema_diff.category_changes.length > 0);
  assert.ok(run3.schema_diff.distribution_shifts.length > 0);
});

test('Stage 4: clothing_mock_api_response.json detects additive field warehouse_code, combines 10 valid rows, and quarantines 4 anomalies', () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');
  const run4 = db.runPreparedSource('clothing_mock_api_response');

  assert.equal(run4.total_records, 14);
  assert.equal(run4.valid_combined, 10);
  assert.equal(run4.quarantined_total, 4);
  assert.equal(run4.missing_count, 1);
  assert.equal(run4.duplicate_count, 1);
  assert.equal(run4.invalid_count, 1);
  assert.equal(run4.schema_quarantined_count, 1);
  assert.equal(run4.schema_status, 'DRIFT_WARNING');
});

test('CRUD & Quarantine Remediation: Add, View, Update, Delete, and Promote Quarantined Clothing Records', () => {
  const { db, tmpDir } = createTempDB();
  db.runAllPreparedSources();

  const initialCount = db.listCuratedRecords().length;
  assert.equal(initialCount, 35); // 15 + 10 + 0 + 10

  // 1. Add
  const added = db.addCuratedRecord({
    product_id: 'CL-2026-999',
    product_name: 'Tailored Merino Trench Coat',
    category: 'Jackets',
    size: 'L',
    color: 'Charcoal',
    price: 4599,
    currency: 'INR',
    updated_at: '2026-07-20'
  });
  assert.equal(added.product_id, 'CL-2026-999');
  assert.equal(db.listCuratedRecords().length, 36);

  // 2. Update
  const updated = db.updateCuratedRecord(added.id, {
    price: 4299,
    size: 'M'
  });
  assert.equal(updated.price, 4299);
  assert.equal(updated.size, 'M');

  // 3. Remediate & Promote from Quarantine: must BLOCK unresolved suggestion, then SUCCEED once user supplies required values
  const quarantinedList = db.listQuarantineRecords({ status: 'QUARANTINED' });
  assert.equal(quarantinedList.length, 18); // 6 from Dataset 2 + 8 from Dataset 3 + 4 from Mock API
  const qTarget = quarantinedList[0];
  assert.throws(
    () => db.resolveQuarantineRecord(qTarget.id, qTarget.suggested_fix),
    /Promotion blocked: unresolved required field/
  );
  const manualResolution = {
    ...qTarget.suggested_fix,
    product_id: qTarget.suggested_fix.product_id || `${qTarget.record_id}-MANUAL`,
    category: qTarget.suggested_fix.category || 'Jackets',
    size: qTarget.suggested_fix.size || 'L',
    price: qTarget.suggested_fix.price || 2499
  };
  const promoted = db.resolveQuarantineRecord(qTarget.id, manualResolution);
  assert.equal(promoted.promoted, true);
  assert.equal(db.listCuratedRecords().length, 37);

  // 4. Delete curated record
  db.deleteCuratedRecord(added.id);
  assert.equal(db.listCuratedRecords().length, 36);

  // 5. Verify disk export files exist and contain clothing schema headers
  const csvPath = path.join(tmpDir, 'cleaned_curated_dataset.csv');
  const jsonPath = path.join(tmpDir, 'cleaned_curated_dataset.json');
  const reportPath = path.join(tmpDir, 'pipeline_report.md');
  assert.ok(fs.existsSync(csvPath));
  assert.ok(fs.existsSync(jsonPath));
  assert.ok(fs.existsSync(reportPath));

  const csvHeader = fs.readFileSync(csvPath, 'utf8').split('\n')[0];
  assert.equal(csvHeader, 'product_id,product_name,category,size,color,price,currency,updated_at,source_name');
});

test('Database Safety: Non-destructive in-place migration preserves existing user record count and promoted statuses', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataguard-migration-test-'));
  const dbFile = path.join(tmpDir, 'legacy.db');
  const rawDb = new DatabaseSync(dbFile);

  rawDb.exec(`
    CREATE TABLE curated_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id TEXT UNIQUE NOT NULL,
      station_code TEXT NOT NULL,
      city TEXT NOT NULL,
      pollutant TEXT NOT NULL,
      reading_value REAL NOT NULL,
      unit TEXT NOT NULL,
      quality_flag TEXT NOT NULL,
      recorded_date TEXT NOT NULL,
      source_name TEXT NOT NULL,
      run_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE quarantine_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER,
      source_name TEXT NOT NULL,
      row_number INTEGER NOT NULL,
      record_id TEXT NOT NULL,
      issue_type TEXT NOT NULL,
      issue_summary TEXT NOT NULL,
      raw_payload TEXT NOT NULL,
      suggested_fix TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'QUARANTINED',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE TABLE pipeline_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_key TEXT NOT NULL,
      source_name TEXT NOT NULL,
      source_format TEXT NOT NULL,
      total_records INTEGER NOT NULL,
      valid_combined INTEGER NOT NULL,
      missing_count INTEGER NOT NULL,
      duplicate_count INTEGER NOT NULL,
      invalid_count INTEGER NOT NULL,
      schema_quarantined_count INTEGER NOT NULL,
      quarantined_total INTEGER NOT NULL,
      volume_shift_pct REAL NOT NULL,
      schema_status TEXT NOT NULL,
      schema_diff_json TEXT NOT NULL,
      profile_json TEXT NOT NULL,
      summary_notes TEXT NOT NULL,
      executed_at TEXT NOT NULL
    );
    CREATE TABLE pipeline_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  for (let i = 1; i <= 36; i++) {
    rawDb.prepare(`
      INSERT INTO curated_records (id, record_id, station_code, city, pollutant, reading_value, unit, quality_flag, recorded_date, source_name, run_id, created_at, updated_at)
      VALUES (?, ?, 'STN-1', 'Pune', 'PM2.5', 45.0, 'ug/m3', 'VERIFIED', '2026-01-10', 'Legacy Source', 1, '2026-11-28T16:00:00Z', '2026-11-28T16:00:00Z')
    `).run(100 + i, `AQ-2026-${100 + i}`);
  }
  rawDb.close();

  const migratedDb = new DataGuardDB({ dbPath: dbFile, outputDir: tmpDir });
  const records = migratedDb.listCuratedRecords();
  assert.equal(records.length, 36);
  assert.ok(records.every((r) => r.product_id && r.product_name && r.currency === 'INR'));
});

test('Quarantine Safety: Never invent category or size defaults; preserve raw values and block unresolved promotion', () => {
  // 1. Footwear must NEVER map to Shirts; missing size must NEVER default to M
  const footwearRaw = {
    product_id: 'CL-2026-302',
    product_name: 'Handstitched Leather Chelsea Boots',
    product_type: 'Footwear',
    color: 'Black',
    price: '₹6,499',
    currency: 'INR',
    updated_at: '2026-05-08',
    brand: 'VeloceCraft'
  };
  const footwearSug = buildSuggestedFix(footwearRaw);
  assert.equal(footwearSug.is_suggestion, true);
  assert.equal(footwearSug.category, null);
  assert.equal(footwearSug.size, null);
  assert.equal(footwearSug.price, 6499);
  assert.ok(footwearSug.unresolved_fields.includes('category'));
  assert.ok(footwearSug.unresolved_fields.includes('size'));
  assert.equal(footwearRaw.product_type, 'Footwear'); // raw input preserved untouched

  // 2. Accessories must NEVER map to Shirts; missing size remains null
  const accSug = buildSuggestedFix({
    product_id: 'CL-2026-305',
    product_name: 'Full-Grain Minimalist Tote Bag',
    product_type: 'Accessories',
    color: 'Sand',
    price: '₹3,499',
    currency: 'INR',
    updated_at: '2026-05-19'
  });
  assert.equal(accSug.category, null);
  assert.equal(accSug.size, null);
  assert.ok(accSug.unresolved_fields.includes('category'));
  assert.ok(accSug.unresolved_fields.includes('size'));

  // 3. Explicit documented category rule (Outerwear -> Jackets) is permitted as a suggestion, while missing size stays unresolved
  assert.equal(EXPLICIT_CATEGORY_MAP.Outerwear, 'Jackets');
  const outerwearSug = buildSuggestedFix({
    product_id: 'CL-2026-304',
    product_name: 'Italian Wool Double-Breasted Coat',
    product_type: 'Outerwear',
    color: 'Charcoal',
    price: '₹7,999',
    currency: 'INR',
    updated_at: '2026-05-15'
  });
  assert.equal(outerwearSug.category, 'Jackets');
  assert.equal(outerwearSug.size, null);
  assert.ok(outerwearSug.unresolved_fields.includes('size'));
  assert.ok(!outerwearSug.unresolved_fields.includes('category'));

  // 4. Invalid size (FREE_SIZE / XXL_CUSTOM) and negative or missing prices remain unresolved
  const invalidEntrySug = buildSuggestedFix({
    product_id: 'CL-2026-412',
    product_name: 'Structured Denim Overshirt',
    category: 'Jackets',
    size: 'FREE_SIZE',
    color: 'Navy',
    price: -1450,
    currency: 'INR',
    updated_at: '2026-06-14'
  });
  assert.equal(invalidEntrySug.size, null);
  assert.equal(invalidEntrySug.price, null);
  assert.ok(invalidEntrySug.unresolved_fields.includes('size'));
  assert.ok(invalidEntrySug.unresolved_fields.includes('price'));

  const missingPriceSug = buildSuggestedFix({
    product_id: 'CL-2026-211',
    product_name: 'Linen Mandarin Collar Shirt',
    category: 'Shirts',
    size: 'M',
    color: 'Ivory',
    price: null,
    currency: 'INR',
    updated_at: '2026-03-29'
  });
  assert.equal(missingPriceSug.price, null);
  assert.ok(missingPriceSug.unresolved_fields.includes('price'));

  // 5. Database promotion blocks unresolved rows and preserves raw_payload untouched
  const { db } = createTempDB();
  db.runAllPreparedSources();
  const footwearQ = db.listQuarantineRecords({ status: 'QUARANTINED' }).find((q) => q.record_id === 'CL-2026-302');
  assert.ok(footwearQ);
  assert.equal(footwearQ.raw_payload.product_type, 'Footwear');
  assert.equal(footwearQ.suggested_fix.category, null);
  assert.equal(footwearQ.suggested_fix.size, null);
  assert.throws(
    () => db.resolveQuarantineRecord(footwearQ.id, footwearQ.suggested_fix),
    /Promotion blocked: unresolved required field/
  );
});

test('Simplified UX Demo Flow: Missing shirt price (CL-2026-211) blocks missing/negative edits and saves valid manual correction into SQLite', () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');
  db.runPreparedSource('clothing_weekly_update');

  const beforeCount = db.listCuratedRecords().length;
  assert.equal(beforeCount, 25);

  const shirtQ = db
    .listQuarantineRecords({ status: 'QUARANTINED' })
    .find((q) => q.record_id === 'CL-2026-211');
  assert.ok(shirtQ, 'Linen Mandarin Collar Shirt (CL-2026-211) should be flagged for review');
  assert.equal(shirtQ.issue_type, 'MISSING_VALUE');
  assert.equal(shirtQ.raw_payload.product_name, 'Linen Mandarin Collar Shirt');
  assert.equal(shirtQ.raw_payload.price, null);
  assert.equal(shirtQ.suggested_fix.price, null);
  assert.ok(shirtQ.suggested_fix.unresolved_fields.includes('price'));

  // 1. Missing price cannot be approved
  assert.throws(
    () => db.resolveQuarantineRecord(shirtQ.id, shirtQ.suggested_fix),
    /Promotion blocked: unresolved required field/
  );

  // 2. Negative manual price must be rejected
  assert.throws(
    () => db.resolveQuarantineRecord(shirtQ.id, { ...shirtQ.suggested_fix, price: -150 }),
    /positive|price/i
  );

  // 3. Valid manual price (1699) passes validation and persists into SQLite curated_records
  const result = db.resolveQuarantineRecord(shirtQ.id, {
    ...shirtQ.suggested_fix,
    price: 1699
  });
  assert.equal(result.promoted, true);
  assert.equal(result.curated_record.product_id, 'CL-2026-211');
  assert.equal(result.curated_record.price, 1699);

  const afterCurated = db.listCuratedRecords({ search: 'CL-2026-211' });
  assert.equal(afterCurated.length, 1);
  assert.equal(afterCurated[0].product_name, 'Linen Mandarin Collar Shirt');
  assert.equal(afterCurated[0].price, 1699);
  assert.equal(db.listCuratedRecords().length, beforeCount + 1);

  // 4. Quarantine row is marked PROMOTED while preserving original raw_payload (price: null)
  const promotedRows = db.listQuarantineRecords({ status: 'PROMOTED' });
  const promotedShirt = promotedRows.find((q) => q.id === shirtQ.id);
  assert.ok(promotedShirt);
  assert.equal(promotedShirt.raw_payload.price, null);
});

// ============================================================================
// CUSTOM CSV / JSON UPLOAD TESTS (TC-01 through TC-06)
// ============================================================================

test('TC-01: Valid CSV upload returns accurate preview, detected columns, and record count', () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');

  const csvContent = [
    'product_id,product_name,category,size,color,price,currency,updated_at,season_tag',
    'CL-2026-701,Canvas Court Sneakers,Shoes,M,Ivory,2999,INR,2026-08-01,AW26',
    'CL-2026-702,Poplin Everyday Shirt,Shirts,L,Navy,,INR,2026-08-02,AW26'
  ].join('\n');

  const preview = db.previewUploadedDataset({
    filename: 'supplier_august_batch.csv',
    content: csvContent
  });

  assert.equal(preview.filename, 'supplier_august_batch.csv');
  assert.equal(preview.format, 'csv');
  assert.equal(preview.record_count, 2);
  assert.ok(preview.size_bytes > 0);
  assert.deepEqual(preview.columns, [
    'product_id', 'product_name', 'category', 'size', 'color', 'price', 'currency', 'updated_at', 'season_tag'
  ]);
  assert.equal(preview.preview_rows.length, 2);
  assert.equal(preview.preview_rows[0].season_tag, 'AW26'); // unknown column preserved
  assert.equal(preview.preview_rows[1].price, null);
});

test('TC-02: Valid JSON upload parses both root array and wrapped { records: [...] } formats', () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');

  const arrayJson = JSON.stringify([
    {
      product_id: 'CL-2026-711',
      product_name: 'Suede Runner Sneakers',
      category: 'Shoes',
      size: 'L',
      color: 'Sand',
      price: 3499,
      currency: 'INR',
      updated_at: '2026-08-05'
    }
  ]);

  const wrappedJson = JSON.stringify({
    dataset_label: 'SYNTHETIC DEMONSTRATION DATA',
    records: [
      {
        product_id: 'CL-2026-712',
        product_name: 'Merino Crewneck Sweater',
        category: 'Knitwear',
        size: 'M',
        color: 'Charcoal',
        price: 2699,
        currency: 'INR',
        updated_at: '2026-08-06',
        supplier_sku: 'SUP-712'
      }
    ]
  });

  const p1 = db.previewUploadedDataset({ filename: 'shoes_array.json', content: arrayJson });
  assert.equal(p1.format, 'json');
  assert.equal(p1.record_count, 1);
  assert.equal(p1.preview_rows[0].category, 'Shoes');

  const p2 = db.previewUploadedDataset({ filename: 'partner_feed.json', content: wrappedJson });
  assert.equal(p2.format, 'json');
  assert.equal(p2.record_count, 1);
  assert.ok(p2.columns.includes('supplier_sku'));
});

test('TC-03: Invalid CSV, malformed JSON, invalid root structures, empty files, and oversized uploads are rejected with clear errors', () => {
  // Empty file
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'empty.csv', content: '   ' }),
    /empty/i
  );

  // Headers-only CSV
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'headers_only.csv', content: 'product_id,product_name,price\n' }),
    /at least one product data row/i
  );

  // Unclosed quote in CSV
  assert.throws(
    () => validateAndParseUploadedDataset({
      filename: 'unclosed.csv',
      content: 'product_id,product_name,price\nCL-1,"Broken Shirt,1499'
    }),
    /unclosed quotation/i
  );

  // Column count mismatch in CSV
  assert.throws(
    () => validateAndParseUploadedDataset({
      filename: 'bad_cols.csv',
      content: 'product_id,product_name,price\nCL-1,Shirt,1499,EXTRA_VAL'
    }),
    /expected 3/i
  );

  // Malformed JSON syntax
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'broken.json', content: '{ "records": [ broken }' }),
    /Invalid JSON syntax/i
  );

  // Invalid root JSON structures
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'obj.json', content: '{"hello":"world"}' }),
    /Invalid JSON structure/i
  );
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'empty.json', content: '[]' }),
    /0 product records/i
  );
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'primitives.json', content: '[1, 2, 3]' }),
    /not a product object/i
  );

  // Oversized file (> 2 MB)
  const huge = 'product_id,product_name\n' + 'CL-1,' + 'A'.repeat(MAX_UPLOAD_BYTES + 100);
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'huge.csv', content: huge }),
    /2 MB maximum/i
  );
});

test('TC-04: Unsupported file types and path traversal filenames are rejected', () => {
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'notes.txt', content: 'hello' }),
    /Unsupported file format/i
  );
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'catalogue.xlsx', content: 'binary' }),
    /Unsupported file format/i
  );
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: '../../etc/passwd.csv', content: 'a,b\n1,2' }),
    /path traversal/i
  );
  assert.throws(
    () => validateAndParseUploadedDataset({ filename: 'folder\\evil.json', content: '[{"a":1}]' }),
    /path traversal/i
  );
});

test('TC-05 & TC-06: Uploaded dataset runs through the existing pipeline, surfaces schema & quality findings, and NEVER auto-approves into SQLite', async () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');
  const curatedBefore = db.listCuratedRecords().length;
  assert.equal(curatedBefore, 15);

  // Upload batch with: 1 valid Shoes product, 1 missing price, 1 duplicate ID (CL-2026-101), 1 invalid negative price, 1 unknown category ("Footwear"), plus an added column ("warehouse_zone")
  const customCsv = [
    'product_id,product_name,category,size,color,price,currency,updated_at,warehouse_zone',
    'CL-2026-801,Minimalist Leather Trainers,Shoes,M,Ivory,3299,INR,2026-08-10,WEST-1',
    'CL-2026-802,Linen Resort Shirt,Shirts,L,Olive,,INR,2026-08-10,WEST-1',
    'CL-2026-101,Duplicate Baseline Item,Shirts,M,Navy,1899,INR,2026-08-10,WEST-1',
    'CL-2026-804,Bad Negative Jacket,Jackets,L,Black,-500,INR,2026-08-10,WEST-1',
    'CL-2026-805,Slip-On Loafers,Footwear,M,Sand,2899,INR,2026-08-10,WEST-1'
  ].join('\n');

  // Preview must NOT touch curated DB
  const preview = db.previewUploadedDataset({ filename: 'autumn_upload.csv', content: customCsv });
  assert.equal(preview.record_count, 5);
  assert.equal(db.listCuratedRecords().length, curatedBefore);

  // Inspect runs through existing pipeline engine
  const run = db.inspectUploadedDataset({ filename: 'autumn_upload.csv', content: customCsv });
  assert.equal(run.source_key, 'custom_upload');
  assert.equal(run.source_name, 'Uploaded: autumn_upload.csv');
  assert.equal(run.total_records, 5);
  assert.equal(run.valid_ready_count, 1);
  assert.equal(run.missing_count, 1);
  assert.equal(run.duplicate_count, 1);
  assert.equal(run.invalid_count, 1);
  assert.equal(run.schema_quarantined_count, 1);
  assert.equal(run.require_manual_approval, true);
  assert.equal(run.valid_combined, 0); // TC-06: 0 auto-approved!
  assert.ok(run.schema_diff.added_fields.some((f) => f.field === 'warehouse_zone')); // Unknown column detected, not discarded
  assert.ok(run.schema_diff.category_changes.some((c) => c.new_values.includes('Footwear')));
  assert.equal(run.schema_diff.has_significant_volume_shift, true); // 5 vs 15 = -66.7%

  // TC-06: Curated SQLite database MUST remain completely unchanged until explicit approval
  assert.equal(db.listCuratedRecords().length, curatedBefore);

  // Valid row is staged as PENDING_APPROVAL and enters SQLite only upon explicit approval
  const pendingRow = db.listQuarantineRecords({ status: 'QUARANTINED', issue_type: 'PENDING_APPROVAL' })
    .find((q) => q.record_id === 'CL-2026-801');
  assert.ok(pendingRow, 'Valid uploaded record must wait in PENDING_APPROVAL until approved');
  assert.equal(pendingRow.raw_payload.warehouse_zone, 'WEST-1');

  const approved = db.resolveQuarantineRecord(pendingRow.id, pendingRow.suggested_fix);
  assert.equal(approved.promoted, true);
  assert.equal(approved.curated_record.product_id, 'CL-2026-801');
  assert.equal(approved.curated_record.category, 'Shoes');
  assert.equal(db.listCuratedRecords().length, curatedBefore + 1);

  // Verify HTTP endpoints /api/uploads/preview & /api/uploads/inspect on ephemeral port
  const { server } = createServer(db);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  try {
    const badRes = await fetch(`http://localhost:${port}/api/uploads/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'bad.txt', content: 'not allowed' })
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(`http://localhost:${port}/api/uploads/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'autumn_upload.csv', content: customCsv })
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.preview.record_count, 5);
  } finally {
    server.close();
  }
});

// ============================================================================
// SHOES CATEGORY TESTS (TC-07 through TC-11)
// ============================================================================

test('TC-07 to TC-11: Shoes category is supported everywhere, Footwear stays unresolved until manually mapped, and Shoes flows into filters, charts, and exports', () => {
  const { db, tmpDir } = createTempDB();
  db.runAllPreparedSources();

  // TC-07: Shoes is accepted in ALLOWED_CATEGORIES and single-record validation
  assert.ok(ALLOWED_CATEGORIES.includes('Shoes'));
  const validShoes = validateSingleCuratedRecord({
    product_id: 'CL-2026-880',
    product_name: 'Classic Suede Derby Shoes',
    category: 'Shoes',
    size: 'L',
    color: 'Charcoal',
    price: 3899,
    currency: 'INR',
    updated_at: '2026-08-12'
  });
  assert.equal(validShoes.isValid, true);

  // TC-08: Incoming "Footwear" (CL-2026-413 Vulcanized Canvas Low Sneakers) remains unresolved — NEVER auto-converted to Shoes!
  const sneakerQ = db.listQuarantineRecords({ status: 'QUARANTINED' })
    .find((q) => q.record_id === 'CL-2026-413');
  assert.ok(sneakerQ, 'CL-2026-413 should remain in quarantine');
  assert.equal(sneakerQ.issue_type, 'CATEGORY_DRIFT');
  assert.equal(sneakerQ.raw_payload.product_name, 'Vulcanized Canvas Low Sneakers');
  assert.equal(sneakerQ.raw_payload.category, 'Footwear');
  assert.equal(sneakerQ.suggested_fix.category, null);
  assert.ok(sneakerQ.suggested_fix.unresolved_fields.includes('category'));

  // TC-10: Unknown categories ("Footwear" / null / "Accessories") cannot be promoted without manual correction
  assert.throws(
    () => db.resolveQuarantineRecord(sneakerQ.id, sneakerQ.suggested_fix),
    /Promotion blocked: unresolved required field/
  );
  assert.throws(
    () => db.resolveQuarantineRecord(sneakerQ.id, { ...sneakerQ.suggested_fix, category: 'Footwear' }),
    /Category must be one of/
  );

  // TC-09: Manually assigning Shoes saves cleanly and preserves original raw_payload ("Footwear")
  const promoted = db.resolveQuarantineRecord(sneakerQ.id, {
    ...sneakerQ.suggested_fix,
    category: 'Shoes'
  });
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.curated_record.product_id, 'CL-2026-413');
  assert.equal(promoted.curated_record.category, 'Shoes');

  const promotedQ = db.listQuarantineRecords({ status: 'PROMOTED' }).find((q) => q.id === sneakerQ.id);
  assert.equal(promotedQ.raw_payload.category, 'Footwear'); // Original raw value preserved

  // TC-11: Shoes appears in catalogue filters, analytics/charts, CSV, JSON, and Markdown findings report
  const filteredShoes = db.listCuratedRecords({ category: 'Shoes' });
  assert.equal(filteredShoes.length, 1);
  assert.equal(filteredShoes[0].product_name, 'Vulcanized Canvas Low Sneakers');

  const analytics = db.getSummaryAndAnalytics();
  const shoesSummary = analytics.summaries.by_category.find((c) => c.category === 'Shoes');
  const shoesChart = analytics.charts.category_distribution.find((c) => c.category === 'Shoes');
  assert.ok(shoesSummary && shoesSummary.record_count === 1);
  assert.ok(shoesChart && shoesChart.avg_price === 3299);

  const csvOut = fs.readFileSync(path.join(tmpDir, 'cleaned_curated_dataset.csv'), 'utf8');
  const jsonOut = JSON.parse(fs.readFileSync(path.join(tmpDir, 'cleaned_curated_dataset.json'), 'utf8'));
  const mdOut = fs.readFileSync(path.join(tmpDir, 'pipeline_report.md'), 'utf8');
  assert.ok(csvOut.includes('CL-2026-413,Vulcanized Canvas Low Sneakers,Shoes,'));
  assert.ok(jsonOut.records.some((r) => r.product_id === 'CL-2026-413' && r.category === 'Shoes'));
  assert.ok(mdOut.includes('| Shoes | 1 |'));
});

// ============================================================================
// DATABASE STATUS LABELS, RUN NUMBERING & SMART SUGGESTIONS (FIXES 1-5)
// ============================================================================

test('Dual database status reporting and UI storage labels stay separated and accurate', async () => {
  const { db, tmpDir } = createTempDB();
  db.runPreparedSource('clothing_baseline');

  const sqliteStatus = db.getSqliteStatus();
  assert.equal(sqliteStatus.connected, true);
  assert.equal(sqliteStatus.engine, 'SQLite');
  assert.equal(sqliteStatus.role, 'Curated catalogue and quarantine');

  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(html.includes('id="sidebar-mongo-status"'));
  assert.ok(html.includes('id="sidebar-sqlite-status"'));
  assert.ok(html.includes('Raw source archive'));
  assert.ok(html.includes('Curated catalogue and quarantine'));
  assert.ok(html.includes('SQLite (quarantine_records)'));
  assert.ok(html.includes('SQLite (curated_records)'));
  assert.ok(html.includes('SQLite (pipeline_runs)'));
  assert.ok(html.includes('MongoDB Atlas (dataguard_raw)'));
  assert.ok(html.includes('All approved products'));
  assert.ok(html.includes('Across all imports'));
  assert.ok(html.includes('Recent Inspections'));
  assert.ok(html.includes('Inspection History'));
  assert.ok(appJs.includes('This inspection only'));
  assert.ok(appJs.includes('Inspection #'));

  const { server } = createServer(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const overviewRes = await fetch(`http://127.0.0.1:${port}/api/overview`);
    assert.equal(overviewRes.status, 200);
    const overviewData = await overviewRes.json();
    assert.equal(overviewData.sqlite_status.connected, true);
    assert.equal(overviewData.sqlite_status.engine, 'SQLite');

    const mongoRes = await fetch(`http://127.0.0.1:${port}/api/mongo/status`);
    assert.equal(mongoRes.status, 200);
    const mongoData = await mongoRes.json();
    assert.equal(typeof mongoData.mongo.connected, 'boolean');
    assert.equal(typeof mongoData.mongo.state, 'string');
    assert.ok(mongoData.mongo.database_name);
    assert.equal('uri' in mongoData.mongo, false);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
    await disconnectMongo();
  }
});

test('Pipeline run numbering allocates sequential IDs atomically, orders newest first, and formats consistently', async () => {
  const { db, tmpDir } = createTempDB();
  const r1 = db.runPreparedSource('clothing_baseline');
  const r2 = db.runPreparedSource('clothing_weekly_update');
  const r3 = db.runPreparedSource('clothing_schema_drift');

  assert.deepEqual([r1.id, r2.id, r3.id], [1, 2, 3]);
  const runs = db.listRuns();
  assert.deepEqual(runs.map((r) => r.id), [3, 2, 1]);
  assert.deepEqual(runs.map((r) => r.run_number), [3, 2, 1]);

  const singleRun = db.getRunById(3);
  assert.equal(singleRun.run_number, 3);

  const mdOut = fs.readFileSync(path.join(tmpDir, 'pipeline_report.md'), 'utf8');
  assert.ok(mdOut.includes('| Run #3 |'));
  assert.ok(mdOut.includes('| Run #2 |'));
  assert.ok(mdOut.includes('| Run #1 |'));

  const { server } = createServer(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/runs`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.runs.map((r) => r.run_number), [3, 2, 1]);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
  }
});

test('Smart field suggestions provide evidence-based values, block negative prices, avoid auto-approval, and never invent values', async () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');
  db.runPreparedSource('clothing_weekly_update');

  const initialCuratedCount = db.listCuratedRecords().length;

  // Example A: Missing shirt price (CL-2026-211)
  const missingShirt = db.listQuarantineRecords({ status: 'QUARANTINED' })
    .find((q) => q.record_id === 'CL-2026-211');
  assert.ok(missingShirt, 'CL-2026-211 should be quarantined');

  const shirtSuggestions = db.getQuarantineFieldSuggestions(missingShirt.id);
  assert.ok(shirtSuggestions.price.items.length > 0, 'Should suggest observed shirt prices');
  shirtSuggestions.price.items.forEach((item) => {
    const val = Number(item.value);
    assert.ok(Number.isFinite(val) && val > 0 && val <= 50000, 'Suggested price must be valid positive INR');
    assert.ok(item.reason.includes('Observed in comparable Shirts product'));
  });
  assert.ok(shirtSuggestions.size.items.length > 0 && shirtSuggestions.color.items.length > 0);
  assert.ok(shirtSuggestions.currency.items.some((it) => it.value === 'INR'));
  assert.ok(shirtSuggestions.updated_at.items.every((it) => /^\d{4}-\d{2}-\d{2}$/.test(it.value)));

  // Example B: Negative knitwear price (CL-2026-214, raw price -899)
  const negKnit = db.listQuarantineRecords({ status: 'QUARANTINED' })
    .find((q) => q.record_id === 'CL-2026-214');
  assert.ok(negKnit, 'CL-2026-214 should be quarantined');

  const knitSuggestions = db.getQuarantineFieldSuggestions(negKnit.id);
  assert.ok(knitSuggestions.price.items.length > 0, 'Should suggest observed Knitwear prices');
  knitSuggestions.price.items.forEach((item) => {
    assert.ok(Number(item.value) > 0, 'Negative raw price -899 must NEVER be suggested');
    assert.notEqual(Number(item.value), 899);
    assert.ok(item.reason.includes('Knitwear'));
  });

  // Negative manual entry remains strictly blocked on approval
  assert.throws(
    () => db.resolveQuarantineRecord(negKnit.id, { ...negKnit.suggested_fix, price: -150 }),
    /Price must be a valid positive number/i
  );

  // Duplicate product ID suggestions must be unique and not collide with curated or quarantined IDs
  const dupItem = db.listQuarantineRecords({ status: 'QUARANTINED', issue_type: 'DUPLICATE' })[0];
  assert.ok(dupItem, 'A duplicate record should exist in quarantine');
  const dupSuggestions = db.getQuarantineFieldSuggestions(dupItem.id);
  assert.ok(dupSuggestions.product_id.items.length > 0);
  const existingIds = new Set([
    ...db.listCuratedRecords().map((r) => r.product_id),
    ...db.listQuarantineRecords({ status: 'ALL', issue_type: 'ALL' }).map((q) => q.record_id)
  ]);
  dupSuggestions.product_id.items.forEach((cand) => {
    assert.equal(existingIds.has(cand.value), false, `Suggested ID ${cand.value} must be unused`);
  });

  // HTTP endpoint leaves quarantine and curated records untouched (no auto-approve)
  const { server } = createServer(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/quarantine/${missingShirt.id}/suggestions?category=Shirts&size=M`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.suggestions.price.items.length > 0);
    assert.equal(db.listCuratedRecords().length, initialCuratedCount);
    assert.equal(db.listQuarantineRecords({ status: 'QUARANTINED' }).some((q) => q.id === missingShirt.id), true);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
  }

  // Zero-fabrication guarantee: no curated evidence (or unpopulated category like Shoes) returns empty list + manual guidance
  const emptyEvidence = generateCorrectionFieldSuggestions({
    rawPayload: { product_id: 'CL-2026-999', product_name: 'Unknown Jacket', category: 'Jackets', size: 'L', price: '' },
    draft: { category: 'Jackets', size: 'L', price: null },
    curatedRecords: [],
    quarantineRecords: []
  });
  assert.equal(emptyEvidence.price.items.length, 0);
  assert.ok(emptyEvidence.price.emptyMessage.includes('Enter the verified supplier price manually'));
  assert.equal(emptyEvidence.size.items.length, 0);
  assert.equal(emptyEvidence.color.items.length, 0);

  const shoesNoHistory = generateCorrectionFieldSuggestions({
    rawPayload: { product_id: 'CL-2026-880', product_name: 'Canvas Sneakers', category: 'Shoes', size: 'M', price: '' },
    draft: { category: 'Shoes', size: 'M', price: null },
    curatedRecords: db.listCuratedRecords(),
    quarantineRecords: db.listQuarantineRecords({ status: 'ALL', issue_type: 'ALL' })
  });
  assert.equal(shoesNoHistory.price.items.length, 0);
  assert.ok(shoesNoHistory.price.emptyMessage.includes('No validated Shoes records exist'));
  assert.equal(shoesNoHistory.size.items.length, 0);
});

test('Run-filtered quarantine API returns unresolved run items, excludes promoted rows, preserves run totals, and handles 0-item runs', async () => {
  const { db } = createTempDB();
  const r1 = db.runPreparedSource('clothing_baseline');
  const r2 = db.runPreparedSource('clothing_weekly_update');
  const r3 = db.runPreparedSource('clothing_schema_drift');

  assert.equal(r1.id, 1);
  assert.equal(r2.id, 2);
  assert.equal(r3.id, 3);

  // Promote one flagged row in Run #2 (CL-2026-214 negative knitwear price)
  const negItem = db.listQuarantineRecords({ run_id: r2.id, status: 'QUARANTINED' })
    .find((q) => q.record_id === 'CL-2026-214');
  assert.ok(negItem);
  db.resolveQuarantineRecord(negItem.id, { ...negItem.suggested_fix, price: 1999 });

  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(appJs.includes('state.runs.slice(0, 3)'));
  assert.ok(appJs.includes('openReviewForRun('));
  assert.ok(html.includes('id="review-run-banner"'));
  assert.ok(html.includes('id="btn-review-clear-run"'));

  const { server } = createServer(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // Run #2 originally quarantined 6 rows; after promoting 1, queue must show 5 unresolved and exclude CL-2026-214
    const res2 = await fetch(`http://127.0.0.1:${port}/api/quarantine?status=QUARANTINED&issue_type=ALL&run_id=${r2.id}`);
    assert.equal(res2.status, 200);
    const data2 = await res2.json();
    assert.equal(data2.records.length, 5);
    assert.ok(data2.records.every((q) => q.run_id === r2.id && q.status === 'QUARANTINED'));
    assert.equal(data2.records.some((q) => q.record_id === 'CL-2026-214'), false);
    assert.equal(data2.run_counts.total_flagged, 6);
    assert.equal(data2.run_counts.unresolved_count, 5);
    assert.equal(data2.run_counts.promoted_count, 1);

    // Run #1 (15 clean baseline rows auto-approved -> 0 unresolved) must return 0 rows, never rows from Run #2 or #3
    const res1 = await fetch(`http://127.0.0.1:${port}/api/quarantine?status=QUARANTINED&issue_type=ALL&run_id=${r1.id}`);
    assert.equal(res1.status, 200);
    const data1 = await res1.json();
    assert.equal(data1.records.length, 0);
    assert.equal(data1.run_counts.unresolved_count, 0);
    assert.equal(data1.run.id, r1.id);

    // Run #3 (schema drift) shows only Run #3 rows
    const res3 = await fetch(`http://127.0.0.1:${port}/api/quarantine?status=QUARANTINED&issue_type=ALL&run_id=${r3.id}`);
    assert.equal(res3.status, 200);
    const data3 = await res3.json();
    assert.equal(data3.records.length, 8);
    assert.ok(data3.records.every((q) => q.run_id === r3.id));
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
  }
});

test('Recent Inspections and overview compute live approved/unresolved counts while preserving immutable historical inspection stats', async () => {
  const { db } = createTempDB();
  db.runPreparedSource('clothing_baseline');

  // Stage an INCOMPATIBLE_DRIFT 5-row upload (category -> product_type + extra column) so all 5 are quarantined at inspection
  const driftedCsv = [
    'product_id,product_name,product_type,color,price,currency,updated_at,supplier_tag',
    'DG-TEST-501,Test Cotton Shirt,Shirts,Ivory,1599,INR,2026-09-01,TAG1',
    'DG-TEST-502,Test Denim Jacket,Jackets,Navy,3499,INR,2026-09-01,TAG1',
    'DG-TEST-503,Test Wool Knitwear,Knitwear,Olive,2299,INR,2026-09-01,TAG1',
    'DG-TEST-504,Test Chino Trousers,Trousers,Charcoal,1999,INR,2026-09-01,TAG1',
    'DG-TEST-505,Test Summer Dress,Dresses,Sand,2499,INR,2026-09-01,TAG1'
  ].join('\n');

  const runDrift = db.inspectUploadedDataset({ filename: 'drift_batch_5.csv', content: driftedCsv });
  assert.equal(runDrift.total_records, 5);
  assert.equal(runDrift.schema_status, 'INCOMPATIBLE_DRIFT');
  assert.equal(runDrift.quarantined_total, 5);

  // Approve all 5 quarantined items manually into curated catalogue (supplying missing size = 'M')
  const qRows = db.listQuarantineRecords({ run_id: runDrift.id, status: 'QUARANTINED' });
  assert.equal(qRows.length, 5);
  qRows.forEach((q) => {
    db.resolveQuarantineRecord(q.id, { ...q.suggested_fix, size: 'M' });
  });

  // Also add an older partially resolved run (clothing_weekly_update: 10 valid + 6 flagged -> promote 2 -> 12 approved, 4 unresolved)
  const runWeekly = db.runPreparedSource('clothing_weekly_update');
  const qWeekly = db.listQuarantineRecords({ run_id: runWeekly.id, status: 'QUARANTINED' });
  db.resolveQuarantineRecord(qWeekly.find((q) => q.record_id === 'CL-2026-214').id, {
    ...qWeekly.find((q) => q.record_id === 'CL-2026-214').suggested_fix,
    price: 2199
  });
  db.resolveQuarantineRecord(qWeekly.find((q) => q.record_id === 'CL-2026-213').id, {
    ...qWeekly.find((q) => q.record_id === 'CL-2026-213').suggested_fix,
    size: 'L'
  });

  const runs = db.listRuns();
  const checkedDrift = runs.find((r) => r.id === runDrift.id);
  const checkedWeekly = runs.find((r) => r.id === runWeekly.id);

  // Original inspection-time fields remain immutable
  assert.equal(checkedDrift.valid_combined, 0);
  assert.equal(checkedDrift.quarantined_total, 5);
  assert.equal(checkedDrift.schema_status, 'INCOMPATIBLE_DRIFT');

  // Authoritative live SQLite counts reflect complete resolution for drift batch & partial resolution for weekly batch
  assert.equal(checkedDrift.current_approved_count, 5);
  assert.equal(checkedDrift.current_unresolved_count, 0);
  assert.equal(checkedDrift.current_promoted_count, 5);
  assert.equal(checkedDrift.review_completed, true);

  assert.equal(checkedWeekly.valid_combined, 10);
  assert.equal(checkedWeekly.quarantined_total, 6);
  assert.equal(checkedWeekly.current_approved_count, 12);
  assert.equal(checkedWeekly.current_unresolved_count, 4);
  assert.equal(checkedWeekly.review_completed, false);

  const singleDrift = db.getRunById(runDrift.id);
  assert.equal(singleDrift.current_approved_count, 5);
  assert.equal(singleDrift.current_unresolved_count, 0);
  assert.equal(singleDrift.review_completed, true);

  // Global Products Needing Attention counts only currently unresolved items across all runs (0 + 4 + 0 = 4)
  const { server } = createServer(db);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const overview = await fetch(`http://127.0.0.1:${port}/api/overview`).then((r) => r.json());
    assert.equal(overview.kpis.active_quarantine_count, 4);
    const apiDrift = overview.recent_runs.find((r) => r.id === runDrift.id);
    assert.equal(apiDrift.current_approved_count, 5);
    assert.equal(apiDrift.current_unresolved_count, 0);
    assert.equal(apiDrift.schema_status, 'INCOMPATIBLE_DRIFT');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
  }
});
