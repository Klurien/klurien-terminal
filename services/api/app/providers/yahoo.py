from __future__ import annotations

import logging
import time
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx

from app.config import settings
from app.providers.base import (
    Bar,
    LicenseInfo,
    MarketDataProvider,
    OHLCVResult,
    ProviderCapabilities,
    ProviderError,
    ProviderHealth,
    ProviderMeta,
    Quote,
    SearchHit,
)

logger = logging.getLogger(__name__)

CHART_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
SEARCH_URL = "https://query1.finance.yahoo.com/v1/finance/search"

ALLOWED_RANGES = {"1d", "5d", "1mo", "3mo", "6mo", "ytd", "1y", "2y", "5y", "10y", "max"}
DAILY_INTERVALS = {"1d", "1wk", "1mo"}
INTRADAY_INTERVALS = {"1h", "15m", "5m", "1m"}

_QUOTE_TYPE_MAP = {
    "EQUITY": "equity",
    "ETF": "etf",
    "INDEX": "index",
    "CURRENCY": "fx",
    "CRYPTOCURRENCY": "crypto",
    "FUTURE": "derivative",
    "MUTUALFUND": "etf",
}

_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
    ),
    "Accept": "application/json,text/plain,*/*",
}


def _at(values: list[Any] | None, index: int) -> Any | None:
    if values is None or index >= len(values):
        return None
    return values[index]


