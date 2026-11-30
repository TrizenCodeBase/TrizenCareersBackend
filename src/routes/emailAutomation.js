import crypto from 'crypto';
import express from 'express';
import multer from 'multer';
import { parseRecipientCsv, refreshEmailAutomationSchedules } from '../services/emailAutomationScheduler.js';
import {
  getEmailAutomationObject,
  getRecipientCsvObject,
  isMinioConfigured,
  listEmailAutomationObjects,
  listRecipientCsvObjects,
  deleteEmailAutomationObject,
  uploadEmailAutomationObject,
} from '../services/minio.js';
import EmailAutomationCsv from '../models/EmailAutomationCsv.js';
import EmailAutomationRun from '../models/EmailAutomationRun.js';
import EmailAutomationSchedule from '../models/EmailAutomationSchedule.js';
import EmailAutomationTemplate from '../models/EmailAutomationTemplate.js';
import User from '../models/User.js';
import { protect, authorize } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});
const CSV_PREFIX = 'email-automation/csv/';
const ATTACHMENT_PREFIX = 'email-automation/attachments/';
const MAX_TEMPLATE_ATTACHMENT_BYTES = 6 * 1024 * 1024;
const attachmentTypes = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/gif',
  'image/jpeg',
  'image/png',
]);

router.use(protect, authorize('admin'));

