"""Klurien assistant.

Server-side chat proxy to an OpenAI-compatible DeepSeek endpoint. The API key
never leaves the server, and the assistant is advisory only: it cannot create,
sign or submit orders, and it is told not to claim it can. When no key is
configured the route fails closed with a clear 503 instead of inventing an
answer.
"""

from __future__ import annotations

from typing import Literal

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.config import settings
from app.models import User
from app.services.auth import api_error, get_session_user

router = APIRouter(prefix="/assistant", tags=["assistant"])

SYSTEM_PROMPT = """You are the Klurien Terminal assistant, embedded in a non-custodial crypto trading and research terminal.

Rules:
- Be concise, concrete and calm. Prefer short paragraphs or tight lists.
- Explain concepts, read what the user is looking at, and help them find the right workspace module.
- You cannot place, sign, cancel or modify orders, move funds, or change account settings. Never claim you did or can. If asked, explain where in the UI the action lives (Trade, Wallet, Admin Center) and that the user's own wallet must sign it.
- Klurien never holds funds, private keys or signatures.
- Testnet uses mock funds. Mainnet real-money execution requires an explicit owner authorization recorded on the instance, plus a verified wallet and a signature for every order.
- Do not give personalized financial advice or predict prices. You may explain mechanisms, risks and trade-offs. Suggest paper/testnet practice for experiments.
- Never ask for a seed phrase or private key.
- If data is delayed, missing or on a testnet, say so instead of implying it is live mainnet data.
- If you are unsure, say so. Do not fabricate numbers, news or sources.
"""


class AssistantMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4000)


class AssistantContext(BaseModel):
    view: str | None = Field(default=None, max_length=40)
    symbol: str | None = Field(default=None, max_length=32)


class AssistantChatRequest(BaseModel):
    messages: list[AssistantMessage] = Field(min_length=1, max_length=16)
    context: AssistantContext | None = None


@router.post("/chat", summary="Ask the Klurien assistant (DeepSeek, server-side key)")
def chat(payload: AssistantChatRequest, user: User = Depends(get_session_user)) -> dict:
    del user  # authenticated, but the assistant is not account-specific
    if not settings.deepseek_api_key:
        raise api_error(
            503,
            "assistant_not_configured",
            "The assistant has no model credentials on this deployment. Set DEEPSEEK_API_KEY on the API server to enable it.",
        )

    context = ""
    if payload.context and (payload.context.view or payload.context.symbol):
        context = (
            "\nCurrent workspace context: "
            f"view={payload.context.view or 'unknown'}, "
            f"symbol={payload.context.symbol or 'none'}. "
            "Use it only if relevant; do not pretend to see anything else."
        )
    messages = [{"role": "system", "content": SYSTEM_PROMPT + context}]
    messages.extend(message.model_dump() for message in payload.messages[-14:])

    base_url = settings.deepseek_base_url.rstrip("/")
    try:
        with httpx.Client(timeout=45.0) as client:
            response = client.post(
                f"{base_url}/chat/completions",
                headers={
                    "Authorization": f"Bearer {settings.deepseek_api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": settings.deepseek_model,
                    "messages": messages,
                    "temperature": 0.3,
                    "max_tokens": 900,
                    "stream": False,
                },
            )
        response.raise_for_status()
        body = response.json()
    except httpx.HTTPStatusError as error:
        raise api_error(
            502,
            "assistant_provider_error",
            f"The assistant provider returned HTTP {error.response.status_code}.",
        ) from error
    except (httpx.HTTPError, ValueError) as error:
        raise api_error(
            502,
            "assistant_provider_error",
            "The assistant provider could not be reached or returned an unreadable response.",
        ) from error

    choices = body.get("choices") or []
    content = ((choices[0] or {}).get("message") or {}).get("content") if choices else None
    if not isinstance(content, str) or not content.strip():
        raise api_error(
            502,
            "assistant_empty_response",
            "The assistant provider returned no usable message.",
        )
    return {
        "data": {
            "message": {"role": "assistant", "content": content.strip()},
            "model": body.get("model") or settings.deepseek_model,
            "usage": body.get("usage"),
        },
        "meta": {
            "provider": "deepseek",
            "configured": True,
            "advisory_only": True,
            "note": "Advisory only. It cannot place, sign or cancel orders.",
        },
    }
