from __future__ import annotations

import copy
from datetime import UTC, datetime, timedelta
from decimal import Decimal

import pytest
from sqlalchemy import delete, update
from sqlalchemy.orm import Session

from app.db import SessionLocal
from app.models import BarSet, PriceBar, ResearchRun
from app.providers.base import ProviderError
from app.services import research as research_module
from app.services.research import ResearchService
from tests.test_alerts import make_user
from tests.test_identity import register, unique_email


def envelope(symbol: str = "AAPL", closes: tuple[float, ...] = (100, 101, 102, 103, 104, 105)):
    start = datetime(2026, 1, 5, tzinfo=UTC)
    return {
        "data": {
            "symbol": symbol,
            "interval": "1d",
            "range": "1mo",
            "bars": [
                {
                    "time": (start + timedelta(days=index)).date().isoformat(),
                    "open": close - 1,
                    "high": close + 1,
                    "low": close - 2,
                    "close": close,
                    "adj_close": None,
                    "volume": 1000 + index,
                }
                for index, close in enumerate(closes)
            ],
        },
        "meta": {
            "provider": "fixture",
            "provider_name": "Fixture provider",
            "dataset": "market.ohlcv",
            "retrieved_at": "2026-01-10T00:00:00Z",
            "bar_time_format": "business_day",
            "currency": "USD",
            "units": "price",
            "frequency": "1d",
            "update_frequency": "daily",
            "delay": "end_of_day",
            "is_live": False,
            "cache": "miss",
            "quality": {"status": "ok"},
            "warnings": [],
            "license": {
                "name": "Fixture",
                "redistribution": "prohibited",
                "terms_url": "https://example.com",
            },
            "instrument": {
                "symbol": symbol,
                "name": symbol,
                "asset_class": "equity",
                "exchange": "TEST",
                "currency": "USD",
                "units": "price",
                "in_catalog": True,
            },
        },
    }


class FakeMarket:
    """Test double that persists the same immutable row the real service stores."""

    data: dict[str, dict] = {}
    calls: list[tuple[str, str, str]] = []

    def __init__(self, db: Session) -> None:
        self.db = db

    def _persist(self, source: dict) -> dict:
        payload = copy.deepcopy(source)
        data = payload["data"]
        bars = data["bars"]
        timestamps = [datetime.fromisoformat(str(row["time"])).replace(tzinfo=UTC) for row in bars]
        bar_set = BarSet(
            symbol=data["symbol"],
            interval=data["interval"],
            range=data["range"],
            provider=payload["meta"]["provider"],
            retrieved_at=datetime.fromisoformat(payload["meta"]["retrieved_at"].replace("Z", "+00:00")),
            observation_start=timestamps[0],
            observation_end=timestamps[-1],
            row_count=len(bars),
            meta={key: value for key, value in payload["meta"].items() if key != "bar_set_id"},
        )
        bar_set.bars = [
            PriceBar(
                ts=timestamp,
                open=Decimal(str(row["open"])),
                high=Decimal(str(row["high"])),
                low=Decimal(str(row["low"])),
                close=Decimal(str(row["close"])),
                adj_close=Decimal(str(row["adj_close"])) if row["adj_close"] is not None else None,
                volume=Decimal(str(row["volume"])) if row["volume"] is not None else None,
            )
            for timestamp, row in zip(timestamps, bars, strict=True)
        ]
        self.db.add(bar_set)
        self.db.commit()
        self.db.refresh(bar_set)
        payload["meta"]["bar_set_id"] = bar_set.id
        return payload

    def get_ohlcv(self, symbol: str, interval: str, range_: str) -> dict:
        FakeMarket.calls.append((symbol, interval, range_))
        return self._persist(FakeMarket.data.get(symbol) or envelope(symbol))


@pytest.fixture(autouse=True)
def clean_research_runs():
    with SessionLocal() as db:
        db.execute(delete(ResearchRun))
        db.commit()
    FakeMarket.data = {}
    FakeMarket.calls = []
    yield


@pytest.fixture()
def fake_market(monkeypatch: pytest.MonkeyPatch) -> type[FakeMarket]:
    monkeypatch.setattr(research_module, "MarketService", FakeMarket)
    return FakeMarket


