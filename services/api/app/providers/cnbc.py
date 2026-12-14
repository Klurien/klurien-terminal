from __future__ import annotations

import logging
import time
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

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

CHART_URL = "https://ts-api.cnbc.com/harmony/app/charts/{chart_range}.json"
QUOTE_URL = "https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol"
EXCHANGE_TZ = ZoneInfo("America/New_York")

# CNBC uses its own symbols. Keep the mapping explicit rather than guessing.
CNBC_SYMBOLS = {
    "^GSPC": ".SPX",
    "^DJI": ".DJI",
    "^IXIC": ".IXIC",
    "^NDX": ".NDX",
    "^RUT": ".RUT",
    "^VIX": "VIX",
    "^FTSE": ".FTSE",
    "^GDAXI": ".GDAXI",
    "^N225": ".N225",
    "^HSI": ".HSI",
    "^TNX": "US10Y",
    "DX-Y.NYB": ".DXY",
    "BRK-B": "BRK.B",
    "EURUSD=X": "EUR=",
    "GBPUSD=X": "GBP=",
    "USDJPY=X": "JPY=",
    "USDCHF=X": "CHF=",
    "AUDUSD=X": "AUD=",
    "USDCAD=X": "CAD=",
    "USDCNY=X": "CNY=",
    "GC=F": "@GC.1",
    "SI=F": "@SI.1",
    "CL=F": "@CL.1",
    "BZ=F": "@BZ.1",
    "NG=F": "@NG.1",
    "HG=F": "@HG.1",
    "ZC=F": "@ZC.1",
    "ZW=F": "@ZW.1",
    "BTC-USD": "BTC=",
    "ETH-USD": "ETH=",
    "SOL-USD": "SOL=",
    "XRP-USD": "XRP=",
    "ADA-USD": "ADA=",
}

CNBC_CURRENCY = {
    "^FTSE": "GBP",
    "^GDAXI": "EUR",
    "^N225": "JPY",
    "^HSI": "HKD",
    "^TNX": "USD",
    "DX-Y.NYB": "USD",
    "GC=F": "USD",
    "SI=F": "USD",
    "CL=F": "USD",
    "BZ=F": "USD",
    "NG=F": "USD",
    "HG=F": "USD",
    "ZC=F": "USD",
    "ZW=F": "USD",
    "BTC-USD": "USD",
    "ETH-USD": "USD",
    "SOL-USD": "USD",
    "XRP-USD": "USD",
    "ADA-USD": "USD",
}

CNBC_EXCHANGE = {
    "^GSPC": "CBOE",
    "^DJI": "NYSE",
    "^IXIC": "NASDAQ",
    "^NDX": "NASDAQ",
    "^RUT": "CBOE",
    "^VIX": "CBOE",
    "^FTSE": "LSE",
    "^GDAXI": "XETRA",
    "^N225": "JPX",
    "^HSI": "HKEX",
    "DX-Y.NYB": "ICE",
    "GC=F": "COMEX",
    "SI=F": "COMEX",
    "CL=F": "NYMEX",
    "BZ=F": "ICE",
    "NG=F": "NYMEX",
    "HG=F": "COMEX",
    "ZC=F": "CBOT",
    "ZW=F": "CBOT",
}

UNIT_BY_SYMBOL = {"^TNX": "percent"}

RANGE_PATHS = {
    "1d": "1M",
    "5d": "1M",
    "1mo": "1M",
    "3mo": "3M",
    "6mo": "1M",
    "ytd": "1M",
    "1y": "1M",
    "2y": "3M",
    "5y": "3M",
    "10y": "3M",
    "max": "3M",
}

DAILY_INTERVALS = {"1d", "1wk", "1mo"}
INTRADAY_INTERVALS = {"1h", "15m", "5m", "1m"}
INTRADAY_SECONDS = {"1h": 3600, "15m": 900, "5m": 300}


def _num(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "").replace("$", "").replace("%", "").replace("+", "")
    if text.upper() in {"", "N/A", "NA", "UNCH", "UNCHANGED", "--"}:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def _cnbc_symbol(symbol: str) -> str:
    upper = symbol.strip().upper()
    if upper in CNBC_SYMBOLS:
        return CNBC_SYMBOLS[upper]
    if "-" in upper and not upper.endswith("=X") and not upper.endswith("=F"):
        return upper.replace("-", ".")
    return upper


