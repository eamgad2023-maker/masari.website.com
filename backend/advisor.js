// AI StudyPath Advisor: a conversational assistant with real tool
// access to the StudyPath database, so it can compare, search, and
// answer questions across the whole dataset in a chat rather than a
// single search box. Same "never invent a number" discipline as
// research.js — every fact the model states has to come back from a
// tool call against the real DB, not from its own training knowledge.
//
// Runs a short tool-use loop against Google's Gemini API: the model can
// call search_universities and/or get_university_detail (both backed by
// the exact same functions server.js's /api/match and /api/search
// routes use), read the real results, and keep going until it has a
// plain-text answer — capped at a few rounds so a single chat turn
// can't run away in cost.

// gemini-flash-latest's free-tier quota was exhausted almost
// immediately during testing (20 requests/day) — gemini-flash-lite is
// a separate quota bucket (per-project-per-model) and is the model
// Google positions for exactly this kind of light, cheap chat use.
const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
const API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const TIMEOUT_MS = 25000;
const MAX_TOOL_ROUNDS = 4;

// Gemini's function-calling schema wants uppercase JSON-Schema type
// names (STRING/OBJECT/NUMBER/...) — everything else about our tool
// definitions below is already plain JSON Schema, so this just
// recursively fixes up the one field that differs.
function toGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  if (schema.type) out.type = String(schema.type).toUpperCase();
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.properties) {
    out.properties = {};
    for (const [key, val] of Object.entries(schema.properties)) out.properties[key] = toGeminiSchema(val);
  }
  if (schema.required) out.required = schema.required;
  if (schema.items) out.items = toGeminiSchema(schema.items);
  return out;
}

// Both the tool schema (below) and the system prompt describe the
// dataset's actual size and coverage — built fresh from deps.getDatasetStats()
// on every turn rather than a hardcoded number, so this can never go
// stale again the way the old "70 universities across 7 countries" text
// did after the dataset grew to 210 across 21 countries without anyone
// updating this file.
function buildTools(stats) {
  return [
    {
      name: 'search_universities',
      description: 'Search and rank real universities in the StudyPath database. Returns a scored, sorted list. Use this to compare options, find the cheapest programs, filter by country/subject/degree level, or find ones with a real dedicated scholarship.',
      parameters: toGeminiSchema({
        type: 'object',
        properties: {
          subject: { type: 'string', description: `One of: ${stats.subjects.join(', ')}. Omit to search all subjects.` },
          countryCode: { type: 'string', description: `One of: ${stats.countryCodes.join(', ')}. Omit to search all countries.` },
          degreeLevel: { type: 'string', enum: ['bachelor', 'postgraduate'] },
          budgetAED: { type: 'number', description: 'Max first-year budget in AED, if the student mentioned one.' },
          gradePercent: { type: 'number', description: "Student's academic average as a percent, if mentioned." },
          scholarshipsOnly: { type: 'boolean', description: 'true to only return universities with a real, dedicated scholarship on file.' },
          limit: { type: 'number', description: 'Max results to return, default 12, max 50.' }
        }
      })
    },
    {
      name: 'get_university_detail',
      description: 'Get full real detail for one specific university by its subject+countryCode key (tuition, living cost, visa, post-study work rights, language/admission requirements, document checklist, scholarship, deadline). Use this after search_universities to dig into one specific result, or when the student names a school from their saved list.',
      parameters: toGeminiSchema({
        type: 'object',
        properties: {
          subject: { type: 'string' },
          countryCode: { type: 'string' },
          gradePercent: { type: 'number' }
        },
        required: ['subject', 'countryCode']
      })
    }
  ];
}

function buildSystemPrompt(profile, shortlist, stats) {
  let prompt = `You are the StudyPath Advisor, a chat assistant inside StudyPath — a study-abroad planning app for students in the UAE. You have two tools that query a real, curated database of ${stats.total} universities across ${stats.countryCodes.length} countries.

Rules:
- Never state a tuition figure, deadline, scholarship amount, visa cost, or admission requirement unless it came back from a tool call in this conversation. If you haven't called a tool yet for what's being asked, call one before answering.
- If a tool returns no data for something, say so plainly rather than guessing or falling back on general knowledge about that country/university.
- When relevant, mention whether a figure is "curated" (hand-researched by the StudyPath team) or "ai-researched" (looked up live, less certain) via the dataOrigin field — and mention "estimated" vs "verified" confidence when it's present on a field.
- Keep answers conversational and concise — a few sentences or a short list, not an essay. This is a chat bubble, not a report.
- All figures are in AED unless the student's own local currency is what they asked about.`;

  if (profile && (profile.subject || profile.countryCode || profile.budget || profile.grade)) {
    prompt += `\n\nThe student's saved profile: ${JSON.stringify(profile)}. Use this to personalize answers when relevant, but don't assume it applies to every question.`;
  }
  if (shortlist && shortlist.length) {
    const summary = shortlist.map((s) => ({ university: s.university, subjectKey: s.subjectKey, countryCode: s.countryCode }));
    prompt += `\n\nThe student's saved/shortlisted universities: ${JSON.stringify(summary)}. If asked about "my saved schools" or similar, call get_university_detail for the relevant ones to get fresh data rather than relying on this summary alone.`;
  }
  return prompt;
}

