// StudyPath backend API.
// Serves the search + matching endpoints: a free-text query (subject,
// country/region, budget, grade, and a few preference words) resolves
// to either one best-fit university (/api/search) or a scored,
// sorted list across the whole dataset (/api/match) — the same
// scoring logic powers both, plus student profiles, shortlists, and
// the budget reverse-search on the frontend.

const path = require('path');
const fs = require('fs');
// Explicit path rather than the default cwd-relative lookup — this file
// can be launched with a working directory outside backend/ (e.g. `node
// backend/server.js` from the repo root), which would otherwise silently
// skip .env instead of loading it.
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const { DatabaseSync } = require('node:sqlite');
const { researchUniversity, researchUniversityOpenQuery } = require('./research');
const { getUniversityImage } = require('./images');
const { runAdvisorTurn } = require('./advisor');
const { seedDatabase } = require('./seed');
const { ensureUsersTable, signup, login, loginWithGoogle, requireAuth, issueToken, issuePendingToken, verifyPendingToken, toPublicUser, setPassword } = require('./auth');
const { ensureLoginCodesTable, createLoginCode, checkLoginCode } = require('./twofactor');
const { ensurePasswordResetTable, createPasswordResetToken, consumePasswordResetToken } = require('./passwordreset');
const { sendLoginCodeEmail, sendPasswordResetEmail } = require('./email');

// DB_PATH override lets tests point at an isolated, throwaway database
// instead of the real studypath.db — see test/api-smoke.test.js.
const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'studypath.db'));

// Existing databases (local dev, and the live Render deploy) were built
// before the live-research agent could return multiple universities for
// one subject+country search, back when UNIQUE(subject, countryCode) was
// a real constraint on this table (see seed.js). Inserting a 2nd or 3rd
// researched candidate for the same pair now fails that constraint
// outright — this rebuilds the table in place, preserving every existing
// row, the first time it finds the old constraint still there. A no-op
// on a database that was seeded fresh after the constraint was dropped.
function migrateUniversitiesUniqueConstraint() {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='universities'").get();
  if (!table || !/UNIQUE\s*\(\s*subject\s*,\s*countryCode\s*\)/i.test(table.sql)) return;
  console.log('Migrating universities table: dropping UNIQUE(subject, countryCode) so multiple real universities can share one subject+country.');
  const newTableSql = table.sql
    .replace(/,?\s*UNIQUE\s*\(\s*subject\s*,\s*countryCode\s*\)/i, '')
    .replace(/CREATE TABLE universities/i, 'CREATE TABLE universities_migrated');
  db.exec(newTableSql);
  db.exec('INSERT INTO universities_migrated SELECT * FROM universities');
  db.exec('DROP TABLE universities');
  db.exec('ALTER TABLE universities_migrated RENAME TO universities');
}
migrateUniversitiesUniqueConstraint();

// Self-heal on boot: hosted environments (e.g. a free-tier deploy) often
// have an ephemeral filesystem, so studypath.db may not survive a
// restart. Detect a missing/empty table and reseed automatically rather
// than crashing or serving nothing.
function ensureSeeded() {
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM universities').get();
    if (row.n > 0) return;
  } catch {
    // Table doesn't exist yet — fall through to seed it.
  }
  const count = seedDatabase(db);
  console.log(`Database was empty — auto-seeded ${count} universities.`);
}
ensureSeeded();
// users table lives alongside universities but is never touched by
// seedDatabase()'s drop-and-recreate, so accounts survive a reseed.
ensureUsersTable(db);
ensureLoginCodesTable(db);
ensurePasswordResetTable(db);

// One JSON blob per account: profile, shortlist, compare list, saved
// searches, currency preference, and planner checklist progress — the
// same bundle the frontend already keeps in a handful of localStorage
// keys (see SYNCED_KEYS in app.html). Stored opaquely rather than as
// separate columns/tables since the frontend is the only thing that
// interprets its shape; the backend just needs to keep it safe and
// hand it back.
db.exec(`
  CREATE TABLE IF NOT EXISTS user_data (
    userId INTEGER PRIMARY KEY REFERENCES users(id),
    data TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  )
`);

const PORT = process.env.PORT || 3000;
const FALLBACK_SUBJECT = 'medicine';
const FALLBACK_COUNTRY_CODE = 'eg';
const REPORTS_PATH = path.join(__dirname, 'data', 'reports.json');

// Rough estimate for books, insurance, and incidentals not itemized
// elsewhere. Not tied to a specific source — a flat rule-of-thumb.
const OTHER_COSTS_AED = 2500;

// The frontend origin used to build links that get emailed out (password
// reset). Defaults to the local dev server (see .claude/launch.json) so
// those links still work when testing locally without FRONTEND_URL set.
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5877';

const app = express();

// Render (and any other reverse-proxy host) terminates TLS in front of
// this process and forwards the real client IP via X-Forwarded-For —
// without trust proxy, req.ip would resolve to the proxy's own address
// for every request, making the rate limiter below share one bucket
// across all visitors instead of limiting per-visitor.
app.set('trust proxy', 1);

// Only the real deployed origins (plus local dev) may call this API from
// a browser. A wide-open cors() was fine while nothing was actually
// deployed, but with a real domain live there's no reason any other site
// should be able to make authenticated requests against it.
const ALLOWED_ORIGINS = new Set([
  'https://masari.website',
  'https://www.masari.website',
  'http://localhost:5877',
  'http://127.0.0.1:5877'
]);
app.use(cors({
  origin(origin, callback) {
    // No Origin header means a non-browser caller (curl, server-to-server,
    // same-origin) — not something CORS applies to anyway.
    if (!origin || ALLOWED_ORIGINS.has(origin)) return callback(null, true);
    callback(new Error('Not allowed by CORS'));
  }
}));
app.use(express.json());

// Minimal in-memory rate limiter for auth-sensitive routes, keyed by
// client IP over a fixed window. Deliberately not a distributed store —
// this runs as a single free-tier instance, and resetting on redeploy is
// an acceptable trade-off for what this is actually guarding against
// (credential stuffing and 2FA-code brute-forcing, not sophisticated
// distributed abuse).
const rateLimitBuckets = new Map();
function rateLimit({ windowMs, max }) {
  return (req, res, next) => {
    const key = req.ip;
    const now = Date.now();
    let bucket = rateLimitBuckets.get(key);
    if (!bucket || now - bucket.start > windowMs) {
      bucket = { start: now, count: 0 };
      rateLimitBuckets.set(key, bucket);
    }
    bucket.count++;
    if (bucket.count > max) {
      return res.status(429).json({ error: 'Too many attempts — please wait a bit and try again.' });
    }
    next();
  };
}
// Periodic sweep so the bucket map doesn't grow unbounded on a
// long-running process.
setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [key, bucket] of rateLimitBuckets) if (bucket.start < cutoff) rateLimitBuckets.delete(key);
}, 15 * 60 * 1000).unref();

const authRateLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20 }); // signup/login/google
const codeRateLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 10 }); // 2FA + password-reset requests
// /api/search can trigger a live, billed AI research call (Anthropic) for
// any subject+country combo not already cached, and /api/advisor calls a
// billed Gemini API on every turn — both are otherwise unauthenticated,
// so without a limit here a scripted burst of unique queries is a direct
// way to run up the API bill, not just a nuisance-level abuse vector.
const researchRateLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 30 });

// Every successful signup/login (any method) lands here instead of
// getting a real session directly — a 6-digit code is emailed to the
// account, and only /api/auth/verify-code ever issues the real token.
// The pending session is issued regardless of whether the email send
// itself succeeded: a transient provider outage (or RESEND_API_KEY not
// being configured yet, in local dev) shouldn't lock every account out
// entirely — it just means the code has to be found another way (the
// resend button, or the server console in dev). emailSent tells the
// client the truth about what actually happened rather than claiming
// an email went out when it didn't.
async function startTwoFactor(res, user) {
  const code = createLoginCode(db, user.id);
  const emailResult = await sendLoginCodeEmail(user.email, code);
  res.json({ pendingToken: issuePendingToken(user), email: user.email, emailSent: emailResult.ok });
}

app.post('/api/auth/signup', authRateLimit, async (req, res) => {
  const result = signup(db, req.body || {});
  if (!result.ok) return res.status(400).json({ error: result.error });
  await startTwoFactor(res, result.user);
});

app.post('/api/auth/login', authRateLimit, async (req, res) => {
  const result = login(db, req.body || {});
  if (!result.ok) return res.status(401).json({ error: result.error });
  await startTwoFactor(res, result.user);
});

app.post('/api/auth/google', authRateLimit, async (req, res) => {
  const result = await loginWithGoogle(db, (req.body || {}).accessToken);
  if (!result.ok) return res.status(401).json({ error: result.error });
  await startTwoFactor(res, result.user);
});

app.post('/api/auth/verify-code', codeRateLimit, (req, res) => {
  const { pendingToken, code } = req.body || {};
  const payload = verifyPendingToken(pendingToken);
  if (!payload) return res.status(401).json({ error: 'Verification session expired — start over.' });
  const check = checkLoginCode(db, payload.sub, code);
  if (!check.ok) return res.status(400).json({ error: check.error });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
  if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
  res.json({ user: toPublicUser(user), token: issueToken(user) });
});

