import express from 'express';
import EmailCampaignHistory from '../models/EmailCampaignHistory.js';
import { protect, authorize } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';

const router = express.Router();
const MAX_CAMPAIGN_RECIPIENTS = 10000;
const MAX_HISTORY_ENTRIES = 50;

router.use(protect, authorize('admin'));

router.get('/', async (_req, res) => {
  try {
    const history = await EmailCampaignHistory.find()
      .sort({ createdAt: -1 })
      .limit(MAX_HISTORY_ENTRIES)
      .lean();
    res.json({ success: true, data: history });
  } catch (error) {
    logger.error('Failed to load manual email campaign history:', error.message);
    res.status(500).json({ success: false, error: 'Failed to load manual campaign history.' });
  }
});

router.post('/', async (req, res) => {
  const {
    subject,
    recipientCount,
    successCount,
    failedCount,
    recipients,
    errors = [],
    isHtml = false,
  } = req.body || {};

  if (
    typeof subject !== 'string'
    || !subject.trim()
    || subject.length > 200
    || !Array.isArray(recipients)
    || recipients.length === 0
    || recipients.length > MAX_CAMPAIGN_RECIPIENTS
    || recipients.some(email => typeof email !== 'string' || email.length > 320)
    || recipientCount !== recipients.length
    || !Number.isInteger(successCount)
    || !Number.isInteger(failedCount)
    || successCount < 0
    || failedCount < 0
    || successCount + failedCount !== recipientCount
    || !Array.isArray(errors)
    || errors.some(error => typeof error !== 'string' || error.length > 2000)
    || typeof isHtml !== 'boolean'
  ) {
    return res.status(400).json({ success: false, error: 'Invalid manual campaign history data.' });
  }

  try {
    const history = await EmailCampaignHistory.create({
      subject: subject.trim(),
      recipientCount,
      successCount,
      failedCount,
      recipients,
      errors,
      isHtml,
      createdBy: req.user?._id || null,
    });
    res.status(201).json({ success: true, data: history });
  } catch (error) {
    logger.error('Failed to save manual email campaign history:', error.message);
    res.status(500).json({ success: false, error: 'Failed to save manual campaign history.' });
  }
});

export default router;
