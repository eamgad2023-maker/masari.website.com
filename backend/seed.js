// Creates the universities table (if needed) and loads it with the
// curated data from data/seed-data.json. Exported as seedDatabase() so
// server.js can self-heal on boot (useful on hosts with an ephemeral
// filesystem, like a free-tier deploy, where studypath.db won't
// survive a restart) — and also runnable directly via `npm run seed`
// for local development.

const path = require('path');
const seedData = require('./data/seed-data.json');

function seedDatabase(db) {
  // Dropping and recreating (rather than just deleting rows) means this
  // also picks up any schema changes when re-run.
  db.exec('DROP TABLE IF EXISTS universities');

  // No UNIQUE(subject, countryCode) here (there used to be one) — the
  // live-research agent can now return up to 3 distinct real universities
  // for one not-in-database subject+country search, which means more than
  // one row can legitimately share a subject+countryCode pair. See
  // migrateUniversitiesUniqueConstraint() in server.js for the in-place
  // migration that drops this constraint on an existing database that
  // still has it.
  db.exec(`
    CREATE TABLE universities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,

      countryCode TEXT NOT NULL,
      countryName TEXT NOT NULL,
      countryAliases TEXT NOT NULL,

      universityName TEXT NOT NULL,
      city TEXT NOT NULL,

      subject TEXT NOT NULL,
      subjectLabel TEXT NOT NULL,
      subjectAliases TEXT NOT NULL,
      degreeLevel TEXT NOT NULL,
      durationYears INTEGER NOT NULL,

      tuitionAED INTEGER NOT NULL,
      tuitionLocal TEXT NOT NULL,
      tuitionLocalCurrency TEXT NOT NULL,
      tuitionNote TEXT NOT NULL,
      tuitionSource TEXT NOT NULL,
      tuitionUpdated TEXT NOT NULL,
      tuitionConfidence TEXT NOT NULL,

      livingAEDMonthly INTEGER NOT NULL,
      livingNote TEXT NOT NULL,
      livingSource TEXT NOT NULL,
      livingUpdated TEXT NOT NULL,
      livingConfidence TEXT NOT NULL,

      visaAED INTEGER NOT NULL,
      visaNote TEXT NOT NULL,
      visaSource TEXT NOT NULL,
      visaUpdated TEXT NOT NULL,
      visaConfidence TEXT NOT NULL,

      flightAED INTEGER NOT NULL,
      flightNote TEXT NOT NULL,
      flightSource TEXT NOT NULL,
      flightConfidence TEXT NOT NULL,

      workRightsValue TEXT NOT NULL,
      workRightsNote TEXT NOT NULL,
      workRightsSource TEXT NOT NULL,

      languageValue TEXT NOT NULL,
      languageNote TEXT NOT NULL,
      languageSource TEXT NOT NULL,

      scholarshipValue TEXT NOT NULL,
      scholarshipNote TEXT NOT NULL,
      scholarshipSource TEXT NOT NULL,

      admissionNote TEXT NOT NULL,
      admissionSource TEXT NOT NULL,
      deadlineText TEXT NOT NULL,
      deadlineSource TEXT NOT NULL,

      minGradePercent INTEGER NOT NULL,
      minGradeNote TEXT NOT NULL,

      -- 'curated' = hand-researched and reviewed by us (the original 70).
      -- 'ai-researched' = filled in live by the research agent (research.js)
      -- when a search didn't match anything curated. researchedAt is only
      -- set for the latter, so refresh.js knows what it's allowed to touch.
      dataOrigin TEXT NOT NULL DEFAULT 'curated',
      researchedAt TEXT
    )
  `);

  const insert = db.prepare(`
    INSERT INTO universities
      (countryCode, countryName, countryAliases, universityName, city,
       subject, subjectLabel, subjectAliases, degreeLevel, durationYears,
       tuitionAED, tuitionLocal, tuitionLocalCurrency, tuitionNote, tuitionSource, tuitionUpdated, tuitionConfidence,
       livingAEDMonthly, livingNote, livingSource, livingUpdated, livingConfidence,
       visaAED, visaNote, visaSource, visaUpdated, visaConfidence,
       flightAED, flightNote, flightSource, flightConfidence,
       workRightsValue, workRightsNote, workRightsSource,
       languageValue, languageNote, languageSource,
       scholarshipValue, scholarshipNote, scholarshipSource,
       admissionNote, admissionSource, deadlineText, deadlineSource,
       minGradePercent, minGradeNote)
    VALUES
      (@countryCode, @countryName, @countryAliases, @universityName, @city,
       @subject, @subjectLabel, @subjectAliases, @degreeLevel, @durationYears,
       @tuitionAED, @tuitionLocal, @tuitionLocalCurrency, @tuitionNote, @tuitionSource, @tuitionUpdated, @tuitionConfidence,
       @livingAEDMonthly, @livingNote, @livingSource, @livingUpdated, @livingConfidence,
       @visaAED, @visaNote, @visaSource, @visaUpdated, @visaConfidence,
       @flightAED, @flightNote, @flightSource, @flightConfidence,
       @workRightsValue, @workRightsNote, @workRightsSource,
       @languageValue, @languageNote, @languageSource,
       @scholarshipValue, @scholarshipNote, @scholarshipSource,
       @admissionNote, @admissionSource, @deadlineText, @deadlineSource,
       @minGradePercent, @minGradeNote)
  `);

  // Alias lists come in as JS arrays from the JSON file; SQLite TEXT
  // columns need plain strings, so store them JSON-encoded and decode
  // them again in server.js.
  for (const row of seedData) {
    insert.run({
      ...row,
      countryAliases: JSON.stringify(row.countryAliases),
      subjectAliases: JSON.stringify(row.subjectAliases)
    });
  }

  return seedData.length;
}

module.exports = { seedDatabase };

// Runnable directly: `npm run seed` (or `node seed.js`) for local dev.
if (require.main === module) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(__dirname, 'studypath.db'));
  const count = seedDatabase(db);
  console.log(`Seeded ${count} universities into studypath.db`);
  db.close();
}
