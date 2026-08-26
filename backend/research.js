// Live research agent: called only when a search doesn't match anything
// in the curated 210-university dataset. Asks Groq's `compound-mini`
// model — an agentic model with a built-in, real web-search tool — to
// find up to 4 distinct, real, currently-operating universities and
// return the exact same field set as the curated data: tuition, visa,
// work rights, scholarships, etc., each with a source citation and a
// confidence level, following the same "never invent a number"
// discipline used when the curated rows were hand-researched.
//
// Returns multiple candidates (not just one) so a not-in-database search
// still gives the student real options to compare, the same way a
// curated subject+country combo would. Each candidate becomes its own
// row in the database with its own id — see server.js's insertion loop
// and the /api/university/:id endpoint that lets the frontend open the
// exact one that was clicked.
//
// Runs on Groq rather than Gemini specifically for this feature — the
// AI Advisor (see advisor.js) stays on Gemini since its plain
// function-calling quota is generous and unaffected, but Gemini's
// "Grounding with Google Search" tool has its own, much stricter
// free-tier quota that was immediately exhausted in testing. Groq's
// compound-mini has a real, workable free tier for this (~8000 tokens/
// minute on the underlying model it delegates to), confirmed by an
// actual live test end to end before this was wired in. Asking for 4
// distinct, independently-sourced universities per call uses meaningfully
// more of that per-minute budget than 1 did — the retry-with-parsed-
// wait-time logic below already absorbs that, just more often than before.
//
// Each result is validated, then the caller (server.js) saves it into
// the database so a given combo is only ever researched once — this
// module is not called on every search, only the first search for a
// combo that isn't already there.

const MODEL = process.env.GROQ_MODEL || 'groq/compound-mini';
const API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const TIMEOUT_MS = 25000;
const MAX_CANDIDATES = 4;

// The exact field set the curated dataset uses (seed.js / seed-data.json).
// Keeping this list in one place means the prompt, the validator, and
// the INSERT statement in server.js all agree on the same shape.
const REQUIRED_STRING_FIELDS = [
  'countryName', 'universityName', 'city', 'subjectLabel', 'degreeLevel',
  'tuitionLocal', 'tuitionLocalCurrency', 'tuitionNote', 'tuitionSource', 'tuitionConfidence',
  'livingNote', 'livingSource', 'livingConfidence',
  'visaNote', 'visaSource', 'visaConfidence',
  'flightNote', 'flightSource', 'flightConfidence',
  'workRightsValue', 'workRightsNote', 'workRightsSource',
  'languageValue', 'languageNote', 'languageSource',
  'scholarshipValue', 'scholarshipNote', 'scholarshipSource',
  'admissionNote', 'admissionSource', 'deadlineText', 'deadlineSource',
  'minGradeNote'
];
const REQUIRED_NUMBER_FIELDS = [
  'durationYears', 'tuitionAED', 'livingAEDMonthly', 'visaAED', 'flightAED', 'minGradePercent'
];
const VALID_CONFIDENCE = new Set(['verified', 'estimated']);

const UNIVERSITY_SCHEMA = `{
  "countryName": string, "universityName": string, "city": string,
  "subjectLabel": string, "degreeLevel": string, "durationYears": number,
  "tuitionAED": number, "tuitionLocal": string, "tuitionLocalCurrency": string,
  "tuitionNote": string, "tuitionSource": string, "tuitionConfidence": "verified"|"estimated",
  "livingAEDMonthly": number, "livingNote": string, "livingSource": string, "livingConfidence": "verified"|"estimated",
  "visaAED": number, "visaNote": string, "visaSource": string, "visaConfidence": "verified"|"estimated",
  "flightAED": number, "flightNote": string, "flightSource": string, "flightConfidence": "verified"|"estimated",
  "workRightsValue": string, "workRightsNote": string, "workRightsSource": string,
  "languageValue": string, "languageNote": string, "languageSource": string,
  "scholarshipValue": string, "scholarshipNote": string, "scholarshipSource": string,
  "admissionNote": string, "admissionSource": string,
  "deadlineText": string, "deadlineSource": string,
  "minGradePercent": number, "minGradeNote": string
}`;

