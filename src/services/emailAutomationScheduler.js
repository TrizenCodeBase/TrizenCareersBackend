import cron from 'node-cron';
import { parse } from 'csv-parse/sync';
import fetch from 'node-fetch';
import EmailAutomationRun from '../models/EmailAutomationRun.js';
import EmailAutomationSchedule from '../models/EmailAutomationSchedule.js';
import EmailAutomationTemplate from '../models/EmailAutomationTemplate.js';
import { getEmailAutomationObject, getRecipientCsvObject } from './minio.js';
import { logger } from '../utils/logger.js';

const EMAIL_SERVICE_URL = () => (
  process.env.EMAIL_SERVICE_URL
  || (process.env.NODE_ENV === 'production'
    ? 'https://trizen-support-email-service.llp.trizenventures.com'
    : 'http://localhost:3002')
).replace(/\/$/, '');
const MAX_RECIPIENTS = 5000;
const BATCH_SIZE = 100;
const activeTasks = new Map();
let startupHookRegistered = false;

export function parseRecipientCsv(buffer) {
  const rows = parse(buffer, {
    bom: true,
    columns: headers => headers.map(header => header.trim().toLowerCase()),
    skip_empty_lines: true,
    trim: true,
  });

  if (rows.length === 0) {
    throw new Error('The CSV file contains no recipient rows.');
  }
  if (!Object.prototype.hasOwnProperty.call(rows[0], 'email')) {
    throw new Error('The CSV file must contain an "email" column.');
  }
  if (rows.length > MAX_RECIPIENTS) {
    throw new Error(`CSV files cannot contain more than ${MAX_RECIPIENTS} recipient rows.`);
  }

  const seen = new Set();
  const recipients = [];
  const skipped = [];
  const invalid = [];

  rows.forEach((row, index) => {
    const email = String(row.email || '').trim().toLowerCase();
    if (!email) {
      skipped.push({ email: `Row ${index + 2}`, status: 'skipped', error: 'Email is blank.' });
    } else if (seen.has(email)) {
      skipped.push({ email, status: 'skipped', error: 'Duplicate email address.' });
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      invalid.push({ email, status: 'failed', error: 'Invalid email address in CSV.' });
    } else {
      seen.add(email);
      recipients.push({
        email,
        name: String(row.name || row.firstname || 'Student').trim() || 'Student',
      });
    }
  });

  return { recipients, skipped, invalid, rowCount: rows.length };
}

function getOccurrenceKey(date, timezone, time) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}T${time}`;
}

async function fetchEmailService(path, payload) {
  const apiKey = process.env.EMAIL_SERVICE_API_KEY || process.env.VITE_EMAIL_SERVICE_API_KEY;
  if (!apiKey) throw new Error('EMAIL_SERVICE_API_KEY is not configured.');

  const response = await fetch(`${EMAIL_SERVICE_URL()}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(180000),
  });
  const rawBody = await response.text();
  let data;
  try {
    data = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    throw new Error(`Email service returned non-JSON response (${response.status}).`);
  }

  if (!response.ok) {
    throw new Error(data.error || data.message || `Email service returned ${response.status}.`);
  }
  return data;
}

async function loadAttachments(attachments) {
  const result = [];
  for (const attachment of attachments || []) {
    if (!attachment.key.startsWith('email-automation/attachments/')) {
      throw new Error('An email attachment has an invalid storage key.');
    }
    const file = await getEmailAutomationObject(attachment.key);
    result.push({
      filename: attachment.filename,
      content: file.body.toString('base64'),
      encoding: 'base64',
      contentType: attachment.contentType || file.contentType,
    });
  }
  return result;
}

async function sendRunReport(run, recipients) {
  const failed = run.recipients.filter(result => result.status === 'failed');
  const skipped = run.recipients.filter(result => result.status === 'skipped');
  const failureDetails = failed.slice(0, 20)
    .map(result => `${result.email}: ${result.error}`)
    .join('\n');
  const extraFailureCount = Math.max(0, failed.length - 20);
  const message = [
    `Automation: ${run.scheduleName}`,
    `CSV: ${run.csvFilename}`,
    `Scheduled at: ${run.scheduledFor.toISOString()}`,
    `Status: ${run.status}`,
    `Recipients: ${run.totalRecipients}`,
    `Sent: ${run.successCount}`,
    `Failed: ${run.failedCount}`,
    `Skipped: ${run.skippedCount}`,
    run.failureReason ? `Run error: ${run.failureReason}` : '',
    failureDetails ? `\nFailure details:\n${failureDetails}` : '',
    extraFailureCount ? `\n...and ${extraFailureCount} more failures.` : '',
    skipped.length ? `\nSkipped rows: ${skipped.length}` : '',
  ].filter(Boolean).join('\n').slice(0, 4900);

  const result = await fetchEmailService('/api/support/send-bulk', {
    clients: recipients.map(email => ({ email, name: 'Careers Admin' })),
    subject: `Bulk email report: ${run.scheduleName}`,
    message,
    isHtml: false,
  });

  if (!result.success || !result.data || result.data.totalFailed > 0) {
    throw new Error('Email service could not deliver the report to all admin recipients.');
  }
}

