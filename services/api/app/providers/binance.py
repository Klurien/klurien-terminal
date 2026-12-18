from __future__ import annotations

import logging
import re
import time
from datetime import UTC, datetime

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
)

logger = logging.getLogger(__name__)

BASE_URL = "https://api.binance.com"

CRYPTO_MAP = {
    "BTC-USD": "BTCUSDT",
    "ETH-USD": "ETHUSDT",
    "SOL-USD": "SOLUSDT",
    "XRP-USD": "XRPUSDT",
    "ADA-USD": "ADAUSDT",
    "DOGE-USD": "DOGEUSDT",
    "BNB-USD": "BNBUSDT",
    "AVAX-USD": "AVAXUSDT",
    "LINK-USD": "LINKUSDT",
    "DOT-USD": "DOTUSDT",
    "LTC-USD": "LTCUSDT",
    "BCH-USD": "BCHUSDT",
}
QUOTE_ASSETS = ("USDT", "USDC", "FDUSD", "BTC", "ETH", "BNB")

INTERVAL_MAP = {
    "1d": "1d",
    "1wk": "1w",
    "1mo": "1M",
    "1h": "1h",
    "15m": "15m",
    "5m": "5m",
    "1m": "1m",
    "10s": "1s",
    "15s": "1s",
    "45s": "1s",
}
SUB_MINUTE_SECONDS = {"10s": 10, "15s": 15, "45s": 45}
DAILY_INTERVALS = {"1d", "1wk", "1mo"}


def _aggregate_seconds(bars: list[Bar], seconds: int) -> list[Bar]:
    """Aggregate finer bars into fixed epoch-aligned buckets."""
    buckets: dict[int, list[Bar]] = {}
    for bar in bars:
        epoch = int(bar.ts.timestamp())
        buckets.setdefault(epoch - (epoch % seconds), []).append(bar)

    aggregated: list[Bar] = []
    for epoch in sorted(buckets):
        group = sorted(buckets[epoch], key=lambda item: item.ts)
        volumes = [item.volume for item in group]
        aggregated.append(
            Bar(
                ts=datetime.fromtimestamp(epoch, tz=UTC),
                open=group[0].open,
                high=max(item.high for item in group),
                low=min(item.low for item in group),
                close=group[-1].close,
                volume=sum(v for v in volumes if v is not None)
                if any(v is not None for v in volumes)
                else None,
            )
        )
    return aggregated


RANGE_DAYS = {
    "1d": 2,
    "5d": 6,
    "1mo": 32,
    "3mo": 92,
    "6mo": 183,
    "1y": 366,
    "2y": 731,
    "5y": 1826,
    "10y": 3653,
    "max": 3653,
}


