from __future__ import annotations

from pydantic import BaseModel, field_validator
from typing import Literal, Optional


class TranscriptEntry(BaseModel):
    text: str
    timestamp: int  # epoch ms from browser Date.now()


class ActionItem(BaseModel):
    assignee: str
    task: str
    deadline: str


class Commitment(BaseModel):
    quote: str
    interpretation: str
    urgency: Literal["high", "medium", "low"]


class AnalysisResult(BaseModel):
    summary: Optional[str] = None
    action_items: list[ActionItem] = []
    commitments: list[Commitment] = []


class AnalyzeRequest(BaseModel):
    transcript: list[TranscriptEntry]

    @field_validator("transcript")
    @classmethod
    def transcript_must_not_be_empty(cls, v: list[TranscriptEntry]) -> list[TranscriptEntry]:
        if not v:
            raise ValueError("transcript must contain at least one entry")
        return v


class AnalyzeResponse(BaseModel):
    ok: bool
    result: Optional[AnalysisResult] = None
    fallback: Optional[str] = None  # raw transcript text when Claude is unavailable