async function executeSchedule(scheduleId, scheduledTime) {
  const schedule = await EmailAutomationSchedule.findById(scheduleId).lean();
  if (!schedule || !schedule.active) return;

  const occurrenceDate = new Date();
  const occurrenceKey = getOccurrenceKey(occurrenceDate, schedule.timezone, scheduledTime);
  let run;
  try {
    run = await EmailAutomationRun.create({
      scheduleId: schedule._id,
      occurrenceKey,
      scheduleName: schedule.name,
      csvFilename: schedule.csvFilename,
      scheduledFor: occurrenceDate,
      status: 'running',
    });
  } catch (error) {
    if (error.code === 11000) return;
    throw error;
  }

  try {
    const template = schedule.templateMode === 'custom'
      ? schedule.template
      : await EmailAutomationTemplate.findById(schedule.templateId).lean();
    if (!template?.subject?.trim() || !template?.message?.trim()) {
      throw new Error('The selected email template needs a subject and message.');
    }

    const csvObject = await getRecipientCsvObject(schedule.csvKey);
    const parsed = parseRecipientCsv(csvObject.body);
    const attachments = await loadAttachments(template.attachments);
    run.totalRecipients = parsed.rowCount;
    run.recipients.push(...parsed.invalid, ...parsed.skipped);
    run.failedCount = parsed.invalid.length;
    run.skippedCount = parsed.skipped.length;
    await run.save();

    for (let index = 0; index < parsed.recipients.length; index += BATCH_SIZE) {
      const batch = parsed.recipients.slice(index, index + BATCH_SIZE);
      try {
        const response = await fetchEmailService('/api/support/send-bulk', {
          clients: batch,
          subject: template.subject,
          message: template.message,
          isHtml: template.isHtml,
          attachments,
        });
        const results = response.data?.results;
        if (!response.success || !Array.isArray(results)) {
          throw new Error(response.error || response.message || 'Email service returned an invalid send report.');
        }

        const byEmail = new Map(results.map(result => [String(result.email).toLowerCase(), result]));
        for (const recipient of batch) {
          const result = byEmail.get(recipient.email);
          if (result?.success) {
            run.recipients.push({ email: recipient.email, status: 'sent' });
            run.successCount += 1;
          } else {
            run.recipients.push({
              email: recipient.email,
              status: 'failed',
              error: result?.error || 'No result returned for this recipient.',
            });
            run.failedCount += 1;
          }
        }
      } catch (error) {
        for (const recipient of batch) {
          run.recipients.push({
            email: recipient.email,
            status: 'failed',
            error: error.message,
          });
          run.failedCount += 1;
        }
      }
      await run.save();
    }
    run.status = 'completed';
  } catch (error) {
    run.status = 'failed';
    run.failureReason = error.message;
  }

  try {
    if (!schedule.reportRecipients.length) {
      throw new Error('No active administrator email addresses are configured.');
    }
    await sendRunReport(run, schedule.reportRecipients);
    run.reportSent = true;
  } catch (error) {
    run.reportError = error.message;
    logger.error('Failed to send scheduled email report:', error.message);
  }
  await run.save();
}

export async function refreshEmailAutomationSchedules() {
  for (const task of activeTasks.values()) task.stop();
  activeTasks.clear();

  const schedules = await EmailAutomationSchedule.find({ active: true }).lean();
  for (const schedule of schedules) {
    const times = Array.isArray(schedule.times) && schedule.times.length
      ? schedule.times
      : [schedule.time];
    for (const scheduledTime of times) {
      const [hour, minute] = scheduledTime.split(':');
      const expression = `${Number(minute)} ${Number(hour)} * * ${schedule.daysOfWeek.join(',')}`;
      if (!cron.validate(expression)) {
        logger.error('Invalid email automation cron expression:', schedule._id);
        continue;
      }
      try {
        const task = cron.schedule(expression, () => {
          executeSchedule(schedule._id, scheduledTime).catch(error => {
            logger.error('Scheduled bulk email run failed:', error.message);
          });
        }, { timezone: schedule.timezone });
        activeTasks.set(`${schedule._id}:${scheduledTime}`, task);
      } catch (error) {
        logger.error('Could not register email automation schedule:', error.message);
      }
    }
  }
}

export function startEmailAutomationScheduler() {
  if (startupHookRegistered) return;
  startupHookRegistered = true;

  const refresh = () => refreshEmailAutomationSchedules().catch(error => {
    logger.error('Could not load email automation schedules:', error.message);
  });

  if (EmailAutomationSchedule.db.readyState === 1) {
    refresh();
  } else {
    EmailAutomationSchedule.db.once('connected', refresh);
  }
}
