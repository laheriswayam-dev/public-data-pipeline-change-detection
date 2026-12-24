const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { connectMongo, getMongoStatus, isMongoConnected, sanitizeErrorMessage } = require('./connection');
const { SourceBatch, ALLOWED_ARCHIVE_STATUSES } = require('./models/SourceBatch');
const { RawSourceRecord } = require('./models/RawSourceRecord');

function computeContentHash(content, fileFormat = 'csv') {
  const normalized = String(content || '').replace(/\r\n/g, '\n').trim();
  return crypto
    .createHash('sha256')
    .update(`${String(fileFormat).toLowerCase()}:${normalized}`)
    .digest('hex');
}

function buildDetectedSchemaSnapshot(schemaProfile) {
  const columnOrder = Array.isArray(schemaProfile?.columnOrder) ? [...schemaProfile.columnOrder] : [];
  const columns = {};
  columnOrder.forEach((colName) => {
    const col = schemaProfile?.columns?.[colName] || {};
    columns[colName] = {
      type: col.type || 'string',
      nullCount: Number(col.nullCount || 0),
      nonNullCount: Number(col.nonNullCount || 0),
      samples: Array.isArray(col.samples) ? col.samples.slice(0, 3) : []
    };
  });
  return {
    recordCount: Number(schemaProfile?.recordCount || 0),
    columnCount: columnOrder.length,
    columnOrder,
    columns
  };
}

