"""Hyperliquid public adapter (read-only metadata, account intelligence and reconciliation).

The adapter is network-aware (testnet or mainnet) but remains read-only: it
never signs, never holds keys and never submits an order. The user's browser
wallet signs and submits L1 actions through the venue SDK.
"""

from __future__ import annotations

import threading
import time
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from typing import Any

import httpx

from app.config import settings
from app.services.execution.contracts import (
    PerpAsset,
    VenueAdapterError,
    VenueAssetMetadata,
    VenueMark,
    VenueMid,
    VenueOrderStatus,
)
from app.services.provenance import iso_utc

_META_TTL_S = 60.0
_META_CACHE: tuple[float, dict[str, Any], datetime, str] | None = None
_META_LOCK = threading.Lock()

# Short-lived cache for the all-mids public reference read.
_MIDS_TTL_S = 2.0
_MIDS_CACHE: tuple[float, dict[str, Any], datetime, str] | None = None
_MIDS_LOCK = threading.Lock()

SUPPORTED_NETWORKS = ("testnet", "mainnet")


def clear_meta_cache() -> None:
    """Test helper: drop in-process venue metadata and mid caches."""
    global _META_CACHE, _MIDS_CACHE
    with _META_LOCK:
        _META_CACHE = None
    with _MIDS_LOCK:
        _MIDS_CACHE = None


def _symbol_candidates(symbol: str) -> list[str]:
    raw = symbol.strip()
    if not raw:
        return []
    candidates = [raw]
    upper = raw.upper()
    for suffix in ("-USD", "-USDT", "-PERP", "/USD"):
        if upper.endswith(suffix) and len(raw) > len(suffix):
            candidates.append(raw[: -len(suffix)])
    # Preserve order while removing duplicates.
    return list(dict.fromkeys(candidates))


def resolve_perp_asset(symbol: str, meta: dict[str, Any]) -> tuple[PerpAsset, dict[str, Any]]:
    """Resolve a symbol to the venue's perp universe entry and asset index.

    Hyperliquid coin names are case-sensitive (e.g. ``kPEPE``), so exact
    matches are preferred before a case-insensitive fallback. Asset IDs for
    perpetuals are the index in the ``universe`` array.
    """
    universe = meta.get("universe")
    if not isinstance(universe, list):
        raise VenueAdapterError(
            "venue_invalid_metadata",
            "Hyperliquid metadata did not contain a universe list.",
            502,
        )
    candidates = _symbol_candidates(symbol)
    if not candidates:
        raise VenueAdapterError("asset_not_listed", "A symbol is required.", 422)

    indexed = [
        (index, entry)
        for index, entry in enumerate(universe)
        if isinstance(entry, dict) and isinstance(entry.get("name"), str)
    ]
    for candidate in candidates:
        for index, entry in indexed:
            if entry["name"] == candidate:
                return _entry_to_asset(index, entry), entry

    lowered = [candidate.lower() for candidate in candidates]
    for candidate in lowered:
        matches = [(index, entry) for index, entry in indexed if entry["name"].lower() == candidate]
        if len(matches) == 1:
            index, entry = matches[0]
            return _entry_to_asset(index, entry), entry
        if len(matches) > 1:
            raise VenueAdapterError(
                "asset_ambiguous",
                f"Symbol '{symbol}' matches multiple Hyperliquid markets.",
                422,
            )
    raise VenueAdapterError(
        "asset_not_listed",
        f"Hyperliquid does not list '{symbol}' as a perpetual market.",
        422,
    )


def resolve_mid(symbol: str, mids: dict[str, Any]) -> tuple[str, str]:
    """Resolve a requested symbol to the venue's mid key and normalized mid.

    Hyperliquid coin names are case-sensitive (e.g. ``kPEPE``), so exact
    matches are preferred before a unique case-insensitive fallback.
    """

    def parse_mid(raw: Any) -> str | None:
        if isinstance(raw, bool) or not isinstance(raw, (str, int, float)):
            return None
        try:
            value = Decimal(str(raw))
        except InvalidOperation:
            return None
        if not value.is_finite() or value <= 0:
            return None
        return format(value.normalize(), "f")

    candidates = _symbol_candidates(symbol)
    if not candidates:
        raise VenueAdapterError("asset_not_listed", "A symbol is required.", 422)
    for candidate in candidates:
        if candidate in mids:
            mid = parse_mid(mids[candidate])
            if mid is not None:
                return candidate, mid

    keys = [key for key in mids if isinstance(key, str)]
    for candidate in candidates:
        matches = [key for key in keys if key.lower() == candidate.lower()]
        if len(matches) == 1:
            mid = parse_mid(mids[matches[0]])
            if mid is not None:
                return matches[0], mid
        if len(matches) > 1:
            raise VenueAdapterError(
                "asset_ambiguous",
                f"Symbol '{symbol}' matches multiple Hyperliquid markets.",
                422,
            )
    raise VenueAdapterError(
        "asset_not_listed",
        f"Hyperliquid reported no mid for '{symbol}'.",
        422,
    )


