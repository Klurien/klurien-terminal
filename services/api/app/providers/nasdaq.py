from __future__ import annotations

import logging
import time
from datetime import UTC, datetime, timedelta
from typing import Any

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

BASE_URL = "https://api.nasdaq.com/api"
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
)

NASDAQ_SYMBOLS = {"^NDX": "NDX", "^IXIC": "COMP", "BRK-B": "BRK.B"}
INDEX_SYMBOLS = {"NDX", "COMP"}
ETF_SYMBOLS = {
    "SPY",
    "QQQ",
    "IWM",
    "DIA",
    "GLD",
    "SLV",
    "EEM",
    "XLE",
    "XLF",
    "SMH",
    "TLT",
    "IEF",
    "SHY",
    "LQD",
    "HYG",
}


def _num(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "").replace("$", "").replace("%", "").replace("+", "")
    if text.upper() in {"", "N/A", "NA", "--"}:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def _nasdaq_symbol(symbol: str) -> str:
    upper = symbol.strip().upper()
    return NASDAQ_SYMBOLS.get(upper, upper)


def _range_days(range_: str, now: datetime) -> int:
    if range_ == "ytd":
        return (now - datetime(now.year, 1, 1, tzinfo=UTC)).days + 1
    days = {
        "1d": 7,
        "5d": 14,
        "1mo": 31,
        "3mo": 92,
        "6mo": 183,
        "1y": 366,
        "2y": 732,
        "5y": 1826,
        "10y": 3653,
        "max": 3653,
    }.get(range_)
    if days is None:
        raise ProviderError(
            "invalid_range", f"Unsupported range '{range_}'.", provider="nasdaq", status_code=422
        )
    return days