function buildPrompt(subject, subjectLabel, countryCode, countryName) {
  return `Find up to ${MAX_CANDIDATES} real, currently-operating, named universities in ${countryName} that offer a ${subjectLabel} program, suitable for an international student from the UAE. They must be genuinely different institutions — not the same university twice, not near-duplicates. Use web search to find real, current figures for each — do not guess or use only your training knowledge for numbers.

For each university, research and return:
- The university's real name and city
- Annual tuition for international students, in the local currency AND converted to AED (use a reasonable current AED conversion rate)
- Monthly living cost estimate in AED for that city
- Student visa cost in AED
- Round-trip economy flight cost in AED from Dubai (DXB)
- Post-study work rights for international graduates in ${countryName}
- Language/entry requirements (e.g. IELTS/TOEFL minimum)
- Scholarship options, if any
- Admission requirements and the minimum grade percentage typically needed
- Application deadline

For every fact, mark "confidence" as "verified" only if it's from the university's own official website; otherwise use "estimated". Every *Source field should name the actual site you found the information on.

Respond with ONLY a single JSON object (no markdown fences, no commentary) with exactly this shape:
{ "universities": [ ${UNIVERSITY_SCHEMA}, ... ] }

Include as many as you can genuinely verify (up to ${MAX_CANDIDATES}) — 1 or 2 real universities is better than padding the array with an invented one. Subject key for reference: "${subject}". If you genuinely cannot find any real university for this subject+country combination after searching, respond with exactly: {"error": "not_found"}`;
}

function buildOpenCountryPrompt(subject, subjectLabel, rawQuery) {
  return `A student searching StudyPath (a study-abroad planning tool for students in the UAE) wrote this query: "${rawQuery}"

They're asking about a ${subjectLabel} program, but the country they mean isn't one StudyPath already recognizes by name. First, identify which real country they're most likely asking about from the text. Then find up to ${MAX_CANDIDATES} real, currently-operating, named universities in that country offering a ${subjectLabel} program, suitable for an international student from the UAE. They must be genuinely different institutions — not the same university twice, not near-duplicates. Use web search to find real, current figures for each — do not guess or use only your training knowledge for numbers.

Research and return the same facts as usual for each: the university's real name and city, annual tuition (local currency + AED-converted), monthly living cost in AED, student visa cost in AED, round-trip economy flight cost in AED from Dubai (DXB), post-study work rights, language/entry requirements, scholarship options, admission requirements and minimum grade percentage, and the application deadline. Mark "confidence" as "verified" only if it's from the university's own official website; otherwise "estimated".

Respond with ONLY a single JSON object (no markdown fences, no commentary) with exactly this shape:
{ "universities": [ ${UNIVERSITY_SCHEMA}, ... ] }

Every entry must have the same countryName (the one real country you identified). Include as many as you can genuinely verify (up to ${MAX_CANDIDATES}) — 1 or 2 real universities is better than padding the array with an invented one. Subject key for reference: "${subject}". If you genuinely cannot identify a real country from the query, or cannot find any real university there for this subject, respond with exactly: {"error": "not_found"}`;
}

function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function validate(data) {
  if (!data || typeof data !== 'object') return 'response was not an object';
  for (const field of REQUIRED_STRING_FIELDS) {
    if (typeof data[field] !== 'string' || !data[field].trim()) return `missing/empty string field: ${field}`;
  }
  for (const field of REQUIRED_NUMBER_FIELDS) {
    if (typeof data[field] !== 'number' || !Number.isFinite(data[field]) || data[field] < 0) return `missing/invalid number field: ${field}`;
  }
  if (data.tuitionAED > 2000000) return 'tuitionAED implausibly large';
  if (data.durationYears < 1 || data.durationYears > 8) return 'durationYears out of plausible range';
  if (data.minGradePercent < 0 || data.minGradePercent > 100) return 'minGradePercent out of range';
  if (!VALID_CONFIDENCE.has(data.tuitionConfidence)) return 'invalid tuitionConfidence';
  if (!VALID_CONFIDENCE.has(data.livingConfidence)) return 'invalid livingConfidence';
  if (!VALID_CONFIDENCE.has(data.visaConfidence)) return 'invalid visaConfidence';
  if (!VALID_CONFIDENCE.has(data.flightConfidence)) return 'invalid flightConfidence';
  return null;
}

