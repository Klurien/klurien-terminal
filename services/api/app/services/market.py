from __future__ import annotations

import copy
import logging
import re
import time
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.cache import cache
from app.config import settings
from app.models import BarSet, Instrument, PriceBar, ProviderFetch
from app.providers.base import MarketDataProvider, OHLCVResult, ProviderError, Quote
from app.providers.registry import registry
from app.services.provenance import build_ohlcv_meta, iso_utc, license_meta
from app.services.resilience import (
    call_with_retry,
    open_circuit_detail,
    provider_circuit,
)

logger = logging.getLogger(__name__)

# Same contract as watchlists/alerts: canonical instrument symbols only, never
# path fragments or query delimiters that a provider could interpolate into a URL.
_SYMBOL_RE = re.compile(r"^[A-Z0-9^=._-]{1,32}$")

BAR_CACHE_TTL_S = {
    "1d": 900,
    "1wk": 3600,
    "1mo": 3600,
    "1h": 300,
    "15m": 180,
    "5m": 120,
    "1m": 60,
    "45s": 30,
    "15s": 15,
    "10s": 10,
}


def _cache_backend() -> str:
    return str(cache.health().get("backend", "unknown"))


class MarketService:
    def __init__(self, db: Session) -> None:
        self.db = db

    # ------------------------------------------------------------------ helpers
    def _instrument(self, symbol: str) -> Instrument | None:
        return self.db.get(Instrument, symbol)

    def _resolve(self, raw_symbol: str) -> tuple[str, Instrument | None]:
        symbol = (raw_symbol or "").strip()
        if not symbol:
            raise ProviderError(
                "invalid_symbol",
                "A symbol is required.",
                provider="klurien",
                status_code=422,
            )
        if len(symbol) > 32:
            raise ProviderError(
                "invalid_symbol",
                "Symbol is too long.",
                provider="klurien",
                status_code=422,
            )
        if not _SYMBOL_RE.fullmatch(symbol.upper()):
            raise ProviderError(
                "invalid_symbol",
                f"'{raw_symbol}' is not a valid instrument symbol.",
                provider="klurien",
                status_code=422,
            )
        instrument = self._instrument(symbol) or self._instrument(symbol.upper())
        canonical = instrument.symbol if instrument else symbol.upper()
        return canonical, instrument

    @staticmethod
    def _is_crypto(symbol: str) -> bool:
        return symbol.upper() in {
            "BTC-USD",
            "ETH-USD",
            "SOL-USD",
            "XRP-USD",
            "ADA-USD",
        } or symbol.upper().endswith("USDT")

    def _providers_for(
        self,
        symbol: str,
        requested: str,
        interval: str = "1d",
        instrument: Instrument | None = None,
    ) -> list[MarketDataProvider]:
        if requested and requested != "auto":
            return [registry.get(requested)]
        if self._is_crypto(symbol):
            return [registry.get(name) for name in ("binance", "cnbc", "yahoo")]
        if interval in {"1h", "15m", "5m", "1m", "45s", "15s", "10s"}:
            return [registry.get("cnbc"), registry.get("yahoo")]

        asset_class = instrument.asset_class if instrument else None
        exchange = (instrument.exchange or "").upper() if instrument else ""
        if asset_class in {"equity", "etf", "fixed_income"} and exchange in {
            "NASDAQ",
            "NYSE",
            "NYSEARCA",
        }:
            return [registry.get(name) for name in ("nasdaq", "cnbc", "yahoo")]
        if asset_class == "index":
            return [registry.get(name) for name in ("cnbc", "nasdaq", "yahoo")]
        if instrument is None:
            return [registry.get(name) for name in ("cnbc", "nasdaq", "yahoo")]
        return [registry.get(name) for name in ("cnbc", "yahoo")]

    def _quote_providers_for(
        self,
        symbol: str,
        requested: str,
        instrument: Instrument | None = None,
    ) -> list[MarketDataProvider]:
        # Snapshot quotes come from the lightest endpoint first. CNBC's quote
        # service is consistently faster than the Nasdaq quote page, and the
        # fallback order preserves coverage for non-US symbols.
        if requested and requested != "auto":
            return [registry.get(requested)]
        if self._is_crypto(symbol):
            return [registry.get(name) for name in ("binance", "cnbc", "yahoo")]
        return [registry.get(name) for name in ("cnbc", "nasdaq", "yahoo")]

    def _record_fetch(
        self,
        provider: str,
        dataset: str,
        symbol: str | None,
        status: str,
        latency_ms: int | None,
        error_code: str | None = None,
        error_detail: str | None = None,
    ) -> None:
        try:
            self.db.add(
                ProviderFetch(
                    provider=provider,
                    dataset=dataset,
                    symbol=symbol,
                    status=status,
                    latency_ms=latency_ms,
                    error_code=error_code,
                    error_detail=(error_detail or "")[:2000] or None,
                    requested_at=datetime.now(UTC),
                )
            )
            self.db.commit()
        except Exception:  # noqa: BLE001 - operational logging must not mask the result
            logger.exception("Could not write provider_fetches row")
            self.db.rollback()

    # ------------------------------------------------------------------- OHLCV
    def get_ohlcv(
        self,
        raw_symbol: str,
        interval: str = "1d",
        range_: str = "1y",
        provider_name: str = "auto",
    ) -> dict[str, Any]:
        symbol, instrument = self._resolve(raw_symbol)
        cached = self._cached_barset(
            symbol, interval, range_, None if provider_name == "auto" else provider_name
        )
        if cached is not None:
            return self._envelope_from_cached(cached)

        providers = self._providers_for(symbol, provider_name, interval, instrument)
        preferred = providers[0].meta.id if providers else None
        last_error: ProviderError | None = None
        skipped: list[str] = []
        for provider in providers:
            decision = provider_circuit.allow(provider.meta.id)
            if not decision.allowed and provider_name == "auto":
                skipped.append(open_circuit_detail(provider.meta.id, decision))
                logger.warning(
                    "Skipping provider %s for %s: circuit open",
                    provider.meta.id,
                    symbol,
                    extra={"provider": provider.meta.id},
                )
                continue

            started = time.perf_counter()
            try:
                result = call_with_retry(
                    provider.meta.id,
                    lambda selected=provider: selected.ohlcv(symbol, interval, range_),
                )
            except ProviderError as exc:
                provider_circuit.record_failure(provider.meta.id, f"{exc.code}: {exc.message}")
                latency = int((time.perf_counter() - started) * 1000)
                self._record_fetch(
                    provider.meta.id,
                    "market.ohlcv",
                    symbol,
                    "error",
                    latency,
                    exc.code,
                    exc.detail or exc.message,
                )
                last_error = exc
                logger.warning(
                    "Provider %s failed for %s: %s",
                    provider.meta.id,
                    symbol,
                    exc.code,
                    extra={"provider": provider.meta.id},
                )
                continue

            provider_circuit.record_success(provider.meta.id)
            latency = int((time.perf_counter() - started) * 1000)
            envelope = self._store_ohlcv(result, provider, instrument)
            self._record_fetch(provider.meta.id, "market.ohlcv", symbol, "ok", latency)
            self._annotate_provider_selection(envelope, preferred, provider.meta.id)
            return envelope

        stale = self._stale_barset(
            symbol, interval, range_, None if provider_name == "auto" else provider_name
        )
        if stale is not None:
            envelope = self._envelope_from_cached(stale)
            envelope["meta"]["cache"] = "stale"
            envelope["meta"]["stale"] = True
            envelope["meta"]["quality"]["status"] = "degraded"
            envelope["meta"].setdefault("warnings", []).append(
                "Every provider failed; showing the last stored snapshot from "
                f"{iso_utc(stale.retrieved_at)}. It is stale, not a live observation."
            )
            if last_error:
                envelope["meta"]["warnings"].append(
                    f"Last provider error: {last_error.code}: {last_error.message}"
                )
            return envelope

        if last_error is not None:
            raise last_error
        raise ProviderError(
            "provider_unavailable",
            "No market-data provider is currently available.",
            provider="klurien",
            status_code=503,
            detail="; ".join(skipped) or "No provider matched this instrument and interval.",
        )

    @staticmethod
    def _annotate_provider_selection(envelope: dict[str, Any], preferred: str | None, used: str) -> None:
        fallback = preferred is not None and preferred != used
        envelope["meta"]["provider_selection"] = {
            "preferred": preferred,
            "used": used,
            "fallback": fallback,
        }
        if fallback:
            envelope["meta"].setdefault("warnings", []).append(
                f"Fallback provider {used} used; {preferred} was unavailable. "
                "The instrument identity and provider are shown with the data."
            )

    def _stale_barset(
        self, symbol: str, interval: str, range_: str, provider: str | None = None
    ) -> BarSet | None:
        statement = select(BarSet).where(
            BarSet.symbol == symbol,
            BarSet.interval == interval,
            BarSet.range == range_,
        )
        if provider:
            statement = statement.where(BarSet.provider == provider)
        return self.db.execute(
            statement.options(selectinload(BarSet.bars)).order_by(BarSet.retrieved_at.desc()).limit(1)
        ).scalar_one_or_none()

    def _cached_barset(
        self, symbol: str, interval: str, range_: str, provider: str | None = None
    ) -> BarSet | None:
        ttl = BAR_CACHE_TTL_S.get(interval, 300)
        cutoff = datetime.now(UTC) - timedelta(seconds=ttl)
        statement = (
            select(BarSet)
            .where(
                BarSet.symbol == symbol,
                BarSet.interval == interval,
                BarSet.range == range_,
                BarSet.retrieved_at >= cutoff,
            )
            .options(selectinload(BarSet.bars))
            .order_by(BarSet.retrieved_at.desc())
            .limit(1)
        )
        if provider:
            statement = statement.where(BarSet.provider == provider)
        return self.db.execute(statement).scalar_one_or_none()

    def _store_ohlcv(
        self,
        result: OHLCVResult,
        provider: MarketDataProvider,
        instrument: Instrument | None,
    ) -> dict[str, Any]:
        now = datetime.now(UTC)
        instrument_meta = (
            {
                "symbol": instrument.symbol,
                "name": instrument.name,
                "asset_class": instrument.asset_class,
                "exchange": instrument.exchange,
                "currency": instrument.currency,
                "units": instrument.units,
            }
            if instrument
            else None
        )
        meta = build_ohlcv_meta(
            result,
            provider,
            cache="miss",
            served_at=now,
            instrument=instrument_meta,
        )
        latest = self.db.execute(
            select(BarSet)
            .where(
                BarSet.symbol == result.symbol,
                BarSet.interval == result.interval,
                BarSet.range == result.range,
                BarSet.provider == result.provider,
            )
            .options(selectinload(BarSet.bars))
            .order_by(BarSet.retrieved_at.desc())
            .limit(1)
        ).scalar_one_or_none()
        if latest is not None and latest.content_hash == meta.get("content_hash"):
            # The provider returned identical content. Reuse the immutable
            # snapshot instead of appending a duplicate on every poll.
            envelope = self._envelope_from_cached(latest)
            envelope["meta"]["cache"] = "unchanged"
            envelope["meta"].setdefault("warnings", []).append(
                "Provider content is unchanged; the stored bar set was reused."
            )
            return envelope
        barset = BarSet(
            symbol=result.symbol,
            interval=result.interval,
            range=result.range,
            provider=result.provider,
            retrieved_at=result.retrieved_at,
            observation_start=result.bars[0].ts,
            observation_end=result.bars[-1].ts,
            row_count=len(result.bars),
            meta=meta,
            content_hash=meta.get("content_hash"),
        )
        barset.bars = [
            PriceBar(
                ts=bar.ts,
                open=bar.open,
                high=bar.high,
                low=bar.low,
                close=bar.close,
                adj_close=bar.adj_close,
                volume=bar.volume,
            )
            for bar in result.bars
        ]
        try:
            self.db.add(barset)
            self.db.commit()
        except Exception:
            self.db.rollback()
            logger.exception("Could not persist bar set for %s", result.symbol)
            raise

        return {
            "data": {
                "symbol": result.symbol,
                "interval": result.interval,
                "range": result.range,
                "bars": [self._bar_payload(bar, result.bar_time_format) for bar in result.bars],
            },
            "meta": {**meta, "bar_set_id": barset.id},
        }

    def _envelope_from_cached(self, barset: BarSet) -> dict[str, Any]:
        meta = copy.deepcopy(barset.meta)
        meta["cache"] = "db_hit"
        meta["bar_set_id"] = barset.id
        meta["served_at"] = iso_utc(datetime.now(UTC))
        bars = barset.bars
        if len(bars) != barset.row_count:
            meta.setdefault("warnings", []).append(
                f"Stored row count mismatch: expected {barset.row_count}, found {len(bars)}."
            )
            meta.setdefault("quality", {})["status"] = "degraded"
        fmt = meta.get("bar_time_format", "business_day")
        return {
            "data": {
                "symbol": barset.symbol,
                "interval": barset.interval,
                "range": barset.range,
                "bars": [self._bar_payload(bar, fmt) for bar in bars],
            },
            "meta": meta,
        }

    @staticmethod
    def _bar_payload(bar: PriceBar, fmt: str) -> dict[str, Any]:
        return {
            "time": bar.ts.date().isoformat() if fmt == "business_day" else int(bar.ts.timestamp()),
            "open": float(bar.open),
            "high": float(bar.high),
            "low": float(bar.low),
            "close": float(bar.close),
            "adj_close": float(bar.adj_close) if bar.adj_close is not None else None,
            "volume": float(bar.volume) if bar.volume is not None else None,
        }

    # ------------------------------------------------------------------ quotes
    def get_quote(self, raw_symbol: str, provider_name: str = "auto") -> dict[str, Any]:
        symbol, instrument = self._resolve(raw_symbol)
        key = f"quote:v1:{provider_name}:{symbol}"
        cached = cache.get(key)
        if isinstance(cached, dict):
            # Copy before annotating: the cached object must keep its original
            # "miss" metadata for later hits.
            envelope = copy.deepcopy(cached)
            envelope["meta"]["cache"] = "cache_hit"
            envelope["meta"]["served_at"] = iso_utc(datetime.now(UTC))
            return envelope

        providers = self._quote_providers_for(symbol, provider_name, instrument)
        preferred = providers[0].meta.id if providers else None
        last_error: ProviderError | None = None
        skipped: list[str] = []
        for provider in providers:
            decision = provider_circuit.allow(provider.meta.id)
            if not decision.allowed and provider_name == "auto":
                skipped.append(open_circuit_detail(provider.meta.id, decision))
                continue
            started = time.perf_counter()
            try:
                quote = call_with_retry(provider.meta.id, lambda selected=provider: selected.quote(symbol))
            except ProviderError as exc:
                provider_circuit.record_failure(provider.meta.id, f"{exc.code}: {exc.message}")
                latency = int((time.perf_counter() - started) * 1000)
                self._record_fetch(
                    provider.meta.id, "market.quote", symbol, "error", latency, exc.code, exc.detail
                )
                last_error = exc
                continue
            provider_circuit.record_success(provider.meta.id)
            latency = int((time.perf_counter() - started) * 1000)
            envelope = self._quote_envelope(quote, provider, instrument)
            self._annotate_provider_selection(envelope, preferred, provider.meta.id)
            cache.set(key, envelope, settings.quote_cache_ttl_s)
            self._record_fetch(provider.meta.id, "market.quote", symbol, "ok", latency)
            return envelope

        if last_error is not None:
            raise last_error
        raise ProviderError(
            "provider_unavailable",
            "No quote provider is currently available.",
            provider="klurien",
            status_code=503,
            detail="; ".join(skipped) or "No provider matched this instrument.",
        )

    def _quote_envelope(
        self,
        quote: Quote,
        provider: MarketDataProvider,
        instrument: Instrument | None,
    ) -> dict[str, Any]:
        now = datetime.now(UTC)
        units = instrument.units if instrument else "price"
        currency = quote.currency or (instrument.currency if instrument else "UNKNOWN")
        display_name = (instrument.name if instrument else None) or quote.raw_meta.get("name") or quote.symbol
        return {
            "data": {
                "symbol": quote.symbol,
                "price": quote.price,
                "previous_close": quote.previous_close,
                "change": quote.change,
                "change_pct": quote.change_pct,
                "currency": currency,
                "exchange": (instrument.exchange if instrument else None) or quote.exchange,
                "instrument_type": quote.instrument_type,
                "market_time": iso_utc(quote.market_time),
            },
            "meta": {
                "provider": quote.provider,
                "provider_name": provider.meta.name,
                "dataset": "market.quote",
                "instrument": {
                    "symbol": quote.symbol,
                    "name": display_name,
                    "asset_class": (instrument.asset_class if instrument else None),
                    "currency": currency,
                    "units": units,
                    "in_catalog": instrument is not None,
                },
                "retrieved_at": iso_utc(quote.retrieved_at),
                "served_at": iso_utc(now),
                "market_time": iso_utc(quote.market_time),
                "market_time_precision": quote.raw_meta.get("market_time_precision"),
                "currency": currency,
                "units": units,
                "frequency": "snapshot",
                "update_frequency": "provider-dependent",
                "delay": provider.meta.delay_policy,
                "is_live": False,
                "cache": "miss",
                "quality": {
                    "status": "ok" if quote.price > 0 else "degraded",
                    "checks": ["price_positive", "previous_close_optional"],
                },
                "warnings": quote.warnings,
                "license": license_meta(provider),
                "provider_homepage": provider.meta.homepage,
            },
        }

    def get_quotes(self, symbols: list[str], provider_name: str = "auto") -> dict[str, Any]:
        requested = []
        seen = set()
        for symbol in symbols:
            clean = symbol.strip()
            if clean and clean not in seen:
                seen.add(clean)
                requested.append(clean)
        requested = requested[:12]

        quotes: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []
        for symbol in requested:
            try:
                quotes.append(self.get_quote(symbol, provider_name))
            except ProviderError as exc:
                errors.append(
                    {
                        "symbol": symbol,
                        "code": exc.code,
                        "message": exc.message,
                    }
                )
            except Exception as exc:  # noqa: BLE001 - one symbol must not break the batch
                logger.exception("Unexpected quote failure for %s", symbol)
                errors.append({"symbol": symbol, "code": "internal_error", "message": str(exc)})

        now = datetime.now(UTC)
        providers = sorted({quote["meta"]["provider"] for quote in quotes})
        return {
            "data": {
                "quotes": quotes,
                "errors": errors,
            },
            "meta": {
                "dataset": "market.quotes",
                "requested": len(requested),
                "returned": len(quotes),
                "failed": len(errors),
                "providers": providers,
                "retrieved_at": iso_utc(now),
                "served_at": iso_utc(now),
                "cache_backend": _cache_backend(),
                "is_live": False,
                "quality": {
                    "status": "ok" if not errors else ("partial" if quotes else "error"),
                },
                "warnings": [] if not errors else ["Some symbols failed; failures are listed explicitly."],
            },
        }

    # ------------------------------------------------------------------ search
    def search(self, query: str, limit: int = 12) -> dict[str, Any]:
        query = query.strip()
        if len(query) < 1:
            return {
                "data": {"results": []},
                "meta": {
                    "query": query,
                    "retrieved_at": iso_utc(datetime.now(UTC)),
                    "warnings": ["Empty query."],
                },
            }

        local_statement = (
            select(Instrument)
            .where(Instrument.active.is_(True))
            .where((Instrument.symbol.ilike(f"%{query}%")) | (Instrument.name.ilike(f"%{query}%")))
            .order_by(Instrument.sort_order)
            .limit(limit)
        )
        local = self.db.execute(local_statement).scalars().all()
        results: list[dict[str, Any]] = [
            {
                "symbol": row.symbol,
                "name": row.name,
                "asset_class": row.asset_class,
                "exchange": row.exchange,
                "currency": row.currency,
                "units": row.units,
                "provider": row.provider,
                "in_catalog": True,
                "score": None,
            }
            for row in local
        ]
        warnings: list[str] = []
        external_count = 0
        if len(query) >= 2:
            try:
                yahoo = registry.get("yahoo")
                existing = {row["symbol"].upper() for row in results}
                for hit in yahoo.search(query, limit=limit):
                    if hit.symbol.upper() in existing:
                        continue
                    existing.add(hit.symbol.upper())
                    results.append(
                        {
                            "symbol": hit.symbol,
                            "name": hit.name,
                            "asset_class": hit.asset_class,
                            "exchange": hit.exchange,
                            "currency": hit.currency,
                            "units": "price",
                            "provider": hit.provider,
                            "in_catalog": False,
                            "score": hit.score,
                        }
                    )
                    external_count += 1
            except ProviderError as exc:
                warnings.append(f"External search unavailable: {exc.message}")
                logger.warning("Search provider failed: %s", exc.code)

        return {
            "data": {"results": results[: limit + 8]},
            "meta": {
                "query": query,
                "local_count": len(local),
                "external_count": external_count,
                "retrieved_at": iso_utc(datetime.now(UTC)),
                "warnings": warnings,
            },
        }
