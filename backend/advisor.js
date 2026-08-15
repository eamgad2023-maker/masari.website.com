// AI StudyPath Advisor: a conversational assistant with real tool
// access to the StudyPath database, so it can compare, search, and
// answer questions across the whole dataset in a chat rather than a
// single search box. Same "never invent a number" discipline as
// research.js — every fact the model states has to come back from a
// tool call against the real DB, not from its own training knowledge.
//
// Unlike research.js's one-shot structured-JSON call, this runs a
// short tool-use loop: the model can call search_universities and/or
// get_university_detail (both backed by the exact same functions
// server.js's /api/match and /api/search routes use), read the real
// results, and keep going until it has a plain-text answer — capped at
// a few rounds so a single chat turn can't run away in cost.

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5';
const API_URL = 'https://api.anthropic.com/v1/messages';
const TIMEOUT_MS = 25000;
const MAX_TOOL_ROUNDS = 4;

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
      input_schema: {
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
      }
    },
    {
      name: 'get_university_detail',
      description: 'Get full real detail for one specific university by its subject+countryCode key (tuition, living cost, visa, post-study work rights, language/admission requirements, document checklist, scholarship, deadline). Use this after search_universities to dig into one specific result, or when the student names a school from their saved list.',
      input_schema: {
        type: 'object',
        properties: {
          subject: { type: 'string' },
          countryCode: { type: 'string' },
          gradePercent: { type: 'number' }
        },
        required: ['subject', 'countryCode']
      }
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

// Returns { ok: true, reply } or { ok: false, reason } — never throws,
// same defensive pattern as research.js, so a hiccup here degrades to
// a plain error bubble in the chat UI instead of crashing the request.
async function runAdvisorTurn(messages, profile, shortlist, deps) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { ok: false, reason: 'The AI Advisor isn\'t configured on this backend yet (no ANTHROPIC_API_KEY set).' };
  if (!Array.isArray(messages) || !messages.length) return { ok: false, reason: 'No message provided.' };

  const { queryUniversities, getUniversityDetail, getDatasetStats } = deps;
  const stats = getDatasetStats();
  const system = buildSystemPrompt(profile, shortlist, stats);
  const tools = buildTools(stats);
  let convo = messages.map((m) => ({ role: m.role, content: m.content }));

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let payload;
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({ model: MODEL, max_tokens: 1024, system, tools, messages: convo })
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return { ok: false, reason: `Anthropic API returned ${res.status}: ${body.slice(0, 300)}` };
      }
      payload = await res.json();
    } catch (err) {
      if (err.name === 'AbortError') return { ok: false, reason: `Advisor timed out after ${TIMEOUT_MS / 1000}s` };
      return { ok: false, reason: `Advisor request failed: ${err.message}` };
    } finally {
      clearTimeout(timeout);
    }

    convo.push({ role: 'assistant', content: payload.content });

    if (payload.stop_reason !== 'tool_use') {
      const textBlocks = (payload.content || []).filter((b) => b.type === 'text').map((b) => b.text);
      return { ok: true, reply: textBlocks.join('\n').trim() || "I wasn't able to find an answer to that." };
    }

    const toolResults = [];
    for (const block of payload.content) {
      if (block.type !== 'tool_use') continue;
      let result;
      try {
        if (block.name === 'search_universities') {
          result = queryUniversities(block.input || {});
        } else if (block.name === 'get_university_detail') {
          const { subject, countryCode, gradePercent } = block.input || {};
          result = getUniversityDetail(subject, countryCode, gradePercent, null) || { error: 'No university in the database for that subject+country combination.' };
        } else {
          result = { error: 'Unknown tool: ' + block.name };
        }
      } catch (err) {
        result = { error: err.message };
      }
      toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result) });
    }
    convo.push({ role: 'user', content: toolResults });
  }

  return { ok: true, reply: "I looked into a few things but couldn't wrap up within my tool-call limit for this turn — try asking a narrower question." };
}

module.exports = { runAdvisorTurn };