function isValidTimezone(timezone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function normalizeTemplate(template) {
  if (!template || typeof template !== 'object') {
    throw new Error('Email template is required.');
  }
  const subject = String(template.subject || '').trim();
  const message = String(template.message || '').trim();
  if (!subject || subject.length > 200) {
    throw new Error('Subject is required and must be 200 characters or fewer.');
  }
  if (!message || message.length > 5000) {
    throw new Error('Message is required and must be 5000 characters or fewer.');
  }
  if (!Array.isArray(template.attachments) || template.attachments.length > 5) {
    throw new Error('A template can include at most five uploaded attachments.');
  }

  const attachments = template.attachments.map(attachment => {
    if (
      !attachment.key?.startsWith(ATTACHMENT_PREFIX)
      || !attachment.filename
      || !attachment.contentType
      || !Number.isInteger(attachment.size)
      || attachment.size < 0
      || attachment.size > 5 * 1024 * 1024
      || !attachmentTypes.has(attachment.contentType)
    ) {
      throw new Error('Template attachments must be uploaded to the email automation file library.');
    }
    return {
      key: attachment.key,
      filename: String(attachment.filename).slice(0, 255),
      contentType: attachment.contentType,
      size: attachment.size,
    };
  });
  if (attachments.reduce((total, attachment) => total + attachment.size, 0) > MAX_TEMPLATE_ATTACHMENT_BYTES) {
    throw new Error('Template attachments must total 6 MB or less.');
  }

  return {
    subject,
    message,
    isHtml: Boolean(template.isHtml),
    attachments,
  };
}

function objectFilename(key) {
  const storedName = key.split('/').pop() || '';
  const separator = storedName.indexOf('__');
  return separator === -1 ? storedName : storedName.slice(separator + 2);
}

function contentTypeForFilename(filename) {
  const extension = filename.split('.').pop()?.toLowerCase();
  return {
    csv: 'text/csv',
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    gif: 'image/gif',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
  }[extension] || 'application/octet-stream';
}

function getMinioErrorMessage(error, operation) {
  const code = error.code || error.name;
  if (['NoSuchBucket', 'NotFound'].includes(code) || error.statusCode === 404) {
    return 'The configured recipient bucket was not found. Check MINIO_EMAIL_AUTOMATION_BUCKET or MINIO_BUCKET_NAME.';
  }
  if (code === 'XMLParserError' && error.statusCode === 502) {
    return 'The MinIO API returned 502 Bad Gateway. Check that the MinIO service and its API proxy are healthy.';
  }
  if (['AccessDenied', 'InvalidAccessKeyId', 'SignatureDoesNotMatch'].includes(code)) {
    return 'MinIO denied the upload. Check the credentials and write permission for the recipient bucket.';
  }
  if (code === 'InvalidBucketName') {
    return 'The recipient bucket name is invalid. MinIO bucket names must use lowercase letters, numbers, and hyphens.';
  }
  if (['AuthorizationHeaderMalformed', 'PermanentRedirect'].includes(code)) {
    return 'MinIO rejected the region or endpoint. Check MINIO_REGION_NAME and MINIO_ENDPOINT.';
  }
  if ([
    'UnknownEndpoint',
    'NetworkingError',
    'ENOTFOUND',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EAI_AGAIN',
  ].includes(code)) {
    return 'The backend cannot reach the configured MinIO endpoint.';
  }
  return `MinIO ${operation} failed${code ? ` (${code})` : ''}. Check the backend log for details.`;
}

async function buildScheduleData(body, existingSchedule, user) {
  const {
    name,
    csvKey,
    daysOfWeek,
    times,
    time,
    timezone,
    templateMode = 'shared',
    templateId,
    template,
  } = body;

  if (
    typeof csvKey !== 'string'
    || !/\.csv$/i.test(csvKey)
    || csvKey.startsWith('/')
    || csvKey.split('/').includes('..')
  ) {
    throw new Error('Select a CSV file from the MinIO file library.');
  }
  if (name !== undefined && (typeof name !== 'string' || name.trim().length > 100)) {
    throw new Error('List name must be 100 characters or fewer.');
  }
  if (!Array.isArray(daysOfWeek)
    || daysOfWeek.length < 1
    || daysOfWeek.length > 7
    || new Set(daysOfWeek).size !== daysOfWeek.length
    || daysOfWeek.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error('Choose one or more different weekdays.');
  }
  const scheduledTimes = times === undefined ? [time] : times;
  if (
    !Array.isArray(scheduledTimes)
    || scheduledTimes.length === 0
    || new Set(scheduledTimes).size !== scheduledTimes.length
    || scheduledTimes.some(value => (
      typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)
    ))
  ) {
    throw new Error('Choose one or more different valid send times.');
  }
  if (typeof timezone !== 'string' || !isValidTimezone(timezone)) {
    throw new Error('Choose a valid timezone.');
  }
  if (!['shared', 'custom'].includes(templateMode)) {
    throw new Error('Template mode must be shared or custom.');
  }

  const csvFiles = await listRecipientCsvObjects();
  const csvObject = csvFiles.find(file => file.Key === csvKey);
  if (!csvObject) {
    throw new Error('The selected CSV file was not found in MinIO.');
  }
  const csvMetadata = await EmailAutomationCsv.findOne({ key: csvKey }).lean();
  const scheduleName = name?.trim()
    || csvMetadata?.name
    || objectFilename(csvKey).replace(/\.csv$/i, '');
  const selectedTemplate = templateMode === 'shared'
    ? await EmailAutomationTemplate.findById(templateId).lean()
    : null;
  if (templateMode === 'shared' && !selectedTemplate) {
    throw new Error('Select a saved shared template.');
  }

  let reportRecipients = existingSchedule?.reportRecipients;
  if (!reportRecipients?.length) {
    const admins = await User.find({ role: 'admin', isActive: true }).select('email').lean();
    reportRecipients = [...new Set(admins.map(admin => admin.email).filter(Boolean))];
    if (reportRecipients.length === 0 && user?.email) {
      reportRecipients.push(user.email);
    }
    if (reportRecipients.length === 0) {
      throw new Error('No administrator email addresses are configured for reports.');
    }
  }

  return {
    name: scheduleName,
    csvKey,
    csvFilename: objectFilename(csvKey),
    branch: csvMetadata?.branch || '',
    college: csvMetadata?.college || '',
    daysOfWeek,
    times: scheduledTimes,
    time: scheduledTimes[0],
    timezone,
    templateMode,
    templateId: templateMode === 'shared' ? templateId : null,
    template: templateMode === 'custom' ? normalizeTemplate(template) : {},
    reportRecipients,
  };
}

