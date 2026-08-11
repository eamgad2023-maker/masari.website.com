# StudyPath — Full Feature & UI Recap
(For handing to a UI/UX design AI — describes every screen, button, and data element currently in the app so it can be redesigned without losing functionality.)

## What the product is
StudyPath is a study-abroad decision-support tool for UAE-based students. A student types a free-text query ("Medicine in Egypt under 60,000 AED with a 96% average") and gets back one real, named university with a full, sourced cost/eligibility breakdown — plus tools to compare, build a profile, shortlist options, and plan the application. All data is either "Verified" (from an official source) or "Estimated" (aggregator/approximation), always with a source citation and last-updated date — nothing is fabricated.

## Current tech / stack (context, not a constraint on the redesign)
- Frontend: single static `index.html`, vanilla JS/CSS, no framework, no build step
- Backend: Node/Express + SQLite (`node:sqlite`), REST JSON API
- Visual identity today: a "liquid glass" orb search + frosted-glass rounded cards on a soft lavender/pink/blue/teal/peach/mint gradient background, Instrument Sans + Space Mono fonts. (This is the part most likely being redesigned — everything below is about function, not this specific look.)

## Data available per university (what the UI can show)
Each of the 42 university entries has: university name, city, country, subject, degree level, duration — plus for each of **tuition, living cost, visa, flight**: an AED value, a note, a source citation, a last-updated date, and a confidence badge (Verified/Estimated). Also: post-study work rights, language/entry requirements, scholarship info, admission requirements, application deadline (with countdown when derivable), and a minimum grade threshold.

---

## Screen 1 — Landing / idle state
- Center "orb": a circular liquid-glass blob that's also the search trigger. Hovering/clicking it expands into a pill-shaped search bar.
- Search bar (once expanded): text input ("What are you looking for?") + a mic icon button (decorative/placeholder, not wired to real voice input) + magnifying-glass icon.
- Helper tip text below the orb ("Hover the orb to begin" → "Press ↵ to search" once open).
- **6 example query chips** (clickable, each fires a real search):
  1. "Medicine in Egypt, 96% average"
  2. "Computer science in the UK, 75% average"
  3. "Business in Malaysia under 50k AED"
  4. "Engineering in Australia"
  5. "Business in Egypt (AUC)"
  6. "Engineering in Canada"
- Footer credit line: "StudyPath — sample data demo"

## Screen 2 — "Searching" transition
- A 2.2-second decorative animation: the orb "shatters" into small icon tiles (document, chart, code, image, text, play, person icons) that scatter and re-gather, plus floating sparkle/ghost particles and a status line ("Gathering what matters…"). Purely cosmetic — masks the API call latency. Not essential to preserve exactly, but the *concept* of a branded loading state is worth keeping.

## Screen 3 — Results window
A single card-like "window" panel containing everything below.

### Header row (always visible in results)
- Small circular logo mark (decorative, animated blobs)
- **Pinned search input** — same search box, now docked in the header, lets you search again without leaving results
- **👤 Profile** button — toggles the Profile panel open/closed
- **👪 Parent View** button — toggles a simplified investment-summary card on/off
- **+ Compare** button — reveals a second search input for side-by-side comparison
- **New search** button — resets everything back to Screen 1