function computeSchemaFingerprint(schemaProfile) {
  const snapshot = buildDetectedSchemaSnapshot(schemaProfile);
  const canonical = snapshot.columnOrder
    .slice()
    .sort()
    .map((c) => `${c}:${snapshot.columns[c]?.type || 'string'}`)
    .join('|');
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function cloneRawPayload(rawRow) {
  if (rawRow === null || rawRow === undefined) return {};
  return JSON.parse(JSON.stringify(rawRow));
}

function buildBatchDocumentData({
  sourceName,
  originalFilename,
  fileFormat,
  content,
  records,
  schemaProfile,
  pipelineRunId = null,
  archiveStatus = 'ARCHIVED',
  importedAt = new Date()
}) {
  const detectedSchema = buildDetectedSchemaSnapshot(schemaProfile);
  return {
    sourceName: String(sourceName || originalFilename || 'Unnamed Supplier Batch').trim(),
    originalFilename: String(originalFilename || 'unknown.csv').trim(),
    fileFormat: String(fileFormat || 'csv').toLowerCase(),
    importedAt,
    rowCount: Array.isArray(records) ? records.length : 0,
    detectedSchema,
    schemaFingerprint: computeSchemaFingerprint(schemaProfile),
    pipelineRunId: pipelineRunId !== null && pipelineRunId !== undefined ? Number(pipelineRunId) : null,
    archiveStatus,
    contentHash: computeContentHash(content, fileFormat)
  };
}

function buildRawRecordDocuments(batchId, records, importedAt = new Date()) {
  return (Array.isArray(records) ? records : []).map((rawRow, idx) => ({
    batchId,
    rowNumber: idx + 1,
    payload: cloneRawPayload(rawRow),
    importedAt
  }));
}

function assertBatchDeletable(batchDoc) {
  if (!batchDoc) {
    const err = new Error('Source batch not found.');
    err.statusCode = 404;
    throw err;
  }
  if (batchDoc.pipelineRunId !== null && batchDoc.pipelineRunId !== undefined) {
    const err = new Error(
      `Deletion blocked: batch "${batchDoc.originalFilename}" is linked to SQLite pipeline run #${batchDoc.pipelineRunId}. Archived history cannot be deleted.`
    );
    err.statusCode = 403;
    throw err;
  }
  if (batchDoc.archiveStatus !== 'TEST_UNPROCESSED') {
    const err = new Error(
      `Deletion blocked: only explicitly eligible TEST_UNPROCESSED batches may be deleted (current status: ${batchDoc.archiveStatus}).`
    );
    err.statusCode = 403;
    throw err;
  }
  return true;
}

async function ensureConnectedForRequest() {
  if (isMongoConnected()) return { connected: true };
  return connectMongo({ timeoutMs: 5000 });
}

async function archiveIncomingSource({
  sourceName,
  originalFilename,
  fileFormat,
  content,
  records,
  schemaProfile,
  pipelineRunId = null,
  isTestBatch = false
}) {
  const conn = await ensureConnectedForRequest();
  if (!conn.connected) {
    return {
      archived: false,
      reused_existing: false,
      status: 'UNAVAILABLE',
      error: conn.error || 'MongoDB is not connected. Raw source archive was skipped while SQLite pipeline processing proceeded.',
      mongo_status: getMongoStatus()
    };
  }

  try {
    const batchData = buildBatchDocumentData({
      sourceName,
      originalFilename,
      fileFormat,
      content,
      records,
      schemaProfile,
      pipelineRunId,
      archiveStatus: isTestBatch ? 'TEST_UNPROCESSED' : (pipelineRunId ? 'LINKED_TO_RUN' : 'ARCHIVED')
    });

    // Duplicate batch protection: reuse existing immutable batch if identical contentHash + fileFormat already archived
    if (!isTestBatch) {
      const existing = await SourceBatch.findOne({
        contentHash: batchData.contentHash,
        fileFormat: batchData.fileFormat
      }).sort({ importedAt: -1 });

      if (existing) {
        if (pipelineRunId && existing.pipelineRunId === null) {
          existing.pipelineRunId = Number(pipelineRunId);
          existing.archiveStatus = 'LINKED_TO_RUN';
          await existing.save();
        }
        return {
          archived: true,
          reused_existing: true,
          status: 'REUSED_EXISTING_BATCH',
          batch_id: String(existing._id),
          content_hash: existing.contentHash,
          schema_fingerprint: existing.schemaFingerprint,
          row_count: existing.rowCount,
          pipeline_run_id: existing.pipelineRunId,
          message: `Identical raw source batch already archived (${existing.originalFilename}); reused immutable batch without duplicating raw rows.`
        };
      }
    }

    const batchDoc = await SourceBatch.create(batchData);
    const rawDocs = buildRawRecordDocuments(batchDoc._id, records, batchDoc.importedAt);
    if (rawDocs.length > 0) {
      await RawSourceRecord.insertMany(rawDocs, { ordered: true });
    }

    return {
      archived: true,
      reused_existing: false,
      status: 'ARCHIVED',
      batch_id: String(batchDoc._id),
      content_hash: batchDoc.contentHash,
      schema_fingerprint: batchDoc.schemaFingerprint,
      row_count: rawDocs.length,
      pipeline_run_id: batchDoc.pipelineRunId,
      message: `Archived ${rawDocs.length} immutable raw record(s) to MongoDB (Batch ${String(batchDoc._id).slice(-6)}).`
    };
  } catch (err) {
    return {
      archived: false,
      reused_existing: false,
      status: 'ERROR',
      error: sanitizeErrorMessage(err),
      mongo_status: getMongoStatus()
    };
  }
}

async function linkBatchToPipelineRun(batchId, pipelineRunId) {
  if (!batchId || !mongoose.isValidObjectId(batchId)) return null;
  if (!isMongoConnected()) return null;
  const updated = await SourceBatch.findByIdAndUpdate(
    batchId,
    {
      $set: {
        pipelineRunId: Number(pipelineRunId),
        archiveStatus: 'LINKED_TO_RUN'
      }
    },
    { returnDocument: 'after', runValidators: true }
  ).lean();
  return updated;
}

async function getArchiveSummary() {
  const conn = await ensureConnectedForRequest();
  const mongoStatus = getMongoStatus();
  if (!conn.connected) {
    return {
      ...mongoStatus,
      total_batches: 0,
      total_raw_records: 0
    };
  }
  const [totalBatches, totalRawRecords] = await Promise.all([
    SourceBatch.countDocuments(),
    RawSourceRecord.countDocuments()
  ]);
  return {
    ...mongoStatus,
    total_batches: totalBatches,
    total_raw_records: totalRawRecords
  };
}

async function listSourceBatches({ limit = 50 } = {}) {
  const conn = await ensureConnectedForRequest();
  const status = getMongoStatus();
  if (!conn.connected) {
    return { connected: false, status, batches: [] };
  }
  const batches = await SourceBatch.find()
    .sort({ importedAt: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
    .lean();
  return { connected: true, status, batches };
}

async function getSourceBatchById(batchId, { limit = 100, skip = 0 } = {}) {
  if (!mongoose.isValidObjectId(batchId)) {
    const err = new Error('Invalid MongoDB batch ObjectId.');
    err.statusCode = 400;
    throw err;
  }
  const conn = await ensureConnectedForRequest();
  if (!conn.connected) {
    const err = new Error('MongoDB is currently disconnected.');
    err.statusCode = 503;
    throw err;
  }

  const batch = await SourceBatch.findById(batchId).lean();
  if (!batch) {
    const err = new Error(`SourceBatch "${batchId}" not found.`);
    err.statusCode = 404;
    throw err;
  }

  const records = await RawSourceRecord.find({ batchId: batch._id })
    .sort({ rowNumber: 1 })
    .skip(Math.max(0, Number(skip) || 0))
    .limit(Math.min(500, Math.max(1, Number(limit) || 100)))
    .lean();

  return { batch, records };
}

async function updateBatchStatus(batchId, nextStatus) {
  if (!mongoose.isValidObjectId(batchId)) {
    const err = new Error('Invalid MongoDB batch ObjectId.');
    err.statusCode = 400;
    throw err;
  }
  if (!ALLOWED_ARCHIVE_STATUSES.includes(nextStatus)) {
    const err = new Error(`Invalid archiveStatus "${nextStatus}". Allowed: ${ALLOWED_ARCHIVE_STATUSES.join(', ')}.`);
    err.statusCode = 400;
    throw err;
  }
  const conn = await ensureConnectedForRequest();
  if (!conn.connected) {
    const err = new Error('MongoDB is currently disconnected.');
    err.statusCode = 503;
    throw err;
  }

  const existing = await SourceBatch.findById(batchId);
  if (!existing) {
    const err = new Error(`SourceBatch "${batchId}" not found.`);
    err.statusCode = 404;
    throw err;
  }
  if (existing.pipelineRunId !== null && nextStatus === 'TEST_UNPROCESSED') {
    const err = new Error('Cannot downgrade a pipeline-linked batch to TEST_UNPROCESSED.');
    err.statusCode = 400;
    throw err;
  }

  existing.archiveStatus = nextStatus;
  await existing.save();
  return existing.toObject();
}

async function deleteEligibleTestBatch(batchId) {
  if (!mongoose.isValidObjectId(batchId)) {
    const err = new Error('Invalid MongoDB batch ObjectId.');
    err.statusCode = 400;
    throw err;
  }
  const conn = await ensureConnectedForRequest();
  if (!conn.connected) {
    const err = new Error('MongoDB is currently disconnected.');
    err.statusCode = 503;
    throw err;
  }

  const existing = await SourceBatch.findById(batchId).lean();
  assertBatchDeletable(existing);

  const deletedRows = await RawSourceRecord.deleteMany({ batchId: existing._id });
  await SourceBatch.findByIdAndDelete(existing._id);
  return {
    deleted: true,
    batch_id: String(existing._id),
    deleted_raw_records: deletedRows.deletedCount
  };
}

module.exports = {
  computeContentHash,
  computeSchemaFingerprint,
  buildDetectedSchemaSnapshot,
  buildBatchDocumentData,
  buildRawRecordDocuments,
  assertBatchDeletable,
  archiveIncomingSource,
  linkBatchToPipelineRun,
  getArchiveSummary,
  listSourceBatches,
  getSourceBatchById,
  updateBatchStatus,
  deleteEligibleTestBatch
};
