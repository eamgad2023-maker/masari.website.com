// Validates every row in data/seed-data.json (the file seed.js actually
// loads) against the same shape its CREATE TABLE expects, and the same
// NOT NULL columns it inserts into — so a bad hand-edit (a typo'd field
// name, a missing source, a percent stored as a string) fails a test
// instead of silently shipping wrong or missing data, or crashing
// `npm run seed` with a confusing SQLite error.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const REQUIRED_STRING_FIELDS = [
  'countryCode', 'countryName', 'universityName', 'city',
  'subject', 'subjectLabel', 'degreeLevel',
  'tuitionLocal', 'tuitionLocalCurrency', 'tuitionNote', 'tuitionSource', 'tuitionUpdated', 'tuitionConfidence',
  'livingNote', 'livingSource', 'livingUpdated', 'livingConfidence',
  'visaNote', 'visaSource', 'visaUpdated', 'visaConfidence',
  'flightNote', 'flightSource', 'flightConfidence',
  'workRightsValue', 'workRightsNote', 'workRightsSource',
  'languageValue', 'languageNote', 'languageSource',
  'scholarshipValue', 'scholarshipNote', 'scholarshipSource',
  'admissionNote', 'admissionSource', 'deadlineText', 'deadlineSource',
  'minGradeNote'
];
const REQUIRED_ARRAY_FIELDS = ['countryAliases', 'subjectAliases'];
const REQUIRED_NUMBER_FIELDS = ['durationYears', 'tuitionAED', 'livingAEDMonthly', 'visaAED', 'flightAED', 'minGradePercent'];
const CONFIDENCE_FIELDS = ['tuitionConfidence', 'livingConfidence', 'visaConfidence', 'flightConfidence'];
const CONFIDENCE_VALUES = new Set(['verified', 'estimated']);

const dataDir = path.join(__dirname, '..', 'data');
const files = [path.join(dataDir, 'seed-data.json')];

for (const file of files) {
  test(`${path.relative(dataDir, file)} matches the university schema`, () => {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(Array.isArray(rows) && rows.length > 0, 'expected a non-empty array of rows');

    const seenKeys = new Set();
    for (const [i, row] of rows.entries()) {
      const label = `row ${i} (${row.universityName || 'unnamed'})`;

      for (const field of REQUIRED_STRING_FIELDS) {
        assert.equal(typeof row[field], 'string', `${label}: ${field} should be a string`);
        assert.ok(row[field].length > 0, `${label}: ${field} should not be empty`);
      }
      for (const field of REQUIRED_ARRAY_FIELDS) {
        assert.ok(Array.isArray(row[field]) && row[field].length > 0, `${label}: ${field} should be a non-empty array`);
      }
      for (const field of REQUIRED_NUMBER_FIELDS) {
        assert.equal(typeof row[field], 'number', `${label}: ${field} should be a number`);
        assert.ok(Number.isFinite(row[field]) && row[field] >= 0, `${label}: ${field} should be a non-negative number`);
      }
      for (const field of CONFIDENCE_FIELDS) {
        assert.ok(CONFIDENCE_VALUES.has(row[field]), `${label}: ${field} must be "verified" or "estimated", got ${JSON.stringify(row[field])}`);
      }

      assert.ok(row.durationYears >= 1 && row.durationYears <= 8, `${label}: durationYears (${row.durationYears}) is out of plausible range`);
      assert.ok(row.minGradePercent >= 0 && row.minGradePercent <= 100, `${label}: minGradePercent (${row.minGradePercent}) is out of range`);

      // Mirrors seed.js's UNIQUE(subject, countryCode) constraint — a
      // duplicate here would make one of the two rows unreachable (or
      // throw at seed time) rather than failing loudly right here.
      const key = `${row.subject}|${row.countryCode}`;
      assert.ok(!seenKeys.has(key), `${label}: duplicate subject+countryCode (${key}) within this file`);
      seenKeys.add(key);
    }
  });
}
