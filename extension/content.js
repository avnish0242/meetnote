// MeetNote — content.js (thin client)
// All AI logic lives in the Python backend at localhost:8000.
// This script handles: panel injection, DOM caption scraping, storage, UI rendering.

'use strict';

const API_BASE = 'http://localhost:8000';

let transcript = [];
let lastResult = null;
let observer = null;
let debounceTimer = null;

// Extract the unique meeting code from the URL (e.g. "abc-defg-hij").
function meetingCode() {
  const m = location.pathname.match(/\/([a-z]+-[a-z]+-[a-z]+)/i);
  return m ? m[1] : location.pathname;
}

// Restore transcript from storage — but only if it belongs to THIS meeting.
// Different meeting code = auto-clear, so notes from a previous call never
// bleed into the current one. Same-meeting reload keeps the transcript (crash recovery).
try {
  chrome.storage.local.get(['meetnote_transcript', 'meetnote_meeting'], (data) => {
    const sameMeeting = data.meetnote_meeting === meetingCode();
    if (sameMeeting && Array.isArray(data.meetnote_transcript)) {
      transcript = data.meetnote_transcript;
    } else if (!sameMeeting && data.meetnote_transcript) {
      chrome.storage.local.remove(['meetnote_transcript', 'meetnote_meeting']);
    }
    injectPanel();
    startCaptionObserver();
  });
} catch {
  // Extension context already invalid on inject — tab needs a manual refresh.
  injectPanel();
  startCaptionObserver();
}

// ── Panel ────────────────────────────────────────────────────────────────────

function injectPanel() {
  if (document.getElementById('meetnote-panel')) return;

  const panel = document.createElement('div');
  panel.id = 'meetnote-panel';
  panel.innerHTML = `
    <div id="mn-header">
      <span id="mn-title">MeetNote</span>
      <button id="mn-collapse" title="Collapse">−</button>
    </div>
    <div id="mn-body">
      <div id="mn-status">Waiting for captions…</div>
      <div id="mn-transcript"></div>
      <div id="mn-actions">
        <button id="mn-refresh" title="Manually scrape current caption">Refresh</button>
        <button id="mn-analyze">Analyze</button>
        <button id="mn-clear">Clear</button>
      </div>
      <div id="mn-output"></div>
      <button id="mn-copy" style="display:none">Copy Markdown</button>
    </div>
  `;
  document.body.appendChild(panel);

  document.getElementById('mn-refresh').addEventListener('click', scrapeCurrentCaption);
  document.getElementById('mn-analyze').addEventListener('click', requestAnalysis);
  document.getElementById('mn-clear').addEventListener('click', clearTranscript);
  document.getElementById('mn-copy').addEventListener('click', copyToClipboard);
  document.getElementById('mn-collapse').addEventListener('click', toggleCollapse);

  updateTranscriptUI();
}

// ── Caption Scraping ─────────────────────────────────────────────────────────

// jsname selectors are more stable than class names across Meet UI updates.
// DO NOT use [aria-live] selectors — Meet uses aria-live for system announcements
// (mic status, join alerts, panel state) which are NOT caption text.
const CAPTION_SELECTORS = [
  '[jsname="tgaKEf"]',       // caption text span (2024–2025)
  '[jsname="YSxPC"]',        // caption wrapper (alternate)
  '[jsname="tgaKEf"] span',  // nested span variant
  '[jscontroller="SS8YOc"]', // controller-based (some 2025 builds)
  '.a4cQT span',             // class fallback (2024 builds)
  '.CNusmb span',            // class fallback (older builds)
];

// Meet's aria-live regions broadcast system events that look like text but aren't speech.
// Filter these out even if a selector accidentally matches them.
const SYSTEM_MSG_PATTERNS = [
  /^You (have |are )/i,
  /joined the call/i,
  /microphone is (on|off)/i,
  /camera is (on|off)/i,
  /hand is (raised|lowered)/i,
  /wants to join/i,
  /panel is (open|closed)/i,
  /^mic_none/i,
  /MacBook (Pro|Air) Microphone/i,
  /^\s*[\w\s]+ is (presenting|speaking)\s*$/i,
  // Material Design icon names that leak into aria text
  /arrow_downward/i,
  /arrow_upward/i,
  /jump to bottom/i,
  // Meet notification popup text
  /Receive desktop notifications/i,
  /Allowing notifications lets Meet/i,
  /Not now.*Allow notifications/i,
  // Meet UI labels that aren't speech
  /^You\s*$/i,
  /^(Hello\.?\s*)?arrow_/i,
];

