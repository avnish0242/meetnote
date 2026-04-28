// MeetNote — content.js (thin client)
// All AI logic lives in the Python backend at localhost:8000.
// This script handles: panel injection, DOM caption scraping, storage, UI rendering.

'use strict';

const API_BASE = 'http://localhost:8000';

let transcript = [];
let lastResult = null;
let observer = null;
let debounceTimer = null;

// Restore transcript from storage (crash recovery), then boot the panel.
chrome.storage.local.get('meetnote_transcript', (data) => {
  if (data.meetnote_transcript && Array.isArray(data.meetnote_transcript)) {
    transcript = data.meetnote_transcript;
  }
  injectPanel();
  startCaptionObserver();
});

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
// Multiple selectors tried in order — Meet's DOM shifts between versions.
const CAPTION_SELECTORS = [
  '[jsname="tgaKEf"]',         // caption text span (2024–2025)
  '[jsname="YSxPC"]',          // caption wrapper (alternate)
  '[jsname="tgaKEf"] span',    // nested span variant
  '[jscontroller="SS8YOc"]',   // controller-based (some 2025 builds)
  '[aria-live="polite"] span', // ARIA-based: most version-stable fallback
  '[aria-live="polite"]',      // ARIA container itself
  '.a4cQT span',               // class fallback (2024 builds)
  '.CNusmb span',              // class fallback (older builds)
];

function findCaptionEl() {
  for (const sel of CAPTION_SELECTORS) {
    const el = document.querySelector(sel);
    if (el && el.textContent.trim()) return el;
  }
  return null;
}

// Called by the Refresh button — shows debug info in status bar if nothing found.
function scrapeCurrentCaption() {
  const el = findCaptionEl();
  if (el) {
    appendToTranscript(el.textContent.trim());
    updateStatus(`Captured via: ${el.tagName.toLowerCase()}${el.className ? '.' + el.className.split(' ')[0] : ''}`);
  } else {
    // Try to find any caption-like element to help diagnose selector mismatch.
    const ariaLive = document.querySelector('[aria-live]');
    const hint = ariaLive
      ? `Found aria-live="${ariaLive.getAttribute('aria-live')}" but no text — are captions on?`
      : 'No caption element found. Enable CC in Meet, then click Refresh.';
    updateStatus(hint);
    console.debug('[MeetNote] Tried selectors:', CAPTION_SELECTORS);
    console.debug('[MeetNote] aria-live elements on page:', document.querySelectorAll('[aria-live]'));
  }
}

// Debounced at 500ms — MutationObserver fires on every DOM change, not just new words.
function startCaptionObserver() {
  if (observer) observer.disconnect();
  observer = new MutationObserver(() => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const el = findCaptionEl();
      if (el && el.textContent.trim()) appendToTranscript(el.textContent.trim());
    }, 500);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
}

// ── Transcript ───────────────────────────────────────────────────────────────

function appendToTranscript(text) {
  if (transcript.length > 0 && transcript[transcript.length - 1].text === text) return;
  transcript.push({ text, timestamp: Date.now() });
  chrome.storage.local.set({ meetnote_transcript: transcript });
  updateTranscriptUI();
}

function clearTranscript() {
  transcript = [];
  lastResult = null;
  chrome.storage.local.remove('meetnote_transcript');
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

  const items = result.action_items || [];
  if (items.length) {
    html += '<h4>Action Items</h4><ul>';
    items.forEach(i => {
      html += `<li><strong>${esc(i.assignee)}</strong>: ${esc(i.task)} <em class="mn-deadline">(${esc(i.deadline)})</em></li>`;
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

  (lastResult.action_items || []).forEach(i => {
    if (!md.includes('### Action Items')) md += '### Action Items\n';
    md += `- [ ] **${i.assignee}**: ${i.task} _(${i.deadline})_\n`;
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