### Profile panel (collapsible, under the header)
Fields:
- Max budget (AED/year) — text input
- Academic average (%) — text input
- Subject — dropdown (Medicine, Business, Engineering, Pharmacy, Computer Science, Law, Nursing, Dentistry, or Any)
- Preferred country — dropdown (7 countries or Any)
- Degree level — dropdown (Any / Bachelor's / Postgraduate)
Buttons:
- **Find my matches** — saves the profile (localStorage, persists across visits) and runs it against all 42 universities
- **Clear profile** — wipes the saved profile
- Small "Profile saved on this device" confirmation text

Once a profile is saved, it also **silently augments future free-text searches** (e.g. if you saved a budget but a new search doesn't mention one, it's appended automatically) — no dedicated button, just background behavior worth explaining to users somehow in the redesign (e.g. a small indicator that "profile is active").

### Compare row (shown after clicking + Compare)
- Second search input ("Compare with another search…")
- **✕ close** button — collapses compare mode back to a single result

### Main result panel (repeats identically for the compare panel too)
- University heading: "🎓 [University Name]" + city, country, degree level, subject
- "Parsed as →" debug/transparency line showing what the search engine understood (subject, country, budget, grade) — useful for trust, could be redesigned as a subtler chip
- Fallback note (only shown if the exact search didn't match anything — explains a sample is being shown instead)
- **15 result cards**, in this order:
  1. **Estimated First-Year Cost** (hero card) — big number, cost line-items (tuition/living/visa/flight/other), a budget-fit badge (🟢 Fits / 🟡 Slightly over / 🔴 Over budget)
  2. **Total Cost of Degree** — total number + a year-by-year bar chart (one bar per year of the program)
  3. **Match Score** — overall %, or "Not enough info yet" if no budget/grade given; lists each scoring factor (Program & destination, Budget, Academic requirements) with its own % and a status icon (✓/≈/✗/–)
  4. **Why This Matched** — plain-language reasons pulled from whichever factors scored well
  5. **Things to Consider** — red-flag warnings (⚠, only when relevant) + general disclaimers (always shown) about estimates/admission/deadlines
  6. **Application Checklist** — bullet list of required documents (adapts for grad vs. undergrad, adds IELTS/LSAT if relevant)
  7. **Your StudyPath Plan** — 5-step roadmap (Check eligibility → Prepare documents → Apply → Visa → Travel), each step shows a status (done/attention/todo)
  8. **Tuition** — AED value + local currency + note + confidence badge + updated date + source
  9. **Living Cost** — AED/month + same trust metadata
  10. **Visa Cost** — AED + note + trust metadata
  11. **Flight from Dubai** — AED + note + confidence
  12. **Admission Requirements** — free text + source
  13. **Application Deadline** — free text + source, **plus a countdown badge ("⏳ N days remaining") when an exact date could be parsed**, or an honest "confirm directly" note when it couldn't
  14. **Post-Study Work Rights** — value + note + source
  15. **Language & Entry Requirements** — value + note + source
  16. **Scholarships** — value + note + a personalized eligibility note (only appears if a grade was given) + source

  *(Note: card #1 hero + #2 timeline sit above the Match Score; total is 16 cards including hero — "15" above undercounts by one, listed exhaustively here.)*

- **🚩 Report outdated information** link at the bottom of the panel — expands a small textarea + **Submit report** button; posts to the backend and shows a confirmation ("Thanks — noted for review.")

- **Parent View toggle effect**: when on, inserts one extra card at the very top — "For Parents: Investment Summary" — a plain-language total-cost summary, without hiding or altering any other card.

### Matches / Shortlist section (below the main result, full-width)
Appears once you've used the Profile panel at least once.
- **🏆 Best For** — a row of pills, each showing a superlative computed from your current matches: 💰 Best for affordability, 🎓 Best academic match, 💼 Best post-study work — each names the university and the relevant number
- **Your Matches** — a grid of mini cards (one per matching university, up to 15), each showing: university name, subject + country, a Dream/Realistic/Safe badge (🔵/🟢/🟢 based on match %), estimated first-year cost + match %, and two buttons:
  - **Search this** — runs a full single search for that university
  - **+ Shortlist / Remove** — toggles it into/out of the persistent shortlist
- **⭐ My Shortlist** — a grid of the universities you've saved (persists across sessions via localStorage), same mini-card layout, with a **Remove** button on each; shows an empty-state message if nothing's shortlisted yet

---

## Full button/control inventory (flat list, for a redesign checklist)
1. Orb / search bar (click or hover to open)
2. Mic icon (decorative)
3. 6× example query chips
4. Pinned search input (results header)
5. Profile toggle button
6. Parent View toggle button
7. Compare toggle button
8. New search button
9. Compare-row close (✕) button
10. Compare-row search input
11. Profile: budget input
12. Profile: grade input
13. Profile: subject dropdown
14. Profile: country dropdown
15. Profile: degree-level dropdown
16. Profile: Find my matches button
17. Profile: Clear profile button
18. Report: "Report outdated information" toggle link
19. Report: comment textarea
20. Report: Submit report button
21. Per-mini-card: Search this button
22. Per-mini-card: +Shortlist / Remove toggle button
23. Per-shortlist-card: Remove button

## Design freedom notes for the redesigning AI
- The **data and logic are backend-driven and should not be assumed static** — cards render from a JSON API response, so the new UI should treat every value (numbers, badges, source text) as dynamic content, not hardcoded copy.
- Trust signals (Verified/Estimated badge, source citation, updated date) appear on nearly every data card and are a core credibility feature — carry them forward in some form even if visually redesigned.
- The Dream/Realistic/Safe and Best-For-X badges are computed, not manual — keep them tied to real match-score data.
- Nothing here requires accounts/login — profile and shortlist are both local-device-only (localStorage), which the new design should still communicate honestly (e.g. "saved on this device," not "saved to your account").