function isSystemMessage(text) {
  return SYSTEM_MSG_PATTERNS.some(p => p.test(text));
}

function findCaptionEl() {
  for (const sel of CAPTION_SELECTORS) {
    const el = document.querySelector(sel);
    if (el && el.textContent.trim() && !isSystemMessage(el.textContent.trim())) return el;
  }
  return null;
}

// Called by the Refresh button — shows debug info in status bar if nothing found.
function scrapeCurrentCaption() {
  const el = findCaptionEl();
  if (el) {
    appendToTranscript(el.textContent.trim());
    updateStatus(`Captured via: ${el.getAttribute('jsname') || el.className || el.tagName}`);
  } else {
    updateStatus('No captions found. Enable CC in Meet (bottom toolbar), then click Refresh.');
    console.debug('[MeetNote] Selectors tried:', CAPTION_SELECTORS);
    // Log any jsname elements in the caption overlay area for selector discovery.
    document.querySelectorAll('[jsname]').forEach(el => {
      if (el.textContent.trim().length > 10) {
        console.debug('[MeetNote] jsname candidate:', el.getAttribute('jsname'), '→', el.textContent.trim().slice(0, 60));
      }
    });
  }
}

// Caption text is speech-like: >20 chars, multiple words, not a system event.
function isSpeechText(text) {
  if (!text || text.length < 20) return false;
  if (isSystemMessage(text)) return false;
  return text.trim().split(/\s+/).length >= 3;
}

// Fallback: scan the mutation's changed node and its ancestors for speech-like
// text positioned in the lower half of the viewport (where Meet renders captions).
function findCaptionInMutation(mutations) {
  for (const m of mutations) {
    const node = m.type === 'characterData' ? m.target.parentElement : m.target;
    if (!node || typeof node.getBoundingClientRect !== 'function') continue;
    const rect = node.getBoundingClientRect();
    if (rect.top < window.innerHeight * 0.45) continue; // captions live in lower half
    const text = node.textContent?.trim();
    if (isSpeechText(text)) {
      // Log discovered selector so we can add it to CAPTION_SELECTORS next time.
      const jsname = node.closest?.('[jsname]')?.getAttribute('jsname');
      if (jsname) console.info('[MeetNote] caption jsname discovered:', jsname);
      return text;
    }
  }
  return null;
}

// Returns false when the extension has been reloaded and chrome APIs are gone.
function contextAlive() {
  try { return !!chrome.runtime.id; } catch { return false; }
}

// Debounced at 500ms — MutationObserver fires on every DOM change, not just new words.
function startCaptionObserver() {
  if (observer) observer.disconnect();
  observer = new MutationObserver((mutations) => {
    if (!contextAlive()) { observer.disconnect(); return; }
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!contextAlive()) { observer.disconnect(); return; }
      // Primary: try known selectors.
      const el = findCaptionEl();
      if (el) { appendToTranscript(el.textContent.trim()); return; }
      // Fallback: detect caption text by viewport position + speech shape.
      const text = findCaptionInMutation(mutations);
      if (text) appendToTranscript(text);
    }, 500);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
}

// ── Transcript ───────────────────────────────────────────────────────────────

function appendToTranscript(text) {
  if (!text) return;
  const last = transcript.length > 0 ? transcript[transcript.length - 1].text : '';
  if (last === text) return;
  // Caption element grows word-by-word — if new text starts with the last
  // captured line, update in place rather than adding a duplicate growing entry.
  if (text.startsWith(last) && last.length > 0) {
    transcript[transcript.length - 1] = { text, timestamp: Date.now() };
  } else {
    transcript.push({ text, timestamp: Date.now() });
  }
  try {
    chrome.storage.local.set({ meetnote_transcript: transcript, meetnote_meeting: meetingCode() });
  } catch { /* context gone */ }
  updateTranscriptUI();
}

function clearTranscript() {
  transcript = [];
  lastResult = null;
  chrome.storage.local.remove(['meetnote_transcript', 'meetnote_meeting']);
  document.getElementById('mn-output').innerHTML = '';
  document.getElementById('mn-copy').style.display = 'none';
  updateTranscriptUI();
}