// Turns one validated university object from the model into a DB row.
// countryCode/countryAliases are deliberately left out — researchUniversity
// already knows the countryCode going in, while researchUniversityOpenQuery
// only learns the country from the model's own response, so both callers
// fill those two fields in themselves after this returns.
function dataToRow(data, subject) {
  return {
    countryName: data.countryName,
    universityName: data.universityName,
    city: data.city,
    subject,
    subjectLabel: data.subjectLabel,
    subjectAliases: JSON.stringify([subject]),
    degreeLevel: data.degreeLevel,
    durationYears: Math.round(data.durationYears),
    tuitionAED: Math.round(data.tuitionAED),
    tuitionLocal: data.tuitionLocal,
    tuitionLocalCurrency: data.tuitionLocalCurrency,
    tuitionNote: data.tuitionNote,
    tuitionSource: data.tuitionSource,
    tuitionUpdated: new Date().toISOString().slice(0, 10),
    tuitionConfidence: data.tuitionConfidence,
    livingAEDMonthly: Math.round(data.livingAEDMonthly),
    livingNote: data.livingNote,
    livingSource: data.livingSource,
    livingUpdated: new Date().toISOString().slice(0, 10),
    livingConfidence: data.livingConfidence,
    visaAED: Math.round(data.visaAED),
    visaNote: data.visaNote,
    visaSource: data.visaSource,
    visaUpdated: new Date().toISOString().slice(0, 10),
    visaConfidence: data.visaConfidence,
    flightAED: Math.round(data.flightAED),
    flightNote: data.flightNote,
    flightSource: data.flightSource,
    flightConfidence: data.flightConfidence,
    workRightsValue: data.workRightsValue,
    workRightsNote: data.workRightsNote,
    workRightsSource: data.workRightsSource,
    languageValue: data.languageValue,
    languageNote: data.languageNote,
    languageSource: data.languageSource,
    scholarshipValue: data.scholarshipValue,
    scholarshipNote: data.scholarshipNote,
    scholarshipSource: data.scholarshipSource,
    admissionNote: data.admissionNote,
    admissionSource: data.admissionSource,
    deadlineText: data.deadlineText,
    deadlineSource: data.deadlineSource,
    minGradePercent: Math.round(data.minGradePercent),
    minGradeNote: data.minGradeNote,
    dataOrigin: 'ai-researched',
    researchedAt: new Date().toISOString()
  };
}

// Validates every entry in the model's "universities" array independently
// — one malformed entry doesn't sink the other 1-2 real ones. Returns
// { ok: true, rows } with whatever validated (never empty — an empty
// result is treated as a failure so callers keep their existing
// "couldn't research this" fallback behavior), or { ok: false, reason }.
function parseAndValidateCandidates(text, subject) {
  const data = extractJson(text);
  if (!data) return { ok: false, reason: 'Could not extract JSON from the model response' };
  if (data.error === 'not_found') return { ok: false, reason: 'Model reported no real university found for this combination' };

  const candidates = Array.isArray(data.universities) ? data.universities : null;
  if (!candidates || !candidates.length) return { ok: false, reason: 'Model response did not include a universities array' };

  const rows = [];
  const errors = [];
  for (const candidate of candidates.slice(0, MAX_CANDIDATES)) {
    const validationError = validate(candidate);
    if (validationError) { errors.push(validationError); continue; }
    rows.push(dataToRow(candidate, subject));
  }

  // Visibility into how often the model proposes fewer than MAX_CANDIDATES,
  // or proposes enough but loses some to validation — useful for judging
  // whether the "up to 4" prompt is actually landing 4 in practice.
  console.log(`Research: model proposed ${candidates.length}, ${rows.length} validated${errors.length ? ` (rejected: ${errors.join('; ')})` : ''}`);

  if (!rows.length) return { ok: false, reason: `Validation failed for every candidate: ${errors.join('; ')}` };
  return { ok: true, rows, countryName: candidates[0].countryName };
}

