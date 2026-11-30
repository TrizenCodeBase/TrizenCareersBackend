import mongoose from 'mongoose';

const attachmentSchema = new mongoose.Schema({
  key: { type: String, required: true },
  filename: { type: String, required: true },
  contentType: { type: String, required: true },
  size: { type: Number, required: true },
}, { _id: false });

export const emailTemplateSchema = new mongoose.Schema({
  subject: { type: String, default: '' },
  message: { type: String, default: '' },
  isHtml: { type: Boolean, default: false },
  attachments: { type: [attachmentSchema], default: [] },
}, { _id: false });

const emailAutomationTemplateSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true, trim: true, maxlength: 100 },
  subject: { type: String, required: true, trim: true, maxlength: 200 },
  message: { type: String, required: true, maxlength: 5000 },
  isHtml: { type: Boolean, default: false },
  attachments: { type: [attachmentSchema], default: [] },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

const EmailAutomationTemplate = mongoose.models.EmailAutomationTemplate
  || mongoose.model('EmailAutomationTemplate', emailAutomationTemplateSchema);

export default EmailAutomationTemplate;
