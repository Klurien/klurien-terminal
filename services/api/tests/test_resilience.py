from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import update
from sqlalchemy.orm import Session

from app.models import BarSet
from app.providers.base import Bar, OHLCVResult, ProviderError, Quote
from app.services.market import MarketService
from app.services.resilience import ProviderCircuitBreaker, call_with_retry
from tests.test_market_service import clear_stored_bars
from tests.test_provenance import FakeProvider


class WorkingProvider(FakeProvider):
    def ohlcv(self, symbol, interval, range_):  # noqa: ANN001
        start = datetime(2026, 12, 1, tzinfo=UTC)
        return OHLCVResult(
            provider=self.meta.id,
            symbol=symbol,
            interval=interval,
            range=range_,
            bars=[Bar(start, 10.0, 11.0, 9.5, 10.5, volume=1000.0)],
            retrieved_at=datetime.now(UTC),
            currency="USD",
            exchange="TESTX",
            timezone="UTC",
            instrument_type="EQUITY",
            instrument_name="Test Instrument",
            price_adjustment="none",
            bar_time_format="business_day",
            quality={"status": "ok", "checks": ["fixture"]},
        )

    def quote(self, symbol):  # noqa: ANN001
        return Quote(
            provider=self.meta.id,
            symbol=symbol,
            price=10.5,
            previous_close=10.0,
            change=0.5,
            change_pct=5.0,
            currency="USD",
            exchange="TESTX",
            instrument_type="EQUITY",
            market_time=datetime.now(UTC),
            retrieved_at=datetime.now(UTC),
        )


class FailingProvider(FakeProvider):
    meta = replace(
        FakeProvider.meta,
        id="failing",
        name="Failing provider for tests",
    )

    def ohlcv(self, symbol, interval, range_):  # noqa: ANN001
        raise ProviderError(
            "timeout",
            "Upstream timed out.",
            provider=self.meta.id,
            status_code=504,
        )

    def quote(self, symbol):  # noqa: ANN001
        raise ProviderError(
            "timeout",
            "Upstream timed out.",
            provider=self.meta.id,
            status_code=504,
        )


def test_circuit_opens_after_threshold_and_recovers() -> None:
    breaker = ProviderCircuitBreaker(failure_threshold=2, cooldown_s=60)
    assert breaker.allow("provider-a").allowed

    breaker.record_failure("provider-a", "timeout: upstream")
    assert breaker.allow("provider-a").allowed

    breaker.record_failure("provider-a", "timeout: upstream")
    decision = breaker.allow("provider-a")
    assert decision.allowed is False
    assert decision.retry_after_s is not None
    assert "2 failures" in (decision.reason or "")
    assert breaker.snapshot()["provider-a"]["opens"] == 1

    # A successful half-open probe closes the circuit.
    breaker.record_success("provider-a")
    assert breaker.allow("provider-a").allowed
    assert breaker.snapshot()["provider-a"]["failures"] == 0


def test_circuit_half_opens_after_cooldown() -> None:
    breaker = ProviderCircuitBreaker(failure_threshold=1, cooldown_s=60)
    breaker.record_failure("provider-b", "provider_error: 500")
    assert breaker.allow("provider-b").allowed is False

    record = breaker._records["provider-b"]
    record.opened_at = datetime.now(UTC) - timedelta(seconds=61)
    decision = breaker.allow("provider-b")
    assert decision.allowed is True
    assert decision.reason == "half_open"


def test_retry_only_transient_failures() -> None:
    calls: list[int] = []

    def flaky() -> str:
        calls.append(len(calls))
        if len(calls) < 2:
            raise ProviderError("timeout", "temporary", provider="p")
        return "ok"

    assert call_with_retry("p", flaky, attempts=2, backoff_s=0) == "ok"
    assert len(calls) == 2

    calls.clear()

    def rate_limited() -> str:
        calls.append(1)
        raise ProviderError("rate_limited", "slow down", provider="p", status_code=429)

    with pytest.raises(ProviderError) as excinfo:
        call_with_retry("p", rate_limited, attempts=3, backoff_s=0)
    assert excinfo.value.code == "rate_limited"
    assert len(calls) == 1


def test_retry_gives_up_after_attempts() -> None:
    calls: list[int] = []

    def always_times_out() -> str:
        calls.append(1)
        raise ProviderError("timeout", "still down", provider="p")

    with pytest.raises(ProviderError):
        call_with_retry("p", always_times_out, attempts=3, backoff_s=0)
    assert len(calls) == 3


def test_ohlcv_fallback_is_explicit(db_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    clear_stored_bars(db_session, "TEST")
    service = MarketService(db_session)
    monkeypatch.setattr(
        service, "_providers_for", lambda *args, **kwargs: [FailingProvider(), WorkingProvider()]
    )
    envelope = service.get_ohlcv("TEST")
    assert envelope["meta"]["provider"] == "fake"
    assert envelope["meta"]["provider_selection"] == {
        "preferred": "failing",
        "used": "fake",
        "fallback": True,
    }
    assert any("Fallback provider" in warning for warning in envelope["meta"]["warnings"])


def test_ohlcv_returns_last_snapshot_marked_stale(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    clear_stored_bars(db_session, "TEST")
    service = MarketService(db_session)
    stored = service._store_ohlcv(WorkingProvider().ohlcv("TEST", "1d", "1mo"), WorkingProvider(), None)
    assert stored["meta"]["cache"] == "miss"
    # Age the snapshot beyond the cache TTL so the stale path is exercised.
    db_session.execute(
        update(BarSet)
        .where(BarSet.symbol == "TEST")
        .values(retrieved_at=datetime.now(UTC) - timedelta(hours=2))
    )
    db_session.commit()

    monkeypatch.setattr(service, "_providers_for", lambda *args, **kwargs: [FailingProvider()])
    envelope = service.get_ohlcv("TEST", range_="1mo")
    assert envelope["meta"]["cache"] == "stale"
    assert envelope["meta"]["stale"] is True
    assert envelope["meta"]["quality"]["status"] == "degraded"
    assert any("stale" in warning.lower() for warning in envelope["meta"]["warnings"])
    assert any("timeout" in warning.lower() for warning in envelope["meta"]["warnings"])


def test_quote_fallback_is_explicit(db_session: Session, monkeypatch: pytest.MonkeyPatch) -> None:
    service = MarketService(db_session)
    monkeypatch.setattr(
        service,
        "_quote_providers_for",
        lambda *args, **kwargs: [FailingProvider(), WorkingProvider()],
    )
    envelope = service.get_quote("ZZZTEST")
    assert envelope["meta"]["provider"] == "fake"
    assert envelope["meta"]["provider_selection"]["fallback"] is True
    assert any("Fallback provider" in warning for warning in envelope["meta"]["warnings"])
