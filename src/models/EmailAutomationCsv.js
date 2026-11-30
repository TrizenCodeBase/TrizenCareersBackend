import mongoose from 'mongoose';

const emailAutomationCsvSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  filename: { type: String, required: true },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  branch: { type: String, default: '', trim: true, maxlength: 100 },
  college: { type: String, default: '', trim: true, maxlength: 150 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

const EmailAutomationCsv = mongoose.models.EmailAutomationCsv
  || mongoose.model('EmailAutomationCsv', emailAutomationCsvSchema);

export default EmailAutomationCsv;
