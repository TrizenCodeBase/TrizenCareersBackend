import mongoose from 'mongoose';
import { emailTemplateSchema } from './EmailAutomationTemplate.js';

const emailAutomationScheduleSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 100 },
  csvKey: { type: String, required: true },
  csvFilename: { type: String, required: true },
  branch: { type: String, default: '' },
  college: { type: String, default: '' },
  daysOfWeek: {
    type: [{ type: Number, min: 0, max: 6 }],
    required: true,
    validate: {
      validator: days => Array.isArray(days)
        && days.length >= 1
        && days.length <= 7
        && new Set(days).size === days.length,
      message: 'Select one or more different weekdays.',
    },
  },
  times: {
    type: [{ type: String }],
    default: undefined,
    validate: {
      validator: times => times === undefined || (
        Array.isArray(times)
        && times.length > 0
        && new Set(times).size === times.length
        && times.every(time => /^([01]\d|2[0-3]):[0-5]\d$/.test(time))
      ),
      message: 'Choose one or more different valid send times.',
    },
  },
  time: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
  timezone: { type: String, required: true },
  templateMode: { type: String, enum: ['shared', 'custom'], required: true, default: 'shared' },
  templateId: { type: mongoose.Schema.Types.ObjectId, ref: 'EmailAutomationTemplate', default: null },
  template: { type: emailTemplateSchema, default: () => ({}) },
  reportRecipients: { type: [String], required: true, validate: (emails) => emails.length > 0 },
  active: { type: Boolean, default: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

emailAutomationScheduleSchema.index({ active: 1 });

const EmailAutomationSchedule = mongoose.models.EmailAutomationSchedule
  || mongoose.model('EmailAutomationSchedule', emailAutomationScheduleSchema);

export default EmailAutomationSchedule;