function updateTranscriptUI() {
  const el = document.getElementById('mn-transcript');
  if (!el) return;
  if (transcript.length === 0) {
    el.innerHTML = '';
    updateStatus('Waiting for captions…');
    return;
  }
  updateStatus(`${transcript.length} line(s) captured`);
  el.innerHTML = transcript.slice(-6).map(e => `<p class="mn-caption">${esc(e.text)}</p>`).join('');
  el.scrollTop = el.scrollHeight;
}

function updateStatus(msg) {
  const el = document.getElementById('mn-status');
  if (el) el.textContent = msg;
}

function toggleCollapse() {
  const body = document.getElementById('mn-body');
  const btn = document.getElementById('mn-collapse');
  if (!body) return;
  const hidden = body.style.display === 'none';
  body.style.display = hidden ? 'flex' : 'none';
  btn.textContent = hidden ? '−' : '+';
}

// ── API Call (Python backend) ─────────────────────────────────────────────────

async function requestAnalysis() {
  if (transcript.length === 0) { updateStatus('Nothing to analyze yet.'); return; }

  const outputEl = document.getElementById('mn-output');
  document.getElementById('mn-copy').style.display = 'none';
  outputEl.innerHTML = '<p class="mn-loading">Analyzing…</p>';

  try {
    // Content scripts can call localhost when host_permissions includes http://localhost:8000/*
    const res = await fetch(`${API_BASE}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript }),
    });

    if (!res.ok) throw new Error(`Server error ${res.status}`);

    const data = await res.json();

    if (data.ok) {
      lastResult = data.result;
      renderResult(data.result);
      document.getElementById('mn-copy').style.display = 'block';
    } else {
      outputEl.innerHTML = `<p class="mn-error">Claude unavailable — raw notes:</p><pre class="mn-raw">${esc(data.fallback || '')}</pre>`;
    }
  } catch (err) {
    outputEl.innerHTML = `<p class="mn-error">Could not reach MeetNote server.<br>Run: <code>uvicorn server.main:app</code></p>`;
  }
}

function renderResult(result) {
  const outputEl = document.getElementById('mn-output');
  let html = '';

  if (result.summary) {
    html += `<p class="mn-summary">${esc(result.summary)}</p>`;
  }

  const items = result.action_items || [];
  if (items.length) {
    html += '<h4>Action Items</h4><ul>';
    items.forEach(i => {
      const assignee = i.assignee === 'unknown' ? 'Speaker' : esc(i.assignee);
      html += `<li><strong>${assignee}</strong>: ${esc(i.task)} <em class="mn-deadline">(${esc(i.deadline)})</em></li>`;
    });
    html += '</ul>';
  } else {
    html += '<p class="mn-muted">No action items detected.</p>';
  }

  const commits = result.commitments || [];
  if (commits.length) {
    html += '<h4>Commitments</h4>';
    commits.forEach(c => {
      html += `
        <div class="mn-commitment mn-urgency-${esc(c.urgency)}">
          <blockquote>"${esc(c.quote)}"</blockquote>
          <p>→ ${esc(c.interpretation)} <span class="mn-badge">${esc(c.urgency)}</span></p>
        </div>`;
    });
  }

  if (!items.length && !commits.length) {
    html = '<p class="mn-muted">No commitments or action items found.</p>';
  }

  outputEl.innerHTML = html;
}

// ── Markdown Export ──────────────────────────────────────────────────────────

function copyToClipboard() {
  if (!lastResult) return;
  const date = new Date().toISOString().split('T')[0];
  let md = `## MeetNote — ${date}\n\n`;

  if (lastResult.summary) {
    md += `> ${lastResult.summary}\n\n`;
  }

  (lastResult.action_items || []).forEach(i => {
    if (!md.includes('### Action Items')) md += '### Action Items\n';
    const assignee = i.assignee === 'unknown' ? 'Speaker' : i.assignee;
    md += `- [ ] **${assignee}**: ${i.task} _(${i.deadline})_\n`;
  });

  const commits = lastResult.commitments || [];
  if (commits.length) {
    md += '\n### Commitments Detected\n';
    commits.forEach(c => { md += `> "${c.quote}"\n  → ${c.interpretation} [${c.urgency} urgency]\n\n`; });
  }

  md += '\n---\n> Generated by MeetNote · powered by Claude';
  navigator.clipboard.writeText(md).then(() => {
    const btn = document.getElementById('mn-copy');
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy Markdown'; }, 2000);
  });
}

// ── Utility ──────────────────────────────────────────────────────────────────

function esc(str) {
  const d = document.createElement('div');
  d.appendChild(document.createTextNode(String(str ?? '')));
  return d.innerHTML;
}