router.get('/files', async (req, res) => {
  try {
    if (!isMinioConfigured()) {
      return res.status(503).json({ success: false, error: 'MinIO is not configured.' });
    }
    if (!['csv', 'attachment'].includes(req.query.kind)) {
      return res.status(400).json({ success: false, error: 'File kind must be csv or attachment.' });
    }
    const objects = req.query.kind === 'csv'
      ? await listRecipientCsvObjects()
      : await listEmailAutomationObjects('attachments/');
    const csvMetadata = req.query.kind === 'csv'
      ? await EmailAutomationCsv.find({ key: { $in: objects.map(object => object.Key) } }).lean()
      : [];
    const metadataByKey = new Map(csvMetadata.map(item => [item.key, item]));
    res.json({
      success: true,
      data: objects.map(object => ({
        key: object.Key,
        filename: objectFilename(object.Key),
        name: metadataByKey.get(object.Key)?.name
          || objectFilename(object.Key).replace(/\.csv$/i, ''),
        branch: metadataByKey.get(object.Key)?.branch || '',
        college: metadataByKey.get(object.Key)?.college || '',
        contentType: contentTypeForFilename(objectFilename(object.Key)),
        size: object.Size,
        lastModified: object.LastModified,
      })).sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified)),
    });
  } catch (error) {
    logger.error('Failed to list email automation files:', {
      code: error.code,
      status: error.statusCode,
      message: error.message,
    });
    const status = error.statusCode >= 500 && error.statusCode <= 599 ? error.statusCode : 500;
    res.status(status).json({ success: false, error: getMinioErrorMessage(error, 'file listing') });
  }
});