def test_run_quant_records_full_reproducibility_context(
    db_session: Session, fake_market: type[FakeMarket]
) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(
        user,
        symbols=["aapl", "MSFT", "AAPL"],
        interval="1d",
        range_="1mo",
        title="Pair check",
        question="Do these two move together?",
    )
    payload = service.serialize(run)

    assert run.kind == "quant_analysis"
    assert run.status == "completed"
    assert run.engine == "klurien-quant"
    assert run.engine_version == "1.1.0"
    assert run.model_provider is None and run.prompt_version is None
    assert payload["inputs"]["symbols"] == ["AAPL", "MSFT"]  # deduped, canonical
    assert len(payload["dataset_hashes"]) == 2
    assert all(digest.startswith("sha256:") for digest in payload["dataset_hashes"])
    assert payload["result_hash"].startswith("sha256:")
    assert payload["assumptions"]["risk_free_rate"] == 0.0
    assert "sortino_rf0" in payload["result"]["symbols"]["AAPL"]
    assert [source["label"] for source in payload["sources"]] == ["AAPL", "MSFT"]
    assert all(source["bar_set_id"] is not None for source in payload["sources"])
    assert "Pair check" in (run.report_markdown or "")
    assert "snapshot" in (run.report_markdown or "")
    assert FakeMarket.calls == [("AAPL", "1d", "1mo"), ("MSFT", "1d", "1mo")]

    second = service.run_quant(user, ["AAPL", "MSFT"], "1d", "1mo", title="Pair check")
    assert second.result_hash == run.result_hash  # same inputs -> same result hash
    assert second.engine_version == "1.1.0"


def test_snapshot_replay_survives_live_drift_and_provider_failure(
    db_session: Session, fake_market: type[FakeMarket]
) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(user, ["AAPL"], "1d", "1mo")

    same = service.verify(user, str(run.id))
    assert same["verification"]["status"] == "verified"
    assert same["verification"]["snapshot"]["status"] == "reproduced"
    assert same["verification"]["live"]["status"] == "unchanged"
    assert same["verification"]["recomputed_result_hash"] == run.result_hash
    assert same["verification"]["snapshot"]["datasets"][0]["bar_set_id"] is not None

    FakeMarket.data["AAPL"] = envelope("AAPL", (100, 101, 102, 103, 104, 106))
    drifted = service.verify(user, str(run.id))
    assert drifted["verification"]["status"] == "verified_with_drift"
    assert drifted["verification"]["snapshot"]["status"] == "reproduced"
    assert drifted["verification"]["live"]["status"] == "drifted"
    assert drifted["verification"]["recomputed_result_hash"] == run.result_hash
    assert drifted["verification"]["snapshot"]["datasets"][0]["match"] is True
    assert drifted["verification"]["live"]["datasets"][0]["match"] is False

    def broken(self, symbol, interval, range_):
        raise ProviderError("upstream_unreachable", "down", provider="fixture", status_code=502)

    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setattr(FakeMarket, "get_ohlcv", broken)
    try:
        unavailable = service.verify(user, str(run.id))
    finally:
        monkeypatch.undo()
    assert unavailable["verification"]["status"] == "verified_snapshot_only"
    assert unavailable["verification"]["snapshot"]["status"] == "reproduced"
    assert unavailable["verification"]["live"]["status"] == "unavailable"
    assert "upstream_unreachable" in unavailable["verification"]["detail"]


def test_snapshot_only_replay_skips_providers(db_session: Session, fake_market: type[FakeMarket]) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(user, ["AAPL"], "1d", "1mo")
    FakeMarket.calls.clear()

    outcome = service.verify(user, str(run.id), include_live=False)
    assert outcome["verification"]["status"] == "verified_snapshot_only"
    assert outcome["verification"]["mode"] == "snapshot"
    assert outcome["verification"]["snapshot"]["status"] == "reproduced"
    assert outcome["verification"]["live"]["status"] == "skipped"
    assert FakeMarket.calls == []


def test_snapshot_tampering_is_detected(db_session: Session, fake_market: type[FakeMarket]) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(user, ["AAPL"], "1d", "1mo")
    source = run.sources[0]
    assert source.bar_set_id is not None

    db_session.execute(
        update(PriceBar)
        .where(PriceBar.set_id == source.bar_set_id)
        .where(PriceBar.ts == datetime(2026, 1, 7, tzinfo=UTC))
        .values(close=Decimal("999"))
    )
    db_session.commit()

    outcome = service.verify(user, str(run.id), include_live=False)
    assert outcome["verification"]["status"] == "dataset_drift"
    assert outcome["verification"]["snapshot"]["status"] == "hash_mismatch"
    assert outcome["verification"]["snapshot"]["datasets"][0]["match"] is False


