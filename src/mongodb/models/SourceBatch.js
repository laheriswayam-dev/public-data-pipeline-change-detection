const mongoose = require('mongoose');

const { Schema } = mongoose;

const ALLOWED_ARCHIVE_STATUSES = ['ARCHIVED', 'LINKED_TO_RUN', 'TEST_UNPROCESSED'];

const sourceBatchSchema = new Schema(
  {
    sourceName: {
      type: String,
      required: [true, 'sourceName is required'],
      trim: true,
      maxlength: [240, 'sourceName exceeds 240 characters'],
      index: true
    },
    originalFilename: {
      type: String,
      required: [true, 'originalFilename is required'],
      trim: true,
      maxlength: [240, 'originalFilename exceeds 240 characters']
    },
    fileFormat: {
      type: String,
      required: [true, 'fileFormat is required'],
      enum: {
        values: ['csv', 'json'],
        message: 'fileFormat must be either "csv" or "json"'
      }
    },
    importedAt: {
      type: Date,
      default: Date.now,
      required: true,
      index: true
    },
    rowCount: {
      type: Number,
      required: [true, 'rowCount is required'],
      min: [0, 'rowCount cannot be negative']
    },
    detectedSchema: {
      type: Schema.Types.Mixed,
      required: [true, 'detectedSchema snapshot is required']
    },
    schemaFingerprint: {
      type: String,
      required: [true, 'schemaFingerprint is required'],
      trim: true
    },
    pipelineRunId: {
      type: Number,
      default: null,
      index: true
    },
    archiveStatus: {
      type: String,
      required: true,
      enum: {
        values: ALLOWED_ARCHIVE_STATUSES,
        message: `archiveStatus must be one of: ${ALLOWED_ARCHIVE_STATUSES.join(', ')}`
      },
      default: 'ARCHIVED'
    },
    contentHash: {
      type: String,
      required: [true, 'contentHash is required'],
      trim: true,
      index: true
    }
  },
  {
    collection: 'sourcebatches',
    minimize: false,
    versionKey: false
  }
);

// Indexes supporting fast lookup by import time, content deduplication, and SQLite run linkage
sourceBatchSchema.index({ importedAt: -1 });
sourceBatchSchema.index({ contentHash: 1, fileFormat: 1 });
sourceBatchSchema.index({ sourceName: 1, importedAt: -1 });

const SourceBatch = mongoose.models.SourceBatch || mongoose.model('SourceBatch', sourceBatchSchema);

module.exports = {
  SourceBatch,
  sourceBatchSchema,
  ALLOWED_ARCHIVE_STATUSES
};
