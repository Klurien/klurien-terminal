from __future__ import annotations

import hashlib
import json
from dataclasses import asdict
from datetime import UTC, datetime
from typing import Any

from app.providers.base import Bar, MarketDataProvider, OHLCVResult

CONTENT_HASH_VERSION = 1

INTERVAL_UPDATE_FREQUENCY = {
    "1d": "daily after exchange close",
    "1wk": "weekly",
    "1mo": "monthly",
    "1h": "hourly, provider-dependent",
    "15m": "intraday, provider-dependent",
    "5m": "intraday, provider-dependent",
}

_INSTRUMENT_TYPE_TO_ASSET_CLASS = {
    "EQUITY": "equity",
    "ETF": "etf",
    "INDEX": "index",
    "CURRENCY": "fx",
    "CRYPTOCURRENCY": "crypto",
    "FUTURE": "derivative",
}


def iso_utc(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def license_meta(provider: MarketDataProvider) -> dict[str, Any]:
    return asdict(provider.meta.license)


def delay_for(provider: MarketDataProvider, interval: str) -> str:
    # Crypto trades continuously: a daily candle may be partial and updates
    # near-real-time. Closed-session equity/ETF/index daily bars are EOD data.
    if interval in {"1d", "1wk", "1mo"}:
        return "near_realtime_public" if provider.meta.id == "binance" else "end_of_day"
    return provider.meta.delay_policy


def infer_asset_class(instrument_type: str | None) -> str | None:
    return _INSTRUMENT_TYPE_TO_ASSET_CLASS.get((instrument_type or "").upper())


def bars_content_hash(symbol: str, interval: str, bar_time_format: str, bars: list[Bar]) -> str:
    """Stable SHA-256 of a bar series.

    Values are formatted to the database's 8-decimal scale and timestamps to
    second-precision UTC, so the hash computed from provider floats matches a
    hash recomputed from stored NUMERIC values. Fetch time and provider name
    are deliberately excluded: the hash identifies content, while provenance
    metadata identifies the fetch.
    """

    def price(value: float | None) -> str | None:
        return None if value is None else f"{value:.8f}"

    canonical = {
        "v": CONTENT_HASH_VERSION,
        "symbol": symbol.upper(),
        "interval": interval,
        "bar_time_format": bar_time_format,
        "bars": [
            {
                "ts": bar.ts.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": price(bar.open),
                "high": price(bar.high),
                "low": price(bar.low),
                "close": price(bar.close),
                "adj_close": price(bar.adj_close),
                "volume": price(bar.volume),
            }
            for bar in bars
        ],
    }
    payload = json.dumps(canonical, sort_keys=True, separators=(",", ":"))
    return f"sha256:{hashlib.sha256(payload.encode('utf-8')).hexdigest()}"


def build_ohlcv_meta(
    result: OHLCVResult,
    provider: MarketDataProvider,
    *,
    cache: str,
    served_at: datetime,
    instrument: dict[str, Any] | None,
) -> dict[str, Any]:
    units = (instrument or {}).get("units") or "price"
    currency = result.currency or (instrument or {}).get("currency") or "UNKNOWN"
    instrument_id = {
        "symbol": result.symbol,
        "name": (instrument or {}).get("name") or result.instrument_name or result.symbol,
        "asset_class": (instrument or {}).get("asset_class") or infer_asset_class(result.instrument_type),
        "exchange": (instrument or {}).get("exchange") or result.exchange,
        "currency": currency,
        "units": units,
        "in_catalog": instrument is not None,
    }
    quality = dict(result.quality)
    warnings = list(result.warnings)
    return {
        "provider": result.provider,
        "provider_name": provider.meta.name,
        "dataset": "market.ohlcv",
        "instrument": instrument_id,
        "retrieved_at": iso_utc(result.retrieved_at),
        "served_at": iso_utc(served_at),
        "observation_start": iso_utc(result.bars[0].ts),
        "observation_end": iso_utc(result.bars[-1].ts),
        "frequency": result.interval,
        "update_frequency": INTERVAL_UPDATE_FREQUENCY.get(result.interval, "provider-dependent"),
        "currency": currency,
        "units": units,
        "price_adjustment": result.price_adjustment,
        "bar_time_format": result.bar_time_format,
        "content_hash": bars_content_hash(
            result.symbol, result.interval, result.bar_time_format, result.bars
        ),
        "delay": delay_for(provider, result.interval),
        "is_live": False,
        "cache": cache,
        "quality": quality,
        "warnings": warnings,
        "license": license_meta(provider),
        "provider_homepage": provider.meta.homepage,
    }
