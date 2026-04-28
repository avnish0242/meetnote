"""
TDD tests for FastAPI endpoints.
Written BEFORE main.py — tests start red, then main.py makes them green.
"""

import pytest
import pytest_asyncio
from unittest.mock import AsyncMock, patch
from httpx import AsyncClient, ASGITransport

from server.models import AnalysisResult, ActionItem, Commitment, AnalyzeResponse
from server.analyzer import AnalysisError


@pytest.fixture
def app():
    from server.main import app
    return app


@pytest_asyncio.fixture
async def client(app):
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as ac:
        yield ac


# ── /health ──────────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_health_returns_200(client):
    response = await client.get("/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


# ── /analyze happy paths ─────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_analyze_returns_action_items(client):
    mock_result = AnalysisResult(
        action_items=[ActionItem(assignee="Alice", task="send report", deadline="Friday")],
        commitments=[],
    )

    with patch("server.main.analyzer.analyze", new=AsyncMock(return_value=mock_result)):
        response = await client.post("/analyze", json={
            "transcript": [{"text": "Alice will send the report by Friday", "timestamp": 1000}]
        })

    assert response.status_code == 200
    body = AnalyzeResponse(**response.json())
    assert body.ok is True
    assert len(body.result.action_items) == 1
    assert body.result.action_items[0].assignee == "Alice"


@pytest.mark.asyncio
async def test_analyze_returns_commitments(client):
    mock_result = AnalysisResult(
        action_items=[],
        commitments=[Commitment(
            quote="I'll get that to you by Monday",
            interpretation="speaker will deliver by Monday",
            urgency="high",
        )],
    )

    with patch("server.main.analyzer.analyze", new=AsyncMock(return_value=mock_result)):
        response = await client.post("/analyze", json={
            "transcript": [{"text": "I'll get that to you by Monday", "timestamp": 2000}]
        })

    assert response.status_code == 200
    body = AnalyzeResponse(**response.json())
    assert body.ok is True
    assert body.result.commitments[0].urgency == "high"


# ── /analyze fallback behavior ────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_analyze_falls_back_when_claude_fails(client):
    """When analyzer raises AnalysisError, API returns ok=False with raw fallback."""
    with patch("server.main.analyzer.analyze", new=AsyncMock(side_effect=AnalysisError("bad json"))):
        response = await client.post("/analyze", json={
            "transcript": [{"text": "some meeting text", "timestamp": 1000}]
        })

    assert response.status_code == 200  # never a 500 — extension must always get something
    body = AnalyzeResponse(**response.json())
    assert body.ok is False
    assert body.fallback is not None
    assert "some meeting text" in body.fallback


@pytest.mark.asyncio
async def test_analyze_falls_back_on_network_error(client):
    with patch("server.main.analyzer.analyze", new=AsyncMock(side_effect=Exception("network timeout"))):
        response = await client.post("/analyze", json={
            "transcript": [{"text": "anything", "timestamp": 1000}]
        })

    assert response.status_code == 200
    body = AnalyzeResponse(**response.json())
    assert body.ok is False


# ── /analyze validation ───────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_analyze_rejects_empty_transcript(client):
    response = await client.post("/analyze", json={"transcript": []})
    assert response.status_code == 422  # Pydantic validation error


@pytest.mark.asyncio
async def test_analyze_rejects_missing_transcript_field(client):
    response = await client.post("/analyze", json={})
    assert response.status_code == 422


# ── CORS ─────────────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_cors_allows_chrome_extension_origin(client):
    response = await client.options(
        "/analyze",
        headers={"Origin": "chrome-extension://abcdefg", "Access-Control-Request-Method": "POST"},
    )
    assert response.status_code == 200
    assert "access-control-allow-origin" in response.headers
