"""Aggregated crypto market intelligence from CoinGecko's public API.

This is a metadata/market-statistics source, not an execution venue and not a
real-time exchange feed. Every response carries attribution, a retrieval time
and an explicit licence warning. Values are never synthesized: a missing field
stays null.
"""

from __future__ import annotations

import copy
import html
import logging
import re
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

import httpx

from app.config import settings
from app.providers.base import ProviderError
from app.services.provenance import iso_utc

logger = logging.getLogger(__name__)

BASE_URL = "https://api.coingecko.com/api/v3"
CACHE_TTL_S = 60
_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_CACHE_LOCK = threading.Lock()

MARKET_ORDERS = {
    "market_cap_desc",
    "market_cap_asc",
    "volume_desc",
    "volume_asc",
    "id_asc",
    "id_desc",
}


def _get(path: str, params: dict[str, Any] | None = None) -> Any:
    try:
        with httpx.Client(
            timeout=settings.http_timeout_s,
            headers={"Accept": "application/json", "User-Agent": "KlurienTerminal/0.1"},
        ) as client:
            response = client.get(f"{BASE_URL}{path}", params=params)
    except httpx.TimeoutException as exc:
        raise ProviderError(
            "upstream_timeout",
            "CoinGecko did not respond in time.",
            provider="coingecko",
            status_code=504,
            detail=str(exc),
        ) from exc
    except httpx.HTTPError as exc:
        raise ProviderError(
            "upstream_unreachable",
            "CoinGecko could not be reached.",
            provider="coingecko",
            status_code=502,
            detail=str(exc),
        ) from exc
    if response.status_code == 429:
        raise ProviderError(
            "rate_limited",
            "CoinGecko rate limit reached.",
            provider="coingecko",
            status_code=429,
            detail=response.headers.get("Retry-After"),
        )
    if response.status_code >= 400:
        raise ProviderError(
            "upstream_error",
            f"CoinGecko returned HTTP {response.status_code}.",
            provider="coingecko",
            status_code=502,
            detail=response.text[:500],
        )
    try:
        return response.json()
    except ValueError as exc:
        raise ProviderError(
            "invalid_upstream_payload",
            "CoinGecko returned a non-JSON response.",
            provider="coingecko",
            status_code=502,
            detail=str(exc),
        ) from exc


def _meta(cache: str, *, warnings: list[str] | None = None) -> dict[str, Any]:
    return {
        "provider": "coingecko",
        "provider_name": "CoinGecko public API",
        "dataset": "market.aggregate",
        "retrieved_at": iso_utc(datetime.now(UTC)),
        "served_at": iso_utc(datetime.now(UTC)),
        "frequency": "snapshot",
        "update_frequency": "provider-dependent",
        "delay": "public_aggregator_delayed",
        "is_live": False,
        "cache": cache,
        "quality": {
            "status": "ok",
            "checks": ["numeric fields parsed", "missing values preserved"],
        },
        "warnings": [
            "CoinGecko aggregates prices from many venues; it is not a single-exchange feed.",
            "Attribution required. Commercial redistribution may require a CoinGecko plan.",
            *(warnings or []),
        ],
        "license": {
            "name": "CoinGecko API terms",
            "redistribution": "check_terms",
            "terms_url": "https://www.coingecko.com/en/api_terms",
            "attribution": "Data via CoinGecko",
            "note": "Free public API. Confirm your plan before commercial redistribution.",
        },
        "provider_homepage": "https://www.coingecko.com",
    }


def _cached(key: str, ttl_s: int, loader: Callable[[], dict[str, Any]]) -> dict[str, Any]:
    now = time.monotonic()
    with _CACHE_LOCK:
        entry = _CACHE.get(key)
        if entry and entry[0] > now:
            payload = copy.deepcopy(entry[1])
            payload["meta"]["cache"] = "memory_hit"
            return payload
    payload = loader()
    with _CACHE_LOCK:
        _CACHE[key] = (now + ttl_s, copy.deepcopy(payload))
    return payload


