from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.models import BarSet
from app.providers.base import (
    Bar,
    LicenseInfo,
    OHLCVResult,
    ProviderCapabilities,
    ProviderError,
    ProviderMeta,
    Quote,
)
from app.services.market import MarketService
from tests.test_provenance import FakeProvider


class QuoteProvider(FakeProvider):
    meta = ProviderMeta(
        id="fakequote",
        name="Fake quote provider",
        datasets=("market.quote",),
        license=LicenseInfo(name="Test", redistribution="prohibited", terms_url="https://example.com"),
        homepage="https://example.com",
        delay_policy="delayed",
        capabilities=ProviderCapabilities(
            asset_classes=("equity",),
            intervals=("1d",),
            realtime="delayed",
            authentication="none",
            redistribution="prohibited",
            historical_depth="fixture",
        ),
    )


def make_result(symbol: str = "TEST") -> OHLCVResult:
    start = datetime(2026, 12, 1, tzinfo=UTC)
    return OHLCVResult(
        provider="fake",
        symbol=symbol,
        interval="1d",
        range="1mo",
        bars=[
            Bar(start, 10.0, 11.0, 9.5, 10.5, volume=1000.0),
            Bar(start + timedelta(days=1), 10.5, 11.5, 10.0, 11.0, volume=1200.0),
        ],
        retrieved_at=datetime.now(UTC),
        currency="USD",
        exchange="TESTX",
        timezone="UTC",
        instrument_type="EQUITY",
        instrument_name="Test Instrument",
        price_adjustment="splits",
        bar_time_format="business_day",
        quality={"status": "ok", "rows": 2, "checks": ["ohlc_present"]},
    )


def make_quote() -> Quote:
    now = datetime.now(UTC)
    return Quote(
        provider="fakequote",
        symbol="TEST",
        price=11.0,
        previous_close=10.5,
        change=0.5,
        change_pct=4.76,
        currency="USD",
        exchange="TESTX",
        instrument_type="EQUITY",
        market_time=now - timedelta(minutes=5),
        retrieved_at=now,
        warnings=["delayed fixture"],
        raw_meta={"name": "Test Instrument", "market_time_precision": "timestamp"},
    )


def clear_stored_bars(db_session: Session, symbol: str) -> None:
    """Keep these tests deterministic: the test database accumulates bar sets."""
    db_session.execute(delete(BarSet).where(BarSet.symbol == symbol))
    db_session.commit()


def test_ohlcv_is_persisted_and_served_from_db(db_session: Session) -> None:
    clear_stored_bars(db_session, "TEST")
    service = MarketService(db_session)
    provider = FakeProvider()
    stored = service._store_ohlcv(make_result(), provider, None)

    assert stored["meta"]["cache"] == "miss"
    assert stored["data"]["bars"][0]["time"] == "2026-12-01"

    cached = service._cached_barset("TEST", "1d", "1mo")
    assert cached is not None
    assert cached.row_count == 2
    served = service._envelope_from_cached(cached)
    assert served["meta"]["cache"] == "db_hit"
    assert served["meta"]["provider"] == "fake"
    assert [bar["time"] for bar in served["data"]["bars"]] == ["2026-12-01", "2026-12-02"]


def test_identical_provider_content_reuses_the_stored_bar_set(db_session: Session) -> None:
    clear_stored_bars(db_session, "DEDUPE")
    service = MarketService(db_session)
    first = service._store_ohlcv(make_result("DEDUPE"), FakeProvider(), None)
    second = service._store_ohlcv(make_result("DEDUPE"), FakeProvider(), None)

    assert second["meta"]["cache"] == "unchanged"
    assert second["meta"]["bar_set_id"] == first["meta"]["bar_set_id"]
    assert second["meta"]["content_hash"] == first["meta"]["content_hash"]
    assert any("unchanged" in warning for warning in second["meta"]["warnings"])


def test_quote_envelope_uses_provider_delay_policy(db_session: Session) -> None:
    service = MarketService(db_session)
    envelope = service._quote_envelope(make_quote(), QuoteProvider(), None)
    assert envelope["meta"]["provider"] == "fakequote"
    assert envelope["meta"]["delay"] == "delayed"  # not the daily "end_of_day"
    assert envelope["meta"]["is_live"] is False
    assert envelope["meta"]["quality"]["status"] == "ok"
    assert envelope["meta"]["license"]["redistribution"] == "prohibited"
    assert envelope["data"]["market_time"].endswith("Z")


def test_quote_batch_reports_failures_explicitly(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = MarketService(db_session)
    good = service._quote_envelope(make_quote(), QuoteProvider(), None)

    def fake_get_quote(self: MarketService, raw_symbol: str, provider_name: str = "auto"):
        if raw_symbol.upper() == "BAD":
            raise ProviderError(
                "symbol_not_found", "No quote for BAD.", provider="fakequote", status_code=404
            )
        return good

    monkeypatch.setattr(MarketService, "get_quote", fake_get_quote)
    batch = service.get_quotes(["TEST", "BAD", "TEST"])

    assert batch["data"]["quotes"] == [good]
    assert batch["data"]["errors"] == [
        {"symbol": "BAD", "code": "symbol_not_found", "message": "No quote for BAD."}
    ]
    assert batch["meta"]["requested"] == 2  # duplicates are collapsed
    assert batch["meta"]["returned"] == 1
    assert batch["meta"]["failed"] == 1
    assert batch["meta"]["quality"]["status"] == "partial"


def test_quote_batch_caps_symbols(db_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    service = MarketService(db_session)
    good = service._quote_envelope(make_quote(), QuoteProvider(), None)
    monkeypatch.setattr(MarketService, "get_quote", lambda self, raw_symbol, provider_name="auto": good)

    symbols = [f"S{index}" for index in range(20)]
    batch = service.get_quotes(symbols)
    assert batch["meta"]["requested"] == 12
    assert batch["meta"]["returned"] == 12


def test_resolve_rejects_empty_and_overlong_symbols(db_session: Session) -> None:
    service = MarketService(db_session)
    with pytest.raises(ProviderError) as empty:
        service._resolve("   ")
    assert empty.value.code == "invalid_symbol"
    with pytest.raises(ProviderError) as long:
        service._resolve("X" * 33)
    assert long.value.code == "invalid_symbol"
    for hostile in ("../../admin", "AAPL?x=1", "AAPL#fragment", "AAPL/../MSFT"):
        with pytest.raises(ProviderError) as invalid:
            service._resolve(hostile)
        assert invalid.value.code == "invalid_symbol"
    assert service._resolve("aapl")[0] == "AAPL"  # catalog hit is case-insensitive
