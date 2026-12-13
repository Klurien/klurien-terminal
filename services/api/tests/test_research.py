from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.db import SessionLocal
from app.models import ResearchRun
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
    data: dict[str, dict] = {}
    calls: list[tuple[str, str, str]] = []

    def __init__(self, db: Session) -> None:
        self.db = db

    def get_ohlcv(self, symbol: str, interval: str, range_: str) -> dict:
        FakeMarket.calls.append((symbol, interval, range_))
        return FakeMarket.data.get(symbol) or envelope(symbol)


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
    assert run.engine_version
    assert run.model_provider is None and run.prompt_version is None
    assert payload["inputs"]["symbols"] == ["AAPL", "MSFT"]  # deduped, canonical
    assert len(payload["dataset_hashes"]) == 2
    assert all(digest.startswith("sha256:") for digest in payload["dataset_hashes"])
    assert payload["result_hash"].startswith("sha256:")
    assert payload["assumptions"]["risk_free_rate"] == 0.0
    assert [source["label"] for source in payload["sources"]] == ["AAPL", "MSFT"]
    assert "Pair check" in (run.report_markdown or "")
    assert FakeMarket.calls == [("AAPL", "1d", "1mo"), ("MSFT", "1d", "1mo")]

    second = service.run_quant(user, ["AAPL", "MSFT"], "1d", "1mo", title="Pair check")
    assert second.result_hash == run.result_hash  # same inputs -> same result hash


def test_verification_detects_match_drift_and_missing(
    db_session: Session, fake_market: type[FakeMarket]
) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(user, ["AAPL"], "1d", "1mo")

    same = service.verify(user, str(run.id))
    assert same["verification"]["status"] == "verified"
    assert same["verification"]["recomputed_result_hash"] == run.result_hash

    FakeMarket.data["AAPL"] = envelope("AAPL", (100, 101, 102, 103, 104, 106))
    drifted = service.verify(user, str(run.id))
    assert drifted["verification"]["status"] == "dataset_drift"
    assert drifted["verification"]["dataset_checks"][0]["match"] is False

    def broken(self, symbol, interval, range_):
        from app.providers.base import ProviderError

        raise ProviderError("upstream_unreachable", "down", provider="fixture", status_code=502)

    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setattr(FakeMarket, "get_ohlcv", broken)
    try:
        unavailable = service.verify(user, str(run.id))
    finally:
        monkeypatch.undo()
    assert unavailable["verification"]["status"] == "unavailable"
    assert "upstream_unreachable" in unavailable["verification"]["detail"]


def test_verification_detects_calculation_mismatch(
    db_session: Session, fake_market: type[FakeMarket], monkeypatch: pytest.MonkeyPatch
) -> None:
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant(user, ["AAPL"], "1d", "1mo")

    original = research_module.compute_quant
    monkeypatch.setattr(
        research_module, "compute_quant", lambda datasets: {**original(datasets), "tampered": True}
    )
    outcome = service.verify(user, str(run.id))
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

    listing = client.get("/api/v1/research/runs")
    assert listing.status_code == 200
    assert len(listing.json()["data"]["runs"]) == 1
    assert listing.json()["data"]["runs"][0]["result"] is None  # list stays light

    detail = client.get(f"/api/v1/research/runs/{run['id']}")
    assert detail.status_code == 200
    assert detail.json()["data"]["run"]["result"]["symbols"]["AAPL"]["observations"] == 6

    verified = client.post(f"/api/v1/research/runs/{run['id']}/verify")
    assert verified.status_code == 200
    assert verified.json()["meta"]["status"] == "verified"

    client.post("/api/v1/auth/logout")
    register(client, unique_email("research2"))
    assert client.get(f"/api/v1/research/runs/{run['id']}").status_code == 404
    assert client.post(f"/api/v1/research/runs/{run['id']}/verify").status_code == 404


def test_research_requires_auth(client) -> None:
    assert client.get("/api/v1/research/runs").status_code == 401
    assert client.post("/api/v1/research/runs/quant", json={"symbols": ["AAPL"]}).status_code == 401
