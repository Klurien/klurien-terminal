"""Live crypto market directory.

This module discovers which instruments the public venues list. It does not
fetch or store prices, and it never invents a venue mapping. Results are cached
briefly in-process; a stale cache is returned explicitly rather than silently
when an upstream is unavailable.
"""

from __future__ import annotations

import copy
import logging
import time
from datetime import UTC, datetime
from typing import Any

import httpx

from app.config import settings
from app.services.provenance import iso_utc

logger = logging.getLogger(__name__)

CACHE_TTL_S = 900
_CACHE: tuple[float, dict[str, Any]] | None = None

SOURCE_URLS = {
    "binance": "https://api.binance.com/api/v3/exchangeInfo",
    "coinbase": "https://api.exchange.coinbase.com/products",
    "kraken": "https://api.kraken.com/0/public/AssetPairs",
    "hyperliquid": "https://api.hyperliquid.xyz/info",
}

# Quote assets used by the USD-equivalent display universe.
BINANCE_QUOTES = {"USDT": 0, "USDC": 1, "FDUSD": 2}
COINBASE_QUOTES = {"USD"}
KRAKEN_QUOTES = {"USD", "USDT", "USDC"}

STABLE_BASES = {
    "USDT",
    "USDC",
    "FDUSD",
    "TUSD",
    "BUSD",
    "DAI",
    "USDP",
    "USDD",
    "PYUSD",
}
FIAT_BASES = {
    "USD",
    "EUR",
    "GBP",
    "JPY",
    "CHF",
    "CAD",
    "AUD",
    "NZD",
    "CNY",
    "INR",
    "KRW",
    "HKD",
    "SGD",
    "SEK",
    "NOK",
    "DKK",
    "PLN",
    "TRY",
    "BRL",
    "MXN",
    "ZAR",
    "NGN",
    "KES",
    "RUB",
    "AED",
    "SAR",
}
LEVERAGED_SUFFIXES = ("2L", "2S", "3L", "3S", "5L", "5S")
BASE_ALIASES = {
    "XBT": "BTC",
    "XXBT": "BTC",
    "XETH": "ETH",
    "XXDG": "DOGE",
    "XDG": "DOGE",
}


def _http_json(method: str, url: str, **kwargs: Any) -> Any:
    with httpx.Client(
        timeout=settings.http_timeout_s,
        headers={"Accept": "application/json", "User-Agent": "KlurienTerminal/0.1"},
    ) as client:
        response = client.request(method, url, **kwargs)
        response.raise_for_status()
        return response.json()


def _canonical_base(raw: str | None) -> str:
    base = (raw or "").strip().upper()
    return BASE_ALIASES.get(base, base)


def _eligible_base(base: str) -> bool:
    if not base or base in STABLE_BASES or base in FIAT_BASES:
        return False
    return not any(base.endswith(suffix) for suffix in LEVERAGED_SUFFIXES)


def _entry(assets: dict[str, dict[str, Any]], base: str) -> dict[str, Any]:
    symbol = f"{base}-USD"
    return assets.setdefault(symbol, {"symbol": symbol, "base": base, "venues": {}})


def _binance(assets: dict[str, dict[str, Any]]) -> int:
    payload = _http_json("GET", SOURCE_URLS["binance"])
    best: dict[str, tuple[int, str, str]] = {}
    for item in payload.get("symbols", []):
        if item.get("status") != "TRADING" or not item.get("isSpotTradingAllowed"):
            continue
        quote = str(item.get("quoteAsset") or "")
        if quote not in BINANCE_QUOTES:
            continue
        base = _canonical_base(item.get("baseAsset"))
        if not _eligible_base(base):
            continue
        pair = str(item.get("symbol") or "")
        if not pair:
            continue
        rank = BINANCE_QUOTES[quote]
        previous = best.get(base)
        if previous is None or rank < previous[0]:
            best[base] = (rank, pair, quote)
    for base, (_, pair, quote) in best.items():
        _entry(assets, base)["venues"]["binance"] = {"symbol": pair, "quote": quote}
    return len(best)


