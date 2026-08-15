# StudyPath backend

A small local server that answers search queries with tuition, visa,
flight, and cost-of-living info, pulled from a local SQLite database.

## First-time setup

You need Node.js installed (version 22.5 or newer — check with `node -v`
in a terminal; if you don't have it, get it from https://nodejs.org).

Open a terminal in this `backend` folder and run:

```
npm install
npm run seed
```

`npm install` downloads the small libraries the server uses (Express,
CORS, and dotenv). `npm run seed` creates `studypath.db` and fills it
with the curated tuition/visa/flight/cost-of-living data from
`data/seed-data.json` (210 real, sourced universities — 10 per country, across 21 countries).

## Accounts / login

The login page (`login.html`) creates real accounts on this server — a
`users` table in the same SQLite database, with bcrypt-hashed passwords
and JWT session tokens. This needs a `JWT_SECRET` in `.env` (any random
string; generate one with
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
Without it, the server still runs but logs a warning and falls back to
an insecure default — fine to poke around with locally, not fine for
anything real.

"Continue with Google" is optional and configured separately, directly
in `login.html` (see the `GOOGLE_CLIENT_ID` comment near the top of its
`<script>`) — it's used entirely client-side, not via `.env`.

## Running it

```
npm start
```

You should see:

```
StudyPath backend running at http://localhost:3000
```

Leave that terminal window open — the frontend (`index.html`) talks to
this server while it's running. Open `index.html` in your browser as
usual and search normally.

## Adding more countries/subjects by hand

Edit `data/seed-data.json` (copy one of the existing entries and change
the values), then re-run `npm run seed` to reload the database. Restart
`npm start` if it was already running.

## Optional: live research for anything not in the curated list (AI agent)

By default, searching for a subject+country combo that isn't one of the
210 curated universities falls back to showing a sample result (Cairo
University / Medicine), exactly as before. You can optionally turn on
a live research agent that fills those gaps automatically:

1. Get an API key at https://console.anthropic.com (requires billing
   enabled on the account — each new lookup costs roughly a few cents).
2. Copy `.env.example` to `.env` in this `backend` folder and paste your
   key into `ANTHROPIC_API_KEY=`.
3. Restart `npm start`.

Now, the *first* time someone searches a combo that isn't curated, the
backend asks Claude (with real web search) to find one actual named
university and its real tuition/visa/work-rights/scholarship figures —
each with a source citation, exactly like the curated data. The result
is saved permanently into `studypath.db`, so every search after that
for the same combo is instant and free again — it's only researched
once, not on every search.

Results found this way are marked `dataOrigin: "ai-researched"` (shown
in the UI as "🔎 Freshly researched — not yet human-reviewed") rather
than `"curated"`, since they haven't been manually checked the way the
original 210 were. Treat them as a starting point, not a guarantee.

**This is entirely optional.** Without an API key, StudyPath works
exactly as it always has — nothing breaks, nothing is required. It also
needs no code changes to fall back gracefully if the key is missing,
invalid, or the request times out (20s) — it just shows the usual
sample fallback and keeps working.

### Keeping AI-researched entries fresh

`npm run refresh` re-researches any AI-filled entry older than 6
months, so numbers don't quietly go stale. It never touches the
original 210 curated entries — only ones it filled in itself.

```
npm run refresh                          # refresh everything stale
npm run refresh --subject law --country tr   # refresh one specific entry
npm run refresh --force                  # ignore the staleness check
```
