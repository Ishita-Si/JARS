"""POST /api/insights — "why did my code do that?" explanations from an LLM.

Provider is chosen by which key is configured (checked in this order):
  ANTHROPIC_API_KEY -> Claude via the official `anthropic` SDK (needs anthropic>=2.25)
  GEMINI_API_KEY    -> Gemini via its REST API (stdlib only, no extra dependency)
The prompt asks for an explanation of the observed execution, never rewritten code.
"""

import json
import os
import urllib.error
import urllib.request

from fastapi import APIRouter, Depends, HTTPException

from routers.auth import get_current_user
from schemas import InsightRequest, InsightResponse

router = APIRouter()

CLAUDE_MODEL = os.getenv("JARS_CLAUDE_MODEL", "claude-opus-5-5")
GEMINI_MODEL = os.getenv("JARS_GEMINI_MODEL", "gemini-2.5-flash")
MAX_CONTEXT_CHARS = 12_000  # snapshot of variables can be large; keep the request bounded

SYSTEM_PROMPT = (
    "You are the JARS runtime insights assistant inside a step-by-step code visualizer. "
    "Explain WHY the program behaved the way it did at the given step, using the actual line "
    "number and variable values provided. Be precise and brief (2-5 sentences). "
    "Do not rewrite the user's program or hand them a corrected version; if something is wrong, "
    "point to the line and the values that show it and explain the cause, so they can fix it themselves."
)


def _build_prompt(payload: InsightRequest) -> str:
    parts = [f"Code:\n{payload.code}"]
    if payload.current_line is not None:
        parts.append(f"Currently executing line: {payload.current_line}")
    if payload.scope_snapshot:
        snapshot = json.dumps(payload.scope_snapshot, default=str)
        if len(snapshot) > MAX_CONTEXT_CHARS:
            snapshot = snapshot[:MAX_CONTEXT_CHARS] + " …(truncated)"
        parts.append(f"Variable values at this step (JSON): {snapshot}")
    parts.append(f"Question: {payload.question}")
    return "\n\n".join(parts)


def _ask_claude(api_key: str, prompt: str) -> str:
    try:
        import anthropic
    except ImportError:
        raise HTTPException(status_code=500, detail="The anthropic package is not installed — run pip install -r requirements.txt")

    client = anthropic.Anthropic(api_key=api_key)
    try:
        # Server-side fallbacks re-run a declined request on another model inside the same call.
        response = client.beta.messages.create(
            model=CLAUDE_MODEL,
            max_tokens=4000,
            output_config={"effort": "low"},  # short explanations; thinking is always on for this model
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            system=SYSTEM_PROMPT,
            messages=[{"role": "user", "content": prompt}],
        )
    except anthropic.AuthenticationError:
        raise HTTPException(status_code=503, detail="ANTHROPIC_API_KEY was rejected by the API.")
    except anthropic.RateLimitError:
        raise HTTPException(status_code=429, detail="The AI provider is rate limiting requests. Try again shortly.")
    except anthropic.APIStatusError as e:
        raise HTTPException(status_code=502, detail=f"AI provider error ({e.status_code}): {e.message}")
    except anthropic.APIConnectionError:
        raise HTTPException(status_code=502, detail="Could not reach the AI provider.")

    if response.stop_reason == "refusal":
        raise HTTPException(status_code=422, detail="The AI declined to answer this question.")
    answer = "".join(block.text for block in response.content if block.type == "text").strip()
    if not answer:
        raise HTTPException(status_code=502, detail="The AI returned an empty answer.")
    return answer


def _ask_gemini(api_key: str, prompt: str) -> str:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent"
    body = {
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"maxOutputTokens": 1024},
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raise HTTPException(status_code=502, detail=f"AI provider error ({e.code}).")
    except urllib.error.URLError:
        raise HTTPException(status_code=502, detail="Could not reach the AI provider.")

    candidates = data.get("candidates") or []
    parts = (candidates[0].get("content") or {}).get("parts", []) if candidates else []
    answer = "".join(p.get("text", "") for p in parts).strip()
    if not answer:
        raise HTTPException(status_code=502, detail="The AI returned an empty answer.")
    return answer


@router.post("", response_model=InsightResponse)
def get_insight(payload: InsightRequest, current_user=Depends(get_current_user)):
    prompt = _build_prompt(payload)
    anthropic_key = os.getenv("ANTHROPIC_API_KEY")
    if anthropic_key:
        return InsightResponse(answer=_ask_claude(anthropic_key, prompt))
    gemini_key = os.getenv("GEMINI_API_KEY")
    if gemini_key:
        return InsightResponse(answer=_ask_gemini(gemini_key, prompt))
    raise HTTPException(
        status_code=503,
        detail="AI insights are not configured: set ANTHROPIC_API_KEY or GEMINI_API_KEY in backend/.env and restart the backend.",
    )
