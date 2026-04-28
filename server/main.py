import os
import logging
import anthropic
from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

load_dotenv()  # loads ANTHROPIC_API_KEY from .env if present

logger = logging.getLogger("meetnote")

from server.models import AnalyzeRequest, AnalyzeResponse
from server.analyzer import TranscriptAnalyzer, AnalysisError

app = FastAPI(title="MeetNote API")

# Allow Chrome Extension origins. chrome-extension://* is the scheme used by
# extensions when they make cross-origin requests to localhost.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # narrowed to chrome-extension://* in production
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

# Module-level so tests can patch server.main.analyzer.analyze directly.
# api_key defaults to "" at import time — a missing key fails at first real API
# call, not at import, so the test suite can load this module without credentials.
analyzer = TranscriptAnalyzer(
    client=anthropic.AsyncAnthropic(api_key=os.environ.get("ANTHROPIC_API_KEY", ""))
)


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/analyze", response_model=AnalyzeResponse)
async def analyze(request: AnalyzeRequest) -> AnalyzeResponse:
    try:
        result = await analyzer.analyze(request.transcript)
        return AnalyzeResponse(ok=True, result=result)
    except (AnalysisError, Exception) as exc:
        logger.error("analyze failed: %s: %s", type(exc).__name__, exc)
        raw = "\n".join(e.text for e in request.transcript)
        return AnalyzeResponse(ok=False, fallback=raw)
