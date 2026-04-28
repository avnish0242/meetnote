# MeetNote

A Chrome extension for Google Meet that captures live captions via DOM scraping and surfaces **action items** and **commitments** — including the informal ones nobody writes down — using a local Claude-powered backend.

> Built in ~3 hours as a take-home. Scope is intentional: one precise feature, fully tested, no broken states.

---

## The problem

Knowledge workers spend 4–6 hours per week in meetings. The highest-cost outcome isn't a bad call — it's a good call where everyone left thinking someone else was handling it. "I'll look into that" is said 30 times a day in remote teams and captured zero times.

Tools like Tactiq, Fireflies, and Otter.ai solve this, but they require a subscription, send your audio to a cloud server, and give you a wall of text to read afterwards. MeetNote is the local, private, focused alternative: no subscription, no audio processing, no cloud storage, one precise output — what did people commit to?

**Who this is for:** Engineering leads and PMs in remote-first teams who run 4+ calls a day and want a frictionless way to capture follow-ups without leaving Google Meet, without paying for another SaaS seat, and without their transcript leaving the machine.

---

## What it does

1. **Injects a panel** into Google Meet — visible alongside the call, never blocking it
2. **Scrapes captions live** using a MutationObserver on the DOM — no Google API, no audio, no permissions beyond what's on screen
3. **Sends the transcript to a local Claude backend** on demand (you control when, no background polling)
4. **Returns action items and commitments** as structured JSON — explicit tasks and implicit first-person promises both captured
5. **Exports clean Markdown** to your clipboard — paste into Notion, Jira, or anywhere else

**Explicit trade-offs made:**
- No speaker attribution (Meet's DOM includes speaker labels in some configs; parsing them was cut for scope — it's the first item on the next-steps list)
- No real-time streaming analysis (on-demand is lower latency for a 3-hour build and avoids 90% of the complexity)
- No cloud backend (local server means zero data leaves your machine, but requires a Python process running)
- Haiku over Sonnet (5–10× faster, ~10× cheaper; for extraction from short text the quality difference is negligible)

**A product detail worth noting — per-meeting transcript isolation:**
The transcript auto-clears when you join a *different* meeting, but persists through page refreshes within the *same* meeting (crash recovery). This is implemented by storing the meeting code from the URL (`meet.google.com/abc-defg-hij`) alongside the transcript and comparing on load. Notes from your 10am call never bleed into your 11am call, and a browser crash mid-meeting doesn't wipe what you've captured. The manual Clear button still exists for when you want to reset within a meeting.

---

## Architecture

```
Browser (Google Meet tab)
└── extension/content.js     ← thin JS client: panel injection + DOM scraping
        │ POST /analyze (JSON)
        ▼
server/main.py (FastAPI · localhost:8000)
└── server/analyzer.py       ← Claude API + prompt + JSON parsing (fully tested)
        │
        ▼
Anthropic API (claude-haiku-4-5)
```

The extension's content script does only what must happen in the browser — DOM scraping and UI rendering. All AI logic lives in Python, backed by a full pytest suite with no real API calls. This split exists because Google Meet's Content Security Policy blocks cross-origin fetch from content scripts to external hosts; the backend sidesteps that constraint and also makes the AI layer independently testable.

The API always returns HTTP 200. If Claude is unavailable, the response is `{"ok": false, "fallback": "<raw transcript>"}`. The extension checks `ok` and renders accordingly — a user mid-meeting never gets a broken or permanently loading state.

---

## Quick start (under 5 minutes)

### 1 — Clone and install

```bash
git clone https://github.com/avnishkumar/meetnote
cd meetnote
python3 -m pip install -r requirements.txt
```

### 2 — Add your API key

```bash
cp .env.example .env
# Edit .env and paste your key — get one at console.anthropic.com → API Keys
```

`.env` contents:
```
ANTHROPIC_API_KEY=sk-ant-your-key-here
```

> `.env` is gitignored and never committed.

### 3 — Start the backend

```bash
uvicorn server.main:app --reload
# → http://localhost:8000
```

### 4 — Load the extension

1. Chrome → `chrome://extensions`
2. Enable **Developer mode** (top-right toggle)
3. **Load unpacked** → select the `extension/` folder
4. Open any Google Meet call
5. Enable captions (CC button in the Meet bottom toolbar)
6. The **MeetNote** panel appears on the right

Hit **Analyze** after a few minutes of conversation. Action items and commitments appear in the panel. Hit **Copy Markdown** to export.

---

## Running tests

No API key required — all Claude calls are mocked.

```bash
python3 -m pytest tests/ -v
```