def _aggregate(bars: list[Bar], interval: str) -> list[Bar]:
    buckets: dict[Any, list[Bar]] = {}
    for bar in bars:
        if interval == "1wk":
            iso = bar.ts.isocalendar()
            key: Any = (iso.year, iso.week)
        else:
            key = (bar.ts.year, bar.ts.month)
        buckets.setdefault(key, []).append(bar)
    out: list[Bar] = []
    for key in sorted(buckets):
        group = sorted(buckets[key], key=lambda item: item.ts)
        volumes = [item.volume for item in group]
        out.append(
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
    return out


class NasdaqProvider(MarketDataProvider):
    meta = ProviderMeta(
        id="nasdaq",
        name="Nasdaq public market data (unofficial endpoints)",
        datasets=("market.ohlcv", "market.quote"),
        license=LicenseInfo(
            name="Nasdaq public website endpoints — undocumented",
            redistribution="prohibited",
            terms_url="https://www.nasdaq.com/terms-and-conditions",
            attribution="Data via Nasdaq",
            note=(
                "Research/prototype use only. Licensed Nasdaq data is required for production redistribution."
            ),
        ),
        homepage="https://www.nasdaq.com",
        delay_policy="delayed",
        capabilities=ProviderCapabilities(
            asset_classes=("equity", "etf", "fixed_income", "index"),
            intervals=("1d", "1wk", "1mo"),
            realtime="delayed",
            authentication="none",
            redistribution="prohibited",
            historical_depth="Deep US daily history, capped at 5,000 rows per request.",
            notes=(
                "Undocumented website endpoints; no SLA.",
                "Weekly/monthly bars are aggregated locally from daily bars.",
            ),
        ),
    )

    def __init__(self) -> None:
        self._client = httpx.Client(
            timeout=settings.http_timeout_s,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/json",
                "Origin": "https://www.nasdaq.com",
                "Referer": "https://www.nasdaq.com/",
            },
            follow_redirects=True,
        )

    def close(self) -> None:
        self._client.close()

    def _get(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        try:
            response = self._client.get(f"{BASE_URL}{path}", params=params)
        except httpx.TimeoutException as exc:
            raise ProviderError(
                "upstream_timeout",
                "Nasdaq did not respond in time.",
                provider=self.meta.id,
                status_code=504,
                detail=str(exc),
            ) from exc
        except httpx.HTTPError as exc:
            raise ProviderError(
                "upstream_unreachable",
                "Nasdaq could not be reached.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc
        if response.status_code == 429:
            raise ProviderError(
                "rate_limited", "Nasdaq rate limit reached.", provider=self.meta.id, status_code=429
            )
        if response.status_code >= 400:
            raise ProviderError(
                "upstream_error",
                f"Nasdaq returned HTTP {response.status_code}.",
                provider=self.meta.id,
                status_code=502,
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise ProviderError(
                "invalid_upstream_payload",
                "Nasdaq returned a non-JSON response.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc
        if not isinstance(payload, dict):
            raise ProviderError(
                "invalid_upstream_payload", "Unexpected Nasdaq payload.", provider=self.meta.id
            )
        return payload

    def _asset_classes(self, symbol: str) -> list[str]:
        if symbol in INDEX_SYMBOLS:
            return ["index"]
        if symbol in ETF_SYMBOLS:
            return ["etf"]
        return ["stocks", "etf"]

    def _fetch_history(self, symbol: str, range_: str) -> tuple[list[dict[str, Any]], str, int]:
        now = datetime.now(UTC)
        days = _range_days(range_, now)
        fromdate = (now - timedelta(days=days)).date()
        todate = now.date()
        last_error: ProviderError | None = None
        for asset_class in self._asset_classes(symbol):
            payload = self._get(
                f"/quote/{symbol}/historical",
                {
                    "assetclass": asset_class,
                    "fromdate": fromdate.isoformat(),
                    "todate": todate.isoformat(),
                    "limit": 5000,
                },
            )
            data = payload.get("data")
            if not data:
                status = payload.get("status") or {}
                message = status.get("bCodeMessage") or []
                last_error = ProviderError(
                    "symbol_not_found",
                    "Nasdaq has no historical data for this symbol.",
                    provider=self.meta.id,
                    status_code=404,
                    detail=str(message[0].get("errorMessage")) if message else None,
                )
                continue
            rows = ((data.get("tradesTable") or {}).get("rows")) or []
            if not rows:
                last_error = ProviderError(
                    "no_data",
                    "Nasdaq returned an empty historical table.",
                    provider=self.meta.id,
                    status_code=404,
                )
                continue
            return rows, asset_class, int(data.get("totalRecords") or len(rows))
        assert last_error is not None
        raise last_error

    def ohlcv(self, symbol: str, interval: str, range_: str) -> OHLCVResult:
        if interval not in {"1d", "1wk", "1mo"}:
            raise ProviderError(
                "unsupported_interval",
                "Nasdaq public history supports daily bars only.",
                provider=self.meta.id,
                status_code=422,
            )
        nasdaq_symbol = _nasdaq_symbol(symbol)
        rows, asset_class, total_records = self._fetch_history(nasdaq_symbol, range_)
        now = datetime.now(UTC)
        warnings: list[str] = []
        invalid = 0
        duplicates = 0
        seen: dict[datetime, Bar] = {}

        for row in rows:
            try:
                bar_date = datetime.strptime(str(row.get("date")), "%m/%d/%Y").date()
            except ValueError:
                invalid += 1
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
            if ts in seen:
                duplicates += 1
            seen[ts] = Bar(
                ts,
                open_,
                high,
                low,
                close,
                volume=_num(row.get("volume")),
            )

        bars = [seen[key] for key in sorted(seen)]
        if range_ == "1d":
            bars = bars[-1:]
        elif range_ == "5d":
            bars = bars[-5:]
        if not bars:
            raise ProviderError(
                "no_data", "Nasdaq returned no usable bars.", provider=self.meta.id, status_code=404
            )

        if interval in {"1wk", "1mo"}:
            before = len(bars)
            bars = _aggregate(bars, interval)
            warnings.append(f"Aggregated {before} daily bars into {len(bars)} {interval} bars.")
        if len(rows) >= 5000:
            warnings.append("Nasdaq's historical endpoint returned its 5,000-row limit.")
        if invalid:
            warnings.append(f"{invalid} malformed row(s) skipped.")
        if duplicates:
            warnings.append(f"{duplicates} duplicate timestamp(s) collapsed.")

        return OHLCVResult(
            provider=self.meta.id,
            symbol=symbol.upper(),
            interval=interval,
            range=range_,
            bars=bars,
            retrieved_at=now,
            currency="USD",
            exchange=None,
            timezone="America/New_York",
            instrument_type="INDEX" if asset_class == "index" else None,
            instrument_name=None,
            price_adjustment="splits",
            bar_time_format="business_day",
            warnings=warnings,
            quality={
                "status": "degraded" if (invalid or duplicates) else "ok",
                "rows": len(bars),
                "excluded_rows": invalid,
                "duplicate_rows": duplicates,
                "checks": ["ohlc_present", "prices_positive", "high_low_consistent", "timestamps_unique"],
            },
            raw_meta={
                "nasdaq_symbol": nasdaq_symbol,
                "asset_class": asset_class,
                "total_records": total_records,
            },
        )

    def _quote_payload(self, symbol: str) -> tuple[dict[str, Any], str]:
        last_error: ProviderError | None = None
        for asset_class in self._asset_classes(symbol):
            payload = self._get(f"/quote/{symbol}/info", {"assetclass": asset_class})
            data = payload.get("data")
            if data and (data.get("primaryData") or {}).get("lastSalePrice"):
                return data, asset_class
            last_error = ProviderError(
                "symbol_not_found",
                "Nasdaq has no quote for this symbol.",
                provider=self.meta.id,
                status_code=404,
            )
        assert last_error is not None
        raise last_error

    def quote(self, symbol: str) -> Quote:
        nasdaq_symbol = _nasdaq_symbol(symbol)
        data, asset_class = self._quote_payload(nasdaq_symbol)
        primary = data.get("primaryData") or {}
        price = _num(primary.get("lastSalePrice"))
        if price is None:
            raise ProviderError(
                "no_data", "Nasdaq quote has no last sale price.", provider=self.meta.id, status_code=404
            )
        change = _num(primary.get("netChange"))
        previous_close = price - change if change is not None else None
        change_pct = _num(primary.get("percentageChange"))

        market_time = None
        precision = None
        if primary.get("lastTradeTimestamp"):
            try:
                market_time = datetime.strptime(str(primary["lastTradeTimestamp"]), "%b %d, %Y").replace(
                    tzinfo=UTC
                )
                precision = "date"
            except ValueError:
                market_time = None

        warnings = ["Nasdaq is an unofficial public endpoint; values may be delayed."]
        if primary.get("isRealTime") is False:
            warnings.append("Provider flags this quote as not real-time.")
        if data.get("marketStatus") and data["marketStatus"] != "Open":
            warnings.append(f"Market status: {data['marketStatus']}.")

        return Quote(
            provider=self.meta.id,
            symbol=symbol.upper(),
            price=price,
            previous_close=previous_close,
            change=change,
            change_pct=change_pct,
            currency=primary.get("currency") or "USD",
            exchange=data.get("exchange"),
            instrument_type="INDEX" if asset_class == "index" else data.get("stockType"),
            market_time=market_time,
            retrieved_at=datetime.now(UTC),
            warnings=warnings,
            raw_meta={
                "nasdaq_symbol": nasdaq_symbol,
                "name": data.get("companyName"),
                "asset_class": asset_class,
                "market_status": data.get("marketStatus"),
                "market_time_precision": precision,
                "real_time": primary.get("isRealTime"),
            },
        )

    def health(self) -> ProviderHealth:
        started = time.perf_counter()
        try:
            data, _ = self._quote_payload("AAPL")
            latency = round((time.perf_counter() - started) * 1000, 1)
            return ProviderHealth(
                provider=self.meta.id,
                status="ok",
                latency_ms=latency,
                detail=f"Market status: {data.get('marketStatus')}",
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
