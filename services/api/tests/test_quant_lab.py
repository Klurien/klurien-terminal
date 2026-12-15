from __future__ import annotations

import math
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.db import SessionLocal
from app.models import ResearchRun
from app.providers.base import Bar
from app.services import research as research_module
from app.services.quant_lab import (
    _adf_test,
    _covariance,
    _ols,
    _pearson,
    _spearman,
    compute_lab,
    result_hash,
)
from app.services.research import ResearchService
from tests.test_alerts import make_user
from tests.test_identity import register, unique_email
from tests.test_research import FakeMarket, envelope


@pytest.fixture(autouse=True)
def clean_lab_runs():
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


def bars(closes: tuple[float, ...], symbol: str = "AAA") -> list[Bar]:
    start = datetime(2026, 1, 5, tzinfo=UTC)
    return [
        Bar(
            start + timedelta(days=index),
            close - 1,
            close + 1,
            close - 2,
            close,
            volume=1000 + index,
        )
        for index, close in enumerate(closes)
    ]


def test_core_statistics_match_known_values() -> None:
    xs = [1.0, 2.0, 3.0, 4.0, 5.0]
    ys = [2.0, 4.0, 6.0, 8.0, 10.0]
    assert _pearson(xs, ys) == pytest.approx(1.0)
    assert _spearman(xs, [1.0, 4.0, 9.0, 16.0, 25.0]) == pytest.approx(1.0)
    assert _covariance(xs, ys) == pytest.approx(5.0)


def test_ols_recovers_exact_linear_relationship() -> None:
    outcome = _ols([5.0, 7.0, 9.0, 11.0], [[1.0], [2.0], [3.0], [4.0]])
    assert outcome["beta"][0] == pytest.approx(3.0)
    assert outcome["beta"][1] == pytest.approx(2.0)
    assert outcome["r_squared"] == pytest.approx(1.0)
    assert outcome["observations"] == 4


def test_adf_rejects_strong_mean_reversion() -> None:
    closes = [100 + 5 * math.sin(index / 3) + 0.01 * index for index in range(80)]
    outcome = _adf_test(closes)
    assert outcome is not None
    assert outcome["stationary_at_5pct"] is True
    assert outcome["critical_5pct"] == -2.86


def test_correlation_uses_common_dates_and_never_fills_missing() -> None:
    first = bars(tuple(100 + index for index in range(8)), "AAA")
    second = [
        Bar(
            datetime(2026, 1, 7, tzinfo=UTC) + timedelta(days=index),
            close - 1,
            close + 1,
            close - 2,
            close,
            volume=1000,
        )
        for index, close in enumerate(200 + index for index in range(8))
    ]
    outcome = compute_lab("correlation", ["AAA", "BBB"], {"window": 5}, {"AAA": first, "BBB": second})
    pair_table = outcome["tables"][1]
    assert pair_table["rows"][0]["observations"] == 5
    assert "not a causal" in " ".join(outcome["warnings"])


def test_backtest_executes_at_next_open_not_signal_close() -> None:
    closes = tuple(100 + index for index in range(60))
    dataset = {"AAA": bars(closes)}
    outcome = compute_lab(
        "backtest",
        ["AAA"],
        {
            "strategy": "momentum",
            "lookback": 2,
            "initial_capital": 100_000,
            "cost_bps": 0,
            "slippage_bps": 0,
        },
        dataset,
    )
    trades = outcome["tables"][1]["rows"]
    assert trades
    first = trades[0]
    # Signal is known at the close of day 2; the first legal fill is day 3 open.
    assert first["entry_date"] == "2026-01-08"
    assert first["entry_price"] == pytest.approx(102.0)


def test_backtest_costs_reduce_final_equity() -> None:
    closes = tuple(100 + (index % 4) for index in range(60))
    dataset = {"AAA": bars(closes)}
    base = {
        "strategy": "momentum",
        "lookback": 2,
        "initial_capital": 100_000,
        "slippage_bps": 0,
    }
    free = compute_lab("backtest", ["AAA"], {**base, "cost_bps": 0}, dataset)
    costly = compute_lab("backtest", ["AAA"], {**base, "cost_bps": 100}, dataset)
    assert free["tables"][0]["rows"][0]["strategy"] > costly["tables"][0]["rows"][0]["strategy"]


def test_backtest_does_not_rewrite_past_trades_when_future_bars_change() -> None:
    closes = tuple(100 + (index % 9) * 1.3 + index * 0.05 for index in range(90))
    params = {
        "strategy": "sma_crossover",
        "fast": 5,
        "slow": 15,
        "initial_capital": 100_000,
        "cost_bps": 5,
        "slippage_bps": 2,
    }
    original = bars(closes)
    cutoff = original[60].ts.date().isoformat()
    changed = [
        bar if index <= 60 else replace(bar, open=bar.open * 1.4, close=bar.close * 1.4)
        for index, bar in enumerate(original)
    ]
    first = compute_lab("backtest", ["AAA"], params, {"AAA": original})
    second = compute_lab("backtest", ["AAA"], params, {"AAA": changed})
    first_trades = [trade for trade in first["tables"][1]["rows"] if trade["exit_date"] <= cutoff]
    second_trades = [trade for trade in second["tables"][1]["rows"] if trade["exit_date"] <= cutoff]
    assert first_trades == second_trades
    assert first_trades


