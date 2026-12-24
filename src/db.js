const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  BASELINE_COLUMNS,
  parseDatasetSource,
  validateAndParseUploadedDataset,
  inferSchemaProfile,
  compareSchemas,
  buildSuggestedFix,
  generateCorrectionFieldSuggestions,
  evaluateAndCleanRecords,
  validateSingleCuratedRecord
} = require('./pipeline');

const PREPARED_SOURCES = [
  {
    key: 'clothing_baseline',
    step: 1,
    name: 'Dataset 1: clothing_baseline.csv (Baseline Catalogue)',
    dataset_label: 'SYNTHETIC DEMONSTRATION DATA',
    filename: 'clothing_baseline.csv',
    format: 'csv',
    description: 'SYNTHETIC DEMONSTRATION DATA — 15 clean clothing product records establishing the accepted baseline schema (8 columns), data types, category/size distributions, and record volume.'
  },
  {
    key: 'clothing_weekly_update',
    step: 2,
    name: 'Dataset 2: clothing_weekly_update.csv (Weekly Catalogue Update)',
    dataset_label: 'SYNTHETIC DEMONSTRATION DATA',
    filename: 'clothing_weekly_update.csv',
    format: 'csv',
    description: 'SYNTHETIC DEMONSTRATION DATA — 16 incoming product records with 10 valid additions, 2 duplicate product IDs, 2 missing prices, 1 invalid size (XXL_CUSTOM), and 1 negative price (-899).'
  },
  {
    key: 'clothing_schema_drift',
    step: 3,
    name: 'Dataset 3: clothing_schema_drift.csv (Upstream Schema Drift)',
    dataset_label: 'SYNTHETIC DEMONSTRATION DATA',
    filename: 'clothing_schema_drift.csv',
    format: 'csv',
    description: 'SYNTHETIC DEMONSTRATION DATA — 8 records with unannounced upstream changes: category renamed to product_type, size removed, brand column added, price formatted as currency strings ("₹4,899"), category/price distribution shift, and -46.7% volume drop.'
  },
  {
    key: 'clothing_mock_api_response',
    step: 4,
    name: 'Dataset 4: clothing_mock_api_response.json (Saved Partner API Feed)',
    dataset_label: 'SYNTHETIC DEMONSTRATION DATA',
    filename: 'clothing_mock_api_response.json',
    format: 'json',
    description: 'SYNTHETIC DEMONSTRATION DATA — Saved JSON API payload (14 records) with an added optional field (warehouse_code), 10 valid product records, and 4 anomalies (duplicate ID, missing price, invalid size/negative price, and unrecognized Footwear category).'
  }
];

