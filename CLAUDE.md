# CLAUDE.md — MeetNote

This file is read automatically by Claude Code when you open this project. It documents the architecture, dev workflow, and a detailed account of how Claude Code was used — including what worked, what broke, and what required human intervention.

---

## What this project is

A Chrome extension + Python backend that captures Google Meet captions via DOM scraping and uses Claude to extract **action items** and **commitments** from the transcript. The extension is a thin JS client; all AI logic lives in a FastAPI server that is fully unit-tested with mocked Claude calls.

Built in ~3 hours as a product-engineer take-home. Scope is one precise feature done well.

---

## Commands

```bash
# Add your API key once (gitignored)
cp .env.example .env   # then paste your key inside .env

# Run the backend (key loaded automatically from .env)
uvicorn server.main:app --reload

# Run all tests (no API key needed)
python3 -m pytest tests/ -v

# Smoke-test the API
curl -s -X POST http://localhost:8000/analyze \
  -H "Content-Type: application/json" \
  -d '{"transcript":[{"text":"I will send the report by Friday","timestamp":1000}]}' \
  | python3 -m json.tool
```

Extension: Chrome → `chrome://extensions` → Developer mode → Load unpacked → `extension/`

---

## Architecture decisions

**Why Python backend, not fetch in content.js?**
Google Meet runs a strict Content Security Policy blocking cross-origin fetch from content scripts to external hosts. A localhost backend sidesteps this. Secondary benefit: Python AI logic is fully testable with mocked clients; a content script is not.

**Why `[jsname]` attribute selectors, not class names?**
Meet's UI is built with compiled, obfuscated class names that change frequently. `jsname` attributes are set by engineers and are more stable across Meet versions. Multiple selectors are tried in order.

**Why Haiku, not Sonnet?**
This is a live-meeting tool — latency matters more than quality on a well-scoped extraction task. Haiku is 5–10× faster and ~10× cheaper. The test suite asserts the model string contains "haiku" to prevent accidental upgrades.

**Why `ok=False` + `fallback` instead of HTTP 500?**
A user mid-meeting who hits Analyze and gets a broken state is worse than getting their raw transcript back. The API always returns 200; the extension checks `ok` and renders accordingly. Never a loading spinner that never resolves.

---

## How Claude Code was used

### Claude Code settings that mattered

- **Extended thinking off** for implementation tasks — it added latency without improving code correctness on specific, well-bounded tasks like "implement this Pydantic model" or "write a FastAPI handler". Extended thinking was useful for high-level architecture questions ("what are the failure modes of this approach?").
- **`/clear` between context switches** — switching from "write the extension content.js" to "now write the Python server" with stale context caused Claude to carry over wrong assumptions (e.g., it tried to call the Anthropic API from `content.js` in the second pass because that was the established pattern from the first). Clearing context between layers prevented this.
- **Providing file contents, not descriptions** — "here is the current `models.py`, now write the corresponding test" produced much tighter output than "write tests for a Pydantic model that has these fields". Claude could see the exact type signatures.
- **TDD as a prompt constraint** — writing the test first and then asking Claude to implement the function produced tighter, more correct output than open-ended feature requests. The test is a precise specification; prose is not.

### The prompt that worked (and its evolution)

The analyzer prompt in `server/analyzer.py` went through four iterations:

**v1 — broke:**
```
Extract action items and commitments from this meeting transcript and return JSON.
```
Claude returned narrative prose with JSON embedded in sentences. `json.loads` failed.

**v2 — broke differently:**
```
Extract action items and commitments. Return ONLY valid JSON, no explanation.
```
Claude started wrapping JSON in ` ```json ``` ` fences ~30% of the time. Still broke `json.loads`.

**v3 — partially fixed:**
```
Return ONLY valid JSON — no markdown, no explanation, no code fences.
[schema definition]
```
Fencing stopped but a new problem: Claude flagged rhetorical questions ("should we look into that?") as commitments because the prompt said "promises or agrees to deliver." Technically correct, wrong for the use case.

**v4 — current (in `_PROMPT_TEMPLATE`):**
```
You are a meeting assistant. Analyze this transcript and return ONLY valid JSON —
no markdown, no explanation, no code fences.

[...]
commitments: first-person statements where someone promises or agrees to deliver
something, even informally. Look for: "I'll", "I will", "I can", "let me", "I'll check".
Ignore rhetorical questions ("should we look into that?") and third-party observations.
[...]
```
Plus a fence-stripping regex in `_parse()` as a code-level defence against known Claude output variance.

**Lesson:** "Return JSON" is not a specification. The prompt is code — it needs the same precision as the Pydantic model it's feeding.

### What Claude got right on the first pass

| Component | Time saved |
|---|---|
| MutationObserver boilerplate (debounced, subtree) | ~20 min |
| Pydantic model definitions (all four, correct types) | ~15 min |
| FastAPI CORS middleware + async handler structure | ~15 min |
| pytest fixtures, conftest.py, AsyncMock wiring | ~10 min |
| The fallback/graceful-degradation pattern in main.py | ~20 min |