def test_missing_pinned_snapshot_is_explicit(db_session: Session, fake_market: type[FakeMarket]) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(user, ["AAPL"], "1d", "1mo")
    source = run.sources[0]
    assert source.bar_set_id is not None

    db_session.execute(delete(BarSet).where(BarSet.id == source.bar_set_id))
    db_session.commit()

    outcome = service.verify(user, str(run.id), include_live=False)
    assert outcome["verification"]["status"] == "snapshot_missing"
    assert "snapshot" in outcome["verification"]["snapshot"]["datasets"][0]["detail"].lower()


def test_legacy_run_without_snapshot_falls_back_to_live_check(
    db_session: Session, fake_market: type[FakeMarket]
) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(user, ["AAPL"], "1d", "1mo")
    for source in run.sources:
        source.bar_set_id = None
    db_session.commit()

    live = service.verify(user, str(run.id), include_live=True)
    assert live["verification"]["status"] == "verified"
    assert live["verification"]["snapshot"]["status"] == "missing"
    assert live["verification"]["live"]["status"] == "unchanged"

    skipped = service.verify(user, str(run.id), include_live=False)
    assert skipped["verification"]["status"] == "not_checked"


def test_verification_detects_calculation_mismatch(
    db_session: Session, fake_market: type[FakeMarket], monkeypatch: pytest.MonkeyPatch
) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(user, ["AAPL"], "1d", "1mo")

    original = research_module.compute_for_version
    monkeypatch.setattr(
        research_module,
        "compute_for_version",
        lambda version, datasets: {**original(version, datasets), "tampered": True},
    )
    outcome = service.verify(user, str(run.id), include_live=False)
    assert outcome["verification"]["status"] == "calculation_mismatch"
    assert outcome["verification"]["recomputed_result_hash"] != run.result_hash


def test_research_api_is_owner_scoped(client, fake_market: type[FakeMarket]) -> None:
    register(client, unique_email("research"))
    created = client.post(
        "/api/v1/research/runs/quant",
        json={"symbols": ["AAPL"], "interval": "1d", "range": "1mo", "title": "API run"},
    )
    assert created.status_code == 201, created.text
    run = created.json()["data"]["run"]
    assert run["title"] == "API run"
    assert created.json()["meta"]["reproducible"] is True
    assert created.json()["meta"]["snapshot_pinned"] is True
    assert run["sources"][0]["bar_set_id"] is not None
    assert created.json()["data"]["run"]["engine_version"] == "1.1.0"

    listing = client.get("/api/v1/research/runs")
    assert listing.status_code == 200
    assert len(listing.json()["data"]["runs"]) == 1
    assert listing.json()["data"]["runs"][0]["result"] is None  # list stays light

    detail = client.get(f"/api/v1/research/runs/{run['id']}")
    assert detail.status_code == 200
    assert detail.json()["data"]["run"]["result"]["symbols"]["AAPL"]["observations"] == 6

    snapshot_only = client.post(f"/api/v1/research/runs/{run['id']}/verify?include_live=false")
    assert snapshot_only.status_code == 200, snapshot_only.text
    assert snapshot_only.json()["meta"]["status"] == "verified_snapshot_only"
    assert snapshot_only.json()["data"]["verification"]["snapshot"]["status"] == "reproduced"

    verified = client.post(f"/api/v1/research/runs/{run['id']}/verify")
    assert verified.status_code == 200
    assert verified.json()["meta"]["status"] == "verified"
    assert verified.json()["data"]["verification"]["live"]["status"] == "unchanged"
    assert verified.json()["data"]["run"]["verification"]["detail"]["snapshot"]["status"] == "reproduced"

    client.post("/api/v1/auth/logout")
    register(client, unique_email("research2"))
    assert client.get(f"/api/v1/research/runs/{run['id']}").status_code == 404
    assert client.post(f"/api/v1/research/runs/{run['id']}/verify").status_code == 404


def test_research_requires_auth(client) -> None:
    assert client.get("/api/v1/research/runs").status_code == 401
    assert client.post("/api/v1/research/runs/quant", json={"symbols": ["AAPL"]}).status_code == 401