class BinanceProvider(MarketDataProvider):
    meta = ProviderMeta(
        id="binance",
        name="Binance public market data",
        datasets=("market.ohlcv", "market.quote"),
        license=LicenseInfo(
            name="Binance public API terms",
            redistribution="check_terms",
            terms_url="https://www.binance.com/en/terms",
            attribution="Data via Binance",
            note="Availability depends on jurisdiction; public endpoints are rate-limited and have no SLA.",
        ),
        homepage="https://www.binance.com",
        delay_policy="near_realtime_public",
        capabilities=ProviderCapabilities(
            asset_classes=("crypto",),
            intervals=(
                "1d",
                "1wk",
                "1mo",
                "1h",
                "15m",
                "5m",
                "1m",
                "45s",
                "15s",
                "10s",
            ),
            realtime="near_realtime_public",
            authentication="none",
            redistribution="check_terms",
            historical_depth="Capped at 1,000 bars per request.",
            notes=(
                "Public exchange endpoints; jurisdiction and terms dependent.",
                "Daily candles for a continuously trading market may be partial.",
            ),
        ),
    )

    def __init__(self) -> None:
        self._client = httpx.Client(
            base_url=BASE_URL,
            timeout=settings.http_timeout_s,
            headers={"Accept": "application/json", "User-Agent": "KlurienTerminal/0.1"},
        )

    def close(self) -> None:
        self._client.close()

    def _get(self, path: str, params: dict[str, object] | None = None) -> object:
        try:
            response = self._client.get(path, params=params)
        except httpx.TimeoutException as exc:
            raise ProviderError(
                "upstream_timeout",
                "Binance did not respond in time.",
                provider=self.meta.id,
                status_code=504,
                detail=str(exc),
            ) from exc
        except httpx.HTTPError as exc:
            raise ProviderError(
                "upstream_unreachable",
                "Binance could not be reached.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc

        if response.status_code == 429:
            raise ProviderError(
                "rate_limited",
                "Binance rate limit reached.",
                provider=self.meta.id,
                status_code=429,
                detail=response.headers.get("Retry-After"),
            )
        if response.status_code >= 400:
            try:
                error = response.json()
            except ValueError:
                error = {}
            code = error.get("code") if isinstance(error, dict) else None
            message = error.get("msg") if isinstance(error, dict) else None
            if code in {-1121, -1122}:
                raise ProviderError(
                    "symbol_not_found",
                    "Binance does not list this pair.",
                    provider=self.meta.id,
                    status_code=404,
                    detail=message,
                )
            raise ProviderError(
                "upstream_error",
                f"Binance returned HTTP {response.status_code}.",
                provider=self.meta.id,
                status_code=502,
                detail=message or str(code),
            )
        try:
            return response.json()
        except ValueError as exc:
            raise ProviderError(
                "invalid_upstream_payload",
                "Binance returned a non-JSON response.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc

    def _resolve_pair(self, symbol: str) -> tuple[str, str]:
        symbol = symbol.strip().upper()
        if symbol in CRYPTO_MAP:
            pair = CRYPTO_MAP[symbol]
        elif re.fullmatch(r"[A-Z0-9]{1,20}-(USD|USDT|USDC|FDUSD)", symbol):
            base, requested_quote = symbol.rsplit("-", 1)
            pair = f"{base}{'USDT' if requested_quote == 'USD' else requested_quote}"
        elif re.fullmatch(r"[A-Z0-9]{5,20}", symbol) and any(
            symbol.endswith(quote_asset) for quote_asset in QUOTE_ASSETS
        ):
            pair = symbol
        else:
            raise ProviderError(
                "unsupported_symbol",
                f"'{symbol}' is not supported by the Binance adapter.",
                provider=self.meta.id,
                status_code=422,
                detail="Use a catalog pair such as BTC-USD or an explicit Binance pair such as BTCUSDT.",
            )
        quote_asset = next((q for q in QUOTE_ASSETS if pair.endswith(q)), "USDT")
        return pair, quote_asset

    def _limit_for(self, interval: str, range_: str) -> int:
        days = RANGE_DAYS.get(range_)
        if range_ == "ytd":
            now = datetime.now(UTC)
            days = (now - datetime(now.year, 1, 1, tzinfo=UTC)).days + 1
        if days is None:
            raise ProviderError(
                "invalid_range",
                f"Unsupported range '{range_}'.",
                provider=self.meta.id,
                status_code=422,
            )
        if interval in SUB_MINUTE_SECONDS:
            # One request returns at most 1000 one-second bars (~16 minutes).
            return 1000
        if interval == "1d":
            return min(days, 1000)
        if interval == "1wk":
            return min(max(days // 7, 1), 1000)
        if interval == "1mo":
            return min(max(days // 30, 1), 1000)
        if interval == "1h":
            return min(max(days * 24, 1), 1000)
        if interval == "15m":
            return min(max(days * 96, 1), 1000)
        if interval == "5m":
            return min(max(days * 288, 1), 1000)
        if interval == "1m":
            return min(max(days * 1440, 1), 1000)
        raise ProviderError(
            "invalid_interval",
            f"Unsupported interval '{interval}'.",
            provider=self.meta.id,
            status_code=422,
        )

    def ohlcv(self, symbol: str, interval: str, range_: str) -> OHLCVResult:
        if interval not in INTERVAL_MAP:
            raise ProviderError(
                "invalid_interval",
                f"Unsupported interval '{interval}'.",
                provider=self.meta.id,
                status_code=422,
            )
        pair, quote_asset = self._resolve_pair(symbol)
        sub_seconds = SUB_MINUTE_SECONDS.get(interval)
        limit = self._limit_for(interval, range_)
        raw = self._get(
            "/api/v3/klines",
            {"symbol": pair, "interval": INTERVAL_MAP[interval], "limit": limit},
        )
        if not isinstance(raw, list):
            raise ProviderError(
                "invalid_upstream_payload",
                "Unexpected Binance kline payload.",
                provider=self.meta.id,
            )

        retrieved_at = datetime.now(UTC)
        bars: list[Bar] = []
        warnings: list[str] = []
        invalid = 0
        duplicates = 0
        is_daily = interval in DAILY_INTERVALS

        for row in raw:
            try:
                open_time = int(row[0])
                open_, high, low, close = (float(row[i]) for i in (1, 2, 3, 4))
                volume = float(row[5])
            except (TypeError, ValueError, IndexError):
                invalid += 1
                continue
            if (
                min(open_, high, low, close) <= 0
                or high + 1e-9 < max(open_, close)
                or low - 1e-9 > min(open_, close)
            ):
                invalid += 1
                continue

            moment = datetime.fromtimestamp(open_time / 1000, tz=UTC)
            if is_daily:
                bar_ts = datetime(moment.year, moment.month, moment.day, tzinfo=UTC)
            else:
                bar_ts = moment

            if bars and bar_ts == bars[-1].ts:
                duplicates += 1
                bars[-1] = Bar(bar_ts, open_, high, low, close, volume=volume)
            else:
                bars.append(Bar(bar_ts, open_, high, low, close, volume=volume))

        if not bars:
            raise ProviderError(
                "no_data",
                "Binance returned no usable bars.",
                provider=self.meta.id,
                status_code=404,
            )

        bars.sort(key=lambda b: b.ts)
        if sub_seconds:
            before = len(bars)
            bars = _aggregate_seconds(bars, sub_seconds)
            warnings.append(
                f"Aggregated 1-second bars into {len(bars)} {interval} bars (from {before} rows)."
            )
            warnings.append(
                "Sub-minute view covers only the most recent ~16 minutes: Binance caps a "
                "request at 1000 one-second bars."
            )
        truncated = limit >= 1000 and len(bars) >= 1000
        if truncated and not sub_seconds:
            warnings.append(
                "Binance caps this endpoint at 1000 bars; the earliest part of the range is missing."
            )
        if invalid:
            warnings.append(f"{invalid} malformed row(s) skipped.")
        if duplicates:
            warnings.append(f"{duplicates} duplicate timestamp(s) collapsed.")
        warnings.append("Public exchange endpoint; treat timestamps and availability as best-effort.")

        return OHLCVResult(
            provider=self.meta.id,
            symbol=symbol.upper(),
            interval=interval,
            range=range_,
            bars=bars,
            retrieved_at=retrieved_at,
            currency=quote_asset,
            exchange="Binance",
            timezone="UTC",
            instrument_type="CRYPTOCURRENCY",
            instrument_name=f"{pair[: -len(quote_asset)]}/{quote_asset}",
            price_adjustment="none",
            bar_time_format="business_day" if is_daily else "epoch_seconds",
            warnings=warnings,
            quality={
                "status": "degraded" if (invalid or duplicates or truncated) else "ok",
                "rows": len(bars),
                "excluded_rows": invalid,
                "duplicate_rows": duplicates,
                "checks": ["prices_positive", "high_low_consistent", "timestamps_ascending"],
            },
            raw_meta={"pair": pair, "quote_asset": quote_asset, "limit": limit},
        )

    def quote(self, symbol: str) -> Quote:
        pair, quote_asset = self._resolve_pair(symbol)
        raw = self._get("/api/v3/ticker/24hr", {"symbol": pair})
        if not isinstance(raw, dict) or "lastPrice" not in raw:
            raise ProviderError(
                "invalid_upstream_payload",
                "Unexpected Binance ticker payload.",
                provider=self.meta.id,
            )
        retrieved_at = datetime.now(UTC)
        price = float(raw["lastPrice"])
        previous_close = float(raw["prevClosePrice"]) if raw.get("prevClosePrice") else None
        change = price - previous_close if previous_close else None
        change_pct = (change / previous_close * 100) if change is not None and previous_close else None
        market_time = None
        if raw.get("closeTime"):
            market_time = datetime.fromtimestamp(int(raw["closeTime"]) / 1000, tz=UTC)
        return Quote(
            provider=self.meta.id,
            symbol=symbol.upper(),
            price=price,
            previous_close=previous_close,
            change=change,
            change_pct=change_pct,
            currency=quote_asset,
            exchange="Binance",
            instrument_type="CRYPTOCURRENCY",
            market_time=market_time,
            retrieved_at=retrieved_at,
            warnings=["Public exchange endpoint; best-effort availability, not an execution quote."],
            raw_meta={"pair": pair},
        )

    def health(self) -> ProviderHealth:
        started = time.perf_counter()
        try:
            response = self._client.get("/api/v3/ping", timeout=6)
            latency = round((time.perf_counter() - started) * 1000, 1)
            if response.status_code == 200:
                return ProviderHealth(
                    provider=self.meta.id, status="ok", latency_ms=latency, checked_at=datetime.now(UTC)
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
