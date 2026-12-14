from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from app.providers import binance, cnbc, nasdaq, yahoo
from app.providers.base import Bar, ProviderError


# --------------------------------------------------------------------- CNBC
@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, None),
        ("1,234.5", 1234.5),
        ("$42.10", 42.1),
        ("+3.5%", 3.5),
        ("N/A", None),
        ("UNCH", None),
        ("--", None),
        ("garbage", None),
        (12, 12.0),
    ],
)
def test_cnbc_num(raw: object, expected: float | None) -> None:
    assert cnbc._num(raw) == expected


@pytest.mark.parametrize(
    ("symbol", "expected"),
    [
        ("^GSPC", ".SPX"),
        ("EURUSD=X", "EUR="),
        ("BTC-USD", "BTC="),
        ("BRK-B", "BRK.B"),
        ("AAPL", "AAPL"),
    ],
)
def test_cnbc_symbol_mapping(symbol: str, expected: str) -> None:
    assert cnbc._cnbc_symbol(symbol) == expected


def test_cnbc_cutoff_handles_ytd_and_ranges() -> None:
    now = datetime(2026, 12, 13, tzinfo=UTC)
    assert cnbc._cutoff("ytd", now).isoformat() == "2026-01-01"
    assert cnbc._cutoff("1mo", now).isoformat() == "2026-11-12"
    assert cnbc._cutoff("2y", now).isoformat() == "2024-12-11"


def _bar(day: int, close: float, volume: float | None = 10.0) -> Bar:
    return Bar(datetime(2026, 1, day, tzinfo=UTC), close - 1, close + 1, close - 2, close, volume=volume)


def test_cnbc_intraday_cutoff_matches_requested_window() -> None:
    now = datetime(2026, 12, 14, 12, tzinfo=UTC)
    assert cnbc._intraday_cutoff("1d", now) == now - timedelta(days=1)
    assert cnbc._intraday_cutoff("5d", now) == now - timedelta(days=5)


def test_cnbc_weekly_aggregation_uses_iso_weeks() -> None:
    bars = [_bar(5, 10), _bar(6, 12), _bar(12, 14)]
    weekly = cnbc._aggregate(bars, "1wk")
    assert len(weekly) == 2
    assert weekly[0].open == 9
    assert weekly[0].high == 13
    assert weekly[0].low == 8
    assert weekly[0].close == 12
    assert weekly[0].volume == 20


def test_minute_and_sub_minute_intervals_are_advertised() -> None:
    assert "1m" in cnbc.CnbcProvider.meta.capabilities.intervals
    assert "1m" in yahoo.YahooProvider.meta.capabilities.intervals
    for interval in ("1m", "45s", "15s", "10s"):
        assert interval in binance.BinanceProvider.meta.capabilities.intervals


def test_binance_aggregates_seconds_into_aligned_buckets() -> None:
    start = datetime(2026, 1, 5, 14, 30, 0, tzinfo=UTC)
    bars = [Bar(start.replace(second=second), 1, 2, 0.5, 1.5, volume=1) for second in range(10)]
    aggregated = binance._aggregate_seconds(bars, 10)
    assert len(aggregated) == 1
    assert aggregated[0].ts == start
    assert aggregated[0].open == 1
    assert aggregated[0].high == 2
    assert aggregated[0].low == 0.5
    assert aggregated[0].close == 1.5
    assert aggregated[0].volume == 10


def test_cnbc_rejects_unsupported_interval_without_network() -> None:
    provider = cnbc.CnbcProvider()
    try:
        with pytest.raises(ProviderError) as excinfo:
            provider.ohlcv("AAPL", "10s", "1d")
        assert excinfo.value.code == "invalid_interval"
        assert excinfo.value.status_code == 422
    finally:
        provider.close()


def test_cnbc_intraday_aggregation_buckets_by_interval() -> None:
    start = datetime(2026, 1, 5, 14, 30, tzinfo=UTC)
    bars = [
        Bar(start, 1, 2, 0.5, 1.5, volume=5),
        Bar(start.replace(minute=31), 1.5, 3, 1, 2.5, volume=7),
        Bar(start.replace(minute=45), 2.5, 4, 2, 3.5, volume=9),
    ]
    aggregated = cnbc._aggregate_intraday(bars, "15m")
    assert len(aggregated) == 2  # 14:30 and 14:31 share a bucket; 14:45 starts the next
    fifteen = cnbc._aggregate_intraday(bars[:2], "15m")
    assert len(fifteen) == 1
    assert fifteen[0].open == 1
    assert fifteen[0].close == 2.5
    assert fifteen[0].volume == 12


