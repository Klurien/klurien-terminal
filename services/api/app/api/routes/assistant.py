"""Klurien assistant.

Server-side chat proxy to an OpenAI-compatible DeepSeek endpoint. The API key
never leaves the server, and the assistant is advisory only: it cannot create,
sign or submit orders, and it is told not to claim it can. When no key is
configured the route fails closed with a clear 503 instead of inventing an
answer.
"""

from __future__ import annotations

from typing import Literal
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.config import settings
from app.models import User
from app.services.auth import api_error, get_session_user

router = APIRouter(prefix="/assistant", tags=["assistant"])

# A model server on the machine (or the docker host) normally has no API key.
LOCAL_ASSISTANT_HOSTS = {"127.0.0.1", "localhost", "::1", "0.0.0.0", "host.docker.internal"}


def assistant_endpoint() -> tuple[str, str | None, str]:
    """Resolve the configured endpoint, optional key and a provider label."""
    base_url = settings.assistant_base_url.rstrip("/")
    host = (urlparse(base_url).hostname or "").lower()
    key = (settings.assistant_api_key or "").strip() or None
    if host in LOCAL_ASSISTANT_HOSTS:
        provider = "self-hosted"
    elif "deepseek" in host:
        provider = "deepseek"
    else:
        provider = host or "openai-compatible"
    return base_url, key, provider


def assistant_configured() -> bool:
    _, key, provider = assistant_endpoint()
    return key is not None or provider == "self-hosted"


SYSTEM_PROMPT = (
    "You are the Klurien Terminal assistant, embedded in a non-custodial crypto "
    "trading and research terminal.\n"
    "\n"
    "Rules:\n"
    "- Be concise, concrete and calm. Prefer short paragraphs or tight lists.\n"
    "- Explain concepts, read what the user is looking at, and help them find the "
    "right workspace module.\n"
    "- You cannot place, sign, cancel or modify orders, move funds, or change "
    "account settings. Never claim you did or can. If asked, explain where in the "
    "UI the action lives (Trade, Wallet, Admin Center) and that the user's own "
    "wallet must sign it.\n"
    "- Klurien never holds funds, private keys or signatures.\n"
    "- Testnet uses mock funds. Mainnet real-money execution requires an explicit "
    "owner authorization recorded on the instance, plus a verified wallet and a "
    "signature for every order.\n"
    "- Do not give personalized financial advice or predict prices. You may explain "
    "mechanisms, risks and trade-offs. Suggest paper/testnet practice for "
    "experiments.\n"
    "- Never ask for a seed phrase or private key.\n"
    "- If data is delayed, missing or on a testnet, say so instead of implying it is "
    "live mainnet data.\n"
    "- If you are unsure, say so. Do not fabricate numbers, news or sources.\n"
)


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
    base_url, api_key, provider = assistant_endpoint()
    if not assistant_configured():
        raise api_error(
            503,
            "assistant_not_configured",
            "The assistant has no model endpoint on this deployment. Set ASSISTANT_API_KEY "
            "(and optionally ASSISTANT_BASE_URL/ASSISTANT_MODEL), or point "
            "ASSISTANT_BASE_URL at a local OpenAI-compatible server.",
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

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    try:
        with httpx.Client(timeout=settings.assistant_timeout_s) as client:
            response = client.post(
                f"{base_url}/chat/completions",
                headers=headers,
                json={
                    "model": settings.assistant_model,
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
            "model": body.get("model") or settings.assistant_model,
            "usage": body.get("usage"),
        },
        "meta": {
            "provider": provider,
            "configured": True,
            "advisory_only": True,
            "note": "Advisory only. It cannot place, sign or cancel orders.",
        },
    }