def _number(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _market_row(raw: dict[str, Any]) -> dict[str, Any]:
    sparkline = raw.get("sparkline_in_7d") or {}
    return {
        "id": raw.get("id"),
        "symbol": (raw.get("symbol") or "").upper() or None,
        "name": raw.get("name"),
        "image": raw.get("image"),
        "current_price": _number(raw.get("current_price")),
        "market_cap": _number(raw.get("market_cap")),
        "market_cap_rank": raw.get("market_cap_rank"),
        "fully_diluted_valuation": _number(raw.get("fully_diluted_valuation")),
        "total_volume": _number(raw.get("total_volume")),
        "high_24h": _number(raw.get("high_24h")),
        "low_24h": _number(raw.get("low_24h")),
        "price_change_24h": _number(raw.get("price_change_24h")),
        "price_change_pct_1h": _number(raw.get("price_change_percentage_1h_in_currency")),
        "price_change_pct_24h": _number(raw.get("price_change_percentage_24h_in_currency")),
        "price_change_pct_7d": _number(raw.get("price_change_percentage_7d_in_currency")),
        "price_change_pct_30d": _number(raw.get("price_change_percentage_30d_in_currency")),
        "market_cap_change_pct_24h": _number(raw.get("market_cap_change_percentage_24h")),
        "circulating_supply": _number(raw.get("circulating_supply")),
        "total_supply": _number(raw.get("total_supply")),
        "max_supply": _number(raw.get("max_supply")),
        "ath": _number(raw.get("ath")),
        "atl": _number(raw.get("atl")),
        "last_updated": raw.get("last_updated"),
        "sparkline_7d": [
            float(value) for value in (sparkline.get("price") or []) if isinstance(value, (int, float))
        ],
    }


def _global_block(raw: dict[str, Any]) -> dict[str, Any]:
    data = raw.get("data") or {}
    total_cap = data.get("total_market_cap") or {}
    total_volume = data.get("total_volume") or {}
    dominance = data.get("market_cap_percentage") or {}
    return {
        "market_cap_usd": _number(total_cap.get("usd")),
        "volume_24h_usd": _number(total_volume.get("usd")),
        "market_cap_change_24h_pct": _number(data.get("market_cap_change_percentage_24h_usd")),
        "btc_dominance": _number(dominance.get("btc")),
        "eth_dominance": _number(dominance.get("eth")),
        "active_cryptocurrencies": data.get("active_cryptocurrencies"),
        "markets": data.get("markets"),
        "updated_at": data.get("updated_at"),
    }


def _trending_block(raw: dict[str, Any]) -> list[dict[str, Any]]:
    output = []
    for wrapper in raw.get("coins") or []:
        item = wrapper.get("item") or {}
        output.append(
            {
                "id": item.get("id"),
                "coin_id": item.get("coin_id"),
                "name": item.get("name"),
                "symbol": (item.get("symbol") or "").upper() or None,
                "market_cap_rank": item.get("market_cap_rank"),
                "thumb": item.get("thumb"),
                "small": item.get("small"),
                "large": item.get("large"),
                "slug": item.get("slug"),
                "price_btc": _number(item.get("price_btc")),
                "score": item.get("score"),
            }
        )
    return output


def _category_row(raw: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": raw.get("id"),
        "name": raw.get("name"),
        "market_cap": _number(raw.get("market_cap")),
        "market_cap_change_24h": _number(raw.get("market_cap_change_24h")),
        "volume_24h": _number(raw.get("volume_24h")),
        "top_3_coins": raw.get("top_3_coins") or [],
        "updated_at": raw.get("updated_at"),
    }


class CryptoMarketService:
    def overview(self) -> dict[str, Any]:
        def load() -> dict[str, Any]:
            global_raw = _get("/global")
            markets_raw = _get(
                "/coins/markets",
                {
                    "vs_currency": "usd",
                    "order": "market_cap_desc",
                    "per_page": 100,
                    "page": 1,
                    "sparkline": "true",
                    "price_change_percentage": "1h,24h,7d,30d",
                },
            )
            trending_raw = _get("/search/trending")
            return {
                "data": {
                    "global": _global_block(global_raw),
                    "trending": _trending_block(trending_raw),
                    "markets": [_market_row(item) for item in markets_raw if isinstance(item, dict)],
                },
                "meta": _meta("miss"),
            }

        return _cached("overview", CACHE_TTL_S, load)

    def markets(
        self,
        *,
        page: int = 1,
        per_page: int = 100,
        order: str = "market_cap_desc",
        category: str | None = None,
    ) -> dict[str, Any]:
        if order not in MARKET_ORDERS:
            raise ProviderError(
                "invalid_order",
                f"Unsupported order. Choose one of {sorted(MARKET_ORDERS)}.",
                provider="coingecko",
                status_code=422,
            )
        page = max(1, page)
        per_page = max(1, min(250, per_page))

        def load() -> dict[str, Any]:
            params: dict[str, Any] = {
                "vs_currency": "usd",
                "order": order,
                "per_page": per_page,
                "page": page,
                "sparkline": "true",
                "price_change_percentage": "1h,24h,7d,30d",
            }
            if category:
                params["category"] = category
            raw = _get("/coins/markets", params)
            return {
                "data": {
                    "page": page,
                    "per_page": per_page,
                    "order": order,
                    "category": category,
                    "markets": [_market_row(item) for item in raw if isinstance(item, dict)],
                },
                "meta": _meta("miss"),
            }

        return _cached(f"markets:{page}:{per_page}:{order}:{category or ''}", CACHE_TTL_S, load)

    def categories(self) -> dict[str, Any]:
        def load() -> dict[str, Any]:
            raw = _get("/coins/categories")
            rows = [_category_row(item) for item in raw if isinstance(item, dict)]
            rows.sort(key=lambda item: item.get("market_cap") or 0, reverse=True)
            return {"data": {"categories": rows}, "meta": _meta("miss")}

        return _cached("categories", 120, load)

    def asset(self, asset_id: str) -> dict[str, Any]:
        clean = re.sub(r"[^a-z0-9-]", "", asset_id.lower())
        if not clean:
            raise ProviderError(
                "invalid_asset",
                "A CoinGecko asset id is required.",
                provider="coingecko",
                status_code=422,
            )

        def load() -> dict[str, Any]:
            raw = _get(
                f"/coins/{clean}",
                {
                    "localization": "false",
                    "tickers": "false",
                    "market_data": "true",
                    "community_data": "false",
                    "developer_data": "false",
                    "sparkline": "true",
                },
            )
            description = ((raw.get("description") or {}).get("en") or "").strip()
            description = html.unescape(re.sub(r"<[^>]+>", " ", description))
            description = re.sub(r"\s+", " ", description).strip()
            market = raw.get("market_data") or {}
            current = market.get("current_price") or {}
            sparkline = (market.get("sparkline_7d") or {}).get("price") or []
            links = raw.get("links") or {}
            return {
                "data": {
                    "id": raw.get("id"),
                    "symbol": (raw.get("symbol") or "").upper() or None,
                    "name": raw.get("name"),
                    "image": ((raw.get("image") or {}).get("large") or None),
                    "market_cap_rank": raw.get("market_cap_rank"),
                    "categories": raw.get("categories") or [],
                    "description": description[:4000] or None,
                    "links": {
                        "homepage": (links.get("homepage") or [None])[0],
                        "whitepaper": links.get("whitepaper"),
                        "blockchain_site": (links.get("blockchain_site") or [None])[0],
                        "subreddit": links.get("subreddit_url"),
                        "twitter": links.get("twitter_screen_name"),
                    },
                    "market": {
                        "current_price": _number(current.get("usd")),
                        "market_cap": _number((market.get("market_cap") or {}).get("usd")),
                        "total_volume": _number((market.get("total_volume") or {}).get("usd")),
                        "ath": _number((market.get("ath") or {}).get("usd")),
                        "atl": _number((market.get("atl") or {}).get("usd")),
                        "circulating_supply": _number(market.get("circulating_supply")),
                        "total_supply": _number(market.get("total_supply")),
                        "max_supply": _number(market.get("max_supply")),
                        "price_change_pct_1h": _number(
                            (market.get("price_change_percentage_1h_in_currency") or {}).get("usd")
                        ),
                        "price_change_pct_24h": _number(
                            (market.get("price_change_percentage_24h_in_currency") or {}).get("usd")
                        ),
                        "price_change_pct_7d": _number(
                            (market.get("price_change_percentage_7d_in_currency") or {}).get("usd")
                        ),
                        "price_change_pct_30d": _number(
                            (market.get("price_change_percentage_30d_in_currency") or {}).get("usd")
                        ),
                        "price_change_pct_1y": _number(
                            (market.get("price_change_percentage_1y_in_currency") or {}).get("usd")
                        ),
                        "last_updated": market.get("last_updated"),
                    },
                    "sparkline_7d": [float(value) for value in sparkline if isinstance(value, (int, float))],
                },
                "meta": _meta("miss"),
            }

        return _cached(f"asset:{clean}", 300, load)
