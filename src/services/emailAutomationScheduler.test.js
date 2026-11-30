import test from 'node:test';
import assert from 'node:assert/strict';
import EmailAutomationSchedule from '../models/EmailAutomationSchedule.js';
import { parseRecipientCsv } from './emailAutomationScheduler.js';

test('allows any non-empty selection of unique weekdays', () => {
  const validateDays = days => new EmailAutomationSchedule({
    name: 'Test list',
    csvKey: 'email-automation/csv/test.csv',
    csvFilename: 'test.csv',
    daysOfWeek: days,
    time: '09:00',
    timezone: 'Asia/Kolkata',
    reportRecipients: ['admin@example.com'],
  }).validateSync();

  assert.equal(validateDays([1]), undefined);
  assert.equal(validateDays([0, 1, 2, 3, 4, 5, 6]), undefined);
  assert.ok(validateDays([]).errors.daysOfWeek);
  assert.ok(validateDays([1, 1]).errors.daysOfWeek);
});

test('allows multiple unique send times while rejecting duplicates and invalid values', () => {
  const validateTimes = times => new EmailAutomationSchedule({
    name: 'Test list',
    csvKey: 'email-automation/csv/test.csv',
    csvFilename: 'test.csv',
    daysOfWeek: [1],
    times,
    time: times[0],
    timezone: 'Asia/Kolkata',
    reportRecipients: ['admin@example.com'],
  }).validateSync();

  assert.equal(validateTimes(['08:00', '12:30', '18:45']), undefined);
  assert.ok(validateTimes([]).errors.times);
  assert.ok(validateTimes(['09:00', '09:00']).errors.times);
  assert.ok(validateTimes(['25:00']).errors.times);
});

test('parses case-insensitive email and name columns', () => {
  const parsed = parseRecipientCsv(Buffer.from('Email,Name\nA@example.com,Ada\n'));

  assert.deepEqual(parsed.recipients, [{ email: 'a@example.com', name: 'Ada' }]);
  assert.equal(parsed.rowCount, 1);
});

test('reports invalid, blank, and duplicate recipient rows without sending them', () => {
  const parsed = parseRecipientCsv(Buffer.from(
    'email,name\nvalid@example.com,Sam\n,Blank\nVALID@example.com,Duplicate\ninvalid,Invalid\n',
  ));

  assert.equal(parsed.recipients.length, 1);
  assert.equal(parsed.invalid.length, 1);
  assert.equal(parsed.skipped.length, 2);
});

test('rejects recipient files without an email column', () => {
  assert.throws(
    () => parseRecipientCsv(Buffer.from('name\nSam\n')),
    /must contain an "email" column/,
  );
});

test('rejects CSVs above the recipient limit', () => {
  const rows = ['email', ...Array.from({ length: 5001 }, (_, index) => `user${index}@example.com`)];
  assert.throws(
    () => parseRecipientCsv(Buffer.from(rows.join('\n'))),
    /cannot contain more than 5000 recipient rows/,
  );
});