def resolve_mark(symbol: str, data: Any) -> tuple[str, str]:
    """Resolve a symbol's mark price from a ``metaAndAssetCtxs`` payload.

    Trigger orders reference the venue mark price rather than the mid or last
    trade. The payload is ``[meta, asset_ctxs]`` where ``asset_ctxs`` aligns
    with ``meta["universe"]`` by index.
    """
    if not isinstance(data, list) or len(data) != 2:
        raise VenueAdapterError(
            "venue_invalid_response",
            "Hyperliquid metaAndAssetCtxs returned an unexpected payload.",
            502,
        )
    meta, contexts = data
    if not isinstance(meta, dict) or not isinstance(contexts, list):
        raise VenueAdapterError(
            "venue_invalid_response",
            "Hyperliquid metaAndAssetCtxs returned an unexpected payload.",
            502,
        )
    asset, _entry = resolve_perp_asset(symbol, meta)
    if asset.index >= len(contexts):
        raise VenueAdapterError(
            "venue_invalid_response",
            f"Hyperliquid metaAndAssetCtxs did not include a context for '{asset.name}'.",
            502,
        )
    context = contexts[asset.index]
    raw = context.get("markPx") if isinstance(context, dict) else None
    if isinstance(raw, bool) or not isinstance(raw, (str, int, float)):
        raise VenueAdapterError(
            "venue_invalid_response",
            f"Hyperliquid returned no mark price for '{asset.name}'.",
            502,
        )
    try:
        value = Decimal(str(raw))
    except InvalidOperation as exc:
        raise VenueAdapterError(
            "venue_invalid_response",
            f"Hyperliquid returned an unreadable mark price for '{asset.name}'.",
            502,
        ) from exc
    if not value.is_finite() or value <= 0:
        raise VenueAdapterError(
            "venue_invalid_response",
            f"Hyperliquid returned an invalid mark price for '{asset.name}'.",
            502,
        )
    return asset.name, format(value.normalize(), "f")


def _entry_to_asset(index: int, entry: dict[str, Any]) -> PerpAsset:
    try:
        sz_decimals = int(entry["szDecimals"])
        max_leverage = int(entry["maxLeverage"])
    except (KeyError, TypeError, ValueError) as exc:
        raise VenueAdapterError(
            "venue_invalid_metadata",
            f"Hyperliquid metadata for '{entry.get('name')}' is incomplete.",
            502,
        ) from exc
    margin_table_id = entry.get("marginTableId")
    return PerpAsset(
        name=str(entry["name"]),
        index=index,
        sz_decimals=sz_decimals,
        max_leverage=max_leverage,
        margin_table_id=int(margin_table_id) if isinstance(margin_table_id, int) else None,
    )