def _cutoff(range_: str, now: datetime) -> date:
    days = {
        "1d": 7,
        "5d": 14,
        "1mo": 31,
        "3mo": 92,
        "6mo": 183,
        "1y": 366,
        "2y": 732,
        "5y": 732,
        "10y": 732,
        "max": 732,
    }.get(range_)
    if range_ == "ytd":
        return date(now.year, 1, 1)
    assert days is not None
    return (now - timedelta(days=days)).date()


def _intraday_cutoff(range_: str, now: datetime) -> datetime:
    """Lower bound for an intraday window, in UTC."""
    return now - timedelta(days=1 if range_ == "1d" else 5)


def _aggregate(bars: list[Bar], interval: str) -> list[Bar]:
    buckets: dict[Any, list[Bar]] = {}
    for bar in bars:
        if interval == "1wk":
            iso = bar.ts.isocalendar()
            key: Any = (iso.year, iso.week)
        else:
            key = (bar.ts.year, bar.ts.month)
        buckets.setdefault(key, []).append(bar)

    aggregated: list[Bar] = []
    for key in sorted(buckets):
        group = sorted(buckets[key], key=lambda item: item.ts)
        volumes = [item.volume for item in group]
        aggregated.append(
            Bar(
                ts=group[0].ts,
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


def _aggregate_intraday(bars: list[Bar], interval: str) -> list[Bar]:
    seconds = INTRADAY_SECONDS[interval]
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


class CnbcProvider(MarketDataProvider):
    meta = ProviderMeta(
        id="cnbc",
        name="CNBC public market data (unofficial endpoints)",
        datasets=("market.ohlcv", "market.quote"),
        license=LicenseInfo(
            name="CNBC public website endpoints — undocumented",
            redistribution="prohibited",
            terms_url="https://www.cnbc.com/terms/",
            attribution="Data via CNBC",
            note="Research/prototype use only. Not a licensed redistribution feed.",
        ),
        homepage="https://www.cnbc.com",
        delay_policy="delayed",
        capabilities=ProviderCapabilities(
            asset_classes=(
                "equity",
                "etf",
                "index",
                "fx",
                "commodity",
                "crypto",
                "fixed_income",
            ),
            intervals=("1d", "1wk", "1mo", "1h", "15m", "5m", "1m"),
            realtime="delayed",
            authentication="none",
            redistribution="prohibited",
            historical_depth="Public daily chart history truncates at roughly two years.",
            notes=(
                "Undocumented website endpoints; no SLA.",
                "Intraday bars include pre-market and after-hours sessions.",
            ),
        ),
    )

    def __init__(self) -> None:
        self._client = httpx.Client(
            timeout=settings.http_timeout_s,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/126.0 Safari/537.36"
                ),
                "Accept": "application/json,text/plain,*/*",
            },
            follow_redirects=True,
        )

    def close(self) -> None:
        self._client.close()

    def _get_chart(self, symbol: str, chart_range: str) -> dict[str, Any]:
        try:
            response = self._client.get(CHART_URL.format(chart_range=chart_range), params={"symbol": symbol})
        except httpx.TimeoutException as exc:
            raise ProviderError(
                "upstream_timeout",
                "CNBC did not respond in time.",
                provider=self.meta.id,
                status_code=504,
                detail=str(exc),
            ) from exc
        except httpx.HTTPError as exc:
            raise ProviderError(
                "upstream_unreachable",
                "CNBC could not be reached.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc
        if response.status_code == 429:
            raise ProviderError(
                "rate_limited",
                "CNBC rate limit reached.",
                provider=self.meta.id,
                status_code=429,
            )
        if response.status_code >= 400:
            raise ProviderError(
                "upstream_error",
                f"CNBC returned HTTP {response.status_code}.",
                provider=self.meta.id,
                status_code=502,
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise ProviderError(
                "invalid_upstream_payload",
                "CNBC returned a non-JSON response.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc
        if not isinstance(payload, dict) or not payload.get("barData", {}).get("priceBars"):
            raise ProviderError(
                "no_data",
                "CNBC returned no bars for this symbol and range.",
                provider=self.meta.id,
                status_code=404,
            )
        return payload

    def ohlcv(self, symbol: str, interval: str, range_: str) -> OHLCVResult:
        if interval not in DAILY_INTERVALS | INTRADAY_INTERVALS:
            raise ProviderError(
                "invalid_interval",
                f"Unsupported interval '{interval}'.",
                provider=self.meta.id,
                status_code=422,
                detail=f"Supported: {sorted(DAILY_INTERVALS | INTRADAY_INTERVALS)}",
            )
        cnbc_symbol = _cnbc_symbol(symbol)
        now = datetime.now(UTC)
        is_daily_interval = interval in DAILY_INTERVALS

        if interval in INTRADAY_INTERVALS:
            if range_ == "1d":
                chart_range = "1D"
            elif range_ == "5d":
                chart_range = "5D"
            else:
                raise ProviderError(
                    "unsupported_range",
                    "Intraday CNBC history is limited to 1d and 5d.",
                    provider=self.meta.id,
                    status_code=422,
                )
        else:
            chart_range = RANGE_PATHS.get(range_)
            if chart_range is None:
                raise ProviderError(
                    "invalid_range",
                    f"Unsupported range '{range_}'.",
                    provider=self.meta.id,
                    status_code=422,
                )

        payload = self._get_chart(cnbc_symbol, chart_range)
        bars_raw = payload["barData"]["priceBars"]
        details = payload.get("requestDetails", {})
        adjusted = str(details.get("adjusted", "")).upper() == "ADJUSTED"
        warnings: list[str] = []
        invalid = 0
        duplicates = 0
        bars: list[Bar] = []
        seen: dict[Any, Bar] = {}

        if is_daily_interval:
            cutoff = _cutoff(range_, now)
            for row in bars_raw:
                trade_time = str(row.get("tradeTime", ""))
                if len(trade_time) < 8:
                    invalid += 1
                    continue
                try:
                    bar_date = datetime.strptime(trade_time[:8], "%Y%m%d").date()
                except ValueError:
                    invalid += 1
                    continue
                if bar_date < cutoff:
                    continue
                open_, high, low, close = (_num(row.get(key)) for key in ("open", "high", "low", "close"))
                if None in (open_, high, low, close):
                    invalid += 1
                    continue
                assert open_ is not None and high is not None and low is not None and close is not None
                if (
                    min(open_, high, low, close) <= 0
                    or high + 1e-9 < max(open_, close)
                    or low - 1e-9 > min(open_, close)
                ):
                    invalid += 1
                    continue
                ts = datetime(bar_date.year, bar_date.month, bar_date.day, tzinfo=UTC)
                volume = _num(row.get("volume"))
                if ts in seen:
                    duplicates += 1
                seen[ts] = Bar(ts, open_, high, low, close, volume=volume)
            bars = [seen[key] for key in sorted(seen)]

            if range_ == "1d":
                bars = bars[-1:]
            elif range_ == "5d":
                bars = bars[-5:]

            if interval in {"1wk", "1mo"}:
                before = len(bars)
                bars = _aggregate(bars, interval)
                warnings.append(f"Aggregated {before} daily bars into {len(bars)} {interval} bars.")

            if range_ in {"5y", "10y", "max"}:
                warnings.append(
                    "CNBC's public endpoint serves daily history for roughly two years; "
                    "this series is truncated at the provider's daily limit."
                )
        else:
            # The provider's 1D/5D chart payload can span more than the
            # requested window (especially for 24-hour instruments). Trim to
            # the requested horizon instead of relabelling old bars as 1D.
            cutoff_dt = _intraday_cutoff(range_, now)
            for row in bars_raw:
                trade_time = str(row.get("tradeTime", ""))
                if len(trade_time) < 14:
                    invalid += 1
                    continue
                try:
                    local = datetime.strptime(trade_time[:14], "%Y%m%d%H%M%S").replace(tzinfo=EXCHANGE_TZ)
                except ValueError:
                    invalid += 1
                    continue
                moment = local.astimezone(UTC)
                if moment < cutoff_dt:
                    continue
                open_, high, low, close = (_num(row.get(key)) for key in ("open", "high", "low", "close"))
                if None in (open_, high, low, close):
                    invalid += 1
                    continue
                assert open_ is not None and high is not None and low is not None and close is not None
                if (
                    min(open_, high, low, close) <= 0
                    or high + 1e-9 < max(open_, close)
                    or low - 1e-9 > min(open_, close)
                ):
                    invalid += 1
                    continue
                if moment in seen:
                    duplicates += 1
                volume = _num(row.get("volume"))
                seen[moment] = Bar(moment, open_, high, low, close, volume=volume)
            bars = [seen[key] for key in sorted(seen)]
            if interval == "1m":
                warnings.append(
                    "1-minute bars returned directly by CNBC; timestamps converted from US/Eastern to UTC."
                )
            elif interval != "5m" or chart_range == "1D":
                before = len(bars)
                bars = _aggregate_intraday(bars, interval)
                warnings.append(
                    f"Aggregated 1-minute bars into {len(bars)} {interval} bars (from {before} rows)."
                )
            else:
                warnings.append(
                    "5-minute bars returned directly by CNBC; timestamps converted from US/Eastern to UTC."
                )
            warnings.append("Intraday CNBC bars include pre-market and after-hours sessions.")

        if not bars:
            raise ProviderError(
                "no_data",
                "CNBC returned no usable bars after validation.",
                provider=self.meta.id,
                status_code=404,
            )

        if invalid:
            warnings.append(f"{invalid} malformed row(s) skipped.")
        if duplicates:
            warnings.append(f"{duplicates} duplicate timestamp(s) collapsed.")
        if adjusted and is_daily_interval:
            warnings.append("Daily OHLC values are adjusted by the provider (splits/dividends).")

        currency = CNBC_CURRENCY.get(symbol.upper())
        if currency is None and symbol.upper().endswith("=X"):
            currency = symbol.upper().replace("=X", "")[3:] or "USD"
        if currency is None:
            currency = "USD"

        return OHLCVResult(
            provider=self.meta.id,
            symbol=symbol.upper(),
            interval=interval,
            range=range_,
            bars=bars,
            retrieved_at=now,
            currency=currency,
            exchange=CNBC_EXCHANGE.get(symbol.upper()),
            timezone="America/New_York" if is_daily_interval else "America/New_York",
            instrument_type=None,
            instrument_name=payload.get("barData", {}).get("companyName"),
            price_adjustment="provider_adjusted" if adjusted and is_daily_interval else "none",
            bar_time_format="business_day" if is_daily_interval else "epoch_seconds",
            warnings=warnings,
            quality={
                "status": "degraded" if (invalid or duplicates) else "ok",
                "rows": len(bars),
                "excluded_rows": invalid,
                "duplicate_rows": duplicates,
                "checks": [
                    "ohlc_present",
                    "prices_positive",
                    "high_low_consistent",
                    "timestamps_unique",
                    "timestamps_ascending",
                ],
            },
            raw_meta={
                "cnbc_symbol": cnbc_symbol,
                "chart_range": chart_range,
                "adjusted": adjusted,
                "request_details": details,
                "currency_source": "catalog_map" if symbol.upper() in CNBC_CURRENCY else "default_usd",
                "units": UNIT_BY_SYMBOL.get(symbol.upper(), "price"),
            },
        )

    def _get_quote(self, cnbc_symbol: str) -> dict[str, Any]:
        try:
            response = self._client.get(
                QUOTE_URL,
                params={
                    "symbols": cnbc_symbol,
                    "requestMethod": "itv",
                    "noform": "1",
                    "partnerId": "2",
                    "fund": "1",
                    "exthrs": "1",
                    "output": "json",
                    "events": "1",
                },
            )
        except httpx.TimeoutException as exc:
            raise ProviderError(
                "upstream_timeout",
                "CNBC did not respond in time.",
                provider=self.meta.id,
                status_code=504,
                detail=str(exc),
            ) from exc
        except httpx.HTTPError as exc:
            raise ProviderError(
                "upstream_unreachable",
                "CNBC could not be reached.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc
        if response.status_code == 429:
            raise ProviderError(
                "rate_limited", "CNBC rate limit reached.", provider=self.meta.id, status_code=429
            )
        if response.status_code >= 400:
            raise ProviderError(
                "upstream_error",
                f"CNBC returned HTTP {response.status_code}.",
                provider=self.meta.id,
                status_code=502,
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise ProviderError(
                "invalid_upstream_payload",
                "CNBC returned a non-JSON response.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc
        quotes = (payload.get("FormattedQuoteResult") or {}).get("FormattedQuote") or []
        if not quotes or not quotes[0].get("last"):
            raise ProviderError(
                "symbol_not_found",
                "CNBC has no quote for this symbol.",
                provider=self.meta.id,
                status_code=404,
            )
        return quotes[0]

    def quote(self, symbol: str) -> Quote:
        cnbc_symbol = _cnbc_symbol(symbol)
        raw = self._get_quote(cnbc_symbol)
        price = _num(raw.get("last"))
        if price is None:
            raise ProviderError(
                "no_data", "CNBC quote has no last price.", provider=self.meta.id, status_code=404
            )
        previous_close = _num(raw.get("previous_day_closing"))
        change = _num(raw.get("change"))
        if change is None and previous_close is not None:
            change = price - previous_close
        if previous_close is None and change is not None:
            previous_close = price - change
        change_pct = _num(raw.get("change_pct"))
        if change_pct is None and previous_close:
            change_pct = change / previous_close * 100 if change is not None else None

        market_time = None
        precision = None
        if raw.get("last_time"):
            text = str(raw["last_time"])
            try:
                parsed = datetime.fromisoformat(text)
            except ValueError:
                parsed = None
            if parsed is not None:
                # CNBC usually returns a plain date; if a time/offset appears,
                # convert it properly instead of relabelling it as UTC.
                market_time = parsed.astimezone(UTC) if parsed.tzinfo else parsed.replace(tzinfo=UTC)
                precision = "date" if len(text) <= 10 else "timestamp"

        warnings = ["CNBC is an unofficial public endpoint; values may be delayed or indicative."]
        if str(raw.get("realTime", "")).lower() != "true":
            warnings.append("Provider flags this quote as not real-time.")
        if raw.get("curmktstatus") and raw["curmktstatus"] != "REG_MKT":
            warnings.append(f"Market status: {raw['curmktstatus']}.")

        return Quote(
            provider=self.meta.id,
            symbol=symbol.upper(),
            price=price,
            previous_close=previous_close,
            change=change,
            change_pct=change_pct,
            currency=raw.get("currencyCode") or CNBC_CURRENCY.get(symbol.upper()) or "USD",
            exchange=raw.get("exchange") or CNBC_EXCHANGE.get(symbol.upper()),
            instrument_type=raw.get("type"),
            market_time=market_time,
            retrieved_at=datetime.now(UTC),
            warnings=warnings,
            raw_meta={
                "cnbc_symbol": cnbc_symbol,
                "name": raw.get("name"),
                "real_time": raw.get("realTime"),
                "market_status": raw.get("curmktstatus"),
                "market_time_precision": precision,
                "feed": raw.get("provider"),
            },
        )

    def health(self) -> ProviderHealth:
        started = time.perf_counter()
        try:
            raw = self._get_quote("AAPL")
            latency = round((time.perf_counter() - started) * 1000, 1)
            return ProviderHealth(
                provider=self.meta.id,
                status="ok",
                latency_ms=latency,
                detail=f"Quote cache: {raw.get('provider')}",
                checked_at=datetime.now(UTC),
            )
        except ProviderError as exc:
            return ProviderHealth(
                provider=self.meta.id,
                status="degraded" if exc.code == "rate_limited" else "error",
                latency_ms=round((time.perf_counter() - started) * 1000, 1),
                detail=exc.message,
                checked_at=datetime.now(UTC),
            )
        except Exception as exc:  # noqa: BLE001
            return ProviderHealth(
                provider=self.meta.id,
                status="error",
                latency_ms=round((time.perf_counter() - started) * 1000, 1),
                detail=f"{type(exc).__name__}: {exc}",
                checked_at=datetime.now(UTC),
            )
