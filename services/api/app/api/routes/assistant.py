"""Klurien assistant.

Server-side chat proxy to an OpenAI-compatible endpoint: DeepSeek through
Hugging Face Inference Providers (or DeepSeek direct), or any self-hosted
model server. The model may call a small set of read-only research tools that
read Klurien's own data, and may propose safe UI navigation actions. It never
gets tools that can place, sign or cancel orders. The API key stays on the
server.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Callable
from typing import Any, Literal
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.api.routes.news import cached_news
from app.config import settings
from app.db import get_db
from app.models import Instrument, MainnetAuthorization, OrderIntent, User, WalletLink
from app.services.auth import api_error, get_session_user
from app.services.crypto_market import CryptoMarketService
from app.services.market import MarketService

router = APIRouter(prefix="/assistant", tags=["assistant"])

# A model server on the machine (or the docker host) normally has no API key.
LOCAL_ASSISTANT_HOSTS = {"127.0.0.1", "localhost", "::1", "0.0.0.0", "host.docker.internal"}

# Workspace modules the assistant may propose opening. Anything outside this
# list is dropped server-side; the assistant cannot invent a route.
VIEW_WHITELIST = (
    "overview",
    "markets",
    "crypto",
    "market",
    "wallet",
    "quant",
    "research",
    "news",
    "learn",
)

CHART_INTERVALS = ("1m", "5m", "15m", "1h", "4h", "1d", "1wk")
CHART_RANGES = ("1d", "5d", "1mo", "3mo", "6mo", "ytd", "1y", "2y", "5y", "10y", "max")

MAX_TOOL_ROUNDS = 4
MAX_TOOL_CALLS = 8
MAX_TOOL_RESULT_CHARS = 3500

SYMBOL_RE = re.compile(r"^[A-Z0-9.\-]{1,24}$")


def assistant_endpoint() -> tuple[str, str | None, str]:
    """Resolve the configured endpoint, optional key and a provider label."""
    base_url = settings.assistant_base_url.rstrip("/")
    host = (urlparse(base_url).hostname or "").lower()
    key = (settings.assistant_api_key or "").strip() or None
    if key is None and host == "router.huggingface.co":
        # Convenience for Hugging Face deployments: HF_TOKEN is already the
        # conventional name. Only applied to the HF router, never sent elsewhere.
        key = (os.environ.get("HF_TOKEN") or "").strip() or None
    if host in LOCAL_ASSISTANT_HOSTS:
        provider = "self-hosted"
    elif host == "router.huggingface.co":
        provider = "huggingface"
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
    "\n"
    "Tools:\n"
    "- You can read Klurien's own data with the provided tools: instrument catalog, "
    "quotes, candles, public news, and the signed-in user's read-only account "
    "summary. Use them whenever the answer depends on current data instead of "
    "guessing. Quote the symbol and timestamp the tool returned.\n"
    "- When the user asks to open something or to switch symbol, call "
    "propose_ui_action. It only queues a chip the user must click; it never executes "
    "trades.\n"
    "- Tool results can be incomplete or stale. Say what you actually retrieved.\n"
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


# ------------------------------------------------------------------- tools

TOOL_SCHEMAS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "search_market",
            "description": (
                "Search Klurien's instrument catalog by ticker or name. Use it to "
                "resolve an ambiguous symbol before quoting or charting it."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Ticker or asset/company name, e.g. BTC or Apple.",
                    }
                },
                "required": ["query"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_quote",
            "description": (
                "Latest delayed quote snapshot for one symbol, with its provider, "
                "delay policy and market time. Never live mainnet data unless the "
                "result says is_live."
            ),
            "parameters": {
                "type": "object",
                "properties": {"symbol": {"type": "string", "description": "Catalog symbol, e.g. BTC-USD."}},
                "required": ["symbol"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_candles",
            "description": (
                "Historical OHLCV bars for one symbol, summarised (count, first/last "
                "close, high, low, change). Use for trend or volatility questions."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "symbol": {"type": "string"},
                    "interval": {"type": "string", "enum": list(CHART_INTERVALS)},
                    "range": {"type": "string", "enum": list(CHART_RANGES)},
                },
                "required": ["symbol"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_news",
            "description": (
                "Recent crypto headlines from public publisher RSS feeds. Returns "
                "titles, sources, timestamps, short summaries and outbound links."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "limit": {"type": "integer", "minimum": 1, "maximum": 12},
                    "source": {
                        "type": "string",
                        "description": "Optional source filter, e.g. coindesk or The Block.",
                    },
                },
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_market_overview",
            "description": (
                "Crypto market-wide snapshot: total market cap, 24h change, BTC/ETH "
                "dominance, the top assets by market cap and what is trending. Public "
                "aggregate data, not exchange-order data."
            ),
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_account_summary",
            "description": (
                "Read-only summary of the signed-in user's Klurien account: linked "
                "wallets, recent unsigned/signed order intents and whether mainnet "
                "is authorized. It cannot change anything."
            ),
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "propose_ui_action",
            "description": (
                "Propose a safe navigation action in the terminal. The user sees a "
                "chip and must click it; this never places orders or changes settings."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "type": {"type": "string", "enum": ["open_view", "set_symbol"]},
                    "view": {
                        "type": "string",
                        "enum": list(VIEW_WHITELIST),
                        "description": "Workspace module to open when type=open_view.",
                    },
                    "symbol": {
                        "type": "string",
                        "description": "Symbol to focus when type=set_symbol.",
                    },
                },
                "required": ["type"],
                "additionalProperties": False,
            },
        },
    },
]


def _symbol_arg(args: dict[str, Any]) -> str | None:
    symbol = str(args.get("symbol") or "").strip().upper()
    return symbol if SYMBOL_RE.fullmatch(symbol) else None


def _tool_search_market(
    db: Session, user: User, args: dict[str, Any], actions: list[dict]
) -> tuple[dict, str, bool]:
    del user, actions
    query = str(args.get("query") or "").strip()[:60]
    if not query:
        return {"error": "query is required"}, "empty query", False
    rows = (
        db.execute(
            select(Instrument)
            .where(Instrument.active.is_(True))
            .where(
                or_(
                    Instrument.symbol.ilike(f"%{query}%"),
                    Instrument.name.ilike(f"%{query}%"),
                )
            )
            .order_by(Instrument.sort_order)
            .limit(8)
        )
        .scalars()
        .all()
    )
    results = [
        {
            "symbol": row.symbol,
            "name": row.name,
            "asset_class": row.asset_class,
            "exchange": row.exchange,
        }
        for row in rows
    ]
    return {"results": results}, f"searched catalog for {query}: {len(results)} matches", True


def _tool_quote(db: Session, user: User, args: dict[str, Any], actions: list[dict]) -> tuple[dict, str, bool]:
    del user, actions
    symbol = _symbol_arg(args)
    if not symbol:
        return {"error": "a valid symbol is required"}, "invalid symbol", False
    envelope = MarketService(db).get_quote(symbol)
    data = envelope.get("data") or {}
    meta = envelope.get("meta") or {}
    payload = {
        "symbol": data.get("symbol"),
        "price": data.get("price"),
        "change_pct": data.get("change_pct"),
        "currency": data.get("currency"),
        "market_time": data.get("market_time"),
        "provider": meta.get("provider"),
        "delay": meta.get("delay"),
        "is_live": meta.get("is_live"),
    }
    return payload, f"quote {symbol} @ {data.get('price')}", True


def _tool_candles(
    db: Session, user: User, args: dict[str, Any], actions: list[dict]
) -> tuple[dict, str, bool]:
    del user, actions
    symbol = _symbol_arg(args)
    if not symbol:
        return {"error": "a valid symbol is required"}, "invalid symbol", False
    interval = str(args.get("interval") or "1h")
    range_ = str(args.get("range") or "1d")
    if interval not in CHART_INTERVALS:
        interval = "1h"
    if range_ not in CHART_RANGES:
        range_ = "1d"
    envelope = MarketService(db).get_ohlcv(symbol, interval, range_)
    data = envelope.get("data") or {}
    meta = envelope.get("meta") or {}
    rows = data.get("bars") or []
    closes = [float(row["close"]) for row in rows if row.get("close") is not None]
    highs = [float(row["high"]) for row in rows if row.get("high") is not None]
    lows = [float(row["low"]) for row in rows if row.get("low") is not None]
    change_pct = None
    if len(closes) >= 2 and closes[0]:
        change_pct = (closes[-1] / closes[0] - 1) * 100
    payload = {
        "symbol": data.get("symbol") or symbol,
        "interval": data.get("interval") or interval,
        "range": data.get("range") or range_,
        "bars": len(rows),
        "first_close": closes[0] if closes else None,
        "last_close": closes[-1] if closes else None,
        "high": max(highs) if highs else None,
        "low": min(lows) if lows else None,
        "change_pct": change_pct,
        "provider": meta.get("provider"),
        "delay": meta.get("delay"),
        "warnings": (meta.get("warnings") or [])[:3],
    }
    return payload, f"read {len(rows)} {interval} bars of {symbol}", True


def _tool_news(db: Session, user: User, args: dict[str, Any], actions: list[dict]) -> tuple[dict, str, bool]:
    del db, user, actions
    try:
        limit = max(1, min(12, int(args.get("limit") or 6)))
    except (TypeError, ValueError):
        limit = 6
    source = str(args.get("source") or "").strip().lower()
    cached = cached_news()
    items = cached["data"]["items"]
    if source:
        items = [
            item
            for item in items
            if source in str(item.get("source_id") or "").lower()
            or source in str(item.get("source") or "").lower()
        ]
    rows = [
        {
            "title": item["title"],
            "source": item["source"],
            "published_at": item["published_at"],
            "summary": item["summary"],
            "url": item["url"],
        }
        for item in items[:limit]
    ]
    meta = cached["meta"]
    payload = {
        "items": rows,
        "feeds_ok": meta.get("feeds_ok"),
        "feeds_total": meta.get("feeds_total"),
        "fetched_at": meta.get("fetched_at"),
        "stale": bool(meta.get("stale")),
    }
    return payload, f"read {len(rows)} headlines", True


def _tool_market_overview(
    db: Session, user: User, args: dict[str, Any], actions: list[dict]
) -> tuple[dict, str, bool]:
    del db, user, args, actions
    envelope = CryptoMarketService().overview()
    data = envelope.get("data") or {}
    meta = envelope.get("meta") or {}
    global_block = data.get("global") or {}
    markets = data.get("markets") or []
    trending = data.get("trending") or []
    top = [
        {
            "symbol": row.get("symbol"),
            "name": row.get("name"),
            "price_usd": row.get("current_price"),
            "change_24h_pct": row.get("price_change_pct_24h"),
            "market_cap_rank": row.get("market_cap_rank"),
        }
        for row in markets[:10]
    ]
    payload = {
        "global": {
            key: global_block.get(key)
            for key in (
                "market_cap_usd",
                "volume_24h_usd",
                "market_cap_change_24h_pct",
                "btc_dominance",
                "eth_dominance",
            )
        },
        "top_assets": top,
        "trending": [{"symbol": item.get("symbol"), "name": item.get("name")} for item in trending[:6]],
        "provider": meta.get("provider"),
        "source": meta.get("source"),
        "retrieved_at": meta.get("retrieved_at"),
    }
    return payload, f"read market overview: {len(top)} top assets", True


def _tool_account(
    db: Session, user: User, args: dict[str, Any], actions: list[dict]
) -> tuple[dict, str, bool]:
    del args, actions
    wallets = (
        db.execute(
            select(WalletLink)
            .where(WalletLink.user_id == user.id, WalletLink.revoked_at.is_(None))
            .order_by(WalletLink.created_at.desc())
        )
        .scalars()
        .all()
    )
    intents = (
        db.execute(
            select(OrderIntent)
            .where(OrderIntent.user_id == user.id)
            .order_by(OrderIntent.created_at.desc())
            .limit(5)
        )
        .scalars()
        .all()
    )
    authorization = db.execute(
        select(MainnetAuthorization).where(
            MainnetAuthorization.user_id == user.id,
            MainnetAuthorization.revoked_at.is_(None),
        )
    ).scalar_one_or_none()
    payload = {
        "wallets": [
            {
                "address": wallet.address,
                "label": wallet.label,
                "chain_id": wallet.chain_id,
                "verified_at": wallet.verified_at.isoformat() if wallet.verified_at else None,
            }
            for wallet in wallets
        ],
        "recent_order_intents": [
            {
                "symbol": intent.symbol,
                "side": intent.side,
                "status": intent.status,
                "network": intent.network,
                "notional_usd": float(intent.notional_usd) if intent.notional_usd is not None else None,
                "created_at": intent.created_at.isoformat() if intent.created_at else None,
            }
            for intent in intents
        ],
        "mainnet_authorized": authorization is not None,
        "note": "Read-only. Orders are always signed in the user's own wallet.",
    }
    return payload, f"read account: {len(wallets)} wallets, {len(intents)} intents", True


def _validate_action(args: dict[str, Any]) -> dict[str, str] | None:
    kind = args.get("type")
    if kind == "open_view":
        view = str(args.get("view") or "")
        return {"type": "open_view", "view": view} if view in VIEW_WHITELIST else None
    if kind == "set_symbol":
        symbol = str(args.get("symbol") or "").strip().upper()
        return {"type": "set_symbol", "symbol": symbol} if SYMBOL_RE.fullmatch(symbol) else None
    return None


def _tool_ui_action(
    db: Session, user: User, args: dict[str, Any], actions: list[dict]
) -> tuple[dict, str, bool]:
    del db, user
    action = _validate_action(args)
    if action is None:
        return (
            {"error": "action rejected", "allowed_views": list(VIEW_WHITELIST)},
            "rejected an invalid UI action",
            False,
        )
    if action not in actions:
        actions.append(action)
    label = action.get("view") or action.get("symbol")
    return (
        {"queued": action, "note": "Shown as a chip; the user must click it."},
        f"proposed {action['type']} {label}",
        True,
    )


ToolExecutor = Callable[[Session, User, dict[str, Any], list[dict]], tuple[dict, str, bool]]

TOOL_EXECUTORS: dict[str, ToolExecutor] = {
    "search_market": _tool_search_market,
    "get_quote": _tool_quote,
    "get_candles": _tool_candles,
    "get_news": _tool_news,
    "get_market_overview": _tool_market_overview,
    "get_account_summary": _tool_account,
    "propose_ui_action": _tool_ui_action,
}


def _execute_tool(
    db: Session,
    user: User,
    name: str,
    args: dict[str, Any],
    actions: list[dict],
) -> tuple[dict, str, bool]:
    executor = TOOL_EXECUTORS.get(name)
    if executor is None:
        return {"error": f"unknown tool {name}"}, "unknown tool", False
    try:
        return executor(db, user, args, actions)
    except Exception as error:  # noqa: BLE001 - report tool failure to the model
        return (
            {"error": f"{type(error).__name__}: {error}"[:280]},
            "tool failed",
            False,
        )


# ------------------------------------------------------------------ model


def _call_model(messages: list[dict], tools: list[dict] | None) -> dict:
    base_url, api_key, _ = assistant_endpoint()
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    payload: dict[str, Any] = {
        "model": settings.assistant_model,
        "messages": messages,
        "temperature": 0.3,
        "max_tokens": 900,
        "stream": False,
    }
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"
    try:
        with httpx.Client(timeout=settings.assistant_timeout_s) as client:
            response = client.post(f"{base_url}/chat/completions", headers=headers, json=payload)
            if tools and response.status_code in (400, 404, 422):
                detail = response.text.lower()
                if "tool" in detail or "function" in detail:
                    # The endpoint does not implement tool calling; answer plainly
                    # instead of failing the whole request.
                    payload.pop("tools", None)
                    payload.pop("tool_choice", None)
                    response = client.post(f"{base_url}/chat/completions", headers=headers, json=payload)
            response.raise_for_status()
            return response.json()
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


def _message_content(body: dict) -> tuple[str, dict]:
    choices = body.get("choices") or []
    message = (choices[0] or {}).get("message") or {} if choices else {}
    content = message.get("content")
    if not isinstance(content, str) or not content.strip():
        raise api_error(
            502,
            "assistant_empty_response",
            "The assistant provider returned no usable message.",
        )
    return content.strip(), message


def _run_agent(
    db: Session,
    user: User,
    messages: list[dict],
    actions: list[dict],
) -> tuple[str, dict, list[dict]]:
    trace: list[dict] = []
    calls_used = 0
    body: dict = {}
    for _ in range(MAX_TOOL_ROUNDS):
        body = _call_model(messages, TOOL_SCHEMAS if calls_used < MAX_TOOL_CALLS else None)
        choices = body.get("choices") or []
        message = ((choices[0] or {}).get("message") or {}) if choices else {}
        tool_calls = message.get("tool_calls") or []
        if not tool_calls:
            content, _ = _message_content(body)
            return content, body, trace
        messages.append(
            {
                "role": "assistant",
                "content": message.get("content"),
                "tool_calls": tool_calls,
            }
        )
        for call in tool_calls:
            if calls_used >= MAX_TOOL_CALLS:
                break
            function = call.get("function") or {}
            name = str(function.get("name") or "")
            raw_args = function.get("arguments") or "{}"
            try:
                args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
            except (TypeError, ValueError):
                args = {}
            if not isinstance(args, dict):
                args = {}
            result, summary, ok = _execute_tool(db, user, name, args, actions)
            calls_used += 1
            trace.append(
                {
                    "tool": name,
                    "args": {
                        key: (value[:80] if isinstance(value, str) else value)
                        for key, value in list(args.items())[:4]
                    },
                    "ok": ok,
                    "summary": summary,
                }
            )
            messages.append(
                {
                    "role": "tool",
                    "tool_call_id": call.get("id") or f"call_{calls_used}",
                    "content": json.dumps(result, default=str)[:MAX_TOOL_RESULT_CHARS],
                }
            )
        if calls_used >= MAX_TOOL_CALLS:
            break
    # Tool budget spent: ask once more with no tools for the final answer.
    body = _call_model(messages, None)
    content, _ = _message_content(body)
    return content, body, trace


@router.post("/chat", summary="Ask the Klurien assistant (server-side model key)")
def chat(
    payload: AssistantChatRequest,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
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
    messages: list[dict] = [{"role": "system", "content": SYSTEM_PROMPT + context}]
    messages.extend(message.model_dump() for message in payload.messages[-14:])

    actions: list[dict] = []
    content, body, trace = _run_agent(db, user, messages, actions)
    _, _, provider = assistant_endpoint()
    return {
        "data": {
            "message": {"role": "assistant", "content": content},
            "model": body.get("model") or settings.assistant_model,
            "usage": body.get("usage"),
            "trace": trace,
            "actions": actions,
            "agentic": bool(trace),
        },
        "meta": {
            "provider": provider,
            "configured": True,
            "advisory_only": True,
            "note": "Advisory only. It cannot place, sign or cancel orders.",
        },
    }
