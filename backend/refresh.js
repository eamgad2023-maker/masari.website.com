// Re-runs the research agent for entries that were filled in live
// (dataOrigin = 'ai-researched') and are older than STALE_MONTHS, so
// the database can stay current without a person manually re-checking
// numbers. Curated rows (the original 70) are never touched by this
// script — they're only updated by hand, on purpose.
//
// Usage:
//   node refresh.js                          refresh everything stale
//   node refresh.js --subject law --country tr   refresh one specific row
//   node refresh.js --force                  ignore the staleness check

require('dotenv').config();
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { researchUniversity } = require('./research');

const STALE_MONTHS = 6;
const COUNTRY_NAMES = { eg: 'Egypt', uk: 'United Kingdom', us: 'United States', ca: 'Canada', au: 'Australia', my: 'Malaysia', tr: 'Turkey' };

function parseArgs(argv) {
  const args = { force: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--subject') args.subject = argv[++i];
    else if (argv[i] === '--country') args.country = argv[++i];
    else if (argv[i] === '--force') args.force = true;
  }
  return args;
}

function isStale(researchedAt) {
  if (!researchedAt) return true;
  const ageMs = Date.now() - new Date(researchedAt).getTime();
  return ageMs > STALE_MONTHS * 30 * 24 * 60 * 60 * 1000;
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set in backend/.env — nothing to do.');
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const db = new DatabaseSync(path.join(__dirname, 'studypath.db'));

  let rows = db.prepare("SELECT * FROM universities WHERE dataOrigin = 'ai-researched'").all();
  if (args.subject) rows = rows.filter((r) => r.subject === args.subject);
  if (args.country) rows = rows.filter((r) => r.countryCode === args.country);
  if (!args.force) rows = rows.filter((r) => isStale(r.researchedAt));

  if (!rows.length) {
    console.log('Nothing to refresh (no ai-researched rows matched the given filters/staleness window).');
    db.close();
    return;
  }

  const updateStmt = db.prepare(`
    UPDATE universities SET
      universityName=@universityName, city=@city, degreeLevel=@degreeLevel, durationYears=@durationYears,
      tuitionAED=@tuitionAED, tuitionLocal=@tuitionLocal, tuitionLocalCurrency=@tuitionLocalCurrency,
      tuitionNote=@tuitionNote, tuitionSource=@tuitionSource, tuitionUpdated=@tuitionUpdated, tuitionConfidence=@tuitionConfidence,
      livingAEDMonthly=@livingAEDMonthly, livingNote=@livingNote, livingSource=@livingSource, livingUpdated=@livingUpdated, livingConfidence=@livingConfidence,
      visaAED=@visaAED, visaNote=@visaNote, visaSource=@visaSource, visaUpdated=@visaUpdated, visaConfidence=@visaConfidence,
      flightAED=@flightAED, flightNote=@flightNote, flightSource=@flightSource, flightConfidence=@flightConfidence,
      workRightsValue=@workRightsValue, workRightsNote=@workRightsNote, workRightsSource=@workRightsSource,
      languageValue=@languageValue, languageNote=@languageNote, languageSource=@languageSource,
      scholarshipValue=@scholarshipValue, scholarshipNote=@scholarshipNote, scholarshipSource=@scholarshipSource,
      admissionNote=@admissionNote, admissionSource=@admissionSource, deadlineText=@deadlineText, deadlineSource=@deadlineSource,
      minGradePercent=@minGradePercent, minGradeNote=@minGradeNote, researchedAt=@researchedAt
    WHERE subject=@subject AND countryCode=@countryCode
  `);

  console.log(`Refreshing ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}...`);
  for (const row of rows) {
    const countryName = COUNTRY_NAMES[row.countryCode];
    const subjectLabel = row.subject.replace(/\b\w/g, (c) => c.toUpperCase());
    process.stdout.write(`  ${row.subjectLabel} in ${row.countryName}... `);
    const result = await researchUniversity(row.subject, subjectLabel, row.countryCode, countryName);
    if (result.ok) {
      updateStmt.run(result.row);
      console.log(`updated (${result.row.universityName})`);
    } else {
      console.log(`skipped — ${result.reason}`);
    }
  }

  db.close();
}

main();
