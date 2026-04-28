from __future__ import annotations

import json
import re
from typing import Optional
import anthropic

from server.models import AnalysisResult, ActionItem, Commitment, TranscriptEntry


class AnalysisError(Exception):
    """Raised when Claude returns unparseable output."""


_PROMPT_TEMPLATE = """\
You are a meeting assistant. Analyze this transcript and return ONLY valid JSON — \
no markdown, no explanation, no code fences.

Extract three things:
1. summary: one sentence (max 20 words) describing what the meeting was about.
2. action_items: explicit tasks where someone is assigned to do something (who, what, by when).
3. commitments: first-person statements where someone promises or agrees to deliver something, \
even informally. Look for: "I'll", "I will", "I can", "let me", "I'll check", "I'll send". \
Ignore rhetorical questions ("should we look into that?") and third-party observations.

Transcript:
---
{transcript}
---

Return this exact JSON structure:
{{
  "summary": "one sentence about what was discussed",
  "action_items": [
    {{"assignee": "name or 'unknown'", "task": "...", "deadline": "... or 'not specified'"}}
  ],
  "commitments": [
    {{"quote": "exact words from transcript", "interpretation": "what was promised", "urgency": "high|medium|low"}}
  ]
}}"""


class TranscriptAnalyzer:
    def __init__(self, client: Optional[anthropic.AsyncAnthropic] = None):
        # Accept an injected client so unit tests can pass a mock without real credentials.
        self._client = client or anthropic.AsyncAnthropic()

    async def analyze(self, entries: list[TranscriptEntry]) -> AnalysisResult:
        transcript_text = "\n".join(e.text for e in entries)
        prompt = _PROMPT_TEMPLATE.format(transcript=transcript_text)

        message = await self._client.messages.create(
            model="claude-haiku-4-5-20251001",
            max_tokens=1024,
            messages=[{"role": "user", "content": prompt}],
        )

        raw = message.content[0].text.strip()
        return self._parse(raw)

    def _parse(self, raw: str) -> AnalysisResult:
        # Strip markdown fences Claude sometimes adds despite instructions
        cleaned = re.sub(r"^```(?:json)?\s*", "", raw, flags=re.MULTILINE)
        cleaned = re.sub(r"\s*```$", "", cleaned, flags=re.MULTILINE).strip()

        try:
            data = json.loads(cleaned)
        except json.JSONDecodeError as exc:
            raise AnalysisError(f"Claude returned non-JSON output: {raw!r}") from exc

        return AnalysisResult(
            summary=data.get("summary"),
            action_items=[ActionItem(**item) for item in data.get("action_items", [])],
            commitments=[Commitment(**c) for c in data.get("commitments", [])],
        )