def test_non_positive_close_fails_explicitly() -> None:
    first = bars((100, 101, 0, 103, 104, 105), "AAA")
    second = bars((200, 201, 202, 203, 204, 205), "BBB")
    with pytest.raises(ValueError, match="Non-positive close"):
        compute_lab("correlation", ["AAA", "BBB"], {"window": 5}, {"AAA": first, "BBB": second})


def test_lab_result_is_deterministic() -> None:
    dataset = {
        "AAA": bars(tuple(100 + index * 0.5 + (index % 7) * 0.2 for index in range(80))),
        "BBB": bars(tuple(200 - index * 0.1 + (index % 5) * 0.3 for index in range(80))),
    }
    params = {"window": 20}
    first = compute_lab("risk", ["AAA", "BBB"], params, dataset)
    second = compute_lab("risk", ["AAA", "BBB"], params, dataset)
    assert result_hash(first) == result_hash(second)


def test_statistics_rejects_missing_datasets() -> None:
    with pytest.raises(ValueError, match="Missing datasets"):
        compute_lab("statistics", ["AAA"], {}, {})


def test_backtest_rejects_invalid_parameters() -> None:
    with pytest.raises(ValueError, match="fast < slow"):
        compute_lab(
            "backtest",
            ["AAA"],
            {"strategy": "sma_crossover", "fast": 20, "slow": 10},
            {"AAA": bars(tuple(100 + index for index in range(50)))},
        )


def test_run_lab_pins_snapshot_and_replays(db_session: Session, fake_market: type[FakeMarket]) -> None:
    FakeMarket.data["AAPL"] = envelope("AAPL", tuple(100 + index for index in range(80)))
    user = make_user(db_session)
    service = ResearchService(db_session)
    run = service.run_quant_lab(
        user,
        analysis="statistics",
        symbols=["aapl"],
        range_="3mo",
        params={},
        title="Lab statistics",
    )
    payload = service.serialize(run)
    assert run.kind == "quant_lab"
    assert run.engine == "klurien-quant-lab"
    assert run.engine_version == "1.0.0"
    assert payload["inputs"]["analysis"] == "statistics"
    assert all(source["bar_set_id"] is not None for source in payload["sources"])
    assert payload["result"]["analysis"] == "statistics"
    assert payload["result_hash"].startswith("sha256:")

    verified = service.verify(user, str(run.id))
    assert verified["verification"]["status"] == "verified"
    assert verified["verification"]["snapshot"]["status"] == "reproduced"
    assert verified["verification"]["live"]["status"] == "unchanged"

    snapshot_only = service.verify(user, str(run.id), include_live=False)
    assert snapshot_only["verification"]["status"] == "verified_snapshot_only"


def test_lab_api_is_owner_scoped(client, fake_market: type[FakeMarket]) -> None:
    FakeMarket.data["AAPL"] = envelope("AAPL", tuple(100 + index for index in range(80)))
    FakeMarket.data["MSFT"] = envelope("MSFT", tuple(200 + index * 0.5 for index in range(80)))
    register(client, unique_email("lab"))
    created = client.post(
        "/api/v1/research/runs/lab",
        json={
            "analysis": "correlation",
            "symbols": ["AAPL", "MSFT"],
            "range": "3mo",
            "params": {"window": 20},
            "title": "API lab run",
        },
    )
    assert created.status_code == 201, created.text
    body = created.json()
    run = body["data"]["run"]
    assert run["kind"] == "quant_lab"
    assert run["engine"] == "klurien-quant-lab"
    assert body["meta"]["snapshot_pinned"] is True
    assert run["sources"][0]["bar_set_id"] is not None

    detail = client.get(f"/api/v1/research/runs/{run['id']}")
    assert detail.status_code == 200
    assert detail.json()["data"]["run"]["result"]["analysis"] == "correlation"

    verified = client.post(f"/api/v1/research/runs/{run['id']}/verify?include_live=false")
    assert verified.status_code == 200
    assert verified.json()["meta"]["status"] == "verified_snapshot_only"

    client.post("/api/v1/auth/logout")
    register(client, unique_email("lab-other"))
    assert client.get(f"/api/v1/research/runs/{run['id']}").status_code == 404
    assert client.post(f"/api/v1/research/runs/{run['id']}/verify").status_code == 404


def test_lab_api_validates_configuration(client, fake_market: type[FakeMarket]) -> None:
    FakeMarket.data["AAPL"] = envelope("AAPL", tuple(100 + index for index in range(80)))
    register(client, unique_email("lab-invalid"))
    correlation = client.post(
        "/api/v1/research/runs/lab",
        json={"analysis": "correlation", "symbols": ["AAPL"]},
    )
    assert correlation.status_code == 422
    assert correlation.json()["error"]["code"] == "insufficient_symbols"

    backtest = client.post(
        "/api/v1/research/runs/lab",
        json={
            "analysis": "backtest",
            "symbols": ["AAPL"],
            "params": {"strategy": "sma_crossover", "fast": 30, "slow": 10},
        },
    )
    assert backtest.status_code == 422
    assert backtest.json()["error"]["code"] == "invalid_lab_configuration"


def test_lab_requires_auth(client) -> None:
    assert (
        client.post(
            "/api/v1/research/runs/lab",
            json={"analysis": "statistics", "symbols": ["AAPL"]},
        ).status_code
        == 401
    )