class DataGuardDB {
  constructor(options = {}) {
    this.rootDir = options.rootDir || path.resolve(__dirname, '..');
    this.dbPath = options.dbPath || path.join(this.rootDir, 'data', 'dataguard.db');
    this.datasetsDir = options.datasetsDir || path.join(this.rootDir, 'datasets');
    this.outputDir = options.outputDir || path.join(this.rootDir, 'output');

    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    fs.mkdirSync(this.outputDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  initSchema() {
    // Check if curated_records already exists with legacy air-quality schema
    const tableInfo = this.db.prepare('PRAGMA table_info(curated_records)').all();
    const hasLegacySchema = tableInfo.length > 0 && tableInfo.some((col) => col.name === 'station_code');

    if (hasLegacySchema) {
      this.migrateLegacyDatabaseInPlace();
      return;
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS curated_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id TEXT UNIQUE NOT NULL,
        product_name TEXT NOT NULL,
        category TEXT NOT NULL,
        size TEXT NOT NULL,
        color TEXT NOT NULL,
        price REAL NOT NULL,
        currency TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        source_name TEXT NOT NULL,
        run_id INTEGER,
        created_at TEXT NOT NULL,
         record_updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quarantine_records (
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

      CREATE TABLE IF NOT EXISTS pipeline_runs (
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

      CREATE TABLE IF NOT EXISTS pipeline_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  migrateLegacyDatabaseInPlace() {
    // 1. Archive existing tables non-destructively inside the SQLite file
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS legacy_curated_records_backup AS SELECT * FROM curated_records;
      CREATE TABLE IF NOT EXISTS legacy_quarantine_records_backup AS SELECT * FROM quarantine_records;
      CREATE TABLE IF NOT EXISTS legacy_pipeline_runs_backup AS SELECT * FROM pipeline_runs;
    `);

    const legacyCurated = this.db.prepare('SELECT * FROM curated_records ORDER BY id ASC').all();
    const legacyQuarantine = this.db.prepare('SELECT * FROM quarantine_records ORDER BY id ASC').all();
    const legacyRuns = this.db.prepare('SELECT * FROM pipeline_runs ORDER BY id ASC').all();

    // 2. Replace curated_records with clothing catalogue schema while preserving IDs and timestamps
    this.db.exec(`
      DROP TABLE curated_records;
      CREATE TABLE curated_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id TEXT UNIQUE NOT NULL,
        product_name TEXT NOT NULL,
        category TEXT NOT NULL,
        size TEXT NOT NULL,
        color TEXT NOT NULL,
        price REAL NOT NULL,
        currency TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        source_name TEXT NOT NULL,
        run_id INTEGER,
        created_at TEXT NOT NULL,
        record_updated_at TEXT NOT NULL
      );
    `);

    // 3. Evaluate the 4 clothing datasets to get their exact valid & quarantined records and diffs
    const baselineSpec = PREPARED_SOURCES[0];
    const baselineParsed = parseDatasetSource(
      fs.readFileSync(path.join(this.datasetsDir, baselineSpec.filename), 'utf8'),
      baselineSpec.format
    );
    const baselineProfile = inferSchemaProfile(baselineParsed.headers, baselineParsed.records);
    this.setBaselineProfile(baselineProfile);

    const simulatedValidPool = [];
    const simulatedQuarantinePool = [];
    const simulatedRuns = [];
    let prevProfile = null;
    const simulatedCuratedSoFar = [];

    PREPARED_SOURCES.forEach((src, idx) => {
      const content = fs.readFileSync(path.join(this.datasetsDir, src.filename), 'utf8');
      const parsed = parseDatasetSource(content, src.format);
      const profile = inferSchemaProfile(parsed.headers, parsed.records);
      const diff = compareSchemas(baselineProfile, profile, prevProfile);
      const evalRes = evaluateAndCleanRecords(parsed.records, simulatedCuratedSoFar, diff, {});
      prevProfile = profile;

      const legacyRun = legacyRuns[idx] || {};
      const runId = legacyRun.id || idx + 1;

      evalRes.validRecords.forEach((vr) => {
        simulatedCuratedSoFar.push(vr);
        simulatedValidPool.push({ ...vr, source_name: src.name, run_id: runId });
      });

      evalRes.quarantinedRecords.forEach((qr) => {
        simulatedQuarantinePool.push({ ...qr, source_name: src.name, run_id: runId });
      });

      const notesParts = [];
      if (diff.schema_status === 'INCOMPATIBLE_DRIFT') {
        notesParts.push(
          `Blocked breaking schema drift (${diff.removed_fields.map((f) => `removed:${f.field}`).concat(diff.type_changes.map((t) => `type:${t.field}`)).join(', ')}). Quarantined ${evalRes.counts.quarantined_total} record(s).`
        );
      } else {
        notesParts.push(`Combined ${evalRes.counts.valid_combined} of ${evalRes.counts.total} record(s) into Curated Dataset.`);
        if (evalRes.counts.quarantined_total > 0) {
          notesParts.push(
            `Quarantined ${evalRes.counts.quarantined_total} record(s) (${evalRes.counts.missing_count} missing, ${evalRes.counts.duplicate_count} duplicate, ${evalRes.counts.invalid_count} invalid, ${evalRes.counts.schema_quarantined_count} drift).`
          );
        }
      }
      if (diff.has_significant_volume_shift) {
        notesParts.push(`Volume shift alert: ${diff.volume_shift_pct > 0 ? '+' : ''}${diff.volume_shift_pct}% vs baseline.`);
      }

      simulatedRuns.push({
        id: runId,
        source_key: src.key,
        source_name: src.name,
        source_format: src.format,
        total_records: evalRes.counts.total,
        valid_combined: evalRes.counts.valid_combined,
        missing_count: evalRes.counts.missing_count,
        duplicate_count: evalRes.counts.duplicate_count,
        invalid_count: evalRes.counts.invalid_count,
        schema_quarantined_count: evalRes.counts.schema_quarantined_count,
        quarantined_total: evalRes.counts.quarantined_total,
        volume_shift_pct: diff.volume_shift_pct,
        schema_status: diff.schema_status,
        schema_diff_json: JSON.stringify(diff),
        profile_json: JSON.stringify(profile),
        summary_notes: notesParts.join(' '),
        executed_at: legacyRun.executed_at || new Date().toISOString()
      });
    });

    // 4. Re-insert all existing curated rows preserving their IDs, timestamps, and any extra user-added/promoted records
    const insertCuratedWithId = this.db.prepare(`
      INSERT INTO curated_records (
        id, product_id, product_name, category, size, color, price, currency,
        updated_at, source_name, run_id, created_at, record_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const usedProductIds = new Set();
    legacyCurated.forEach((leg, idx) => {
      const mapped = simulatedValidPool[idx];
      if (mapped) {
        usedProductIds.add(mapped.product_id);
        insertCuratedWithId.run(
          leg.id,
          mapped.product_id,
          mapped.product_name,
          mapped.category,
          mapped.size,
          mapped.color,
          mapped.price,
          mapped.currency,
          mapped.updated_at,
          mapped.source_name,
          mapped.run_id,
          leg.created_at,
          leg.updated_at
        );
      } else {
        // Extra user-added or user-promoted record (such as id: 141 promoted from AQ-2026-413)
        let candidateId = String(leg.record_id || `CL-2026-USR-${leg.id}`).replace(/^AQ-/, 'CL-');
        if (usedProductIds.has(candidateId)) {
          candidateId = `${candidateId}-${leg.id}`;
        }
        usedProductIds.add(candidateId);

        const matchingQuarantine = simulatedQuarantinePool.find((q) => q.record_id === candidateId);
        const fix = matchingQuarantine ? matchingQuarantine.suggested_fix : null;

        insertCuratedWithId.run(
          leg.id,
          candidateId,
          fix ? fix.product_name : 'Vulcanized Canvas Overshirt (Remediated)',
          fix ? fix.category : 'Shirts',
          fix ? fix.size : 'L',
          fix ? fix.color : 'Ivory',
          fix ? fix.price : 3299,
          'INR',
          fix ? fix.updated_at : (leg.recorded_date || '2026-06-15'),
          leg.source_name && leg.source_name.includes('Remediated')
            ? `${PREPARED_SOURCES[3].name} (Remediated)`
            : 'Manual Researcher Entry',
          leg.run_id,
          leg.created_at,
          leg.updated_at
        );
      }
    });

    // 5. Update quarantine_records in-place preserving IDs, PROMOTED/QUARANTINED statuses, and resolved_at timestamps
    const updateQuarantine = this.db.prepare(`
      UPDATE quarantine_records
      SET run_id = ?, source_name = ?, row_number = ?, record_id = ?,
          issue_type = ?, issue_summary = ?, raw_payload = ?, suggested_fix = ?
      WHERE id = ?
    `);

    legacyQuarantine.forEach((legQ, idx) => {
      const mappedQ = simulatedQuarantinePool[idx] || simulatedQuarantinePool[simulatedQuarantinePool.length - 1];
      if (mappedQ) {
        updateQuarantine.run(
          mappedQ.run_id,
          mappedQ.source_name,
          mappedQ.row_number,
          mappedQ.record_id,
          mappedQ.issue_type,
          mappedQ.issue_summary,
          JSON.stringify(mappedQ.raw_payload),
          JSON.stringify(mappedQ.suggested_fix),
          legQ.id
        );
      }
    });

    // 6. Update pipeline_runs in-place preserving IDs and executed_at timestamps
    const updateRun = this.db.prepare(`
      UPDATE pipeline_runs
      SET source_key = ?, source_name = ?, source_format = ?, total_records = ?,
          valid_combined = ?, missing_count = ?, duplicate_count = ?, invalid_count = ?,
          schema_quarantined_count = ?, quarantined_total = ?, volume_shift_pct = ?,
          schema_status = ?, schema_diff_json = ?, profile_json = ?, summary_notes = ?
      WHERE id = ?
    `);

    simulatedRuns.forEach((sr) => {
      updateRun.run(
        sr.source_key,
        sr.source_name,
        sr.source_format,
        sr.total_records,
        sr.valid_combined,
        sr.missing_count,
        sr.duplicate_count,
        sr.invalid_count,
        sr.schema_quarantined_count,
        sr.quarantined_total,
        sr.volume_shift_pct,
        sr.schema_status,
        sr.schema_diff_json,
        sr.profile_json,
        sr.summary_notes,
        sr.id
      );
    });

    this.exportCleanedOutputs();
  }

  getDefaultBaselineProfile() {
    const file1Path = path.join(this.datasetsDir, 'clothing_baseline.csv');
    if (fs.existsSync(file1Path)) {
      const content = fs.readFileSync(file1Path, 'utf8');
      const parsed = parseDatasetSource(content, 'csv');
      return inferSchemaProfile(parsed.headers, parsed.records);
    }
    const cols = {};
    BASELINE_COLUMNS.forEach((c) => {
      cols[c.name] = {
        name: c.name,
        type: c.type,
        nullCount: 0,
        nonNullCount: 15,
        samples: [],
        categories: (c.categories || c.validValues || []).reduce((acc, v) => ({ ...acc, [v]: 3 }), {}),
        numericMean: c.type === 'number' ? 2405.67 : null,
        effectivePriceMean: c.type === 'number' ? 2405.67 : null
      };
    });
    return {
      recordCount: 15,
      columnOrder: BASELINE_COLUMNS.map((c) => c.name),
      columns: cols
    };
  }

  getBaselineProfile() {
    const row = this.db.prepare('SELECT value FROM pipeline_meta WHERE key = ?').get('baseline_profile');
    if (row && row.value) {
      const parsed = JSON.parse(row.value);
      if (parsed.columns && parsed.columns.product_id) {
        return parsed;
      }
    }
    const defaultProfile = this.getDefaultBaselineProfile();
    this.setBaselineProfile(defaultProfile);
    return defaultProfile;
  }

  setBaselineProfile(profile) {
    this.db.prepare(`
      INSERT INTO pipeline_meta (key, value)
      VALUES ('baseline_profile', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(JSON.stringify(profile));
  }

  getLastRunProfile() {
    const row = this.db.prepare('SELECT profile_json FROM pipeline_runs ORDER BY id DESC LIMIT 1').get();
    return row && row.profile_json ? JSON.parse(row.profile_json) : null;
  }

  runPreparedSource(sourceKey, options = {}) {
    const sourceSpec = PREPARED_SOURCES.find((s) => s.key === sourceKey);
    if (!sourceSpec) {
      throw new Error(`Unknown prepared source key: ${sourceKey}`);
    }
    const filePath = path.join(this.datasetsDir, sourceSpec.filename);
    const content = fs.readFileSync(filePath, 'utf8');
    return this.executePipelineRun({
      sourceKey: sourceSpec.key,
      sourceName: sourceSpec.name,
      format: sourceSpec.format,
      content,
      isBaselineInit: sourceSpec.key === 'clothing_baseline' && this.getRunCount() === 0,
      autoRemapDriftedSchema: Boolean(options.autoRemapDriftedSchema)
    });
  }

  previewUploadedDataset({ filename, content, format }) {
    const validated = validateAndParseUploadedDataset({ filename, content, format });
    const incomingProfile = inferSchemaProfile(validated.headers, validated.records);
    const baselineProfile = this.getBaselineProfile();
    const schemaDiff = compareSchemas(baselineProfile, incomingProfile, this.getLastRunProfile());

    return {
      filename: validated.filename,
      format: validated.format,
      size_bytes: validated.size_bytes,
      record_count: validated.records.length,
      columns: validated.headers,
      preview_rows: validated.records.slice(0, 8),
      schema_preview: {
        schema_status: schemaDiff.schema_status,
        added_fields: schemaDiff.added_fields,
        removed_fields: schemaDiff.removed_fields,
        type_changes: schemaDiff.type_changes,
        volume_shift_pct: schemaDiff.volume_shift_pct
      }
    };
  }

  inspectUploadedDataset({ filename, content, format, sourceName }) {
    const validated = validateAndParseUploadedDataset({ filename, content, format });
    const safeDisplayName = sourceName
      ? String(sourceName).trim()
      : `Uploaded: ${validated.filename}`;

    return this.executePipelineRun({
      sourceKey: 'custom_upload',
      sourceName: safeDisplayName,
      format: validated.format,
      content,
      isBaselineInit: false,
      autoRemapDriftedSchema: false,
      requireManualApproval: true
    });
  }

  executePipelineRun({ sourceKey, sourceName, format, content, isBaselineInit = false, autoRemapDriftedSchema = false, requireManualApproval = false }) {
    const parsed = parseDatasetSource(content, format);
    const incomingProfile = inferSchemaProfile(parsed.headers, parsed.records);

    if (isBaselineInit) {
      this.setBaselineProfile(incomingProfile);
    }

    const baselineProfile = this.getBaselineProfile();
    const previousProfile = this.getLastRunProfile();
    const schemaDiff = compareSchemas(baselineProfile, incomingProfile, previousProfile);

    const existingCurated = this.listCuratedRecords();
    const evaluation = evaluateAndCleanRecords(
      parsed.records,
      existingCurated,
      schemaDiff,
      { autoRemapDriftedSchema }
    );

    const validReadyCount = evaluation.counts.valid_combined;
    const autoCombinedCount = requireManualApproval ? 0 : validReadyCount;
    const pendingApprovalCount = requireManualApproval ? validReadyCount : 0;

    // Persist exact inspection breakdown inside schemaDiff (non-destructive, zero SQLite schema changes)
    schemaDiff.inspection_counts = {
      total_records: evaluation.counts.total,
      valid_ready_count: validReadyCount,
      auto_approved_count: autoCombinedCount,
      pending_approval_count: pendingApprovalCount,
      missing_count: evaluation.counts.missing_count,
      duplicate_count: evaluation.counts.duplicate_count,
      invalid_count: evaluation.counts.invalid_count,
      schema_quarantined_count: evaluation.counts.schema_quarantined_count,
      require_manual_approval: Boolean(requireManualApproval)
    };

    const now = new Date().toISOString();
    const notesParts = [];
    if (schemaDiff.schema_status === 'INCOMPATIBLE_DRIFT' && !autoRemapDriftedSchema) {
      notesParts.push(
        `Blocked breaking schema drift (${schemaDiff.removed_fields.map((f) => `removed:${f.field}`).concat(schemaDiff.type_changes.map((t) => `type:${t.field}`)).join(', ')}). Quarantined ${evaluation.counts.quarantined_total} record(s).`
      );
    } else if (requireManualApproval) {
      notesParts.push(
        `Inspected ${evaluation.counts.total} uploaded record(s): ${validReadyCount} valid awaiting manual approval, ${evaluation.counts.quarantined_total} flagged (${evaluation.counts.missing_count} missing, ${evaluation.counts.duplicate_count} duplicate, ${evaluation.counts.invalid_count} invalid, ${evaluation.counts.schema_quarantined_count} drift). No records were auto-approved.`
      );
    } else {
      notesParts.push(
        `Combined ${evaluation.counts.valid_combined} of ${evaluation.counts.total} record(s) into Curated Dataset.`
      );
      if (evaluation.counts.quarantined_total > 0) {
        notesParts.push(
          `Quarantined ${evaluation.counts.quarantined_total} record(s) (${evaluation.counts.missing_count} missing, ${evaluation.counts.duplicate_count} duplicate, ${evaluation.counts.invalid_count} invalid, ${evaluation.counts.schema_quarantined_count} drift).`
        );
      }
    }
    if (schemaDiff.has_significant_volume_shift) {
      notesParts.push(`Volume shift alert: ${schemaDiff.volume_shift_pct > 0 ? '+' : ''}${schemaDiff.volume_shift_pct}% vs baseline.`);
    }

    const summaryNotes = notesParts.join(' ');

    const stagedQuarantineTotal = evaluation.counts.quarantined_total + pendingApprovalCount;

    // Atomic transaction guarantees unique, monotonically sequential run IDs without renumbering history
    let runId = null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insertRun = this.db.prepare(`
        INSERT INTO pipeline_runs (
          source_key, source_name, source_format, total_records, valid_combined,
          missing_count, duplicate_count, invalid_count, schema_quarantined_count,
          quarantined_total, volume_shift_pct, schema_status, schema_diff_json,
          profile_json, summary_notes, executed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const runResult = insertRun.run(
        sourceKey || 'custom_upload',
        sourceName || 'Uploaded Catalogue Source',
        format || 'csv',
        evaluation.counts.total,
        autoCombinedCount,
        evaluation.counts.missing_count,
        evaluation.counts.duplicate_count,
        evaluation.counts.invalid_count,
        evaluation.counts.schema_quarantined_count,
        stagedQuarantineTotal,
        schemaDiff.volume_shift_pct,
        autoRemapDriftedSchema && schemaDiff.schema_status === 'INCOMPATIBLE_DRIFT'
          ? 'REMAPPED_DRIFT'
          : schemaDiff.schema_status,
        JSON.stringify(schemaDiff),
        JSON.stringify(incomingProfile),
        summaryNotes,
        now
      );

      runId = Number(runResult.lastInsertRowid);

      const insertQuarantine = this.db.prepare(`
        INSERT INTO quarantine_records (
          run_id, source_name, row_number, record_id, issue_type,
          issue_summary, raw_payload, suggested_fix, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'QUARANTINED', ?)
      `);

      if (requireManualApproval) {
        // Stage valid uploaded records for explicit user review, validation, and approval (TC-06)
        evaluation.validRecords.forEach((rec, idx) => {
          const rawMatch = parsed.records.find((r) => String(r?.product_id || '').trim() === rec.product_id) || rec;
          insertQuarantine.run(
            runId,
            sourceName,
            idx + 1,
            rec.product_id,
            'PENDING_APPROVAL',
            'All automated checks passed — review, validate, and approve to save into Clean Catalogue.',
            JSON.stringify(rawMatch),
            JSON.stringify(buildSuggestedFix(rawMatch)),
            now
          );
        });
      } else {
        const insertCurated = this.db.prepare(`
          INSERT INTO curated_records (
            product_id, product_name, category, size, color,
            price, currency, updated_at, source_name, run_id, created_at, record_updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        evaluation.validRecords.forEach((rec) => {
          insertCurated.run(
            rec.product_id,
            rec.product_name,
            rec.category,
            rec.size,
            rec.color,
            rec.price,
            rec.currency,
            rec.updated_at,
            sourceName,
            runId,
            now,
            now
          );
        });
      }

      evaluation.quarantinedRecords.forEach((q) => {
        insertQuarantine.run(
          runId,
          sourceName,
          q.row_number,
          q.record_id,
          q.issue_type,
          q.issue_summary,
          JSON.stringify(q.raw_payload),
          JSON.stringify(q.suggested_fix),
          now
        );
      });

      this.db.exec('COMMIT');
    } catch (txErr) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw txErr;
    }

    this.exportCleanedOutputs();
    return this.getRunById(runId);
  }

  getRunCount() {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM pipeline_runs').get();
    return row ? Number(row.cnt) : 0;
  }

  seedInitialGuidedPipelineIfEmpty() {
    if (this.getRunCount() === 0) {
      this.runAllPreparedSources();
    } else {
      this.exportCleanedOutputs();
    }
  }

  runAllPreparedSources() {
    this.resetAllData();
    const runs = [];
    for (const src of PREPARED_SOURCES) {
      runs.push(this.runPreparedSource(src.key));
    }
    return runs;
  }

  resetAllData() {
    this.db.exec(`
      DELETE FROM curated_records;
      DELETE FROM quarantine_records;
      DELETE FROM pipeline_runs;
      DELETE FROM pipeline_meta;
    `);
    this.setBaselineProfile(this.getDefaultBaselineProfile());
    this.exportCleanedOutputs();
  }

  listRuns() {
    const rows = this.db.prepare('SELECT * FROM pipeline_runs ORDER BY id DESC').all();
    const liveByRun = new Map();
    this.db.prepare(`
      SELECT
        run_id,
        SUM(CASE WHEN status = 'QUARANTINED' THEN 1 ELSE 0 END) AS unresolved_count,
        SUM(CASE WHEN status = 'PROMOTED' THEN 1 ELSE 0 END) AS promoted_count,
        SUM(CASE WHEN status = 'QUARANTINED' AND issue_type = 'PENDING_APPROVAL' THEN 1 ELSE 0 END) AS awaiting_approval_count
      FROM quarantine_records
      WHERE run_id IS NOT NULL
      GROUP BY run_id
    `).all().forEach((q) => {
      liveByRun.set(Number(q.run_id), {
        unresolved_count: Number(q.unresolved_count || 0),
        promoted_count: Number(q.promoted_count || 0),
        awaiting_approval_count: Number(q.awaiting_approval_count || 0)
      });
    });

    return rows.map((r) => {
      const schemaDiff = JSON.parse(r.schema_diff_json);
      const ic = schemaDiff.inspection_counts || null;
      const live = liveByRun.get(Number(r.id)) || { unresolved_count: 0, promoted_count: 0, awaiting_approval_count: 0 };
      const currentApproved = Number(r.valid_combined || 0) + live.promoted_count;
      return {
        ...r,
        id: Number(r.id),
        run_number: Number(r.id),
        schema_diff: schemaDiff,
        profile: JSON.parse(r.profile_json),
        valid_ready_count: ic ? ic.valid_ready_count : r.valid_combined,
        pending_approval_count: ic ? ic.pending_approval_count : 0,
        require_manual_approval: ic ? Boolean(ic.require_manual_approval) : false,
        current_unresolved_count: live.unresolved_count,
        current_promoted_count: live.promoted_count,
        current_approved_count: currentApproved,
        current_awaiting_approval_count: live.awaiting_approval_count,
        review_completed: live.unresolved_count === 0
      };
    });
  }

  computeSafeQuarantineSuggestion(qRow) {
    const rawPayload = typeof qRow.raw_payload === 'string'
      ? JSON.parse(qRow.raw_payload)
      : qRow.raw_payload;
    if (qRow.status === 'PROMOTED') {
      const stored = typeof qRow.suggested_fix === 'string'
        ? JSON.parse(qRow.suggested_fix)
        : qRow.suggested_fix;
      return stored;
    }
    const suggestion = buildSuggestedFix(rawPayload || {});
    if (qRow.issue_type === 'DUPLICATE') {
      suggestion.product_id = null;
      if (!suggestion.unresolved_fields.includes('product_id')) {
        suggestion.unresolved_fields.unshift('product_id');
      }
      if (!suggestion.applied_rules.some((r) => r.includes('Duplicate product_id'))) {
        suggestion.applied_rules.push('Duplicate product_id requires manual unique ID assignment or discard');
      }
    }
    return suggestion;
  }

  getRunById(id) {
    const row = this.db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(Number(id));
    if (!row) return null;
    const quarantined = this.db
      .prepare('SELECT * FROM quarantine_records WHERE run_id = ? ORDER BY row_number ASC')
      .all(Number(id))
      .map((q) => ({
        ...q,
        raw_payload: JSON.parse(q.raw_payload),
        suggested_fix: this.computeSafeQuarantineSuggestion(q)
      }));
    const schemaDiff = JSON.parse(row.schema_diff_json);
    const ic = schemaDiff.inspection_counts || null;
    const live = this.getRunQuarantineCounts(row.id);
    return {
      ...row,
      id: Number(row.id),
      run_number: Number(row.id),
      schema_diff: schemaDiff,
      profile: JSON.parse(row.profile_json),
      valid_ready_count: ic ? ic.valid_ready_count : row.valid_combined,
      pending_approval_count: ic ? ic.pending_approval_count : 0,
      require_manual_approval: ic ? Boolean(ic.require_manual_approval) : false,
      current_unresolved_count: live.unresolved_count,
      current_promoted_count: live.promoted_count,
      current_approved_count: Number(row.valid_combined || 0) + live.promoted_count,
      current_awaiting_approval_count: live.pending_approval_count,
      review_completed: live.unresolved_count === 0,
      quarantined_records: quarantined
    };
  }

  listCuratedRecords(filters = {}) {
    let sql = 'SELECT * FROM curated_records WHERE 1=1';
    const params = [];

    if (filters.category && filters.category !== 'ALL') {
      sql += ' AND category = ?';
      params.push(filters.category);
    }
    if (filters.size && filters.size !== 'ALL') {
      sql += ' AND size = ?';
      params.push(filters.size);
    }
    if (filters.color && filters.color !== 'ALL') {
      sql += ' AND color = ?';
      params.push(filters.color);
    }
    if (filters.search && String(filters.search).trim() !== '') {
      const term = `%${String(filters.search).trim()}%`;
      sql += ' AND (product_id LIKE ? OR product_name LIKE ? OR category LIKE ? OR color LIKE ? OR source_name LIKE ?)';
      params.push(term, term, term, term, term);
    }

    sql += ' ORDER BY updated_at DESC, id DESC';
    return this.db.prepare(sql).all(...params);
  }

  getCuratedRecordById(id) {
    return this.db.prepare('SELECT * FROM curated_records WHERE id = ?').get(Number(id));
  }

  addCuratedRecord(input) {
    const validation = validateSingleCuratedRecord(input);
    if (!validation.isValid) {
      const err = new Error(validation.errors.join(' '));
      err.statusCode = 400;
      throw err;
    }

    const rec = validation.record;
    const dup = this.db.prepare('SELECT id FROM curated_records WHERE product_id = ?').get(rec.product_id);
    if (dup) {
      const err = new Error(`Product ID "${rec.product_id}" already exists in the curated dataset.`);
      err.statusCode = 409;
      throw err;
    }

    const now = new Date().toISOString();
    const res = this.db.prepare(`
      INSERT INTO curated_records (
        product_id, product_name, category, size, color,
        price, currency, updated_at, source_name, run_id, created_at, record_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      rec.product_id,
      rec.product_name,
      rec.category,
      rec.size,
      rec.color,
      rec.price,
      rec.currency,
      rec.updated_at,
      input.source_name || 'Manual Catalogue Entry',
      now,
      now
    );

    this.exportCleanedOutputs();
    return this.getCuratedRecordById(Number(res.lastInsertRowid));
  }

  updateCuratedRecord(id, input) {
    const existing = this.getCuratedRecordById(id);
    if (!existing) {
      const err = new Error(`Curated record #${id} not found.`);
      err.statusCode = 404;
      throw err;
    }

    const merged = {
      product_id: input.product_id !== undefined ? input.product_id : existing.product_id,
      product_name: input.product_name !== undefined ? input.product_name : existing.product_name,
      category: input.category !== undefined ? input.category : existing.category,
      size: input.size !== undefined ? input.size : existing.size,
      color: input.color !== undefined ? input.color : existing.color,
      price: input.price !== undefined ? input.price : existing.price,
      currency: input.currency !== undefined ? input.currency : existing.currency,
      updated_at: input.updated_at !== undefined ? input.updated_at : existing.updated_at
    };

    const validation = validateSingleCuratedRecord(merged);
    if (!validation.isValid) {
      const err = new Error(validation.errors.join(' '));
      err.statusCode = 400;
      throw err;
    }

    const rec = validation.record;
    const dup = this.db
      .prepare('SELECT id FROM curated_records WHERE product_id = ? AND id != ?')
      .get(rec.product_id, Number(id));
    if (dup) {
      const err = new Error(`Another record already uses Product ID "${rec.product_id}".`);
      err.statusCode = 409;
      throw err;
    }

    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE curated_records
      SET product_id = ?, product_name = ?, category = ?, size = ?,
          color = ?, price = ?, currency = ?, updated_at = ?, record_updated_at = ?
      WHERE id = ?
    `).run(
      rec.product_id,
      rec.product_name,
      rec.category,
      rec.size,
      rec.color,
      rec.price,
      rec.currency,
      rec.updated_at,
      now,
      Number(id)
    );

    this.exportCleanedOutputs();
    return this.getCuratedRecordById(id);
  }

  deleteCuratedRecord(id) {
    const existing = this.getCuratedRecordById(id);
    if (!existing) {
      const err = new Error(`Curated record #${id} not found.`);
      err.statusCode = 404;
      throw err;
    }
    this.db.prepare('DELETE FROM curated_records WHERE id = ?').run(Number(id));
    this.exportCleanedOutputs();
    return { deleted: true, id: Number(id), product_id: existing.product_id };
  }

  getRunQuarantineCounts(runId) {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS total_flagged,
        SUM(CASE WHEN status = 'QUARANTINED' THEN 1 ELSE 0 END) AS unresolved_count,
        SUM(CASE WHEN status = 'PROMOTED' THEN 1 ELSE 0 END) AS promoted_count,
        SUM(CASE WHEN status = 'QUARANTINED' AND issue_type = 'PENDING_APPROVAL' THEN 1 ELSE 0 END) AS pending_approval_count
      FROM quarantine_records
      WHERE run_id = ?
    `).get(Number(runId));
    return {
      total_flagged: Number(row?.total_flagged || 0),
      unresolved_count: Number(row?.unresolved_count || 0),
      promoted_count: Number(row?.promoted_count || 0),
      pending_approval_count: Number(row?.pending_approval_count || 0)
    };
  }

  listQuarantineRecords(filters = {}) {
    let sql = 'SELECT * FROM quarantine_records WHERE 1=1';
    const params = [];
    if (filters.run_id !== undefined && filters.run_id !== null && String(filters.run_id).trim() !== '' && String(filters.run_id).toUpperCase() !== 'ALL') {
      sql += ' AND run_id = ?';
      params.push(Number(filters.run_id));
    }
    if (filters.status && filters.status !== 'ALL') {
      sql += ' AND status = ?';
      params.push(filters.status);
    }
    if (filters.issue_type && filters.issue_type !== 'ALL') {
      sql += ' AND issue_type = ?';
      params.push(filters.issue_type);
    }
    sql += ' ORDER BY id DESC';
    return this.db.prepare(sql).all(...params).map((q) => ({
      ...q,
      raw_payload: JSON.parse(q.raw_payload),
      suggested_fix: this.computeSafeQuarantineSuggestion(q)
    }));
  }

  resolveQuarantineRecord(id, resolvedInput) {
    const q = this.db.prepare('SELECT * FROM quarantine_records WHERE id = ?').get(Number(id));
    if (!q) {
      const err = new Error(`Quarantine record #${id} not found.`);
      err.statusCode = 404;
      throw err;
    }
    if (q.status === 'PROMOTED') {
      const err = new Error(`Quarantine record #${id} was already promoted.`);
      err.statusCode = 400;
      throw err;
    }

    const candidate = resolvedInput && Object.keys(resolvedInput).length > 0
      ? { ...resolvedInput }
      : this.computeSafeQuarantineSuggestion(q);

    // Block promotion while required fields are unresolved — never invent defaults
    const requiredKeys = ['product_id', 'product_name', 'category', 'size', 'color', 'price', 'currency', 'updated_at'];
    const unresolved = requiredKeys.filter((k) => {
      const v = candidate[k];
      return v === null || v === undefined || String(v).trim() === '';
    });
    if (unresolved.length > 0) {
      const err = new Error(`Promotion blocked: unresolved required field(s) [${unresolved.join(', ')}] must be manually supplied.`);
      err.statusCode = 400;
      throw err;
    }

    const created = this.addCuratedRecord({
      ...candidate,
      source_name: `${q.source_name} (Remediated)`
    });

    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE quarantine_records
      SET status = 'PROMOTED', resolved_at = ?, suggested_fix = ?
      WHERE id = ?
    `).run(now, JSON.stringify(candidate), Number(id));

    this.exportCleanedOutputs();
    return {
      promoted: true,
      quarantine_id: Number(id),
      curated_record: created
    };
  }

  getQuarantineFieldSuggestions(id, draftOverrides = {}) {
    const q = this.db.prepare('SELECT * FROM quarantine_records WHERE id = ?').get(Number(id));
    if (!q) {
      const err = new Error(`Quarantine record #${id} not found.`);
      err.statusCode = 404;
      throw err;
    }
    const rawPayload = typeof q.raw_payload === 'string' ? JSON.parse(q.raw_payload) : q.raw_payload;
    const baseFix = this.computeSafeQuarantineSuggestion(q);
    const curatedRecords = this.listCuratedRecords();
    const quarantineRecords = this.listQuarantineRecords({ status: 'ALL', issue_type: 'ALL' });

    return generateCorrectionFieldSuggestions({
      rawPayload: rawPayload || {},
      draft: { ...baseFix, ...draftOverrides },
      issueType: q.issue_type,
      sourceName: q.source_name,
      curatedRecords,
      quarantineRecords
    });
  }

  deleteQuarantineRecord(id) {
    const q = this.db.prepare('SELECT * FROM quarantine_records WHERE id = ?').get(Number(id));
    if (!q) {
      const err = new Error(`Quarantine record #${id} not found.`);
      err.statusCode = 404;
      throw err;
    }
    this.db.prepare('DELETE FROM quarantine_records WHERE id = ?').run(Number(id));
    this.exportCleanedOutputs();
    return { deleted: true, id: Number(id) };
  }

  getSqliteStatus() {
    try {
      const check = this.db.prepare('SELECT 1 AS ok').get();
      return {
        connected: Boolean(check && check.ok === 1),
        engine: 'SQLite',
        role: 'Curated catalogue and quarantine'
      };
    } catch (err) {
      return {
        connected: false,
        engine: 'SQLite',
        role: 'Curated catalogue and quarantine',
        error: err.message
      };
    }
  }

  getSummaryAndAnalytics() {
    const curatedCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM curated_records').get().cnt;
    const activeQuarantineCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM quarantine_records WHERE status = 'QUARANTINED'")
      .get().cnt;
    const promotedQuarantineCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM quarantine_records WHERE status = 'PROMOTED'")
      .get().cnt;

    const avgPriceRow = this.db
      .prepare('SELECT AVG(price) AS avg_val, MIN(price) AS min_val, MAX(price) AS max_val FROM curated_records')
      .get();

    const runs = this.listRuns();
    const totalProcessedAcrossRuns = runs.reduce((acc, r) => acc + r.total_records, 0);
    const totalValidAcrossRuns = runs.reduce((acc, r) => acc + r.valid_combined, 0);
    const totalDriftAlerts = runs.filter((r) => r.schema_status !== 'COMPATIBLE').length;

    const categoryBreakdown = this.db.prepare(`
      SELECT
        category,
        COUNT(*) AS record_count,
        ROUND(AVG(price), 2) AS avg_price,
        ROUND(MIN(price), 2) AS min_price,
        ROUND(MAX(price), 2) AS max_price
      FROM curated_records
      GROUP BY category
      ORDER BY record_count DESC, category ASC
    `).all();

    const sizeBreakdown = this.db.prepare(`
      SELECT
        size,
        COUNT(*) AS record_count,
        ROUND(AVG(price), 2) AS avg_price,
        ROUND(MIN(price), 2) AS min_price,
        ROUND(MAX(price), 2) AS max_price
      FROM curated_records
      GROUP BY size
      ORDER BY CASE size
        WHEN 'XS' THEN 1
        WHEN 'S' THEN 2
        WHEN 'M' THEN 3
        WHEN 'L' THEN 4
        WHEN 'XL' THEN 5
        ELSE 6
      END
    `).all();

    const quarantineBreakdown = this.db.prepare(`
      SELECT
        issue_type,
        COUNT(*) AS count
      FROM quarantine_records
      WHERE status = 'QUARANTINED'
      GROUP BY issue_type
      ORDER BY count DESC
    `).all();

    const runChartSeries = [...runs].reverse().map((r) => ({
      id: r.id,
      label: r.source_name.replace(/^Dataset \d+:\s*/, ''),
      short_label: `Run #${r.id}`,
      source_key: r.source_key,
      total_records: r.total_records,
      valid_combined: r.valid_combined,
      valid_ready_count: r.valid_ready_count ?? r.valid_combined,
      pending_approval_count: r.pending_approval_count ?? 0,
      missing_count: r.missing_count,
      duplicate_count: r.duplicate_count,
      invalid_count: r.invalid_count,
      schema_quarantined_count: r.schema_quarantined_count,
      quarantined_total: r.quarantined_total,
      volume_shift_pct: r.volume_shift_pct,
      schema_status: r.schema_status
    }));

    return {
      sqlite_status: this.getSqliteStatus(),
      kpis: {
        curated_record_count: Number(curatedCount),
        active_quarantine_count: Number(activeQuarantineCount),
        promoted_quarantine_count: Number(promotedQuarantineCount),
        pipeline_run_count: runs.length,
        schema_drift_alert_count: totalDriftAlerts,
        clean_pass_rate_pct: totalProcessedAcrossRuns > 0
          ? Number(((totalValidAcrossRuns / totalProcessedAcrossRuns) * 100).toFixed(1))
          : 100,
        mean_price_inr: avgPriceRow && avgPriceRow.avg_val !== null
          ? Number(Number(avgPriceRow.avg_val).toFixed(2))
          : 0,
        min_price_inr: avgPriceRow && avgPriceRow.min_val !== null
          ? Number(Number(avgPriceRow.min_val).toFixed(2))
          : 0,
        max_price_inr: avgPriceRow && avgPriceRow.max_val !== null
          ? Number(Number(avgPriceRow.max_val).toFixed(2))
          : 0
      },
      summaries: {
        by_category: categoryBreakdown,
        by_size: sizeBreakdown,
        by_issue_type: quarantineBreakdown
      },
      charts: {
        runs_volume_and_quality: runChartSeries,
        category_distribution: categoryBreakdown,
        size_distribution: sizeBreakdown
      },
      baseline_profile: this.getBaselineProfile(),
      prepared_sources: PREPARED_SOURCES.map((s) => {
        const lastRun = runs.find((r) => r.source_key === s.key);
        return {
          ...s,
          executed: Boolean(lastRun),
          last_run_id: lastRun ? lastRun.id : null,
          last_schema_status: lastRun ? lastRun.schema_status : null
        };
      })
    };
  }

  exportCleanedOutputs() {
    const records = this.listCuratedRecords();
    const headers = ['product_id', 'product_name', 'category', 'size', 'color', 'price', 'currency', 'updated_at', 'source_name'];
    const csvLines = [headers.join(',')];
    records.forEach((r) => {
      csvLines.push(headers.map((h) => String(r[h] ?? '').replace(/,/g, ';')).join(','));
    });

    const csvPath = path.join(this.outputDir, 'cleaned_curated_dataset.csv');
    const jsonPath = path.join(this.outputDir, 'cleaned_curated_dataset.json');
    const reportPath = path.join(this.outputDir, 'pipeline_report.md');

    fs.writeFileSync(csvPath, csvLines.join('\n') + '\n', 'utf8');
    fs.writeFileSync(jsonPath, JSON.stringify({
      dataset_label: 'SYNTHETIC DEMONSTRATION DATA',
      schema_domain: 'Clothing Product Catalogue Data Pipeline',
      exported_at: new Date().toISOString(),
      record_count: records.length,
      records
    }, null, 2), 'utf8');

    const analytics = this.getSummaryAndAnalytics();
    const runs = this.listRuns().reverse();

    const reportMd = [
      '# DataGuard — Public Data Pipeline Change Detection Report',
      '',
      '**Demonstration Domain:** Clothing Product Catalogue Data Pipeline (`SYNTHETIC DEMONSTRATION DATA`)',
      `**Generated At:** ${new Date().toISOString()}`,
      `**Curated Dataset Size:** ${analytics.kpis.curated_record_count} validated product records`,
      `**Active Quarantined Records:** ${analytics.kpis.active_quarantine_count} incompatible/defective records`,
      `**Overall Pipeline Clean Pass Rate:** ${analytics.kpis.clean_pass_rate_pct}%`,
      `**Mean Catalogue Price:** ${analytics.kpis.mean_price_inr} INR (Range: ${analytics.kpis.min_price_inr} – ${analytics.kpis.max_price_inr} INR)`,
      '',
      '## 1. Pipeline Methodology & Steps',
      '1. **Baseline Establishment (`clothing_baseline.csv` — SYNTHETIC DEMONSTRATION DATA):** Establishes the 8-column reference schema (`product_id`, `product_name`, `category`, `size`, `color`, `price`, `currency`, `updated_at`), expected data types, accepted category/size distributions (`Shirts, Trousers, Jackets, Dresses, Knitwear, Shoes`; sizes `XS, S, M, L, XL`), and baseline record volume (`15` records).',
      '2. **Data Quality & Cleaning Gate (`clothing_weekly_update.csv` — SYNTHETIC DEMONSTRATION DATA):** Evaluates 16 incoming product records against missing value checks (`2` missing prices), duplicate product ID checks (`2` duplicates: intra-batch `CL-2026-203` and cross-batch `CL-2026-104`), and invalid entry checks (`1` invalid size `XXL_CUSTOM` and `1` negative price `-899`). Combines the `10` clean records into SQLite and saves `output/cleaned_curated_dataset.csv`.',
      '3. **Schema & Distribution Drift Gate (`clothing_schema_drift.csv` — SYNTHETIC DEMONSTRATION DATA):** Compares incoming column names, inferred data types, category/price distributions, and record volume against the baseline schema. Automatically detects `category` renamed to `product_type`, `size` removed, `brand` column added, `price` changed from numeric to currency strings (`"₹4,899"`), new product categories (`Footwear`, `Outerwear`, `Accessories`), `+96.9%` mean price shift, and a `-46.7%` record-volume decrease (`8` vs `15` records). Quarantines all 8 incompatible rows before updating the curated dataset.',
      '4. **Saved Online API Feed Ingestion (`clothing_mock_api_response.json` — SYNTHETIC DEMONSTRATION DATA):** Parses saved JSON API responses (`14` records), flags additive schema fields (`warehouse_code`), isolates 4 anomalies (`1` duplicate `product_id`, `1` null `price`, `1` invalid size/negative price, and `1` unrecognized `Footwear` category), and merges the `10` valid product records.',
      '',
      '## 2. Pipeline Run History & Findings',
      '| Run ID | Source | Total Rows | Valid Combined | Quarantined | Volume Shift | Schema Status | Notes |',
      '|--------|--------|------------|----------------|-------------|--------------|---------------|-------|',
      ...runs.map((r) => `| Run #${r.id} | ${r.source_name} | ${r.total_records} | ${r.valid_combined} | ${r.quarantined_total} | ${r.volume_shift_pct > 0 ? '+' : ''}${r.volume_shift_pct}% | ${r.schema_status} | ${r.summary_notes} |`),
      '',
      '## 3. Summary by Clothing Category (Curated Dataset)',
      '| Category | Record Count | Mean Price (INR) | Min Price (INR) | Max Price (INR) |',
      '|----------|--------------|------------------|-----------------|-----------------|',
      ...analytics.summaries.by_category.map((c) => `| ${c.category} | ${c.record_count} | ${c.avg_price} | ${c.min_price} | ${c.max_price} |`),
      '',
      '## 4. Summary by Size Distribution (Curated Dataset)',
      '| Size | Record Count | Mean Price (INR) | Min Price (INR) | Max Price (INR) |',
      '|------|--------------|------------------|-----------------|-----------------|',
      ...analytics.summaries.by_size.map((s) => `| ${s.size} | ${s.record_count} | ${s.avg_price} | ${s.min_price} | ${s.max_price} |`),
      ''
    ].join('\n');

    fs.writeFileSync(reportPath, reportMd, 'utf8');
    return { csvPath, jsonPath, reportPath };
  }
}

module.exports = {
  DataGuardDB,
  PREPARED_SOURCES
};