```
tests/test_analyzer.py::test_extracts_explicit_action_item          PASSED
tests/test_analyzer.py::test_detects_first_person_commitment        PASSED
tests/test_analyzer.py::test_returns_both_items_and_commitments     PASSED
tests/test_analyzer.py::test_strips_markdown_fences_from_claude     PASSED
tests/test_analyzer.py::test_defaults_empty_lists_when_keys_missing PASSED
tests/test_analyzer.py::test_raises_on_unparseable_json             PASSED
tests/test_analyzer.py::test_sends_full_transcript_text_to_claude   PASSED
tests/test_analyzer.py::test_uses_haiku_model_for_speed             PASSED
tests/test_api.py::test_health_returns_200                          PASSED
tests/test_api.py::test_analyze_returns_action_items                PASSED
tests/test_api.py::test_analyze_returns_commitments                 PASSED
tests/test_api.py::test_analyze_falls_back_when_claude_fails        PASSED
tests/test_api.py::test_analyze_falls_back_on_network_error         PASSED
tests/test_api.py::test_analyze_rejects_empty_transcript            PASSED
tests/test_api.py::test_analyze_rejects_missing_transcript_field    PASSED
tests/test_api.py::test_cors_allows_chrome_extension_origin         PASSED

16 passed in 0.58s
```

Tests were written **before** the implementation — TDD meant each Claude-generated function had a failing test waiting for it, which forced specific, testable output rather than vague implementations.

---

## Testing without a real Meet call

```bash
curl -s -X POST http://localhost:8000/analyze \
  -H "Content-Type: application/json" \
  -d '{
    "transcript": [
      {"text": "Alice will send the Q2 report by Friday", "timestamp": 1000},
      {"text": "I'\''ll check with the legal team this week", "timestamp": 2000},
      {"text": "Bob can you schedule the retrospective for next Monday?", "timestamp": 3000}
    ]
  }' | python3 -m json.tool
```

Expected:
```json
{
  "ok": true,
  "result": {
    "action_items": [
      {"assignee": "Alice", "task": "send the Q2 report", "deadline": "Friday"}
    ],
    "commitments": [
      {
        "quote": "I'll check with the legal team this week",
        "interpretation": "speaker will follow up with legal by end of week",
        "urgency": "medium"
      }
    ]
  }
}
```

---

## Claude Code reflection

### The approach that worked: constraints before features

The single most effective prompt pattern was describing the constraint set before asking for code:

> "I need a Chrome extension content script that calls the Claude API, but Google Meet runs a strict CSP that blocks cross-origin fetch from content scripts to external hosts."

That one sentence prevented an entire class of wrong architecture. Claude's first draft without it called the Anthropic API directly from `content.js`. With it, Claude immediately suggested the localhost backend.

### Prompt evolution — the analyzer prompt went through four versions

**v1 (broke):** `"Extract action items and commitments from this meeting transcript and return JSON."`
- Problem: returned narrative prose with JSON embedded in it. `json.loads` failed.

**v2 (broke differently):** Added "return ONLY valid JSON, no explanation."
- Problem: Claude started wrapping the JSON in ` ```json ``` ` fences ~30% of the time. Still broke `json.loads`.

**v3 (partially fixed):** Added "no markdown, no code fences" and moved the constraint to the top of the prompt.
- Problem: still fenced occasionally. Also flagged rhetorical questions ("should we look into that?") as commitments.

**v4 (current — in `analyzer.py`):** Added fence-stripping regex as a code-level defence, tightened commitment detection to first-person signals only ("I'll", "I will", "I can", "let me"), and made the JSON schema explicit with exact field names and types.
- Result: robust across edge cases. The regex is in the codebase as a permanent artifact of a prompt failure — not as dead code, but as a defensive measure that handles known Claude output variance.

### What Claude got right on the first try

| Output | Time saved |
|---|---|
| MutationObserver boilerplate (debounced, subtree) | ~20 min |
| Pydantic model definitions (all four correct) | ~15 min |
| FastAPI CORS middleware + async handler structure | ~15 min |
| pytest fixtures and conftest.py structure | ~10 min |
| The fallback/graceful-degradation pattern | ~20 min |

### Where Claude hallucinated or got it wrong

| Mistake | What happened |
|---|---|
| Suggested `captions.getText()` | Chrome API that does not exist. Pivoted to MutationObserver + `[jsname]` attribute selectors |
| Called Claude API directly in `content.js` | Would fail silently due to Meet's CSP. Moved to Python backend once I gave Claude the constraint |
| JSON in markdown fences | Added fence-stripping regex + moved constraint earlier in prompt |
| Flagged rhetorical questions as commitments | Narrowed prompt to first-person signals only |
| `os.environ["ANTHROPIC_API_KEY"]` at import time | Crashed test runner. Changed to `.get(..., "")` so tests load without credentials |
| `document.execCommand('copy')` | Deprecated, returns false silently. Replaced with `navigator.clipboard.writeText()` |

### The meta-lesson

Claude's highest-value output was the boilerplate that would have taken 30+ minutes to write by hand. Its most dangerous output was confidently wrong — hallucinated APIs, architecture that violates constraints it wasn't told about. The skill isn't prompting; it's knowing which outputs to trust and which to verify before they become bugs in production. For Chrome extension APIs specifically: verify anything Claude suggests against the MDN or Chrome extension docs before implementing it.