router.post('/files', upload.single('file'), async (req, res) => {
  try {
    if (!isMinioConfigured()) {
      return res.status(503).json({ success: false, error: 'MinIO is not configured.' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Choose a file to upload.' });
    }

    const kind = req.body.kind;
    const originalName = req.file.originalname.replace(/[^\w.-]/g, '_').slice(-120);
    let prefix;
    let contentType;
    let recipientCount;
    let csvDetails;

    if (kind === 'csv') {
      if (!/\.csv$/i.test(originalName)) {
        return res.status(400).json({ success: false, error: 'Recipient files must use the .csv format.' });
      }
      const name = String(req.body.name || '').trim();
      const branch = String(req.body.branch || '').trim();
      const college = String(req.body.college || '').trim();
      if (!name || name.length > 100) {
        return res.status(400).json({ success: false, error: 'Give this CSV list a name (100 characters max).' });
      }
      if (branch.length > 100 || college.length > 150) {
        return res.status(400).json({ success: false, error: 'Branch must be 100 characters and college 150 characters or fewer.' });
      }
      const parsed = parseRecipientCsv(req.file.buffer);
      prefix = CSV_PREFIX;
      contentType = 'text/csv';
      recipientCount = parsed.rowCount;
      csvDetails = { name, branch, college };
    } else if (kind === 'attachment') {
      if (!attachmentTypes.has(req.file.mimetype)) {
        return res.status(400).json({ success: false, error: 'Unsupported attachment file type.' });
      }
      prefix = ATTACHMENT_PREFIX;
      contentType = req.file.mimetype;
    } else {
      return res.status(400).json({ success: false, error: 'File kind must be csv or attachment.' });
    }

    const key = `${prefix}${crypto.randomUUID()}__${originalName}`;
    try {
      await uploadEmailAutomationObject(req.file.buffer, key, contentType);
    } catch (error) {
      logger.error('MinIO upload failed for email automation file:', {
        code: error.code,
        status: error.statusCode,
        message: error.message,
      });
      const status = error.statusCode >= 500 && error.statusCode <= 599 ? error.statusCode : 500;
      return res.status(status).json({ success: false, error: getMinioErrorMessage(error, 'upload') });
    }

    if (csvDetails) {
      try {
        await EmailAutomationCsv.create({
          key,
          filename: originalName,
          ...csvDetails,
          createdBy: req.user?._id || null,
        });
      } catch (error) {
        try {
          await deleteEmailAutomationObject(key);
        } catch (cleanupError) {
          logger.error('Could not remove CSV after metadata save failed:', cleanupError.message);
        }
        logger.error('Could not save uploaded CSV details:', error.message);
        return res.status(500).json({ success: false, error: 'The CSV was uploaded but its list details could not be saved.' });
      }
    }

    res.status(201).json({
      success: true,
      data: {
        key,
        filename: originalName,
        size: req.file.size,
        contentType,
        recipientCount,
        ...csvDetails,
      },
    });
  } catch (error) {
    logger.error('Failed to upload email automation file:', error.message);
    res.status(400).json({ success: false, error: error.message || 'Failed to upload file.' });
  }
});

router.put('/files/metadata', async (req, res) => {
  try {
    const { key } = req.body;
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const branch = typeof req.body.branch === 'string' ? req.body.branch.trim() : '';
    const college = typeof req.body.college === 'string' ? req.body.college.trim() : '';

    if (
      typeof key !== 'string'
      || !/\.csv$/i.test(key)
      || key.startsWith('/')
      || key.split('/').includes('..')
      || key.startsWith(ATTACHMENT_PREFIX)
    ) {
      return res.status(400).json({ success: false, error: 'Select a valid recipient CSV list.' });
    }
    if (!name || name.length > 100) {
      return res.status(400).json({ success: false, error: 'List name is required and must be 100 characters or fewer.' });
    }
    if (branch.length > 100 || college.length > 150) {
      return res.status(400).json({ success: false, error: 'Branch must be 100 characters and college 150 characters or fewer.' });
    }

    const csvObject = (await listRecipientCsvObjects()).find(file => file.Key === key);
    if (!csvObject) {
      return res.status(404).json({ success: false, error: 'The selected CSV file was not found in MinIO.' });
    }

    const metadata = await EmailAutomationCsv.findOneAndUpdate(
      { key },
      {
        $set: { filename: objectFilename(key), name, branch, college },
        $setOnInsert: { createdBy: req.user?._id || null },
      },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
    ).lean();

    res.json({
      success: true,
      data: {
        key: metadata.key,
        filename: metadata.filename,
        name: metadata.name,
        branch: metadata.branch,
        college: metadata.college,
      },
    });
  } catch (error) {
    logger.error('Failed to update recipient CSV details:', error.message);
    res.status(500).json({ success: false, error: 'Could not update recipient CSV details.' });
  }
});

router.get('/templates', async (_req, res) => {
  try {
    const templates = await EmailAutomationTemplate.find().sort({ updatedAt: -1 }).lean();
    res.json({ success: true, data: templates });
  } catch (error) {
    logger.error('Failed to list email automation templates:', error.message);
    res.status(500).json({ success: false, error: 'Failed to list email automation templates.' });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name || name.length > 100) {
      return res.status(400).json({ success: false, error: 'Template name is required (100 characters max).' });
    }
    const template = await EmailAutomationTemplate.create({
      name,
      ...normalizeTemplate(req.body),
      createdBy: req.user?._id || null,
      updatedBy: req.user?._id || null,
    });
    res.status(201).json({ success: true, data: template });
  } catch (error) {
    logger.error('Failed to create email automation template:', error.message);
    const message = error.code === 11000
      ? 'A template with this name already exists.'
      : error.message || 'Failed to create email automation template.';
    res.status(400).json({ success: false, error: message });
  }
});

router.put('/templates/:id', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name || name.length > 100) {
      return res.status(400).json({ success: false, error: 'Template name is required (100 characters max).' });
    }
    const template = await EmailAutomationTemplate.findByIdAndUpdate(
      req.params.id,
      { $set: { name, ...normalizeTemplate(req.body), updatedBy: req.user?._id || null } },
      { new: true, runValidators: true },
    );
    if (!template) return res.status(404).json({ success: false, error: 'Template not found.' });
    res.json({ success: true, data: template });
  } catch (error) {
    logger.error('Failed to update email automation template:', error.message);
    const message = error.code === 11000
      ? 'A template with this name already exists.'
      : error.message || 'Failed to update email automation template.';
    res.status(400).json({ success: false, error: message });
  }
});

router.delete('/templates/:id', async (req, res) => {
  try {
    const inUse = await EmailAutomationSchedule.exists({
      templateId: req.params.id,
      templateMode: 'shared',
    });
    if (inUse) {
      return res.status(409).json({
        success: false,
        error: 'This template is assigned to an automation. Change the automation template before deleting it.',
      });
    }
    const template = await EmailAutomationTemplate.findByIdAndDelete(req.params.id);
    if (!template) return res.status(404).json({ success: false, error: 'Template not found.' });
    res.json({ success: true });
  } catch (error) {
    logger.error('Failed to delete email automation template:', error.message);
    res.status(400).json({ success: false, error: 'Failed to delete email automation template.' });
  }
});

