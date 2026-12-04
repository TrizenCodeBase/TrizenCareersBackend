import mongoose from 'mongoose';

const emailCampaignHistorySchema = new mongoose.Schema({
  subject: { type: String, required: true, maxlength: 200 },
  recipientCount: { type: Number, required: true, min: 1 },
  successCount: { type: Number, required: true, min: 0 },
  failedCount: { type: Number, required: true, min: 0 },
  recipients: { type: [String], required: true },
  errors: { type: [String], default: [] },
  isHtml: { type: Boolean, default: false },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

emailCampaignHistorySchema.index({ createdAt: -1 });

const EmailCampaignHistory = mongoose.models.EmailCampaignHistory
  || mongoose.model('EmailCampaignHistory', emailCampaignHistorySchema);

export default EmailCampaignHistory;
