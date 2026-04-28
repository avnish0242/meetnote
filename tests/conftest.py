import pytest
from unittest.mock import AsyncMock, MagicMock
import json


def make_claude_response(payload: dict) -> MagicMock:
    """Build a mock Anthropic Message that returns payload as raw JSON text."""
    content_block = MagicMock()
    content_block.text = json.dumps(payload)
    message = MagicMock()
    message.content = [content_block]
    return message


@pytest.fixture()
def mock_claude_client():
    """Anthropic async client with a pre-wired create() mock."""
    client = MagicMock()
    client.messages = MagicMock()
    client.messages.create = AsyncMock()
    return client
