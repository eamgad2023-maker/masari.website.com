// Smoke tests for the two endpoints everything else in the app is
// built on (/api/search and /api/match — see the comment above
// queryUniversities() in server.js for why so much reuses this one
// engine). Not exhaustive coverage of every parsing edge case, just
// enough to catch "the server 500s" or "search stopped returning real
// data" before a bad edit ships.
//
// Runs against an isolated, throwaway SQLite database (via DB_PATH),
// auto-seeded from the real data/seed-data.json on first query — never
// touches a developer's actual studypath.db.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const dbPath = path.join(os.tmpdir(), `studypath-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbPath;

const app = require('../server');

let server;
let baseUrl;

before(() => new Promise((resolve) => {
  server = app.listen(0, () => {
    baseUrl = `http://localhost:${server.address().port}`;
    resolve();
  });
}));

after(() => {
  app.locals.db.close();
  server.close();
  fs.rmSync(dbPath, { force: true });
});

test('/api/search resolves an exact curated subject+country match', async () => {
  const res = await fetch(`${baseUrl}/api/search?q=` + encodeURIComponent('medicine in egypt'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.usedFallback, false);
  assert.equal(body.result.university, 'Cairo University');
  assert.equal(body.result.country, 'Egypt');
  assert.equal(body.result.subject, 'Medicine');
  assert.equal(body.result.dataOrigin, 'curated');
  assert.ok(body.result.cost.firstYearAED > 0);
});

test('/api/search never errors on a query with no recognizable subject or country', async () => {
  const res = await fetch(`${baseUrl}/api/search?q=` + encodeURIComponent('asdkjh qlwkejqwlke'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body.result.cost.firstYearAED, 'number');
});

test('/api/match filters by subject and sorts best match first', async () => {
  const res = await fetch(`${baseUrl}/api/match?subject=medicine&limit=5`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.results) && body.results.length > 0 && body.results.length <= 5);
  for (const r of body.results) assert.equal(r.subjectKey, 'medicine');

  const scored = body.results.filter((r) => r.matchScore.percent != null);
  for (let i = 1; i < scored.length; i++) {
    assert.ok(scored[i].matchScore.percent <= scored[i - 1].matchScore.percent, 'results should be sorted best-first');
  }
});

test('/api/match returns an empty (not erroring) result set for an unknown country', async () => {
  const res = await fetch(`${baseUrl}/api/match?countryCode=zz`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.count, 0);
  assert.deepEqual(body.results, []);
});
