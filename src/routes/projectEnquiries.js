import express from 'express';
import rateLimit from 'express-rate-limit';
import ProjectEnquiry from '../models/ProjectEnquiry.js';
import { protect, authorize } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';

const router = express.Router();

const submissionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many enquiries submitted. Please try again later.',
  },
});

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

router.post('/', submissionLimiter, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const company = typeof body.company === 'string' ? body.company.trim() : '';
    const scope = typeof body.scope === 'string' ? body.scope.trim() : '';

    if (!name || !email || !scope) {
      return res.status(400).json({
        success: false,
        error: 'Name, work email, and project scope are required',
      });
    }

    if (
      name.length > 100 ||
      email.length > 254 ||
      company.length > 200 ||
      scope.length > 5000 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Please check the enquiry details and try again',
      });
    }

    const enquiry = await ProjectEnquiry.create({
      name,
      email,
      company,
      scope,
    });

    logger.info('Project enquiry received', { enquiryId: enquiry._id });

    return res.status(201).json({
      success: true,
      message: 'Project enquiry received',
      data: { id: enquiry._id },
    });
  } catch (error) {
    logger.error('Error saving project enquiry:', error);
    return res.status(500).json({
      success: false,
      error: 'Unable to save your project enquiry. Please try again.',
    });
  }
});

router.get('/', protect, authorize('admin'), async (req, res) => {
  try {
    const pageValue = Number.parseInt(String(req.query.page || '1'), 10);
    const limitValue = Number.parseInt(String(req.query.limit || '20'), 10);
    const page = Number.isFinite(pageValue) ? Math.max(1, pageValue) : 1;
    const limit = Number.isFinite(limitValue) ? Math.min(100, Math.max(1, limitValue)) : 20;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const query = {};

    if (search) {
      const searchRegex = new RegExp(escapeRegex(search), 'i');
      query.$or = [
        { name: searchRegex },
        { email: searchRegex },
        { company: searchRegex },
        { scope: searchRegex },
      ];
    }

    const [enquiries, total] = await Promise.all([
      ProjectEnquiry.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean()
        .exec(),
      ProjectEnquiry.countDocuments(query),
    ]);

    return res.json({
      success: true,
      data: enquiries,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    logger.error('Error fetching project enquiries:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to fetch project enquiries',
    });
  }
});

export default router;