app.post('/api/auth/resend-code', codeRateLimit, async (req, res) => {
  const { pendingToken } = req.body || {};
  const payload = verifyPendingToken(pendingToken);
  if (!payload) return res.status(401).json({ error: 'Verification session expired — start over.' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
  if (!user) return res.status(401).json({ error: 'Account no longer exists.' });
  const code = createLoginCode(db, user.id);
  const emailResult = await sendLoginCodeEmail(user.email, code);
  res.json({ ok: true, emailSent: emailResult.ok });
});

// Always responds the same way regardless of whether the email belongs
// to an account — otherwise this endpoint could be used to check which
// emails are registered. Google-only accounts (no passwordHash) don't
// get a reset link since there's no password to reset.
app.post('/api/auth/forgot-password', codeRateLimit, async (req, res) => {
  const email = ((req.body || {}).email || '').trim().toLowerCase();
  const user = email && db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (user && user.passwordHash) {
    const token = createPasswordResetToken(db, user.id);
    // A hash fragment, not a query string — some static hosts (including
    // the local dev server) redirect "reset-password.html" -> "reset-password"
    // for clean URLs, and that redirect can drop a query string. A hash is
    // never sent to the server, so it survives that redirect intact.
    const resetUrl = `${FRONTEND_URL}/reset-password.html#token=${token}`;
    await sendPasswordResetEmail(user.email, resetUrl);
  }
  res.json({ ok: true });
});

app.post('/api/auth/reset-password', codeRateLimit, (req, res) => {
  const { token, password } = req.body || {};
  if (!token) return res.status(400).json({ error: 'Missing reset token.' });
  const check = consumePasswordResetToken(db, token);
  if (!check.ok) return res.status(400).json({ error: check.error });
  const result = setPassword(db, check.userId, password);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth(db), (req, res) => {
  res.json({ user: req.user });
});

// Cross-device sync for profile/shortlist/compare/saved-searches/
// currency/planner-progress — see the user_data table comment above.
// Last-write-wins: the frontend debounces its own writes and re-pulls
// on every login, so this deliberately doesn't try to merge concurrent
// edits from two devices — simplest thing that actually satisfies "my
// saved stuff follows me across devices" for a single student.
app.get('/api/sync', requireAuth(db), (req, res) => {
  const row = db.prepare('SELECT data, updatedAt FROM user_data WHERE userId = ?').get(req.user.id);
  if (!row) return res.json({ data: null, updatedAt: null });
  res.json({ data: JSON.parse(row.data), updatedAt: row.updatedAt });
});

app.put('/api/sync', requireAuth(db), (req, res) => {
  const data = req.body && req.body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return res.status(400).json({ error: 'Request body must be { data: {...} }.' });
  }
  const updatedAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO user_data (userId, data, updatedAt) VALUES (?, ?, ?)
    ON CONFLICT(userId) DO UPDATE SET data = excluded.data, updatedAt = excluded.updatedAt
  `).run(req.user.id, JSON.stringify(data), updatedAt);
  res.json({ ok: true, updatedAt });
});

// Countries StudyPath recognizes by name even before any university row
// exists for them — unlike subjects (purely DB-derived, since new
// subjects aren't a planned axis of growth), country coverage is meant
// to grow, and a country needs to be *parseable* before the AI research
// agent can ever be asked to fill in its first row. This list is what
// makes "medicine in Germany" resolvable on day one, before a single
// German row has been seeded.
const KNOWN_COUNTRIES = [
  { code: 'eg', name: 'Egypt', aliases: ['egypt'] },
  { code: 'uk', name: 'United Kingdom', aliases: ['uk', 'united kingdom', 'britain', 'england'] },
  { code: 'us', name: 'United States', aliases: ['usa', 'united states', 'america'] },
  { code: 'ca', name: 'Canada', aliases: ['canada'] },
  { code: 'au', name: 'Australia', aliases: ['australia'] },
  { code: 'my', name: 'Malaysia', aliases: ['malaysia'] },
  { code: 'tr', name: 'Turkey', aliases: ['turkey', 'türkiye'] },
  { code: 'de', name: 'Germany', aliases: ['germany', 'deutschland'] },
  { code: 'fr', name: 'France', aliases: ['france'] },
  { code: 'jp', name: 'Japan', aliases: ['japan'] },
  { code: 'cn', name: 'China', aliases: ['china'] },
  { code: 'nl', name: 'Netherlands', aliases: ['netherlands', 'holland'] },
  { code: 'it', name: 'Italy', aliases: ['italy'] },
  { code: 'es', name: 'Spain', aliases: ['spain'] },
  { code: 'ie', name: 'Ireland', aliases: ['ireland'] },
  { code: 'nz', name: 'New Zealand', aliases: ['new zealand'] },
  { code: 'ae', name: 'United Arab Emirates', aliases: ['uae', 'united arab emirates', 'emirates'] },
  { code: 'sg', name: 'Singapore', aliases: ['singapore'] },
  { code: 'kr', name: 'South Korea', aliases: ['south korea', 'korea'] },
  { code: 'hu', name: 'Hungary', aliases: ['hungary'] },
  { code: 'in', name: 'India', aliases: ['india'] }
];
const COUNTRY_NAMES = Object.fromEntries(KNOWN_COUNTRIES.map((c) => [c.code, c.name]));

// Build alias -> canonical-value maps for parsing. Subjects are purely
// DB-derived (adding a new row with its own aliases automatically makes
// those phrasings recognizable). Countries seed from KNOWN_COUNTRIES
// first, then layer in whatever's actually in the DB (a country the AI
// research agent has since discovered live — see researchUniversityOpenQuery
// below — brings its own aliases the same way a curated row does).
function loadAliasMaps() {
  const rows = db.prepare('SELECT subject, countryCode, subjectAliases, countryAliases FROM universities').all();

  const subjectMap = new Map();
  const countryMap = new Map();
  for (const c of KNOWN_COUNTRIES) for (const alias of c.aliases) countryMap.set(alias, c.code);
  for (const row of rows) {
    for (const alias of JSON.parse(row.subjectAliases)) subjectMap.set(alias, row.subject);
    for (const alias of JSON.parse(row.countryAliases)) countryMap.set(alias, row.countryCode);
  }

  // Longest-alias-first so "computer science" matches before a shorter
  // overlapping alias would, and so "united kingdom" beats "uk".
  const subjectAliases = [...subjectMap.keys()].sort((a, b) => b.length - a.length);
  const countryAliases = [...countryMap.keys()].sort((a, b) => b.length - a.length);

  return { subjectMap, countryMap, subjectAliases, countryAliases };
}

// Region groupings — not a claim about geography beyond what's useful
// for a region-scoped search ("somewhere in Europe") to have real
// candidates to rank among.
const REGIONS = {
  europe: ['uk', 'tr', 'de', 'fr', 'nl', 'it', 'es', 'ie', 'hu'],
  'north america': ['us', 'ca'],
  asia: ['my', 'jp', 'cn', 'sg', 'kr', 'in'],
  oceania: ['au', 'nz'],
  'middle east': ['eg', 'ae']
};
const REGION_ALIASES = [
  { alias: 'middle east', region: 'middle east' },
  { alias: 'north america', region: 'north america' },
  { alias: 'southeast asia', region: 'asia' },
  { alias: 'europe', region: 'europe' },
  { alias: 'asia', region: 'asia' },
  { alias: 'oceania', region: 'oceania' }
].sort((a, b) => b.alias.length - a.alias.length);

// Alias values are plain country/subject names/phrases, but escaping
// keeps this safe if one ever contains a regex-special character.
function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Word-boundary match, not a bare substring check. Short curated
// aliases like "us" or "uk" (see seed-data.json's countryAliases) are
// real, deliberate shortcuts for "usa"/"united states" — but a plain
// .includes() also matches "us" inside "russia" and "uk" inside
// "ukraine", silently mis-parsing a search for one country as a
// completely different one. \b anchors the alias as a whole word (or
// whole phrase, for multi-word aliases like "united states"), so it
// only matches when the alias appears as itself, not as a fragment
// buried inside an unrelated word.
function matchesAlias(lower, alias) {
  return new RegExp('\\b' + escapeRegExp(alias) + '\\b', 'i').test(lower);
}

function parseRegion(text) {
  const lower = text.toLowerCase();
  const hit = REGION_ALIASES.find((r) => matchesAlias(lower, r.alias));
  return hit ? hit.region : null;
}

function parseQuery(text, keywords) {
  const lower = text.toLowerCase();
  const subjectAlias = keywords.subjectAliases.find((a) => matchesAlias(lower, a));
  const countryAlias = keywords.countryAliases.find((a) => matchesAlias(lower, a));
  const subject = subjectAlias ? keywords.subjectMap.get(subjectAlias) : null;
  const countryCode = countryAlias ? keywords.countryMap.get(countryAlias) : null;

  let region = null;
  let countryCodes = null;
  if (!countryCode) {
    region = parseRegion(text);
    if (region) countryCodes = REGIONS[region];
  }

  return { subject, countryCode, region, countryCodes };
}

// Free-text preference words that steer *which* candidate wins when
// there's more than one possible match (region search, or no country
// mentioned at all) — never invented data, just a way to rank/filter
// the real rows we already have.
function parsePreferences(text) {
  const lower = text.toLowerCase();
  let degreeLevel = null;
  if (/\b(master'?s?|postgrad(uate)?|msc|ma\b|md\b|graduate[- ]entry)\b/.test(lower)) degreeLevel = 'postgraduate';
  else if (/\b(bachelor'?s?|undergrad(uate)?|bsc|ba\b)\b/.test(lower)) degreeLevel = 'bachelor';

  return {
    cheap: /\b(cheap|affordable|budget[- ]friendly|low[- ]cost|inexpensive)\b/.test(lower),
    nearDubai: /\b(near dubai|close to dubai|short flight)\b/.test(lower),
    scholarshipWanted: /\bscholarship/.test(lower),
    noLanguageTest: /\b(no ielts|no toefl|no language test|without ielts|without toefl)\b/.test(lower),
    degreeLevel
  };
}

// Looks for a budget mentioned in AED, e.g. "under 60,000 AED",
// "budget is 60k aed", "60000 aed a year", "with a 90% average under
// 30,000 AED". Two passes, in priority order:
//   1. A number explicitly tagged with a currency unit (aed/dhs/dirhams)
//      — the strongest signal, wherever it appears in the sentence.
//   2. A number immediately following a budget signal word ("under",
//      "budget", etc.) — used when no currency unit is present.
// Passing over the whole string (rather than stopping at the first
// digit run) matters because a grade like "90% average" often appears
// earlier in the sentence than the actual budget figure.
function toAmount(numText, kSuffix) {
  let amount = parseFloat(numText.replace(/,/g, ''));
  if (kSuffix) amount *= 1000;
  return amount && amount >= 1000 ? Math.round(amount) : null;
}

function parseBudget(text) {
  const lower = text.toLowerCase();

  const withUnit = lower.match(/(\d{1,3}(?:,\d{3})+|\d+)\s*(k)?\s*(aed|dhs|dirhams)\b/);
  if (withUnit) {
    const amount = toAmount(withUnit[1], withUnit[2]);
    if (amount) return amount;
  }

  const afterSignal = lower.match(/(?:budget|under|less than|below|max|afford|no more than)[^\d%]{0,20}(\d{1,3}(?:,\d{3})+|\d+)\s*(k)?/);
  if (afterSignal) {
    const amount = toAmount(afterSignal[1], afterSignal[2]);
    if (amount) return amount;
  }

  return null;
}

// Looks for an academic grade/average mentioned as a percentage, e.g.
// "with a 90% average", "96 percent", "I scored 88%". Requires an
// explicit "%" or "percent" so it never collides with a budget figure.
function parseGrade(text) {
  const lower = text.toLowerCase();
  const match = lower.match(/(\d{1,3}(?:\.\d+)?)\s*(%|percent)/);
  if (!match) return null;
  const value = parseFloat(match[1]);
  if (!value || value <= 0 || value > 100) return null;
  return value;
}

// Extracts the soonest upcoming deadline date from free-text deadline
// notes, but only when an explicit day number + month name are both
// present — vague phrasing ("late January", "typically April-May")
// intentionally returns null rather than guessing a day, since a fake
// countdown would be worse than no countdown.
const MONTHS = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11
};
const MONTH_PATTERN = Object.keys(MONTHS).join('|');
const DAY_THEN_MONTH = new RegExp('(\\d{1,2})\\s*(?:st|nd|rd|th)?\\s+(' + MONTH_PATTERN + ')', 'gi');
const MONTH_THEN_DAY = new RegExp('(' + MONTH_PATTERN + ')\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b', 'gi');

function parseNextDeadline(text, now) {
  if (!text) return null;
  const lower = text.toLowerCase();
  const candidates = [];
  let m;
  DAY_THEN_MONTH.lastIndex = 0;
  while ((m = DAY_THEN_MONTH.exec(lower))) candidates.push({ day: parseInt(m[1], 10), month: MONTHS[m[2]] });
  MONTH_THEN_DAY.lastIndex = 0;
  while ((m = MONTH_THEN_DAY.exec(lower))) candidates.push({ day: parseInt(m[2], 10), month: MONTHS[m[1]] });
  if (!candidates.length) return null;

  const dates = candidates
    .filter((c) => c.day >= 1 && c.day <= 31)
    .map((c) => {
      let d = new Date(now.getFullYear(), c.month, c.day);
      if (d < now) d = new Date(now.getFullYear() + 1, c.month, c.day);
      return d;
    });
  if (!dates.length) return null;
  dates.sort((a, b) => a - b);
  const next = dates[0];
  // Build the ISO date from local Y/M/D rather than toISOString(), which
  // converts to UTC first and can shift the date by a day in timezones
  // ahead of UTC (dates here are already local calendar dates, not instants).
  const nextDateISO = next.getFullYear() + '-' + String(next.getMonth() + 1).padStart(2, '0') + '-' + String(next.getDate()).padStart(2, '0');
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysRemaining = Math.round((next - startOfToday) / 86400000);
  return { nextDateISO, daysRemaining };
}

// A transparent, explainable match score: each factor gets its own
// percentage, and only counts toward the overall score when we
// actually have the information to judge it — so an incomplete query
// never gets padded up to a fake-looking 100%, and a factor with no
// signal (e.g. no grade given) is honestly marked "unknown" rather
// than silently scored as perfect or zero.
function statusFromPercent(percent) {
  if (percent == null) return 'unknown';
  if (percent >= 85) return 'met';
  if (percent >= 50) return 'partial';
  return 'unmet';
}

function computeMatchScore(row, usedFallback, budgetAED, firstYearAED, gradePercent) {
  const factors = [];

  // Program & destination match — did we find what was actually asked for?
  const programPercent = usedFallback ? 0 : 100;
  factors.push({
    label: 'Program & destination', weight: 40, percent: programPercent, status: statusFromPercent(programPercent),
    detail: usedFallback ? "This wasn't an exact match for your search — showing a sample instead." : 'Matches your search exactly.'
  });

  // Budget fit — continuous: how much headroom (or overrun) vs. the stated budget.
  if (budgetAED) {
    const budgetPercent = Math.max(0, Math.min(100, Math.round((budgetAED / firstYearAED) * 100)));
    factors.push({
      label: 'Budget', weight: 30, percent: budgetPercent, status: statusFromPercent(budgetPercent),
      detail: budgetPercent >= 100
        ? 'Estimated first-year cost fits comfortably within your stated budget.'
        : budgetPercent >= 85
          ? 'Estimated first-year cost is slightly above your stated budget.'
          : 'Estimated first-year cost is well above your stated budget.'
    });
  } else {
    factors.push({ label: 'Budget', weight: 30, percent: null, status: 'unknown', detail: 'No budget was mentioned in your search.' });
  }

  // Academic fit — continuous: how far above/below the approximate admission bar.
  if (gradePercent != null) {
    const gap = row.minGradePercent - gradePercent; // positive = below the bar
    const academicPercent = Math.max(0, Math.min(100, Math.round(100 - gap * 4)));
    factors.push({
      label: 'Academic requirements', weight: 30, percent: academicPercent, status: statusFromPercent(academicPercent),
      detail: gap <= 0
        ? 'Your stated average meets the approximate admission bar for this program.'
        : gap <= 8
          ? 'Your stated average is close to, but below, the approximate admission bar.'
          : 'Your stated average is notably below the approximate admission bar.'
    });
  } else {
    factors.push({ label: 'Academic requirements', weight: 30, percent: null, status: 'unknown', detail: 'No academic average was mentioned in your search.' });
  }

  const applicable = factors.filter((f) => f.percent != null);
  const totalWeight = applicable.reduce((sum, f) => sum + f.weight, 0);
  // Only show a percentage once we know something beyond "did the
  // search match" — otherwise a clean-looking 100% would overstate
  // confidence we don't actually have. totalWeight === 40 means only
  // the program/destination factor was evaluated.
  const knowsSomethingPersonal = totalWeight > 40;
  const percent = knowsSomethingPersonal
    ? Math.round(applicable.reduce((sum, f) => sum + f.percent * f.weight, 0) / totalWeight)
    : null;

  const strongCount = factors.filter((f) => f.status === 'met').length;
  const summary = !knowsSomethingPersonal
    ? 'Add a budget and your academic average to your search for a personalized match score.'
    : strongCount >= 3
      ? 'Strong match — everything we know about your situation lines up with this program.'
      : strongCount === 2
        ? 'Good match — most factors line up with this program.'
        : strongCount === 1
          ? 'Partial match — some factors line up, but check the ones below before committing.'
          : "Weak match based on what we know — you may want to explore other options.";

  return { percent, factors, summary };
}

// Positive reasons pulled straight from the factors that actually
// scored well — every claim traces back to a real number already
// shown elsewhere on the page, nothing invented for this list.
function buildWhyMatched(matchScore, result) {
  const reasons = [];
  for (const f of matchScore.factors) {
    if (f.status !== 'met') continue;
    if (f.label === 'Program & destination') {
      reasons.push({ title: 'Exact match', detail: 'This is exactly the program and destination you searched for.' });
    } else if (f.label === 'Budget') {
      reasons.push({ title: 'Within budget', detail: 'Estimated first-year cost is ~' + Math.round(result.cost.firstYearAED).toLocaleString() + ' AED.' });
    } else if (f.label === 'Academic requirements') {
      reasons.push({ title: 'Strong academic fit', detail: 'Your stated average is at or above the approximate entry threshold (~' + result.minGradePercent + '%).' });
    }
  }
  if (reasons.length === 0) {
    reasons.push({ title: 'Limited info so far', detail: 'Add your budget and academic average to your search to see personalized reasons here.' });
  }
  return reasons;
}

// Honest caveats — always show the general ones so estimates are never
// mistaken for guarantees; add a specific flag only when the data
// itself points to something the student should double check.
function buildConsiderations(row, result, matchScore, usedFallback) {
  const general = [
    'Tuition, living, visa, and flight figures are estimates for planning — always confirm the exact amount with the university or embassy before paying anything.',
    'Admission requirements depend on your specific qualification and grading system, which may not convert directly to the approximate threshold shown here.',
    'Application deadlines shift year to year — confirm the current date directly with the university before relying on it.'
  ];

  const flags = [];
  if (usedFallback) {
    flags.push("This result isn't an exact match for your search — treat it as a sample, not a recommendation.");
  }
  const academicFactor = matchScore.factors.find((f) => f.label === 'Academic requirements');
  if (academicFactor && academicFactor.status !== 'unknown' && academicFactor.status !== 'met') {
    flags.push('Your stated average may not directly translate to this university\'s official grading scale — the threshold shown is an approximate equivalent, not the real cutoff. Check the official requirement before ruling this out.');
  }
  if (result.budgetStatus === 'over') {
    flags.push('Estimated first-year cost is significantly above your stated budget. Consider scholarships, a lower-cost destination, or increasing your budget.');
  }

  return { general, flags };
}

// A generic, degree-aware application checklist. Informational only —
// we don't track which documents a student personally already has,
// since there's no profile/account system yet.
function buildChecklist(row) {
  const isGraduate = row.degreeLevel.toLowerCase().includes('master') || row.degreeLevel.toLowerCase().includes('jd');
  const items = [
    'Valid passport',
    isGraduate ? "Bachelor's degree transcript" : 'High-school transcript',
    isGraduate ? "Bachelor's degree certificate" : 'Graduation certificate',
    'Personal statement / statement of purpose',
    '2 academic or professional letters of recommendation',
    'Passport-style photo'
  ];
  if (/ielts|toefl/i.test(row.languageValue)) items.push('English proficiency certificate (IELTS/TOEFL)');
  if (row.subject === 'law') items.push('LSAT score');
  return items;
}

// A 5-step roadmap. Only step 1 reflects real evaluated data (from the
// match score); steps 2–5 are the same for every student since there's
// no application-tracking/account system yet — they're informational
// next steps, not a claim that StudyPath is tracking your progress.
function buildPlan(row, matchScore) {
  const academicFactor = matchScore.factors.find((f) => f.label === 'Academic requirements');
  let eligibilityStatus = 'pending';
  let eligibilityDetail = 'Add your academic average to your search to check this automatically.';
  if (academicFactor && academicFactor.status !== 'unknown') {
    eligibilityStatus = academicFactor.status === 'met' ? 'done' : 'attention';
    eligibilityDetail = academicFactor.detail;
  }

  return [
    { step: 'Check eligibility', status: eligibilityStatus, detail: eligibilityDetail },
    { step: 'Prepare documents', status: 'todo', detail: 'See the Application Checklist for what you\'ll need.' },
    { step: 'Apply', status: 'todo', detail: row.deadlineText },
    { step: 'Visa', status: 'todo', detail: row.visaNote },
    { step: 'Travel', status: 'todo', detail: 'Book your flight once your visa is approved.' }
  ];
}

// A light, honest eligibility note for the existing scholarship card —
// not a fabricated award percentage, just a read on whether the
// student's stated average is competitive relative to this program's
// own admission bar.
function scholarshipEligibilityNote(row, gradePercent) {
  if (gradePercent == null) return null;
  if (gradePercent >= row.minGradePercent + 5) {
    return 'Your stated average is comfortably above this program\'s approximate admission bar, which is a good sign for merit-based scholarship eligibility — though the scholarship\'s own cutoff may be higher and should be confirmed directly.';
  }
  if (gradePercent >= row.minGradePercent) {
    return 'Your stated average meets the general admission bar. Merit scholarships usually require a higher bar than admission itself — check the scholarship\'s specific criteria.';
  }
  return null;
}

function costBreakdown(row) {
  const livingAnnual = row.livingAEDMonthly * 12;
  const firstYear = row.tuitionAED + livingAnnual + row.visaAED + row.flightAED + OTHER_COSTS_AED;
  const followingYear = row.tuitionAED + livingAnnual;
  const years = [];
  for (let y = 1; y <= row.durationYears; y++) years.push(y === 1 ? firstYear : followingYear);
  return {
    tuitionAED: row.tuitionAED,
    livingAEDMonthly: row.livingAEDMonthly,
    livingAEDAnnual: livingAnnual,
    visaAED: row.visaAED,
    flightAED: row.flightAED,
    otherAED: OTHER_COSTS_AED,
    firstYearAED: firstYear,
    followingYearAED: followingYear,
    totalDegreeAED: firstYear + followingYear * Math.max(row.durationYears - 1, 0),
    yearByYearAED: years
  };
}

function budgetStatus(firstYearAED, budgetAED) {
  if (!budgetAED) return null;
  if (firstYearAED <= budgetAED) return 'fits';
  if (firstYearAED <= budgetAED * 1.15) return 'slightly-over';
  return 'over';
}

function rowToResult(row, budgetAED, gradePercent, usedFallback) {
  const cost = costBreakdown(row);
  const status = budgetStatus(cost.firstYearAED, budgetAED);
  const matchScore = computeMatchScore(row, usedFallback, budgetAED, cost.firstYearAED, gradePercent);
  const deadlineInfo = parseNextDeadline(row.deadlineText, new Date());

  const result = {
    id: row.id,
    university: row.universityName,
    city: row.city,
    country: row.countryName,
    countryCode: row.countryCode,
    subject: row.subjectLabel,
    degreeLevel: row.degreeLevel,
    durationYears: row.durationYears,
    cost,
    budgetStatus: status,
    matchScore,
    minGradePercent: row.minGradePercent,
    minGradeNote: row.minGradeNote,
    dataOrigin: row.dataOrigin || 'curated',
    researchedAt: row.researchedAt || null,
    tuition: { valueAED: row.tuitionAED, local: row.tuitionLocal, localCurrency: row.tuitionLocalCurrency, note: row.tuitionNote, source: row.tuitionSource, updated: row.tuitionUpdated, confidence: row.tuitionConfidence },
    living: { valueAEDMonthly: row.livingAEDMonthly, note: row.livingNote, source: row.livingSource, updated: row.livingUpdated, confidence: row.livingConfidence },
    visa: { valueAED: row.visaAED, note: row.visaNote, source: row.visaSource, updated: row.visaUpdated, confidence: row.visaConfidence },
    flight: { valueAED: row.flightAED, note: row.flightNote, source: row.flightSource, confidence: row.flightConfidence },
    workRights: { value: row.workRightsValue, note: row.workRightsNote, source: row.workRightsSource },
    language: { value: row.languageValue, note: row.languageNote, source: row.languageSource },
    scholarship: { value: row.scholarshipValue, note: row.scholarshipNote, source: row.scholarshipSource, eligibilityNote: scholarshipEligibilityNote(row, gradePercent) },
    admission: { note: row.admissionNote, source: row.admissionSource },
    deadline: {
      note: row.deadlineText,
      source: row.deadlineSource,
      nextDateISO: deadlineInfo ? deadlineInfo.nextDateISO : null,
      daysRemaining: deadlineInfo ? deadlineInfo.daysRemaining : null
    }
  };

  result.whyMatched = buildWhyMatched(matchScore, result);
  result.considerations = buildConsiderations(row, result, matchScore, usedFallback);
  result.checklist = buildChecklist(row);
  result.plan = buildPlan(row, matchScore);

  return result;
}

const findRowStmt = db.prepare('SELECT * FROM universities WHERE subject = ? AND countryCode = ?');
const countryCodeExistsStmt = db.prepare('SELECT 1 FROM universities WHERE countryCode = ? LIMIT 1');
const knownCodes = new Set(KNOWN_COUNTRIES.map((c) => c.code));

// Deterministic, collision-safe country code for a country the AI
// research agent identified on its own (researchUniversityOpenQuery) —
// derived from the name itself rather than trusted from the model, so
// two different countries can never silently collide onto one code.
function slugifyCountryCode(countryName) {
  const base = countryName.toLowerCase().replace(/[^a-z]/g, '').slice(0, 2) || 'xx';
  const taken = (code) => knownCodes.has(code) || countryCodeExistsStmt.get(code);
  if (!taken(base)) return base;
  const longer = countryName.toLowerCase().replace(/[^a-z]/g, '').slice(0, 3);
  if (longer.length === 3 && !taken(longer)) return longer;
  for (let i = 2; i < 100; i++) {
    const candidate = base + i;
    if (!taken(candidate)) return candidate;
  }
  return base + Date.now().toString(36).slice(-3);
}

const insertResearchedStmt = db.prepare(`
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
     minGradePercent, minGradeNote, dataOrigin, researchedAt)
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
     @minGradePercent, @minGradeNote, @dataOrigin, @researchedAt)
`);

// Resolves a query to the single best-fit row. Tries an exact
// subject+country match first; if the query instead named a region
// ("somewhere in Europe") or no country at all, it searches the
// candidates that do exist and ranks them by the stated preferences
// (cheap, budget fit, degree level, no-language-test) rather than
// picking arbitrarily. Only falls back to the sample university if
// nothing at all matched the subject.
function findBestRow(subject, countryCode, countryCodes, budgetAED, preferences) {
  if (subject && countryCode) {
    const exact = findRowStmt.get(subject, countryCode);
    if (exact) return { row: exact, usedFallback: false };
  }

  let rows = subject
    ? db.prepare('SELECT * FROM universities WHERE subject = ?').all(subject)
    : db.prepare('SELECT * FROM universities').all();

  if (countryCode) rows = rows.filter((r) => r.countryCode === countryCode);
  else if (countryCodes && countryCodes.length) rows = rows.filter((r) => countryCodes.includes(r.countryCode));

  if (preferences.degreeLevel) {
    const wantsGrad = preferences.degreeLevel === 'postgraduate';
    const filtered = rows.filter((r) => {
      const lower = r.degreeLevel.toLowerCase();
      const isGrad = /master|postgraduate|md\b|jd\b/.test(lower);
      return wantsGrad ? isGrad : !isGrad;
    });
    if (filtered.length) rows = filtered;
  }

  if (preferences.noLanguageTest) {
    const filtered = rows.filter((r) => !/ielts|toefl/i.test(r.languageValue));
    if (filtered.length) rows = filtered;
  }

  if (rows.length) {
    rows.sort((a, b) => {
      if (preferences.cheap) return a.tuitionAED - b.tuitionAED;
      if (budgetAED) {
        const costA = costBreakdown(a).firstYearAED;
        const costB = costBreakdown(b).firstYearAED;
        const fitA = costA <= budgetAED ? 0 : 1;
        const fitB = costB <= budgetAED ? 0 : 1;
        if (fitA !== fitB) return fitA - fitB;
        return costA - costB;
      }
      if (preferences.scholarshipWanted) {
        const scholA = /no dedicated|limited/i.test(a.scholarshipNote) ? 1 : 0;
        const scholB = /no dedicated|limited/i.test(b.scholarshipNote) ? 1 : 0;
        if (scholA !== scholB) return scholA - scholB;
      }
      return 0;
    });
    return { row: rows[0], usedFallback: false };
  }

  return { row: findRowStmt.get(FALLBACK_SUBJECT, FALLBACK_COUNTRY_CODE), usedFallback: true };
}

app.get('/api/search', researchRateLimit, async (req, res) => {
  const q = (req.query.q || '').toString();
  const keywords = loadAliasMaps();
  const parsedQuery = parseQuery(q, keywords);
  const preferences = parsePreferences(q);
  const budgetAED = parseBudget(q);
  const gradePercent = parseGrade(q);

  let { row, usedFallback } = findBestRow(parsedQuery.subject, parsedQuery.countryCode, parsedQuery.countryCodes, budgetAED, preferences);
  let researchNote = null;

  // Only worth researching live when we know exactly what was asked for
  // (a specific subject AND a specific named country — not an ambiguous
  // region) and nothing curated already answers it. A region search
  // ("somewhere in Europe") already has real candidates to rank via
  // findBestRow, so it never reaches here with usedFallback still true
  // unless truly nothing in that region offers the subject.
  if (usedFallback && parsedQuery.subject && parsedQuery.countryCode) {
    const countryName = COUNTRY_NAMES[parsedQuery.countryCode];
    const subjectLabel = parsedQuery.subject.replace(/\b\w/g, (c) => c.toUpperCase());
    const result = await researchUniversity(parsedQuery.subject, subjectLabel, parsedQuery.countryCode, countryName);
    if (result.ok) {
      try {
        // Insert every validated candidate (1-4) — they all share this
        // subject+countryCode, so the Results grid picks up all of them
        // automatically via /api/match. `result` below stays a single
        // "primary" row for this endpoint's existing single-result shape.
        for (const candidateRow of result.rows) insertResearchedStmt.run(candidateRow);
        const freshRow = findRowStmt.get(parsedQuery.subject, parsedQuery.countryCode);
        if (freshRow) {
          row = freshRow;
          usedFallback = false;
        }
      } catch (err) {
        researchNote = `Research succeeded but saving it failed: ${err.message}`;
      }
    } else {
      researchNote = result.reason;
    }
  } else if (parsedQuery.subject && !parsedQuery.countryCode && !parsedQuery.countryCodes && /\bin\s+[a-z]/i.test(q)) {
    // Subject is known, no country/region matched, but the query still
    // reads like it named one ("... in <somewhere>") — findBestRow will
    // have already quietly picked its overall-best guess across every
    // country (usedFallback stays false there; that flag only means
    // "the subject itself matched nothing"), which would silently show
    // an unrelated country instead of honoring what was actually typed.
    // Hand the raw text to the AI research agent and let it identify
    // the country itself (e.g. Brazil, not one of StudyPath's known
    // countries yet). On success this becomes a brand-new, permanently
    // cached country, same as any other AI-researched row.
    const subjectLabel = parsedQuery.subject.replace(/\b\w/g, (c) => c.toUpperCase());
    const result = await researchUniversityOpenQuery(parsedQuery.subject, subjectLabel, q);
    if (result.ok) {
      // One countryCode for the whole batch — every candidate came back
      // in the same discovered country, so they share it (and its
      // collision-avoided slug) rather than each rolling their own.
      const countryCode = slugifyCountryCode(result.countryName);
      const countryAliases = JSON.stringify([result.countryName.toLowerCase()]);
      try {
        for (const candidateRow of result.rows) {
          insertResearchedStmt.run({ ...candidateRow, countryCode, countryAliases });
        }
        const freshRow = findRowStmt.get(parsedQuery.subject, countryCode);
        if (freshRow) {
          row = freshRow;
          usedFallback = false;
        }
      } catch (err) {
        researchNote = `Research succeeded but saving it failed: ${err.message}`;
      }
    } else {
      researchNote = result.reason;
    }
  }

  res.json({
    query: q,
    parsed: {
      subject: parsedQuery.subject,
      countryCode: row.countryCode,
      region: parsedQuery.region,
      budgetAED,
      gradePercent,
      preferences
    },
    usedFallback,
    researchNote,
    result: rowToResult(row, budgetAED, gradePercent, usedFallback)
  });
});

// Returns every university (optionally filtered by subject/country),
// each scored with the same transparent match-score logic as
// /api/search, sorted best-first. This is the shared engine behind
// the student profile ("N matches"), the shortlist/scorecard, the
// Dream/Realistic/Safe grouping, "best for X" superlatives, the
// budget reverse-search ("what can my budget get me"), the
// Scholarship Finder filter, and the AI Advisor's search_universities
// tool — all of those are really just different ways of slicing this
// one ranked list, so there's a single place doing the actual scoring.
// A completed subject+country search showing only 1-3 real universities
// reads as broken, not honest — so once every other filter has been
// applied, if the exact country still has fewer than MIN_SEARCH_RESULTS
// real rows, this backfills with the same subject's real universities
// from other countries (never invented ones) to round the grid out to 4.
// Each backfilled row is marked outsideSearchedCountry: true so the
// frontend can label it rather than silently blending it in — the
// honesty is in the label, not in refusing to show real alternatives.
const MIN_SEARCH_RESULTS = 4;

function queryUniversities({ subject, countryCode, degreeLevel, budgetAED, gradePercent, limit, scholarshipsOnly } = {}) {
  let rows = db.prepare('SELECT * FROM universities').all();
  if (subject) rows = rows.filter((r) => r.subject === subject);
  if (degreeLevel) {
    const wantsGrad = degreeLevel === 'postgraduate';
    rows = rows.filter((r) => {
      const isGrad = /master|postgraduate|md\b|jd\b/i.test(r.degreeLevel);
      return wantsGrad ? isGrad : !isGrad;
    });
  }
  // Same "does this program actually have a real, dedicated scholarship"
  // signal already used to rank scholarship-preference searches in
  // findBestRow — reused here rather than inventing a second heuristic.
  if (scholarshipsOnly) rows = rows.filter((r) => !/no dedicated|limited/i.test(r.scholarshipNote));

  const scoreRow = (row, outsideSearchedCountry) => {
    const cost = costBreakdown(row);
    const matchScore = computeMatchScore(row, false, budgetAED, cost.firstYearAED, gradePercent);
    const deadlineInfo = parseNextDeadline(row.deadlineText, new Date());
    return {
      id: row.id,
      university: row.universityName,
      city: row.city,
      country: row.countryName,
      countryCode: row.countryCode,
      subject: row.subjectLabel,
      subjectKey: row.subject,
      degreeLevel: row.degreeLevel,
      durationYears: row.durationYears,
      cost,
      budgetStatus: budgetStatus(cost.firstYearAED, budgetAED),
      matchScore,
      workRights: { value: row.workRightsValue },
      scholarship: { value: row.scholarshipValue, note: row.scholarshipNote, eligibilityNote: scholarshipEligibilityNote(row, gradePercent) },
      deadline: { note: row.deadlineText, daysRemaining: deadlineInfo ? deadlineInfo.daysRemaining : null },
      minGradePercent: row.minGradePercent,
      dataOrigin: row.dataOrigin || 'curated',
      outsideSearchedCountry,
      // Same trust metadata rowToResult() gives the Details screen, kept
      // lightweight (no notes/local-currency) since Results/Compare/Saved
      // cards only need to render a confidence badge, not the full cost card.
      tuition: { source: row.tuitionSource, updated: row.tuitionUpdated, confidence: row.tuitionConfidence },
      living: { source: row.livingSource, updated: row.livingUpdated, confidence: row.livingConfidence },
      visa: { source: row.visaSource, updated: row.visaUpdated, confidence: row.visaConfidence },
      flight: { source: row.flightSource, confidence: row.flightConfidence }
    };
  };
  const byScoreDesc = (a, b) => {
    const pa = a.matchScore.percent;
    const pb = b.matchScore.percent;
    if (pa == null && pb == null) return a.cost.firstYearAED - b.cost.firstYearAED;
    if (pa == null) return 1;
    if (pb == null) return -1;
    if (pb !== pa) return pb - pa;
    return a.cost.firstYearAED - b.cost.firstYearAED;
  };

  let scored;
  if (countryCode) {
    // Real matches in the searched country always lead, ranked by score
    // among themselves; backfilled out-of-country ones (also score-sorted)
    // only fill out the remainder — a lower-scoring in-country match never
    // gets bumped below a higher-scoring one from an unrequested country.
    const inCountry = rows.filter((r) => r.countryCode === countryCode).map((r) => scoreRow(r, false)).sort(byScoreDesc);
    let backfill = [];
    if (subject && inCountry.length < MIN_SEARCH_RESULTS) {
      backfill = rows
        .filter((r) => r.countryCode !== countryCode)
        .map((r) => scoreRow(r, true))
        .sort(byScoreDesc)
        .slice(0, MIN_SEARCH_RESULTS - inCountry.length);
    }
    scored = [...inCountry, ...backfill];
  } else {
    scored = rows.map((r) => scoreRow(r, false)).sort(byScoreDesc);
  }

  const lim = limit ? Math.max(1, Math.min(50, limit)) : 12;
  return { count: scored.length, results: scored.slice(0, lim) };
}

// Full detail for one specific subject+countryCode combo — the same
// shape /api/search returns, reused by the AI Advisor's
// get_university_detail tool so it can dig into one result without a
// second implementation of the lookup.
function getUniversityDetail(subject, countryCode, gradePercent, budgetAED) {
  const row = findRowStmt.get(subject, countryCode);
  if (!row) return null;
  return rowToResult(row, budgetAED || null, gradePercent != null ? gradePercent : null, false);
}

app.get('/api/match', (req, res) => {
  res.json(queryUniversities({
    subject: req.query.subject ? String(req.query.subject) : null,
    countryCode: req.query.countryCode ? String(req.query.countryCode) : null,
    degreeLevel: req.query.degreeLevel ? String(req.query.degreeLevel) : null,
    budgetAED: req.query.budgetAED ? parseInt(req.query.budgetAED, 10) : null,
    gradePercent: req.query.gradePercent ? parseFloat(req.query.gradePercent) : null,
    limit: req.query.limit ? parseInt(req.query.limit, 10) : null,
    scholarshipsOnly: req.query.scholarshipsOnly === 'true' || req.query.scholarshipsOnly === '1'
  }));
});

// Fetches one exact university by its real row id — what the frontend
// uses to open Details/Compare for a specific card, rather than
// re-deriving "which university" by re-running a free-text search
// (fragile once a subject+country pair can have more than one real
// university, e.g. from a live-research call that returned 3 options).
const findRowByIdStmt = db.prepare('SELECT * FROM universities WHERE id = ?');
app.get('/api/university/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id.' });
  const row = findRowByIdStmt.get(id);
  if (!row) return res.status(404).json({ error: 'No university with that id.' });
  res.json({
    result: rowToResult(
      row,
      req.query.budgetAED ? parseInt(req.query.budgetAED, 10) : null,
      req.query.gradePercent ? parseFloat(req.query.gradePercent) : null,
      false
    )
  });
});

// A simple, honest "report outdated information" loop: no accounts or
// moderation queue, just an append-only local log a maintainer can
// read later. This is deliberately lightweight — it demonstrates the
// feedback mechanism without pretending there's a review pipeline
// behind it.
function loadReports() {
  try { return JSON.parse(fs.readFileSync(REPORTS_PATH, 'utf8')); }
  catch { return []; }
}
function saveReports(list) {
  fs.writeFileSync(REPORTS_PATH, JSON.stringify(list, null, 2));
}

// Looked up on-demand (not baked into rowToResult) since it's a network
// call to Wikipedia — the frontend requests it after the rest of a
// university's real data has already rendered, and shows nothing rather
// than blocking on it.
app.get('/api/university-image', researchRateLimit, async (req, res) => {
  const name = (req.query.name || '').toString().slice(0, 200);
  if (!name) return res.status(400).json({ error: 'name is required' });
  const image = await getUniversityImage(name);
  res.json({ image });
});

// Unauthenticated by design (see comment above loadReports), but still
// rate-limited and length-capped — otherwise it's an open, unbounded
// disk-fill vector (reports.json only ever grows, never gets pruned).
app.post('/api/report', codeRateLimit, (req, res) => {
  const { university, field, comment } = req.body || {};
  if (!university || !comment) {
    return res.status(400).json({ error: 'university and comment are required' });
  }
  const reports = loadReports();
  reports.push({
    university: String(university).slice(0, 200),
    field: field ? String(field).slice(0, 200) : null,
    comment: String(comment).slice(0, 2000),
    at: new Date().toISOString()
  });
  saveReports(reports);
  res.json({ ok: true, totalReports: reports.length });
});

// Conversation history is kept client-side and re-sent each turn (no
// accounts, no server-side session storage — consistent with the rest
// of the app). The route is a thin wrapper: all the tool-use logic
// lives in advisor.js, which is handed the same queryUniversities/
// getUniversityDetail functions the HTTP routes above use, so there's
// exactly one implementation of "look up real university data."
// Real-time dataset size/coverage, computed from the DB rather than
// hardcoded — feeds the Advisor's system prompt and tool descriptions
// so they can never quietly go stale as the dataset grows (see advisor.js).
function getDatasetStats() {
  const row = db.prepare('SELECT COUNT(*) AS total FROM universities').get();
  const subjectRows = db.prepare('SELECT DISTINCT subject FROM universities ORDER BY subject').all();
  const countryRows = db.prepare('SELECT DISTINCT countryCode FROM universities ORDER BY countryCode').all();
  return {
    total: row.total,
    subjects: subjectRows.map((r) => r.subject),
    countryCodes: countryRows.map((r) => r.countryCode)
  };
}

app.post('/api/advisor', researchRateLimit, async (req, res) => {
  const { messages, profile, shortlist } = req.body || {};
  const result = await runAdvisorTurn(messages, profile, shortlist, { queryUniversities, getUniversityDetail, getDatasetStats });
  res.json(result);
});

// Without this, a blocked CORS request falls through to Express's
// default error handler, which dumps a full stack trace (including local
// file paths) as the response body — harmless in dev, but worth not
// exposing to whatever blocked origin triggered it.
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }
  next(err);
});

// Exposed so tests can close the underlying SQLite handle before
// deleting their throwaway DB_PATH file (Windows won't let you delete
// a file with an open handle).
app.locals.db = db;

// Only auto-listen when run directly (`node server.js` / `npm start`) —
// tests instead `require('./server')` for the bare app and listen on an
// ephemeral port themselves, same pattern seed.js already uses.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`StudyPath backend running at http://localhost:${PORT}`);
  });
}

module.exports = app;