Total: ~80 minutes of mechanical code that would have been correct on any first pass but slow to write.

### Where Claude got it wrong

**Hallucinated APIs** — most dangerous failure mode
Claude suggested `captions.getText()` — a Chrome API that does not exist. It was confident and specific. Rule: any Chrome extension API Claude suggests should be verified in the MDN or Chrome extension docs before implementing.

**Architecture without constraint awareness**
The first `content.js` Claude generated called the Anthropic API directly via `fetch`. This fails silently in Meet due to CSP. Claude didn't know about the constraint until I told it — the fix was immediate once I added it to the prompt.

**JSON output format drift**
`json.loads` broke on ` ```json ``` ` fences despite the prompt saying not to. Fixed at two levels: prompt instruction moved earlier + fence-stripping regex in `_parse()`. The regex is a permanent artifact of this failure.

**Commitment detection over-triggering**
Initial prompt: "promise or agrees to deliver". Claude flagged "should we look into that?" as a commitment. Fixed by tightening to first-person signals only.

**Import-time env var crash**
First test suite called `os.environ["ANTHROPIC_API_KEY"]` at module import time. This crashes the test runner in environments without the key (CI, code review). Changed to `os.environ.get(..., "")` — key validates at first real API call.

**Deprecated clipboard API**
`document.execCommand('copy')` returns `false` silently in modern Chrome. Claude used it. Replaced with `navigator.clipboard.writeText()`.

### The debugging session — what actually happened after initial build

The initial build passed all 16 tests but failed in the real Meet environment. This is where Claude Code earned its keep as a pair debugger, not just a scaffolder.

**DOM selector mismatch (3 iterations)**
The `[jsname="tgaKEf"]` selector that Claude suggested (and that worked in 2024 builds) didn't match the current Meet DOM. Claude's initial fix attempt — adding `[aria-live="polite"]` selectors — was technically correct but wrong in context: it matched Meet's *system announcements* (mic status, join alerts) not caption text. I had to understand *why* aria-live was wrong and redirect Claude to a position-based fallback that reads mutation targets in the lower viewport. Claude generated the `findCaptionInMutation()` function once I described the constraint precisely.

**Extension context invalidation**
After reloading the extension without refreshing the Meet tab, the MutationObserver kept firing with a dead chrome API context, throwing "Extension context invalidated." Claude's first fix (`contextAlive()` using `chrome.runtime.id`) was the right pattern but missed the initial `chrome.storage.local.get` call at boot. Required two iterations to guard all chrome API callsites.

**System message filtering cascade**
Each iteration of the selector fix exposed new categories of leaked text: notification popups, Material Design icon names (`arrow_downward`, `mic_none`), UI labels. Claude generated the filter patterns quickly once I gave it examples, but I had to identify the examples by looking at what the panel was actually capturing — Claude couldn't see the DOM.

**Silent error swallowing**
"Claude unavailable" in the panel with no useful information was a missing `logger.error()` call. Once I added logging, the actual error was clear immediately: account had no API credits. Claude had generated a catch-all `except` block (correct for the no-broken-states requirement) but without logging. This cost 20 minutes of debugging time that a single log line would have prevented.

**The debugging pattern that worked**
Describe the symptom + what you've already ruled out. "The panel shows 'Claude unavailable' — server is running (200 OK), key is in .env, curl hits the endpoint — what's getting swallowed?" produced the right fix immediately. Vague bug reports ("it doesn't work") produced irrelevant suggestions.

### The meta-lesson

Claude compressed 80+ minutes of boilerplate writing into ~10 minutes of prompt iteration. Its failure modes were: hallucinated APIs (confident and specific, easy to miss), architecture decisions made without knowing the constraint set, prompt outputs that looked correct but broke downstream, and fixes that were locally correct but missed adjacent callsites. Calibrating trust means: trust the boilerplate, verify the APIs, own the architecture, and treat the prompt as code that needs to be tested.

---

## Test strategy

| Layer | File | What's tested |
|---|---|---|
| Unit | `tests/test_analyzer.py` | `_parse()` edge cases, Claude mock responses, model selection |
| Integration | `tests/test_api.py` | FastAPI endpoints: happy paths, fallback, validation, CORS |

All tests run against a mocked Anthropic client (`conftest.py`). No real API calls. `asyncio_mode = auto` in `pytest.ini` — no `@pytest.mark.asyncio` needed on individual tests.

Tests were written before implementation. Each test was the specification Claude implemented against.

---

## What I'd build next (prioritised)

1. **Speaker attribution** — Parse `[jsname="r4nke"]` speaker label elements where Meet includes them. Gives `@Alice: "I'll send that over"` instead of `unknown`.
2. **Deadline normalisation** — Add `deadline_iso` field alongside `deadline`. Use Claude to convert "by Friday" → `2026-05-01`. Surface a weekly digest.
3. **Settings popup** — `chrome.storage.sync` + options page. Removes the env var requirement and makes the backend URL configurable for team use.
4. **Prompt caching** — The system prompt is static. Anthropic's `cache_control` headers cut latency and cost on repeated analyses during long meetings.
