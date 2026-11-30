import mongoose from 'mongoose';

const projectEnquirySchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Name is required'],
    trim: true,
    maxlength: [100, 'Name cannot exceed 100 characters'],
  },
  email: {
    type: String,
    required: [true, 'Email is required'],
    lowercase: true,
    trim: true,
    maxlength: [254, 'Email cannot exceed 254 characters'],
    match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please enter a valid email'],
  },
  company: {
    type: String,
    trim: true,
    maxlength: [200, 'Company cannot exceed 200 characters'],
    default: '',
  },
  scope: {
    type: String,
    required: [true, 'Project scope is required'],
    trim: true,
    maxlength: [5000, 'Project scope cannot exceed 5000 characters'],
  },
  source: {
    type: String,
    default: 'trizen-website',
  },
}, { timestamps: true });

projectEnquirySchema.index({ createdAt: -1 });

const ProjectEnquiry = mongoose.models.ProjectEnquiry
  || mongoose.model('ProjectEnquiry', projectEnquirySchema);

export default ProjectEnquiry;
