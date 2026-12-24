const mongoose = require('mongoose');

const { Schema } = mongoose;

const rawSourceRecordSchema = new Schema(
  {
    batchId: {
      type: Schema.Types.ObjectId,
      ref: 'SourceBatch',
      required: [true, 'batchId reference to SourceBatch is required'],
      index: true
    },
    rowNumber: {
      type: Number,
      required: [true, 'rowNumber is required'],
      min: [1, 'rowNumber must be >= 1']
    },
    // Intentional Schema.Types.Mixed: preserves every raw supplier key/value untouched
    // (added columns, removed columns, renamed fields, currency strings, unexpected properties).
    payload: {
      type: Schema.Types.Mixed,
      required: [true, 'Original supplier payload is required']
    },
    importedAt: {
      type: Date,
      default: Date.now,
      required: true,
      index: true
    }
  },
  {
    collection: 'rawsourcerecords',
    minimize: false,
    versionKey: false
  }
);

// Prevent duplicate row numbers within the same batch & support ordered pagination
rawSourceRecordSchema.index({ batchId: 1, rowNumber: 1 }, { unique: true });
rawSourceRecordSchema.index({ importedAt: -1 });

// Immutability guard: archived raw supplier records must never be modified in place
function blockRawMutation() {
  throw new Error('RawSourceRecord documents are immutable once archived.');
}

rawSourceRecordSchema.pre('updateOne', blockRawMutation);
rawSourceRecordSchema.pre('updateMany', blockRawMutation);
rawSourceRecordSchema.pre('findOneAndUpdate', blockRawMutation);
rawSourceRecordSchema.pre('replaceOne', blockRawMutation);

const RawSourceRecord = mongoose.models.RawSourceRecord || mongoose.model('RawSourceRecord', rawSourceRecordSchema);

module.exports = {
  RawSourceRecord,
  rawSourceRecordSchema
};