// Shared Groq call for both research entry points below. compound-mini
// decides for itself when to actually invoke its web-search tool (it
// isn't declared/forced the way advisor.js declares its DB tools) —
// confirmed live that it does search for factual lookups like this one,
// and returns the fetched page content inline in the response.
//
// Returns { ok: true, text } or { ok: false, reason }; never throws, so
// a hiccup degrades to the existing sample-fallback behavior in
// server.js instead of crashing the request.
async function callGroqWithSearch(prompt) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return { ok: false, reason: 'GROQ_API_KEY is not set' };

  // Confirmed live: the underlying model compound-mini delegates to has
  // an ~8000-token-per-minute limit, and a single research call (prompt
  // + the web page content it pulls in) can use most of that — so a
  // 429 here is a real, short-lived per-minute cap, not exhaustion.
  // Asking for up to 4 universities per call uses more of that budget
  // than 1 did, so this is more likely to need a retry than before.
  // Groq's error message names the exact wait time; fall back to a
  // fixed guess if that ever changes shape rather than failing to parse.
  const MAX_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: MODEL,
          messages: [{ role: 'user', content: prompt }]
        })
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        if (res.status === 429) {
          const waitMatch = body.match(/try again in ([\d.]+)s/i);
          const waitMs = Math.min(waitMatch ? Math.ceil(parseFloat(waitMatch[1]) * 1000) + 500 : 12000, 15000);
          if (attempt < MAX_ATTEMPTS - 1) { await new Promise((r) => setTimeout(r, waitMs)); continue; }
          return { ok: false, reason: 'Live research is being rate-limited by Groq right now — please try again in a minute.' };
        }
        // A search result page that's too large occasionally trips this
        // (seen live on the full `groq/compound` model) — worth one retry
        // since it depends on which page got fetched, not a hard limit.
        if (res.status === 413 && attempt < MAX_ATTEMPTS - 1) continue;
        console.error('Groq API error', res.status, body.slice(0, 500));
        return { ok: false, reason: `Groq API returned ${res.status}: ${body.slice(0, 300)}` };
      }

      const payload = await res.json();
      const choice = payload.choices && payload.choices[0];
      const text = choice && choice.message && choice.message.content;
      if (!text) return { ok: false, reason: 'Groq returned no response.' };
      return { ok: true, text };
    } catch (err) {
      if (err.name === 'AbortError') return { ok: false, reason: `Research timed out after ${TIMEOUT_MS / 1000}s` };
      return { ok: false, reason: `Research request failed: ${err.message}` };
    } finally {
      clearTimeout(timeout);
    }
  }
  return { ok: false, reason: 'Research request failed after retries.' };
}

// Returns { ok: true, rows } (1-4 validated candidates) on success, or
// { ok: false, reason } on any failure (missing key, network error,
// timeout, bad/unparseable response, everything failed validation) —
// callers should treat any failure as "couldn't research this," not
// throw, so a live-research hiccup degrades to the existing
// sample-fallback behavior instead of crashing the request.
async function researchUniversity(subject, subjectLabel, countryCode, countryName) {
  const call = await callGroqWithSearch(buildPrompt(subject, subjectLabel, countryCode, countryName));
  if (!call.ok) return call;

  const parsed = parseAndValidateCandidates(call.text, subject);
  if (!parsed.ok) return parsed;

  const countryAliases = JSON.stringify([countryName.toLowerCase()]);
  const rows = parsed.rows.map((row) => ({ ...row, countryCode, countryAliases }));
  return { ok: true, rows };
}

// Same idea as researchUniversity(), but for when local parsing couldn't
// resolve a country at all — the country name simply isn't one StudyPath
// has a static alias for yet. Instead of giving up, this hands the raw
// query text to Groq and asks it to identify the country itself, then
// research real universities there. The caller is responsible for
// turning the returned countryName into a stable, non-colliding
// countryCode (see slugifyCountryCode in server.js) since the model
// isn't asked to invent one — that code is then applied to every row in
// the batch, since they're all in the same discovered country.
async function researchUniversityOpenQuery(subject, subjectLabel, rawQuery) {
  const call = await callGroqWithSearch(buildOpenCountryPrompt(subject, subjectLabel, rawQuery));
  if (!call.ok) return call;

  const parsed = parseAndValidateCandidates(call.text, subject);
  if (!parsed.ok) return parsed;
  if (!parsed.countryName) return { ok: false, reason: 'Model did not return a countryName' };

  return { ok: true, countryName: parsed.countryName, rows: parsed.rows };
}

module.exports = { researchUniversity, researchUniversityOpenQuery };