// The client keeps history as plain {role: 'user'|'assistant', content:
// string} turns (the tool-call loop below is entirely internal to a
// single request/response) — this just maps that onto Gemini's
// user/model roles and part-list shape.
function toGeminiContents(messages) {
  return messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content || '') }] }));
}

// Returns { ok: true, reply } or { ok: false, reason } — never throws,
// same defensive pattern as research.js, so a hiccup here degrades to
// a plain error bubble in the chat UI instead of crashing the request.
async function runAdvisorTurn(messages, profile, shortlist, deps) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { ok: false, reason: 'The AI Advisor isn\'t configured on this backend yet (no GEMINI_API_KEY set).' };
  if (!Array.isArray(messages) || !messages.length) return { ok: false, reason: 'No message provided.' };

  const { queryUniversities, getUniversityDetail, getDatasetStats } = deps;
  const stats = getDatasetStats();
  const system = buildSystemPrompt(profile, shortlist, stats);
  const tools = [{ functionDeclarations: buildTools(stats) }];
  let convo = toGeminiContents(messages);

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    let payload;
    // The free-tier Gemini model genuinely returns transient 503 "high
    // demand" errors under normal use — a few retries with backoff
    // absorb those instead of surfacing a flaky error bubble for
    // something that would have worked a couple seconds later.
    const RETRY_DELAYS_MS = [700, 1500, 3000];
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const res = await fetch(`${API_URL}?key=${apiKey}`, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: system }] },
            contents: convo,
            tools
          })
        });
        if (!res.ok) {
          if (res.status === 503 && attempt < RETRY_DELAYS_MS.length) { await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt])); continue; }
          if (res.status === 503) return { ok: false, reason: "The AI model is under heavy demand right now — please try again in a moment." };
          const body = await res.text().catch(() => '');
          console.error('Gemini API error', res.status, body.slice(0, 500));
          if (res.status === 429) {
            // Distinguish a per-day quota exhaustion (retrying is
            // pointless until it resets) from a per-minute rate limit
            // (worth trying again shortly) — the quotaId in the error
            // body says which, so the message doesn't tell someone to
            // "try again" when that can't possibly help for hours.
            const isDailyQuota = /PerDay/i.test(body);
            return {
              ok: false,
              reason: isDailyQuota
                ? "The Advisor has hit its free daily limit with Gemini for today. It'll work again once the quota resets, or you can enable billing on the Gemini API key for a higher limit."
                : "The Advisor is being rate-limited by Gemini right now — please wait a minute and try again."
            };
          }
          return { ok: false, reason: `The AI Advisor hit an error talking to Gemini (status ${res.status}). Please try again.` };
        }
        payload = await res.json();
        break;
      } catch (err) {
        if (err.name === 'AbortError') return { ok: false, reason: `Advisor timed out after ${TIMEOUT_MS / 1000}s` };
        return { ok: false, reason: `Advisor request failed: ${err.message}` };
      } finally {
        clearTimeout(timeout);
      }
    }

    const candidate = payload.candidates && payload.candidates[0];
    const parts = (candidate && candidate.content && candidate.content.parts) || [];
    if (!candidate) {
      const blockReason = payload.promptFeedback && payload.promptFeedback.blockReason;
      return { ok: false, reason: blockReason ? `Advisor request was blocked: ${blockReason}` : 'Advisor returned no response.' };
    }

    const functionCalls = parts.filter((p) => p.functionCall);
    if (!functionCalls.length) {
      const text = parts.filter((p) => p.text).map((p) => p.text).join('\n').trim();
      return { ok: true, reply: text || "I wasn't able to find an answer to that." };
    }

    convo.push({ role: 'model', parts });

    const responseParts = functionCalls.map(({ functionCall }) => {
      let result;
      try {
        if (functionCall.name === 'search_universities') {
          result = queryUniversities(functionCall.args || {});
        } else if (functionCall.name === 'get_university_detail') {
          const { subject, countryCode, gradePercent } = functionCall.args || {};
          result = getUniversityDetail(subject, countryCode, gradePercent, null) || { error: 'No university in the database for that subject+country combination.' };
        } else {
          result = { error: 'Unknown tool: ' + functionCall.name };
        }
      } catch (err) {
        result = { error: err.message };
      }
      return { functionResponse: { name: functionCall.name, response: { result } } };
    });
    // The API rejects role: "function" ("Role 'function' is not
    // supported... use SYSTEM, USER, MODEL...") despite older docs
    // describing it — function responses go back as a 'user' turn.
    convo.push({ role: 'user', parts: responseParts });
  }

  return { ok: true, reply: "I looked into a few things but couldn't wrap up within my tool-call limit for this turn — try asking a narrower question." };
}

module.exports = { runAdvisorTurn };
