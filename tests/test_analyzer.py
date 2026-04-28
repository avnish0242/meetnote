"""
TDD tests for TranscriptAnalyzer.
Written BEFORE analyzer.py — all tests start red, then we implement to green.
"""

import pytest
import json
from unittest.mock import AsyncMock

from server.models import TranscriptEntry
from server.analyzer import TranscriptAnalyzer
from tests.conftest import make_claude_response


# ── Fixtures ────────────────────────────────────────────────────────────────

@pytest.fixture
def analyzer(mock_claude_client):
    return TranscriptAnalyzer(client=mock_claude_client)


def entry(text: str, ts: int = 1000) -> TranscriptEntry:
    return TranscriptEntry(text=text, timestamp=ts)


# ── Happy path ───────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_extracts_explicit_action_item(analyzer, mock_claude_client):
    mock_claude_client.messages.create.return_value = make_claude_response({
        "action_items": [{"assignee": "Alice", "task": "send the report", "deadline": "Friday"}],
        "commitments": [],
    })

    result = await analyzer.analyze([entry("Alice will send the report by Friday")])

    assert len(result.action_items) == 1
    assert result.action_items[0].assignee == "Alice"
    assert result.action_items[0].deadline == "Friday"


@pytest.mark.asyncio
async def test_detects_first_person_commitment(analyzer, mock_claude_client):
    mock_claude_client.messages.create.return_value = make_claude_response({
        "action_items": [],
        "commitments": [{
            "quote": "I'll get that to you before the weekend",
            "interpretation": "speaker will deliver something by end of week",
            "urgency": "medium",
        }],
    })

    result = await analyzer.analyze([entry("I'll get that to you before the weekend")])

    assert len(result.commitments) == 1
    assert result.commitments[0].urgency == "medium"


@pytest.mark.asyncio
async def test_returns_both_items_and_commitments(analyzer, mock_claude_client):
    mock_claude_client.messages.create.return_value = make_claude_response({
        "action_items": [{"assignee": "Bob", "task": "schedule review", "deadline": "not specified"}],
        "commitments": [{"quote": "I can have that done by Tuesday", "interpretation": "delivery by Tuesday", "urgency": "high"}],
    })

    result = await analyzer.analyze([
        entry("Bob will schedule the review"),
        entry("I can have that done by Tuesday"),
    ])

    assert len(result.action_items) == 1
    assert len(result.commitments) == 1


# ── Edge cases ───────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_strips_markdown_fences_from_claude_output(analyzer, mock_claude_client):
    """Claude sometimes wraps JSON in ```json ... ``` despite instructions."""
    payload = {"action_items": [], "commitments": []}
    fenced = f"```json\n{json.dumps(payload)}\n```"

    content_block = __import__('unittest.mock', fromlist=['MagicMock']).MagicMock()
    content_block.text = fenced
    message = __import__('unittest.mock', fromlist=['MagicMock']).MagicMock()
    message.content = [content_block]
    mock_claude_client.messages.create.return_value = message

    result = await analyzer.analyze([entry("No tasks discussed")])

    assert result.action_items == []
    assert result.commitments == []


@pytest.mark.asyncio
async def test_defaults_empty_lists_when_keys_missing(analyzer, mock_claude_client):
    """Claude may omit keys for empty results — we default gracefully."""
    mock_claude_client.messages.create.return_value = make_claude_response({})

    result = await analyzer.analyze([entry("General discussion, no tasks")])

    assert result.action_items == []
    assert result.commitments == []


@pytest.mark.asyncio
async def test_raises_on_unparseable_json(analyzer, mock_claude_client):
    """If Claude returns total garbage, analyzer raises so the API layer can fallback."""
    from server.analyzer import AnalysisError

    content_block = __import__('unittest.mock', fromlist=['MagicMock']).MagicMock()
    content_block.text = "Sorry, I cannot process this request."
    message = __import__('unittest.mock', fromlist=['MagicMock']).MagicMock()
    message.content = [content_block]
    mock_claude_client.messages.create.return_value = message

    with pytest.raises(AnalysisError):
        await analyzer.analyze([entry("some text")])


@pytest.mark.asyncio
async def test_sends_full_transcript_text_to_claude(analyzer, mock_claude_client):
    """Verify the transcript is concatenated and included in the Claude prompt."""
    mock_claude_client.messages.create.return_value = make_claude_response(
        {"action_items": [], "commitments": []}
    )

    entries = [entry("Line one", 1000), entry("Line two", 2000)]
    await analyzer.analyze(entries)

    call_kwargs = mock_claude_client.messages.create.call_args
    prompt_text = call_kwargs.kwargs["messages"][0]["content"]
    assert "Line one" in prompt_text
    assert "Line two" in prompt_text


@pytest.mark.asyncio
async def test_uses_haiku_model_for_speed(analyzer, mock_claude_client):
    """Haiku is the right cost/latency tradeoff for a live meeting tool."""
    mock_claude_client.messages.create.return_value = make_claude_response(
        {"action_items": [], "commitments": []}
    )

    await analyzer.analyze([entry("anything")])

    call_kwargs = mock_claude_client.messages.create.call_args
    assert "haiku" in call_kwargs.kwargs["model"]