---

## Written walkthrough

I'm in a Google Meet call with a colleague. The MeetNote panel injected automatically on the right when I loaded the extension — no setup mid-call. Captions are being captured live: "15 lines captured."

The conversation: someone explains that a task was due Monday but got extended by two days due to resource availability, and they'll try to complete it by Wednesday, with Phase Two by Friday.

I hit **Analyze**. Two seconds later the panel shows:

> *Task completion deadline discussion and extension from Monday to Wednesday due to resource constraints.*

**Action Items**
- **Speaker**: Complete this exercise _(Wednesday)_
- **Speaker**: Complete Phase Two of the exercise _(Friday)_

**Commitments**
> "I'll try my best to complete it by Wednesday"
→ Will attempt to complete the exercise by Wednesday [HIGH]

> "I will also see if I can complete Phase Two of it by Friday"
→ Will attempt to complete Phase Two by Friday [MEDIUM]

The summary at the top is what you read first — one sentence telling you what the meeting was about before you look at the details. The HIGH/MEDIUM urgency distinction matters: "I'll try my best" is more committed than "I will also see if I can." Claude gets that distinction right because the prompt targets the specific language patterns, not a generic "promises" heuristic.

Assignee shows "Speaker" because Meet's caption DOM doesn't reliably include speaker names in this configuration. That's a known limitation — speaker attribution is item #1 on the next-steps list.

I hit **Copy Markdown**:

```markdown
## MeetNote — 2026-04-29

> Task completion deadline discussion and extension from Monday to Wednesday.

### Action Items
- [ ] **Speaker**: Complete this exercise _(Wednesday)_
- [ ] **Speaker**: Complete Phase Two of the exercise _(Friday)_

### Commitments Detected
> "I'll try my best to complete it by Wednesday"
  → Will attempt to complete the exercise by Wednesday [high urgency]

> "I will also see if I can complete Phase Two of it by Friday"
  → Will attempt to complete Phase Two by Friday [medium urgency]

---
> Generated by MeetNote · powered by Claude
```

Paste into Notion, Jira, or a Slack message. Total time from "call ends" to "notes posted": under 5 seconds.

If the backend is down or the API call fails, the panel shows the raw transcript instead of a spinner. A user mid-meeting always gets something — even if it's just their own words back.

---

## What I'd build next

**1. Speaker attribution** (highest product value)
Meet's DOM includes speaker name elements in some configurations (`[jsname="r4nke"]`). Parsing them gives `@Alice: "I'll send that over"` instead of the current `unknown` assignee. This makes the action item list immediately usable without cleanup.

**2. Deadline normalisation**
Convert "by Friday", "EOW", "next sprint" to ISO dates. Claude can do this in the same pass — add a `deadline_iso` field alongside the human-readable `deadline`. At the end of the week, surface a digest: "You made 7 commitments. 3 are due by Friday."

**3. Settings popup**
Move the API key out of the terminal env var into `chrome.storage.sync` with an options page. Also make the server URL configurable — a team could run the backend on a shared machine and all point their extensions at it, turning this into a team tool instead of a solo one.

**4. Prompt caching**
The system prompt is static across every call. Wrapping it in Anthropic's `cache_control` headers cuts latency and cost on the repeated analyses during a long meeting. Relevant when a meeting runs 60+ minutes and users hit Analyze multiple times.

---

## Known limitations (honest)

- **DOM selector stability**: `[jsname="tgaKEf"]` was verified in 2024–2025 but Google doesn't document `jsname` values. The extension falls through a selector list before reporting failure. If Meet updates, this is the first thing to check.
- **Local server requirement**: The backend must be running on the same machine as the browser. Not a dealbreaker for technical users; would need a settings popup to be usable by a broader audience.
- **No speaker diarisation**: Identifying who said what from the caption DOM alone requires Meet to include speaker labels in the caption element, which it does inconsistently. Audio-based diarisation is explicitly out of scope.
- **Caption quality**: MeetNote is only as accurate as Google's caption engine. Bad captions → missed or garbled commitments.

---

## Project structure

```
meetnote/
├── extension/
│   ├── manifest.json    # Chrome MV3 manifest
│   ├── content.js       # Panel injection, MutationObserver caption scraper, API client
│   └── styles.css       # Panel styles (Catppuccin dark theme)
├── server/
│   ├── main.py          # FastAPI app: /health, /analyze
│   ├── analyzer.py      # TranscriptAnalyzer: Claude call + fence-strip + JSON parse
│   └── models.py        # Pydantic models: request/response validation
├── tests/
│   ├── conftest.py      # Shared mock Claude client fixture
│   ├── test_analyzer.py # Unit tests (written before implementation)
│   └── test_api.py      # Integration tests for FastAPI endpoints
├── requirements.txt
├── pytest.ini
└── CLAUDE.md            # Claude Code project context + AI reflection
```

---

> Built with Claude Code · inference via Anthropic claude-haiku-4-5
 rev