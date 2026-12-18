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
_SYMBOL_CACHE: dict[str, tuple[float, dict[str, Any] | None]] = {}

MARKET_ORDERS = {
    "market_cap_desc",
    "market_cap_asc",
    "volume_desc",
    "volume_asc",
    "id_asc",
    "id_desc",
}

OHLCV_INTERVALS = {
    "10s": 10,
    "15s": 15,
    "45s": 45,
    "1m": 60,
    "5m": 300,
    "15m": 900,
    "1h": 3_600,
    "1d": 86_400,
    "1wk": 604_800,
    "1mo": 2_592_000,
}
OHLCV_RANGES = {"1d", "5d", "1mo", "3mo", "6mo", "ytd", "1y", "2y", "5y", "10y", "max"}
OHLC_DAYS = {
    "1d": "1",
    "5d": "7",
    "1mo": "30",
    "3mo": "90",
    "6mo": "180",
    "ytd": "365",
    "1y": "365",
    "2y": "max",
    "5y": "max",
    "10y": "max",
    "max": "max",
}
OHLC_RANGE_TRAILING_DAYS = {
    "1d": 1,
    "5d": 5,
    "1mo": 30,
    "3mo": 90,
    "6mo": 180,
    "1y": 365,
    "2y": 730,
    "5y": 1_825,
    "10y": 3_650,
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


def _base_from_symbol(raw: str) -> str:
    upper = raw.strip().upper()
    if upper.endswith("-USD"):
        upper = upper[:-4]
    return re.sub(r"[^A-Z0-9]", "", upper)[:20]


def _resolve_coin(base: str) -> dict[str, Any] | None:
    """Resolve a ticker to a CoinGecko id via the search endpoint, cached.

    Symbol collisions exist, so only exact ticker matches are accepted and the
    best market-cap rank wins. Negative results are cached briefly so a missing
    ticker does not cause a search on every poll.
    """
    key = base.upper()
    now = time.monotonic()
    with _CACHE_LOCK:
        hit = _SYMBOL_CACHE.get(key)
        if hit and hit[0] > now:
            return copy.deepcopy(hit[1])
    raw = _get("/search", {"query": key})
    best: tuple[int, dict[str, Any]] | None = None
    for item in raw.get("coins") or []:
        if not isinstance(item, dict):
            continue
        if str(item.get("symbol") or "").upper() != key:
            continue
        rank = item.get("market_cap_rank")
        score = rank if isinstance(rank, int) and not isinstance(rank, bool) else 10**9
        if best is None or score < best[0]:
            best = (score, {"id": item.get("id"), "name": item.get("name")})
    resolved = best[1] if best and best[1].get("id") else None
    ttl = 86_400 if resolved else 3_600
    with _CACHE_LOCK:
        _SYMBOL_CACHE[key] = (now + ttl, resolved)
    return copy.deepcopy(resolved)


def _resolution_label(spacing_ms: float) -> str:
    seconds = spacing_ms / 1_000
    if seconds < 60:
        return f"{max(1, round(seconds))}s"
    minutes = seconds / 60
    if minutes < 60:
        return f"{max(1, round(minutes))}m"
    hours = minutes / 60
    if hours < 24:
        rounded = round(hours)
        return f"{rounded}h" if abs(hours - rounded) < 0.05 else f"{hours:.1f}h"
    days = hours / 24
    rounded = round(days)
    return f"{rounded}d" if abs(days - rounded) < 0.05 else f"{days:.1f}d"


def _aggregate_ohlcv(
    base: str,
    coin_id: str,
    coin_name: str | None,
    *,
    interval: str,
    range_: str,
    raw_rows: list[Any],
) -> dict[str, Any]:
    by_time: dict[int, dict[str, Any]] = {}
    excluded = 0
    duplicates = 0
    for raw in raw_rows:
        if not isinstance(raw, list) or len(raw) < 5:
            excluded += 1
            continue
        stamp, open_, high, low, close = (_number(value) for value in raw[:5])
        if None in (stamp, open_, high, low, close):
            excluded += 1
            continue
        assert stamp is not None and open_ is not None and high is not None
        assert low is not None and close is not None
        if min(open_, high, low, close) <= 0 or high < low:
            excluded += 1
            continue
        if high < max(open_, close) or low > min(open_, close):
            excluded += 1
            continue
        seconds = int(stamp // 1_000)
        if seconds in by_time:
            duplicates += 1
        by_time[seconds] = {
            "time": seconds,
            "open": open_,
            "high": high,
            "low": low,
            "close": close,
            "adj_close": None,
            "volume": None,
        }
    bars = [by_time[key] for key in sorted(by_time)]
    if not bars:
        raise ProviderError(
            "upstream_empty",
            f"CoinGecko returned no usable OHLC bars for {base}.",
            provider="coingecko",
            status_code=502,
        )

    now = datetime.now(UTC)
    if range_ == "ytd":
        cutoff = int(datetime(now.year, 1, 1, tzinfo=UTC).timestamp())
    elif range_ in OHLC_RANGE_TRAILING_DAYS:
        cutoff = int(now.timestamp()) - OHLC_RANGE_TRAILING_DAYS[range_] * 86_400
    else:
        cutoff = None
    if cutoff is not None:
        bars = [bar for bar in bars if bar["time"] >= cutoff]
        if not bars:
            raise ProviderError(
                "upstream_empty",
                f"CoinGecko returned no OHLC bars for {base} inside the requested {range_} range.",
                provider="coingecko",
                status_code=502,
            )

    times = [bar["time"] for bar in bars]
    gaps = sorted(
        (right - left) * 1_000 for left, right in zip(times, times[1:], strict=False) if right > left
    )
    spacing_ms = float(gaps[len(gaps) // 2]) if gaps else 0.0
    native = _resolution_label(spacing_ms) if spacing_ms > 0 else "unknown"
    native_seconds = spacing_ms / 1_000 if spacing_ms > 0 else 0.0
    requested_seconds = OHLCV_INTERVALS[interval]
    partial = native_seconds <= 0 or abs(native_seconds - requested_seconds) > requested_seconds * 0.1
    start_iso = datetime.fromtimestamp(times[0], UTC).isoformat().replace("+00:00", "Z")
    end_iso = datetime.fromtimestamp(times[-1], UTC).isoformat().replace("+00:00", "Z")

    warnings = [
        "CoinGecko aggregate OHLC is pooled across venues; it is not a single-exchange candle series.",
        "CoinGecko's public OHLC endpoint does not report volume; volume is left missing, not zero.",
    ]
    if partial:
        warnings.append(
            f"CoinGecko public OHLC returned {native} bars; the requested {interval} resolution is not "
            "available from this aggregate endpoint."
        )
    meta = _meta("miss", warnings=warnings)
    meta.update(
        {
            "provider_name": "CoinGecko public API (aggregate OHLC)",
            "dataset": "market.ohlcv",
            "observation_start": start_iso,
            "observation_end": end_iso,
            "frequency": native,
            "delay": "public_aggregator_delayed",
            "currency": "USD",
            "units": "price",
            "bar_time_format": "epoch_seconds",
            "market_time": end_iso,
            "provider_homepage": "https://www.coingecko.com",
            "provider_selection": {"preferred": "coingecko", "used": "coingecko", "fallback": True},
            "source": f"{BASE_URL}/coins/{coin_id}/ohlc",
            "instrument": {
                "symbol": f"{base}-USD",
                "name": coin_name or base,
                "asset_class": "crypto",
                "exchange": None,
                "currency": "USD",
                "units": "price",
                "in_catalog": True,
                "instrument_type": "CRYPTOCURRENCY",
                "data_status": "aggregate_public",
                "data_status_note": (
                    "CoinGecko aggregate OHLC, not venue-native order-book candles. Not an execution quote."
                ),
            },
            "quality": {
                "status": "partial" if partial else "ok",
                "rows": len(bars),
                "excluded_rows": excluded,
                "duplicate_rows": duplicates,
                "checks": [
                    "ohlc present",
                    "prices positive",
                    "high >= low",
                    "high/low bracket open/close",
                    "timestamps sorted",
                    "duplicates removed",
                ],
                "warnings": ([] if not partial else [f"Native aggregate resolution is {native}."]),
            },
        }
    )
    return {
        "data": {"symbol": f"{base}-USD", "interval": interval, "range": range_, "bars": bars},
        "meta": meta,
    }


def _aggregate_quote(
    raw: dict[str, Any],
    base: str,
    cache: str,
) -> dict[str, Any] | None:
    price = _number(raw.get("current_price"))
    symbol_base = str(raw.get("symbol") or base).upper()
    if price is None or price <= 0 or not symbol_base:
        return None
    change_pct = _number(raw.get("price_change_percentage_24h"))
    if change_pct is None:
        change_pct = _number(raw.get("price_change_percentage_24h_in_currency"))
    market_time = raw.get("last_updated") if isinstance(raw.get("last_updated"), str) else None
    symbol = f"{symbol_base}-USD"
    meta = _meta(
        cache,
        warnings=[
            "CoinGecko aggregate prices are pooled across venues and delayed; not an execution quote.",
            "Previous close and absolute change are left missing because the public endpoint reports "
            "a 24h percentage change, not an exchange close.",
        ],
    )
    meta.update(
        {
            "provider_name": "CoinGecko public API (aggregate quote)",
            "dataset": "market.quote",
            "currency": "USD",
            "units": "price",
            "market_time": market_time,
            "instrument": {
                "symbol": symbol,
                "name": raw.get("name") or base,
                "asset_class": "crypto",
                "exchange": None,
                "currency": "USD",
                "units": "price",
                "in_catalog": True,
                "instrument_type": "CRYPTOCURRENCY",
                "data_status": "aggregate_public",
                "data_status_note": "Aggregate market-intelligence price, not a venue execution quote.",
            },
            "quality": {
                "status": "ok",
                "checks": ["price positive", "aggregate price reported", "previous close not synthesized"],
                "warnings": [],
            },
        }
    )
    return {
        "data": {
            "symbol": symbol,
            "price": price,
            "previous_close": None,
            "change": None,
            "change_pct": change_pct,
            "currency": "USD",
            "exchange": None,
            "instrument_type": "CRYPTOCURRENCY",
            "market_time": market_time,
        },
        "meta": meta,
    }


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

    def ohlcv(
        self,
        symbol: str,
        *,
        interval: str = "1m",
        range_: str = "1d",
    ) -> dict[str, Any]:
        if interval not in OHLCV_INTERVALS:
            raise ProviderError(
                "invalid_interval",
                f"Unsupported interval. Choose one of {sorted(OHLCV_INTERVALS)}.",
                provider="coingecko",
                status_code=422,
            )
        if range_ not in OHLCV_RANGES:
            raise ProviderError(
                "invalid_range",
                f"Unsupported range. Choose one of {sorted(OHLCV_RANGES)}.",
                provider="coingecko",
                status_code=422,
            )
        base = _base_from_symbol(symbol)
        if not base:
            raise ProviderError(
                "invalid_symbol",
                "A crypto ticker such as USYC-USD is required.",
                provider="coingecko",
                status_code=422,
            )
        days = OHLC_DAYS[range_]

        def load() -> dict[str, Any]:
            coin = _resolve_coin(base)
            if coin is None:
                raise ProviderError(
                    "asset_not_found",
                    f"CoinGecko has no asset matching {base}.",
                    provider="coingecko",
                    status_code=404,
                )
            raw = _get(f"/coins/{coin['id']}/ohlc", {"vs_currency": "usd", "days": days})
            rows = raw if isinstance(raw, list) else []
            return _aggregate_ohlcv(
                base,
                str(coin["id"]),
                coin.get("name"),
                interval=interval,
                range_=range_,
                raw_rows=rows,
            )

        return _cached(f"ohlc:{base}:{interval}:{range_}", 120, load)

    def aggregate_quotes(self, symbols: list[str]) -> dict[str, Any]:
        """Aggregate quotes for assets that have no venue-native quote provider."""
        bases: list[str] = []
        for raw in symbols[:4]:
            base = _base_from_symbol(raw)
            if base and base not in bases:
                bases.append(base)
        if not bases:
            raise ProviderError(
                "invalid_symbols",
                "At least one crypto ticker is required.",
                provider="coingecko",
                status_code=422,
            )

        id_by_base: dict[str, str] = {}
        errors: list[dict[str, Any]] = []
        for base in bases:
            try:
                coin = _resolve_coin(base)
            except ProviderError as exc:
                errors.append({"symbol": f"{base}-USD", "code": exc.code, "message": exc.message})
                continue
            if coin is None:
                errors.append(
                    {
                        "symbol": f"{base}-USD",
                        "code": "asset_not_found",
                        "message": f"CoinGecko has no asset matching {base}.",
                    }
                )
                continue
            id_by_base[base] = str(coin["id"])

        quotes: list[dict[str, Any]] = []
        if id_by_base:
            ids = sorted(set(id_by_base.values()))

            def load() -> dict[str, Any]:
                raw = _get(
                    "/coins/markets",
                    {
                        "vs_currency": "usd",
                        "ids": ",".join(ids),
                        "sparkline": "false",
                        "price_change_percentage": "24h",
                    },
                )
                return {"rows": raw if isinstance(raw, list) else [], "meta": _meta("miss")}

            payload = _cached(f"aggregate_quotes:{','.join(ids)}", CACHE_TTL_S, load)
            rows = [row for row in payload["rows"] if isinstance(row, dict)]
            for base, coin_id in sorted(id_by_base.items()):
                raw_row = next(
                    (row for row in rows if str(row.get("symbol") or "").upper() == base),
                    None,
                ) or next((row for row in rows if row.get("id") == coin_id), None)
                envelope = _aggregate_quote(raw_row, base, payload["meta"]["cache"]) if raw_row else None
                if envelope is not None:
                    quotes.append(envelope)
                else:
                    errors.append(
                        {
                            "symbol": f"{base}-USD",
                            "code": "no_quote",
                            "message": f"CoinGecko returned no usable aggregate price for {base}.",
                        }
                    )

        retrieved_at = iso_utc(datetime.now(UTC))
        if not errors:
            status = "ok"
        elif quotes:
            status = "partial"
        else:
            status = "error"
        return {
            "data": {"quotes": quotes, "errors": errors},
            "meta": {
                "dataset": "market.quote",
                "requested": len(bases),
                "returned": len(quotes),
                "failed": len(errors),
                "providers": ["coingecko"] if quotes else [],
                "retrieved_at": retrieved_at,
                "is_live": False,
                "quality": {
                    "status": status,
                    "checks": ["aggregate price reported", "previous close not synthesized"],
                    "warnings": [],
                },
                "warnings": [
                    "CoinGecko aggregate prices are pooled across venues and delayed; not an execution quote."
                ],
            },
        }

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