# ------------------------------------------------------------------- NASDAQ
def test_nasdaq_num_and_symbol_mapping() -> None:
    assert nasdaq._num("$1,234.56") == 1234.56
    assert nasdaq._num("N/A") is None
    assert nasdaq._nasdaq_symbol("^NDX") == "NDX"
    assert nasdaq._nasdaq_symbol("BRK-B") == "BRK.B"
    assert nasdaq._nasdaq_symbol("aapl") == "AAPL"


def test_nasdaq_range_days_and_invalid_range() -> None:
    now = datetime(2026, 12, 13, tzinfo=UTC)
    assert nasdaq._range_days("1mo", now) == 31
    assert nasdaq._range_days("ytd", now) == 347
    with pytest.raises(ProviderError) as excinfo:
        nasdaq._range_days("nonsense", now)
    assert excinfo.value.code == "invalid_range"


# ------------------------------------------------------------------ BINANCE
def test_binance_resolves_catalog_and_explicit_pairs() -> None:
    provider = binance.BinanceProvider()
    try:
        assert provider._resolve_pair("BTC-USD") == ("BTCUSDT", "USDT")
        assert provider._resolve_pair("ethusdt") == ("ETHUSDT", "USDT")
        with pytest.raises(ProviderError) as excinfo:
            provider._resolve_pair("NOTAPAIR")
        assert excinfo.value.code == "unsupported_symbol"
    finally:
        provider.close()


def test_binance_limit_is_capped_at_1000() -> None:
    provider = binance.BinanceProvider()
    try:
        assert provider._limit_for("1d", "1mo") == 32
        assert provider._limit_for("5m", "1y") == 1000
        assert provider._limit_for("1m", "1d") == 1000
        assert provider._limit_for("10s", "1d") == 1000
        with pytest.raises(ProviderError):
            provider._limit_for("1d", "nonsense")
    finally:
        provider.close()


# -------------------------------------------------------------------- YAHOO
def yahoo_payload() -> dict:
    # Shape of the real /v8/finance/chart response (trimmed).
    return {
        "meta": {
            "symbol": "AAPL",
            "currency": "USD",
            "exchangeName": "NMS",
            "fullExchangeName": "NasdaqGS",
            "instrumentType": "EQUITY",
            "exchangeTimezoneName": "America/New_York",
            "regularMarketPrice": 280.0,
            "chartPreviousClose": 278.0,
            "regularMarketTime": 1797030000,
            "shortName": "Apple Inc.",
        },
        "timestamp": [1796950800, 1797037200, 1797123600],
        "indicators": {
            "quote": [
                {
                    "open": [275.0, 279.0, None],
                    "high": [282.0, 283.0, None],
                    "low": [274.0, 278.0, None],
                    "close": [280.0, 281.0, None],
                    "volume": [1000, 2000, None],
                }
            ],
            "adjclose": [{"adjclose": [279.0, 280.0, None]}],
        },
    }


def test_yahoo_parse_chart_daily_and_missing_rows() -> None:
    provider = yahoo.YahooProvider()
    try:
        result = provider._parse_chart(
            yahoo_payload(),
            "AAPL",
            "1d",
            "5d",
            datetime(2026, 12, 13, tzinfo=UTC),
        )
    finally:
        provider.close()

    assert result.symbol == "AAPL"
    assert result.currency == "USD"
    assert result.bar_time_format == "business_day"
    assert len(result.bars) == 2  # the row with missing OHLC is skipped, never filled
    assert result.quality["excluded_rows"] == 1
    assert result.quality["status"] == "degraded"
    assert result.bars[0].adj_close == 279.0
    # Exchange-local calendar date is used for daily bars: the raw timestamp is
    # 2026-12-11T01:00Z, which is still 2026-12-10 in New York.
    assert result.bars[0].ts.date().isoformat() == "2026-12-10"


def test_yahoo_parse_chart_rejects_inconsistent_ohlc() -> None:
    payload = yahoo_payload()
    payload["indicators"]["quote"][0]["high"] = [100.0, 283.0, None]  # high below open/close
    provider = yahoo.YahooProvider()
    try:
        result = provider._parse_chart(payload, "AAPL", "1d", "5d", datetime(2026, 12, 13, tzinfo=UTC))
    finally:
        provider.close()
    assert len(result.bars) == 1
    assert result.quality["excluded_rows"] == 2


def test_yahoo_parse_chart_raises_when_empty() -> None:
    payload = yahoo_payload()
    payload["timestamp"] = []
    payload["indicators"]["quote"][0] = {"open": [], "high": [], "low": [], "close": [], "volume": []}
    provider = yahoo.YahooProvider()
    try:
        with pytest.raises(ProviderError) as excinfo:
            provider._parse_chart(payload, "AAPL", "1d", "5d", datetime(2026, 12, 13, tzinfo=UTC))
    finally:
        provider.close()
    assert excinfo.value.code == "no_data"