class YahooProvider(MarketDataProvider):
    meta = ProviderMeta(
        id="yahoo",
        name="Yahoo Finance (unofficial chart endpoint)",
        datasets=("market.ohlcv", "market.quote", "market.search"),
        license=LicenseInfo(
            name="Yahoo Finance API — unofficial, no public SLA",
            redistribution="prohibited",
            terms_url="https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html",
            attribution="Data via Yahoo Finance",
            note="Prototype/research use only. A licensed market-data vendor is required for production.",
        ),
        homepage="https://finance.yahoo.com",
        delay_policy="indicative_delayed",
        capabilities=ProviderCapabilities(
            asset_classes=(
                "equity",
                "etf",
                "index",
                "fx",
                "commodity",
                "crypto",
                "fixed_income",
                "derivative",
            ),
            intervals=("1d", "1wk", "1mo", "1h", "15m", "5m", "1m"),
            realtime="indicative_delayed",
            authentication="none",
            redistribution="prohibited",
            historical_depth="Provider-dependent; intraday history is shallow.",
            notes=(
                "Unofficial chart/search endpoint, frequently rate-limited.",
                "Used as fallback and for external symbol search only.",
            ),
        ),
    )

    def __init__(self) -> None:
        self._client = httpx.Client(
            timeout=settings.http_timeout_s,
            headers=_HEADERS,
            follow_redirects=True,
        )

    def close(self) -> None:
        self._client.close()

    def _get_json(self, url: str, params: dict[str, Any], timeout: float | None = None) -> dict[str, Any]:
        try:
            if timeout is None:
                response = self._client.get(url, params=params)
            else:
                response = self._client.get(url, params=params, timeout=timeout)
        except httpx.TimeoutException as exc:
            raise ProviderError(
                "upstream_timeout",
                "Yahoo Finance did not respond in time.",
                provider=self.meta.id,
                status_code=504,
                detail=str(exc),
            ) from exc
        except httpx.HTTPError as exc:
            raise ProviderError(
                "upstream_unreachable",
                "Yahoo Finance could not be reached.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc

        if response.status_code == 404:
            raise ProviderError(
                "symbol_not_found",
                "Yahoo Finance has no data for this symbol.",
                provider=self.meta.id,
                status_code=404,
            )
        if response.status_code == 429:
            raise ProviderError(
                "rate_limited",
                "Yahoo Finance rate limit reached.",
                provider=self.meta.id,
                status_code=429,
                detail=response.headers.get("Retry-After"),
            )
        if response.status_code >= 500:
            raise ProviderError(
                "upstream_error",
                f"Yahoo Finance returned HTTP {response.status_code}.",
                provider=self.meta.id,
                status_code=502,
            )
        if response.status_code >= 400:
            raise ProviderError(
                "upstream_rejected",
                f"Yahoo Finance rejected the request (HTTP {response.status_code}).",
                provider=self.meta.id,
                status_code=502,
            )
        try:
            return response.json()
        except ValueError as exc:
            raise ProviderError(
                "invalid_upstream_payload",
                "Yahoo Finance returned a non-JSON response.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc

    def _request_chart(self, symbol: str, interval: str, range_: str) -> dict[str, Any]:
        encoded = quote(symbol, safe="^=.-_")
        payload = self._get_json(
            CHART_URL.format(symbol=encoded),
            {
                "range": range_,
                "interval": interval,
                "includePrePost": "false",
                "events": "div,splits",
            },
        )
        chart = payload.get("chart") or {}
        if chart.get("error"):
            error = chart["error"]
            code = "symbol_not_found" if error.get("code") == "Not Found" else "upstream_error"
            raise ProviderError(
                code,
                error.get("description") or "Yahoo Finance returned an error.",
                provider=self.meta.id,
                status_code=404 if code == "symbol_not_found" else 502,
            )
        results = chart.get("result") or []
        if not results:
            raise ProviderError(
                "no_data",
                "Yahoo Finance returned no result for this symbol.",
                provider=self.meta.id,
                status_code=404,
            )
        return results[0]

    def ohlcv(self, symbol: str, interval: str, range_: str) -> OHLCVResult:
        symbol = symbol.strip()
        if interval not in DAILY_INTERVALS | INTRADAY_INTERVALS:
            raise ProviderError(
                "invalid_interval",
                f"Unsupported interval '{interval}'.",
                provider=self.meta.id,
                status_code=422,
                detail=f"Supported: {sorted(DAILY_INTERVALS | INTRADAY_INTERVALS)}",
            )
        if range_ not in ALLOWED_RANGES:
            raise ProviderError(
                "invalid_range",
                f"Unsupported range '{range_}'.",
                provider=self.meta.id,
                status_code=422,
                detail=f"Supported: {sorted(ALLOWED_RANGES)}",
            )
        if interval == "1m" and range_ not in {"1d", "5d"}:
            raise ProviderError(
                "invalid_range_for_interval",
                "1m history is limited to 1d or 5d by the provider.",
                provider=self.meta.id,
                status_code=422,
            )
        if interval in {"15m", "5m"} and range_ not in {"1d", "5d", "1mo"}:
            raise ProviderError(
                "invalid_range_for_interval",
                f"{interval} history is limited to 1d, 5d or 1mo by the provider.",
                provider=self.meta.id,
                status_code=422,
            )
        if interval == "1h" and range_ in {"2y", "5y", "10y", "max"}:
            raise ProviderError(
                "invalid_range_for_interval",
                "Hourly history is limited to 1y by the provider.",
                provider=self.meta.id,
                status_code=422,
            )

        retrieved_at = datetime.now(UTC)
        result = self._request_chart(symbol, interval, range_)
        return self._parse_chart(result, symbol, interval, range_, retrieved_at)

    def _parse_chart(
        self,
        result: dict[str, Any],
        symbol: str,
        interval: str,
        range_: str,
        retrieved_at: datetime,
    ) -> OHLCVResult:
        meta = result.get("meta") or {}
        timestamps: list[int] = result.get("timestamp") or []
        indicators = result.get("indicators") or {}
        quote_blocks = indicators.get("quote") or [{}]
        quote_block = quote_blocks[0] if quote_blocks else {}
        adj_blocks = indicators.get("adjclose") or [{}]
        adj_values = (adj_blocks[0] or {}).get("adjclose") if adj_blocks else None

        timezone_name = meta.get("exchangeTimezoneName") or "UTC"
        try:
            exchange_tz = ZoneInfo(timezone_name)
        except ZoneInfoNotFoundError:
            exchange_tz = ZoneInfo("UTC")
            timezone_name = "UTC"

        is_daily = interval in DAILY_INTERVALS
        warnings: list[str] = []
        rows_missing = 0
        rows_invalid = 0
        duplicates = 0
        by_ts: dict[datetime, Bar] = {}

        for index, raw_ts in enumerate(timestamps):
            open_ = _at(quote_block.get("open"), index)
            high = _at(quote_block.get("high"), index)
            low = _at(quote_block.get("low"), index)
            close = _at(quote_block.get("close"), index)
            volume = _at(quote_block.get("volume"), index)
            adj_close = _at(adj_values, index)

            if None in (open_, high, low, close):
                rows_missing += 1
                continue

            open_, high, low, close = float(open_), float(high), float(low), float(close)
            if (
                min(open_, high, low, close) <= 0
                or high + 1e-9 < max(open_, close)
                or low - 1e-9 > min(open_, close)
            ):
                rows_invalid += 1
                continue

            moment = datetime.fromtimestamp(int(raw_ts), tz=UTC)
            if is_daily:
                local_date = moment.astimezone(exchange_tz).date()
                bar_ts = datetime(local_date.year, local_date.month, local_date.day, tzinfo=UTC)
            else:
                bar_ts = moment

            if bar_ts in by_ts:
                duplicates += 1
            by_ts[bar_ts] = Bar(
                ts=bar_ts,
                open=open_,
                high=high,
                low=low,
                close=close,
                volume=float(volume) if volume is not None else None,
                adj_close=float(adj_close) if adj_close is not None else None,
            )

        bars = [by_ts[key] for key in sorted(by_ts)]
        if not bars:
            raise ProviderError(
                "no_data",
                "Yahoo Finance returned no usable bars for this range.",
                provider=self.meta.id,
                status_code=404,
            )

        if rows_missing:
            warnings.append(f"{rows_missing} row(s) skipped because OHLC values were missing.")
        if rows_invalid:
            warnings.append(f"{rows_invalid} row(s) skipped for failing OHLC integrity checks.")
        if duplicates:
            warnings.append(f"{duplicates} duplicate timestamp(s) collapsed to the latest value.")

        currency = meta.get("currency")
        if not currency:
            currency = "UNKNOWN"
            warnings.append("Provider did not report a currency.")

        quality_status = "ok" if not warnings else "degraded"
        quality = {
            "status": quality_status,
            "rows": len(bars),
            "excluded_rows": rows_missing + rows_invalid,
            "duplicate_rows": duplicates,
            "checks": [
                "ohlc_present",
                "prices_positive",
                "high_low_consistent",
                "timestamps_unique",
                "timestamps_ascending",
            ],
        }

        return OHLCVResult(
            provider=self.meta.id,
            symbol=symbol,
            interval=interval,
            range=range_,
            bars=bars,
            retrieved_at=retrieved_at,
            currency=currency,
            exchange=meta.get("fullExchangeName") or meta.get("exchangeName"),
            timezone=timezone_name,
            instrument_type=meta.get("instrumentType"),
            instrument_name=meta.get("shortName") or meta.get("longName"),
            price_adjustment="none" if not is_daily else "splits",
            bar_time_format="business_day" if is_daily else "epoch_seconds",
            warnings=warnings,
            quality=quality,
            raw_meta={
                key: meta.get(key)
                for key in (
                    "symbol",
                    "currency",
                    "exchangeName",
                    "fullExchangeName",
                    "instrumentType",
                    "exchangeTimezoneName",
                    "regularMarketTime",
                    "gmtoffset",
                    "firstTradeDate",
                )
                if meta.get(key) is not None
            },
        )

    def quote(self, symbol: str) -> Quote:
        symbol = symbol.strip()
        retrieved_at = datetime.now(UTC)
        result = self._request_chart(symbol, "1d", "5d")
        meta = result.get("meta") or {}
        bars = self._parse_chart(result, symbol, "1d", "5d", retrieved_at).bars

        price = meta.get("regularMarketPrice")
        warnings: list[str] = ["Yahoo Finance is an unofficial endpoint; values may be delayed."]
        if price is None:
            price = bars[-1].close
            warnings.append("regularMarketPrice missing; using the latest daily close.")
        # chartPreviousClose belongs to the start of the requested 5-day window,
        # not the prior session. Prefer Yahoo's explicit previousClose, then the
        # prior daily bar, and only then the coarser chart value.
        previous_close = meta.get("previousClose")
        if previous_close is None and len(bars) >= 2:
            previous_close = bars[-2].close
            warnings.append("previousClose missing; derived from the prior daily bar.")
        if previous_close is None:
            previous_close = meta.get("chartPreviousClose")
            if previous_close is not None:
                warnings.append(
                    "previousClose missing; chartPreviousClose is from the start of the "
                    "5-day window and the change is approximate."
                )

        price = float(price)
        previous_close = float(previous_close) if previous_close is not None else None
        change = price - previous_close if previous_close not in (None, 0) else None
        change_pct = (
            (change / previous_close * 100)
            if change is not None and previous_close not in (None, 0)
            else None
        )

        market_time = None
        if meta.get("regularMarketTime"):
            market_time = datetime.fromtimestamp(int(meta["regularMarketTime"]), tz=UTC)
        else:
            market_time = bars[-1].ts

        return Quote(
            provider=self.meta.id,
            symbol=symbol,
            price=price,
            previous_close=previous_close,
            change=change,
            change_pct=change_pct,
            currency=meta.get("currency") or "UNKNOWN",
            exchange=meta.get("fullExchangeName") or meta.get("exchangeName"),
            instrument_type=meta.get("instrumentType"),
            market_time=market_time,
            retrieved_at=retrieved_at,
            warnings=warnings,
            raw_meta={"market_time_source": "regularMarketTime" if meta.get("regularMarketTime") else "bar"},
        )

    def search(self, query: str, limit: int = 10) -> list[SearchHit]:
        payload = self._get_json(
            SEARCH_URL,
            {"q": query, "quotesCount": limit, "newsCount": 0, "listsCount": 0},
            # The catalog is local; external search must never hold the whole
            # response for the full HTTP timeout when the provider is unhealthy.
            timeout=2.0,
        )
        hits: list[SearchHit] = []
        seen: set[str] = set()
        for item in payload.get("quotes") or []:
            symbol = item.get("symbol")
            quote_type = item.get("quoteType")
            if not symbol or symbol in seen or quote_type not in _QUOTE_TYPE_MAP:
                continue
            seen.add(symbol)
            hits.append(
                SearchHit(
                    symbol=symbol,
                    name=item.get("shortname") or item.get("longname") or symbol,
                    asset_class=_QUOTE_TYPE_MAP[quote_type],
                    exchange=item.get("exchDisp") or item.get("exchange"),
                    currency=item.get("currency"),
                    provider=self.meta.id,
                    in_catalog=False,
                    score=item.get("score"),
                )
            )
        return hits[:limit]

    def health(self) -> ProviderHealth:
        started = time.perf_counter()
        try:
            response = self._client.get(
                CHART_URL.format(symbol="SPY"),
                params={"range": "1d", "interval": "1d"},
                timeout=6,
            )
            latency = round((time.perf_counter() - started) * 1000, 1)
            if response.status_code == 200:
                return ProviderHealth(
                    provider=self.meta.id,
                    status="ok",
                    latency_ms=latency,
                    checked_at=datetime.now(UTC),
                )
            if response.status_code == 429:
                return ProviderHealth(
                    provider=self.meta.id,
                    status="degraded",
                    latency_ms=latency,
                    detail="Rate limited by provider.",
                    checked_at=datetime.now(UTC),
                )
            return ProviderHealth(
                provider=self.meta.id,
                status="error",
                latency_ms=latency,
                detail=f"HTTP {response.status_code}",
                checked_at=datetime.now(UTC),
            )
        except httpx.HTTPError as exc:
            return ProviderHealth(
                provider=self.meta.id,
                status="error",
                latency_ms=round((time.perf_counter() - started) * 1000, 1),
                detail=f"{type(exc).__name__}: {exc}",
                checked_at=datetime.now(UTC),
            )
