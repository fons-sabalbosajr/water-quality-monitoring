const mongoose = require('mongoose');

// One row per VERA message: metadata only. The question and the answer are never
// stored, so neither can be listed or leaked from here.
const veraLogSchema = new mongoose.Schema(
  {
    action: { type: String, enum: ['chat', 'public-chat'], required: true },
    // Null on the public pages: a visitor is not identified, and no address is kept.
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    userName: { type: String, default: null },
    role: { type: String, default: '' },
    page: { type: String, default: '' },
    source: { type: String, default: '' },
    usedModel: { type: Boolean, default: false },
    provider: { type: String, default: null },
    model: { type: String, default: null },
    tier: { type: String, default: null },
    guardrail: { type: String, default: null },
    code: { type: String, default: null },
    hitIds: { type: [String], default: [] },
    toolCalls: { type: [String], default: [] },
    chars: { type: Number, default: 0 },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    durationMs: { type: Number, default: 0 },
    at: { type: Date, default: Date.now, expires: 90 * 24 * 60 * 60 },
  },
  { versionKey: false },
);

// Daily limits count by person and by action.
veraLogSchema.index({ userId: 1, at: -1 });
veraLogSchema.index({ action: 1, at: -1 });

module.exports = mongoose.model('VeraLog', veraLogSchema);
