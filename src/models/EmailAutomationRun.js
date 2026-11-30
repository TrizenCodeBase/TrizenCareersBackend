import mongoose from 'mongoose';

const recipientResultSchema = new mongoose.Schema({
  email: { type: String, required: true },
  status: { type: String, enum: ['sent', 'failed', 'skipped'], required: true },
  error: { type: String, default: '' },
}, { _id: false });

const emailAutomationRunSchema = new mongoose.Schema({
  scheduleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'EmailAutomationSchedule',
    required: true,
  },
  occurrenceKey: { type: String, required: true },
  scheduleName: { type: String, required: true },
  csvFilename: { type: String, required: true },
  scheduledFor: { type: Date, required: true },
  status: { type: String, enum: ['running', 'completed', 'failed'], required: true },
  totalRecipients: { type: Number, default: 0 },
  successCount: { type: Number, default: 0 },
  failedCount: { type: Number, default: 0 },
  skippedCount: { type: Number, default: 0 },
  failureReason: { type: String, default: '' },
  recipients: { type: [recipientResultSchema], default: [] },
  reportSent: { type: Boolean, default: false },
  reportError: { type: String, default: '' },
}, { timestamps: true });

emailAutomationRunSchema.index({ scheduleId: 1, occurrenceKey: 1 }, { unique: true });
emailAutomationRunSchema.index({ scheduledFor: -1 });

const EmailAutomationRun = mongoose.models.EmailAutomationRun
  || mongoose.model('EmailAutomationRun', emailAutomationRunSchema);

export default EmailAutomationRun;
