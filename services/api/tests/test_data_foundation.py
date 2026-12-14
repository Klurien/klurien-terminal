from __future__ import annotations

from datetime import UTC, datetime, timedelta

from sqlalchemy.orm import Session

from app.models import ProviderFetch
from app.providers.base import Bar
from app.providers.registry import registry
from app.services.freshness import provider_freshness
from app.services.market import MarketService
from app.services.provenance import bars_content_hash
from tests.test_provenance import FakeProvider

REALTIME_VALUES = {
    "none",
    "delayed",
    "indicative_delayed",
    "near_realtime_public",
    "licensed_realtime",
}


def test_all_providers_declare_honest_capabilities() -> None:
    metas = registry.metas()
    assert metas
    for meta in metas:
        caps = meta.capabilities
        assert caps.asset_classes, meta.id
        assert caps.intervals, meta.id
        assert caps.realtime in REALTIME_VALUES, meta.id
        assert caps.realtime != "licensed_realtime", (
            f"{meta.id} must not claim licensed real-time data that Klurien has not licensed"
        )
        assert caps.redistribution == meta.license.redistribution, meta.id
        assert caps.authentication in {"none", "api_key", "oauth", "licensed_contract"}
        assert caps.historical_depth

    by_id = {meta.id: meta for meta in metas}
    assert "15m" in by_id["cnbc"].capabilities.intervals
    assert "15m" not in by_id["nasdaq"].capabilities.intervals
    assert by_id["binance"].capabilities.asset_classes == ("crypto",)


def test_provider_freshness_distinguishes_fresh_stale_and_unknown(db_session: Session) -> None:
    now = datetime.now(UTC)
    db_session.add_all(
        [
            ProviderFetch(
                provider="fixture-fresh",
                dataset="market.ohlcv",
                status="ok",
                latency_ms=12,
                requested_at=now,
            ),
            ProviderFetch(
                provider="fixture-stale",
                dataset="market.ohlcv",
                status="ok",
                latency_ms=9,
                requested_at=now - timedelta(hours=2),
            ),
            ProviderFetch(
                provider="fixture-stale",
                dataset="market.ohlcv",
                status="error",
                latency_ms=5,
                error_code="rate_limited",
                requested_at=now - timedelta(minutes=1),
            ),
            ProviderFetch(
                provider="fixture-error",
                dataset="market.quote",
                status="error",
                error_code="upstream_timeout",
                requested_at=now,
            ),
        ]
    )
    db_session.commit()

    freshness = provider_freshness(db_session)
    assert freshness["fixture-fresh"]["status"] == "fresh"
    assert freshness["fixture-fresh"]["last_success_at"] is not None
    assert freshness["fixture-stale"]["status"] == "stale"
    assert freshness["fixture-stale"]["last_attempt_status"] == "error"
    assert freshness["fixture-stale"]["last_error_code"] == "rate_limited"
    assert freshness["fixture-stale"]["last_success_at"] is not None
    assert freshness["fixture-error"]["status"] == "unknown"
    assert freshness["fixture-error"]["last_success_at"] is None


def test_content_hash_is_stable_and_sensitive_to_values() -> None:
    bars = [
        Bar(datetime(2026, 12, 1, tzinfo=UTC), 10.0, 11.0, 9.5, 10.5, volume=1000.0),
        Bar(datetime(2026, 12, 2, tzinfo=UTC), 10.5, 11.5, 10.0, 11.0, volume=1200.0),
    ]
    baseline = bars_content_hash("test", "1d", "business_day", bars)
    assert baseline.startswith("sha256:")
    assert baseline == bars_content_hash("TEST", "1d", "business_day", list(bars))
    changed = [bars[0], Bar(bars[1].ts, 10.5, 11.5, 10.0, 10.9, volume=1200.0)]
    assert bars_content_hash("TEST", "1d", "business_day", changed) != baseline
    assert bars_content_hash("TEST", "1wk", "business_day", bars) != baseline


def test_stored_content_hash_matches_recomputed_hash(db_session: Session) -> None:
    from tests.test_market_service import clear_stored_bars, make_result

    clear_stored_bars(db_session, "HASHTEST")
    service = MarketService(db_session)
    stored = service._store_ohlcv(make_result("HASHTEST"), FakeProvider(), None)
    assert stored["meta"]["content_hash"].startswith("sha256:")

    barset = service._cached_barset("HASHTEST", "1d", "1mo")
    assert barset is not None
    assert barset.content_hash == stored["meta"]["content_hash"]

    # The hash must survive the float -> NUMERIC -> Decimal round trip so a
    # later verification from the database produces the same value.
    stored_bars = [
        Bar(
            bar.ts,
            float(bar.open),
            float(bar.high),
            float(bar.low),
            float(bar.close),
            volume=float(bar.volume) if bar.volume is not None else None,
            adj_close=float(bar.adj_close) if bar.adj_close is not None else None,
        )
        for bar in barset.bars
    ]
    assert (
        bars_content_hash(barset.symbol, barset.interval, "business_day", stored_bars) == barset.content_hash
    )

    second = service._store_ohlcv(make_result("HASHTEST"), FakeProvider(), None)
    assert second["meta"]["content_hash"] == stored["meta"]["content_hash"]