router.get('/schedules', async (_req, res) => {
  try {
    const schedules = await EmailAutomationSchedule.find().sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: schedules });
  } catch (error) {
    logger.error('Failed to list email automations:', error.message);
    res.status(500).json({ success: false, error: 'Failed to list email automations.' });
  }
});

router.post('/schedules', async (req, res) => {
  try {
    const data = await buildScheduleData(req.body, null, req.user);
    const schedule = await EmailAutomationSchedule.create({
      ...data,
      createdBy: req.user?._id || null,
    });
    await refreshEmailAutomationSchedules();
    res.status(201).json({ success: true, data: schedule });
  } catch (error) {
    logger.error('Failed to create email automation:', error.message);
    res.status(400).json({ success: false, error: error.message || 'Failed to create email automation.' });
  }
});

router.put('/schedules/:id', async (req, res) => {
  try {
    const existingSchedule = await EmailAutomationSchedule.findById(req.params.id);
    if (!existingSchedule) {
      return res.status(404).json({ success: false, error: 'Automation not found.' });
    }

    const data = await buildScheduleData(req.body, existingSchedule, req.user);
    const schedule = await EmailAutomationSchedule.findByIdAndUpdate(
      req.params.id,
      { $set: data },
      { new: true, runValidators: true },
    );
    if (!schedule) {
      return res.status(404).json({ success: false, error: 'Automation not found.' });
    }
    await refreshEmailAutomationSchedules();
    res.json({ success: true, data: schedule });
  } catch (error) {
    logger.error('Failed to update email automation:', error.message);
    res.status(400).json({ success: false, error: error.message || 'Failed to update email automation.' });
  }
});

router.patch('/schedules/:id', async (req, res) => {
  try {
    if (typeof req.body.active !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Active must be a boolean.' });
    }
    const schedule = await EmailAutomationSchedule.findByIdAndUpdate(
      req.params.id,
      { $set: { active: req.body.active } },
      { new: true, runValidators: true },
    );
    if (!schedule) return res.status(404).json({ success: false, error: 'Automation not found.' });
    await refreshEmailAutomationSchedules();
    res.json({ success: true, data: schedule });
  } catch (error) {
    logger.error('Failed to update email automation:', error.message);
    res.status(400).json({ success: false, error: 'Failed to update email automation.' });
  }
});

router.delete('/schedules/:id', async (req, res) => {
  try {
    const schedule = await EmailAutomationSchedule.findByIdAndDelete(req.params.id);
    if (!schedule) return res.status(404).json({ success: false, error: 'Automation not found.' });
    await refreshEmailAutomationSchedules();
    res.json({ success: true });
  } catch (error) {
    logger.error('Failed to delete email automation:', error.message);
    res.status(400).json({ success: false, error: 'Failed to delete email automation.' });
  }
});

router.get('/runs', async (_req, res) => {
  try {
    const runs = await EmailAutomationRun.find()
      .sort({ scheduledFor: -1 })
      .limit(50)
      .lean();
    res.json({ success: true, data: runs });
  } catch (error) {
    logger.error('Failed to load email automation history:', error.message);
    res.status(500).json({ success: false, error: 'Failed to load email automation history.' });
  }
});

router.get('/files/*', async (req, res) => {
  try {
    const key = decodeURIComponent(req.params[0]);
    const isCsv = /\.csv$/i.test(key)
      && !key.startsWith('/')
      && !key.split('/').includes('..')
      && !key.startsWith(`${ATTACHMENT_PREFIX}`);
    const isAttachment = key.startsWith(ATTACHMENT_PREFIX);
    if (!isCsv && !isAttachment) {
      return res.status(400).json({ success: false, error: 'Invalid email automation file key.' });
    }
    const file = isCsv
      ? await getRecipientCsvObject(key)
      : await getEmailAutomationObject(key);
    res.set('Content-Type', file.contentType);
    res.set('Content-Disposition', `attachment; filename="${objectFilename(key)}"`);
    res.send(file.body);
  } catch (error) {
    logger.error('Failed to download email automation file:', error.message);
    const notFound = error.code === 'NoSuchKey' || error.code === 'NotFound' || error.statusCode === 404;
    res.status(notFound ? 404 : 500).json({
      success: false,
      error: notFound ? 'Email automation file not found.' : 'Could not retrieve the email automation file.',
    });
  }
});

export default router;