class HyperliquidAdapter:
    """Read-only adapter for Hyperliquid public info, on testnet or mainnet.

    Submission is deliberately absent: the user's browser wallet signs and
    submits the action through the venue SDK. This adapter only reads public
    ``meta``, ``allMids``, account, order and market data for previews,
    reconciliation and account intelligence.
    """

    venue = "hyperliquid"

    def __init__(self, network: str = "testnet") -> None:
        if network not in SUPPORTED_NETWORKS:
            raise VenueAdapterError(
                "unsupported_network",
                f"Hyperliquid adapter does not support network '{network}'.",
                422,
            )
        self.network = network

    @property
    def base_url(self) -> str:
        if self.network == "mainnet":
            return settings.execution_hyperliquid_mainnet_url.rstrip("/")
        return settings.execution_hyperliquid_testnet_url.rstrip("/")

    def _request_info(self, body: dict[str, Any]) -> Any:
        url = f"{self.base_url}/info"
        try:
            response = httpx.post(url, json=body, timeout=settings.execution_http_timeout_s)
        except httpx.HTTPError as exc:
            raise VenueAdapterError(
                "venue_unreachable",
                f"Hyperliquid {self.network} info request failed ({type(exc).__name__}).",
                502,
            ) from exc
        if response.status_code >= 400:
            raise VenueAdapterError(
                "venue_error",
                f"Hyperliquid {self.network} returned HTTP {response.status_code}.",
                502,
            )
        try:
            return response.json()
        except ValueError as exc:
            raise VenueAdapterError(
                "venue_invalid_response",
                f"Hyperliquid {self.network} returned non-JSON data.",
                502,
            ) from exc

    def _post_info(self, body: dict[str, Any]) -> dict[str, Any]:
        data = self._request_info(body)
        if not isinstance(data, dict):
            raise VenueAdapterError(
                "venue_invalid_response",
                f"Hyperliquid {self.network} returned an unexpected payload.",
                502,
            )
        return data

    def _meta(self) -> tuple[dict[str, Any], datetime]:
        global _META_CACHE
        with _META_LOCK:
            now_mono = time.monotonic()
            if (
                _META_CACHE is not None
                and now_mono - _META_CACHE[0] < _META_TTL_S
                and _META_CACHE[3] == self.base_url
            ):
                return _META_CACHE[1], _META_CACHE[2]
        data = self._post_info({"type": "meta"})
        fetched_at = datetime.now(UTC)
        with _META_LOCK:
            _META_CACHE = (time.monotonic(), data, fetched_at, self.base_url)
        return data, fetched_at

    def _mids(self) -> tuple[dict[str, Any], datetime]:
        global _MIDS_CACHE
        with _MIDS_LOCK:
            now_mono = time.monotonic()
            if (
                _MIDS_CACHE is not None
                and now_mono - _MIDS_CACHE[0] < _MIDS_TTL_S
                and _MIDS_CACHE[3] == self.base_url
            ):
                return _MIDS_CACHE[1], _MIDS_CACHE[2]
        data = self._post_info({"type": "allMids"})
        fetched_at = datetime.now(UTC)
        with _MIDS_LOCK:
            _MIDS_CACHE = (time.monotonic(), data, fetched_at, self.base_url)
        return data, fetched_at

    def mid(self, symbol: str) -> VenueMid:
        mids, fetched_at = self._mids()
        asset, mid = resolve_mid(symbol, mids)
        return VenueMid(
            asset=asset,
            mid=mid,
            retrieved_at=fetched_at,
            source='POST /info {type: "allMids"}',
        )

    def mark(self, symbol: str) -> VenueMark:
        data = self._request_info({"type": "metaAndAssetCtxs"})
        asset, mark = resolve_mark(symbol, data)
        return VenueMark(
            asset=asset,
            mark=mark,
            retrieved_at=datetime.now(UTC),
            source='POST /info {type: "metaAndAssetCtxs"}',
        )

    def perp_asset(self, symbol: str) -> VenueAssetMetadata:
        meta, fetched_at = self._meta()
        asset, entry = resolve_perp_asset(symbol, meta)
        universe = meta.get("universe")
        return VenueAssetMetadata(
            asset=asset,
            raw_entry=entry,
            retrieved_at=fetched_at,
            endpoint=self.base_url,
            universe_size=len(universe) if isinstance(universe, list) else 0,
        )

    def account_state(self, wallet_address: str) -> dict[str, Any]:
        state = self._post_info({"type": "clearinghouseState", "user": wallet_address})
        return {
            "network": self.network,
            "address": wallet_address,
            "state": state,
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "source": 'POST /info {type: "clearinghouseState"}',
        }

    def spot_state(self, wallet_address: str) -> dict[str, Any]:
        state = self._post_info({"type": "spotClearinghouseState", "user": wallet_address})
        return {
            "network": self.network,
            "address": wallet_address,
            "state": state,
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "source": 'POST /info {type: "spotClearinghouseState"}',
        }

    def open_orders(self, wallet_address: str) -> dict[str, Any]:
        data = self._request_info({"type": "openOrders", "user": wallet_address})
        orders = data if isinstance(data, list) else (data.get("orders") if isinstance(data, dict) else [])
        return {
            "network": self.network,
            "address": wallet_address,
            "orders": orders if isinstance(orders, list) else [],
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "source": 'POST /info {type: "openOrders"}',
        }

    def user_fills(self, wallet_address: str) -> dict[str, Any]:
        data = self._request_info({"type": "userFills", "user": wallet_address})
        fills = data if isinstance(data, list) else (data.get("fills") if isinstance(data, dict) else [])
        return {
            "network": self.network,
            "address": wallet_address,
            "fills": fills if isinstance(fills, list) else [],
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "source": 'POST /info {type: "userFills"}',
        }

    def user_funding(self, wallet_address: str) -> dict[str, Any]:
        data = self._request_info({"type": "userFunding", "user": wallet_address})
        entries = data if isinstance(data, list) else (data.get("funding") if isinstance(data, dict) else [])
        return {
            "network": self.network,
            "address": wallet_address,
            "entries": entries if isinstance(entries, list) else [],
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "source": 'POST /info {type: "userFunding"}',
        }

    def portfolio(self, wallet_address: str) -> dict[str, Any]:
        data = self._request_info({"type": "portfolio", "user": wallet_address})
        periods = data if isinstance(data, list) else []
        return {
            "network": self.network,
            "address": wallet_address,
            "portfolio": periods,
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "source": 'POST /info {type: "portfolio"}',
        }

    def l2_book(self, coin: str) -> dict[str, Any]:
        book = self._post_info({"type": "l2Book", "coin": coin})
        return {
            "network": self.network,
            "coin": coin,
            "book": book,
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "source": 'POST /info {type: "l2Book"}',
        }

    def order_status(self, wallet_address: str, cloid: str, oid: int | None = None) -> VenueOrderStatus:
        # Always query by the intent's cloid, never by a browser-reported oid:
        # this binds the venue response to this specific intent and prevents
        # claiming an unrelated existing order as this intent's result.
        raw = self._post_info({"type": "orderStatus", "user": wallet_address, "oid": cloid})
        now = datetime.now(UTC)
        if raw.get("status") == "unknownOid":
            return VenueOrderStatus(status="unknownOid", oid=oid, raw=raw, retrieved_at=now, cloid=None)
        wrapper = raw.get("order") if raw.get("status") == "order" else None
        if not isinstance(wrapper, dict):
            # Unrecognised wrapper: never turn it into a confirmation.
            return VenueOrderStatus(status="unknown", oid=oid, raw=raw, retrieved_at=now, cloid=None)
        order = wrapper.get("order") if isinstance(wrapper.get("order"), dict) else {}
        resolved_oid = order.get("oid") if isinstance(order.get("oid"), int) else oid
        reported_cloid = order.get("cloid")
        remaining = order.get("sz") if isinstance(order.get("sz"), str) else None
        original = order.get("origSz") if isinstance(order.get("origSz"), str) else None
        filled: str | None = None
        try:
            if remaining is not None and original is not None:
                filled = format(Decimal(original) - Decimal(remaining), "f")
        except InvalidOperation:
            filled = None
        return VenueOrderStatus(
            status=str(wrapper.get("status") or "unknown"),
            oid=resolved_oid,
            raw=raw,
            retrieved_at=now,
            cloid=reported_cloid if isinstance(reported_cloid, str) else None,
            remaining_size=remaining,
            original_size=original,
            filled_size=filled,
        )

    @staticmethod
    def metadata_payload(meta: VenueAssetMetadata) -> dict[str, Any]:
        return {
            "asset": {
                "name": meta.asset.name,
                "index": meta.asset.index,
                "sz_decimals": meta.asset.sz_decimals,
                "max_leverage": meta.asset.max_leverage,
                "margin_table_id": meta.asset.margin_table_id,
            },
            "raw_entry": meta.raw_entry,
            "retrieved_at": iso_utc(meta.retrieved_at),
            "endpoint": meta.endpoint,
            "info_endpoint": f"{meta.endpoint}/info",
            "source": meta.source,
            "universe_size": meta.universe_size,
        }


# Backwards-compatible name for callers that only ever used testnet.
class HyperliquidTestnetAdapter(HyperliquidAdapter):
    def __init__(self) -> None:
        super().__init__("testnet")
