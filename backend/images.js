// Real campus images from Wikipedia/Wikimedia — used instead of a fake
// stock photo or an AI-generated image, because a wrong or generic photo
// next to real tuition/visa data would undermine the same trust the rest
// of this app is built to protect. Every result is checked for a real
// topical + name match before it's trusted; anything uncertain is
// rejected so the frontend falls back to its honest "no photo on file"
// placeholder instead of showing something that might be wrong.
//
// Results are cached to disk (data/image-cache.json) — including
// negative results — so we only ever hit Wikipedia once per university,
// not once per page load.

const fs = require('fs');
const path = require('path');

const CACHE_PATH = path.join(__dirname, 'data', 'image-cache.json');
const NEGATIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // re-try unmatched universities after 30 days
const STOPWORDS = new Set(['university', 'of', 'the', 'college', 'institute', 'and', 'for', 'de', 'la', 'el', 'at', 'in']);
const TOPIC_WORDS = ['university', 'college', 'institute', 'polytechnic', 'school of', 'academy'];

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')); }
  catch { return {}; }
}
function saveCache(cache) {
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
}

function significantTokens(name) {
  return name.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t && !STOPWORDS.has(t));
}

// Many seed names carry a parenthetical abbreviation ("Indian Institute
// of Technology (IIT) Bombay") that Wikipedia's title often uses INSTEAD
// of the full name ("IIT Bombay") — comparing tokens against the title
// alone then fails even for an obviously correct match. Stripping the
// parenthetical and checking whether the full name shows up in the
// article's own text catches this without weakening the check.
function cleanName(name) {
  return name.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
}

// How confident we are that a Wikipedia page titled `pageTitle` (with
// summary `extract`) is actually the university named `queryName` —
// never just "Wikipedia found something," always "found the right thing."
function matchConfidence(queryName, pageTitle, extract) {
  const extractLower = (extract || '').toLowerCase();
  const titleLower = (pageTitle || '').toLowerCase();
  const isTopical = TOPIC_WORDS.some((w) => extractLower.includes(w) || titleLower.includes(w));
  if (!isTopical) return null;

  const clean = cleanName(queryName).toLowerCase();
  if (clean.length > 6 && extractLower.includes(clean)) return 'strong';

  const queryTokens = new Set(significantTokens(queryName));
  const haystackTokens = new Set(significantTokens(pageTitle + ' ' + extractLower.slice(0, 400)));
  if (!queryTokens.size) return null;
  let overlap = 0;
  queryTokens.forEach((t) => { if (haystackTokens.has(t)) overlap++; });
  const ratio = overlap / queryTokens.size;
  if (ratio >= 0.75) return 'moderate';
  return null;
}

// Wikimedia's API etiquette policy requires a descriptive User-Agent on
// every request — anonymous/generic requests get throttled much harder.
const WIKI_HEADERS = { 'User-Agent': 'StudyPath-App/1.0 (study-abroad search tool; https://github.com/) Node-fetch' };

async function wikipediaSearch(name) {
  const url = 'https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=3&origin=*&srsearch=' + encodeURIComponent(name);
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: WIKI_HEADERS });
  if (!res.ok) throw new Error('Wikipedia search failed: ' + res.status);
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('json')) throw new Error('Wikipedia search returned non-JSON (likely rate-limited)');
  const body = await res.json();
  return (body.query && body.query.search) || [];
}

async function wikipediaSummary(title) {
  const url = 'https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.replace(/ /g, '_'));
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: WIKI_HEADERS });
  if (!res.ok) return null;
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('json')) return null;
  return res.json();
}

async function lookupImage(universityName) {
  const hits = await wikipediaSearch(universityName);
  for (const hit of hits.slice(0, 3)) {
    const summary = await wikipediaSummary(hit.title);
    if (!summary || summary.type === 'disambiguation') continue;
    const confidence = matchConfidence(universityName, summary.title || hit.title, summary.extract);
    if (!confidence) continue;
    const image = summary.thumbnail || summary.originalimage;
    if (!image || !image.source) continue;
    return {
      found: true,
      url: image.source,
      pageUrl: (summary.content_urls && summary.content_urls.desktop && summary.content_urls.desktop.page) || null,
      pageTitle: summary.title || hit.title,
      confidence,
      source: 'Wikipedia',
      checkedAt: new Date().toISOString()
    };
  }
  return { found: false, checkedAt: new Date().toISOString() };
}

async function getUniversityImage(universityName) {
  const cache = loadCache();
  // universityName ultimately comes from an unauthenticated query param
  // (/api/university-image?name=...) — a plain object used as a cache
  // keyed directly by that string is a textbook prototype-pollution shape
  // (name="__proto__"/"constructor" reads or writes through the object's
  // own prototype instead of a real cache entry). hasOwnProperty forces
  // every lookup through the object's own keys only.
  const cached = Object.prototype.hasOwnProperty.call(cache, universityName) ? cache[universityName] : undefined;
  if (cached) {
    const stale = !cached.found && (Date.now() - new Date(cached.checkedAt).getTime()) > NEGATIVE_TTL_MS;
    if (!stale) return cached;
  }
  let result;
  try {
    result = await lookupImage(universityName);
  } catch (err) {
    // Network hiccup — don't cache a failure as a permanent "no image",
    // just report nothing for this request and let the next one retry.
    return { found: false, error: err.message };
  }
  // Same prototype-pollution guard as the read above — Object.defineProperty
  // always creates/sets an own property, unlike `cache[universityName] =`
  // which would reassign the object's prototype for a key like "__proto__".
  Object.defineProperty(cache, universityName, { value: result, enumerable: true, configurable: true, writable: true });
  saveCache(cache);
  return result;
}

module.exports = { getUniversityImage };