def _coinbase(assets: dict[str, dict[str, Any]]) -> int:
    payload = _http_json("GET", SOURCE_URLS["coinbase"])
    added = 0
    for item in payload if isinstance(payload, list) else []:
        if item.get("quote_currency") not in COINBASE_QUOTES:
            continue
        if item.get("status") != "online" or item.get("trading_disabled"):
            continue
        base = _canonical_base(item.get("base_currency"))
        if not _eligible_base(base):
            continue
        pair = str(item.get("id") or f"{base}-USD")
        _entry(assets, base)["venues"]["coinbase"] = {"symbol": pair, "quote": "USD"}
        added += 1
    return added


def _kraken(assets: dict[str, dict[str, Any]]) -> int:
    payload = _http_json("GET", SOURCE_URLS["kraken"])
    added = 0
    for item in (payload.get("result") or {}).values():
        if not isinstance(item, dict):
            continue
        pair = str(item.get("wsname") or "")
        if "/" not in pair:
            continue
        raw_base, quote = pair.split("/", 1)
        if quote not in KRAKEN_QUOTES:
            continue
        base = _canonical_base(raw_base)
        if not _eligible_base(base):
            continue
        _entry(assets, base)["venues"]["kraken"] = {"symbol": pair, "quote": quote}
        added += 1
    return added


def _hyperliquid(assets: dict[str, dict[str, Any]]) -> int:
    payload = _http_json("POST", SOURCE_URLS["hyperliquid"], json={"type": "meta"})
    added = 0
    for item in payload.get("universe", []) if isinstance(payload, dict) else []:
        venue_symbol = str(item.get("name") or "")
        base = _canonical_base(venue_symbol)
        if not _eligible_base(base):
            continue
        # Hyperliquid coin names are case-sensitive (e.g. kPEPE).
        _entry(assets, base)["venues"]["hyperliquid"] = {
            "symbol": venue_symbol,
            "quote": "USD",
        }
        added += 1
    return added


def _build() -> dict[str, Any]:
    assets: dict[str, dict[str, Any]] = {}
    sources: dict[str, dict[str, Any]] = {}
    warnings: list[str] = [
        "Venue mappings are merged by normalized base ticker; contract identity can differ across venues."
    ]
    for name, collector in (
        ("binance", _binance),
        ("coinbase", _coinbase),
        ("kraken", _kraken),
        ("hyperliquid", _hyperliquid),
    ):
        try:
            count = collector(assets)
        except Exception as exc:  # noqa: BLE001 - partial discovery is expected
            logger.warning("Crypto catalog source %s failed: %s", name, exc)
            sources[name] = {"status": "error", "markets": 0}
            warnings.append(f"{name} market directory unavailable: {type(exc).__name__}")
        else:
            sources[name] = {"status": "ok", "markets": count}

    entries = sorted(assets.values(), key=lambda item: item["symbol"])
    if not entries:
        raise RuntimeError("No crypto venue returned a market directory.")

    return {
        "data": {"assets": entries},
        "meta": {
            "count": len(entries),
            "sources": sources,
            "source_urls": SOURCE_URLS,
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "cache": "miss",
            "warnings": warnings,
            "license_note": (
                "Public exchange metadata. Each venue's terms apply. No price data is "
                "redistributed by this endpoint."
            ),
        },
    }


def get_crypto_catalog() -> dict[str, Any]:
    global _CACHE
    now = time.monotonic()
    if _CACHE is not None and now - _CACHE[0] < CACHE_TTL_S:
        payload = copy.deepcopy(_CACHE[1])
        payload["meta"]["cache"] = "memory_hit"
        return payload
    try:
        payload = _build()
    except Exception:
        if _CACHE is None:
            raise
        payload = copy.deepcopy(_CACHE[1])
        payload["meta"]["cache"] = "stale"
        payload["meta"]["warnings"].append(
            "All crypto catalog sources failed; showing the last successful directory."
        )
        return payload
    _CACHE = (now, payload)
    return copy.deepcopy(payload)
