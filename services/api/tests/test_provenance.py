from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from app.providers.base import (
    Bar,
    LicenseInfo,
    MarketDataProvider,
    OHLCVResult,
    ProviderCapabilities,
    ProviderMeta,
)
from app.services.provenance import build_ohlcv_meta, delay_for, iso_utc


class FakeProvider(MarketDataProvider):
    meta = ProviderMeta(
        id="fake",
        name="Fake provider for tests",
        datasets=("market.ohlcv",),
        license=LicenseInfo(
            name="Test license",
            redistribution="prohibited",
            terms_url="https://example.com/terms",
            attribution="Data via Fake",
        ),
        homepage="https://example.com",
        delay_policy="delayed",
        capabilities=ProviderCapabilities(
            asset_classes=("equity",),
            intervals=("1d", "15m"),
            realtime="delayed",
            authentication="none",
            redistribution="prohibited",
            historical_depth="fixture",
        ),
    )

    def health(self):  # pragma: no cover - unused in these tests
        raise NotImplementedError

    def ohlcv(self, symbol, interval, range_):  # pragma: no cover - unused
        raise NotImplementedError

    def quote(self, symbol):  # pragma: no cover - unused
        raise NotImplementedError


class FastCryptoProvider(FakeProvider):
    meta = ProviderMeta(
        id="binance",
        name="Binance-like provider",
        datasets=("market.ohlcv",),
        license=LicenseInfo(name="x", redistribution="check_terms", terms_url="https://example.com"),
        homepage="https://example.com",
        delay_policy="near_realtime_public",
        capabilities=ProviderCapabilities(
            asset_classes=("crypto",),
            intervals=("1d",),
            realtime="near_realtime_public",
            authentication="none",
            redistribution="check_terms",
            historical_depth="fixture",
        ),
    )


def make_result(interval: str = "1d") -> OHLCVResult:
    start = datetime(2026, 12, 1, tzinfo=UTC)
    return OHLCVResult(
        provider="fake",
        symbol="TEST",
        interval=interval,
        range="1mo",
        bars=[
            Bar(start, 10.0, 11.0, 9.5, 10.5, volume=1000.0),
            Bar(start + timedelta(days=1), 10.5, 11.5, 10.0, 11.0, volume=1200.0),
        ],
        retrieved_at=datetime(2026, 12, 13, 9, 0, tzinfo=UTC),
        currency="USD",
        exchange="TESTX",
        timezone="UTC",
        instrument_type="EQUITY",
        instrument_name="Test Instrument",
        price_adjustment="splits",
        bar_time_format="business_day" if interval in {"1d", "1wk", "1mo"} else "epoch_seconds",
        warnings=["fixture warning"],
        quality={"status": "ok", "rows": 2, "checks": ["ohlc_present"]},
    )


def test_iso_utc_is_explicit_utc() -> None:
    assert iso_utc(datetime(2026, 12, 13, 9, 30, tzinfo=UTC)) == "2026-12-13T09:30:00Z"
    assert iso_utc(None) is None


def test_daily_delay_is_end_of_day_except_crypto() -> None:
    assert delay_for(FakeProvider(), "1d") == "end_of_day"
    assert delay_for(FakeProvider(), "1wk") == "end_of_day"
    assert delay_for(FastCryptoProvider(), "1d") == "near_realtime_public"
    assert delay_for(FakeProvider(), "15m") == "delayed"


def test_provenance_envelope_carries_required_fields() -> None:
    result = make_result()
    served = datetime(2026, 12, 13, 9, 0, 5, tzinfo=UTC)
    meta = build_ohlcv_meta(
        result,
        FakeProvider(),
        cache="miss",
        served_at=served,
        instrument={
            "symbol": "TEST",
            "name": "Test Instrument",
            "asset_class": "equity",
            "exchange": "TESTX",
            "currency": "USD",
            "units": "price",
        },
    )

    # Every dataset must expose provider, timestamps, instrument, currency,
    # units, frequency, update frequency, licensing and quality status.
    for key in (
        "provider",
        "provider_name",
        "dataset",
        "instrument",
        "retrieved_at",
        "served_at",
        "observation_start",
        "observation_end",
        "currency",
        "units",
        "frequency",
        "update_frequency",
        "delay",
        "is_live",
        "quality",
        "license",
    ):
        assert key in meta, key

    assert meta["provider"] == "fake"
    assert meta["retrieved_at"] == "2026-12-13T09:00:00Z"
    assert meta["served_at"] == "2026-12-13T09:00:05Z"
    assert meta["observation_start"] == "2026-12-01T00:00:00Z"
    assert meta["observation_end"] == "2026-12-02T00:00:00Z"
    assert meta["is_live"] is False
    assert meta["delay"] == "end_of_day"
    assert meta["license"]["redistribution"] == "prohibited"
    assert meta["instrument"]["in_catalog"] is True
    assert meta["warnings"] == ["fixture warning"]


def test_intraday_envelope_uses_epoch_seconds_and_provider_delay() -> None:
    result = make_result("15m")
    meta = build_ohlcv_meta(
        result, FakeProvider(), cache="db_hit", served_at=datetime.now(UTC), instrument=None
    )
    assert meta["bar_time_format"] == "epoch_seconds"
    assert meta["delay"] == "delayed"
    assert meta["instrument"]["in_catalog"] is False


@pytest.mark.parametrize(
    ("instrument_type", "expected"),
    [
        ("EQUITY", "equity"),
        ("ETF", "etf"),
        ("INDEX", "index"),
        ("CURRENCY", "fx"),
        ("CRYPTOCURRENCY", "crypto"),
        ("FUTURE", "derivative"),
        ("SOMETHING_ELSE", None),
    ],
)
def test_instrument_type_maps_to_asset_class(instrument_type: str, expected: str | None) -> None:
    from app.services.provenance import infer_asset_class

    assert infer_asset_class(instrument_type) == expected
