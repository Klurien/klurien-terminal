from __future__ import annotations

from datetime import UTC, datetime, timedelta

from app.providers.base import Bar
from app.services.quant import (
    ASSUMPTIONS,
    CALCULATIONS,
    close_series,
    compute_for_version,
    compute_quant,
    compute_quant_v1,
    daily_returns,
    max_drawdown,
    max_drawdown_duration_days,
    pearson,
    report_markdown,
    result_hash,
)


def bars(closes: list[float], symbol_day: int = 0) -> list[Bar]:
    start = datetime(2026, 1, 5, tzinfo=UTC) + timedelta(days=symbol_day)
    return [
        Bar(start + timedelta(days=index), close, close + 1, close - 1, close, volume=1000 + index)
        for index, close in enumerate(closes)
    ]


def test_close_series_dedupes_days_and_daily_returns() -> None:
    rows = bars([100.0, 101.0, 103.0])
    rows.append(Bar(rows[-1].ts, 99, 100, 98, 103.5, volume=1))  # same day, later close
    series = close_series(rows)
    assert len(series) == 3
    assert series[-1][1] == 103.5
    returns = daily_returns(series)
    assert len(returns) == 2
    assert round(returns[0][1], 6) == round(101 / 100 - 1, 6)


def test_max_drawdown_known_series() -> None:
    assert max_drawdown([100, 120, 90, 130]) == -0.25
    assert max_drawdown([100, 110, 120]) == 0
    assert max_drawdown([]) is None


def test_max_drawdown_duration_counts_calendar_days_under_water() -> None:
    points = close_series(bars([100, 120, 90, 95, 130]))
    assert max_drawdown_duration_days(points) == 2
    assert max_drawdown_duration_days(close_series(bars([100, 110, 120]))) == 0
    assert max_drawdown_duration_days([]) is None


def test_pearson_perfect_and_degenerate() -> None:
    assert pearson([1, 2, 3], [2, 4, 6]) == 1.0
    assert round(pearson([1, 2, 3], [6, 4, 2]), 10) == -1.0
    assert pearson([1, 1, 1], [1, 2, 3]) is None
    assert pearson([1, 2], [1, 2]) is None  # fewer than 3 points


def test_compute_quant_is_deterministic_and_complete() -> None:
    datasets = {"MSFT": bars([100, 101, 102, 103, 104, 105]), "AAPL": bars([50, 49, 51, 52, 50, 53])}
    first = compute_quant(datasets)
    second = compute_quant(datasets)

    assert first == second
    assert list(first["symbols"]) == ["AAPL", "MSFT"]  # sorted, no hidden ordering
    assert first["assumptions"] == ASSUMPTIONS
    assert first["calculations"] == CALCULATIONS
    assert first["symbols"]["AAPL"]["observations"] == 6
    assert first["symbols"]["AAPL"]["cumulative_return"] == round(53 / 50 - 1, 10)
    assert first["symbols"]["AAPL"]["max_drawdown"] is not None
    assert len(first["correlations"]) == 1
    pair = first["correlations"][0]
    assert (pair["a"], pair["b"]) == ("AAPL", "MSFT")
    assert pair["observations"] == 5


def test_compute_quant_v2_adds_downside_tail_and_win_metrics() -> None:
    datasets = {"AAPL": bars([100, 102, 101, 99, 103, 104, 102])}
    result = compute_quant(datasets)
    metrics = result["symbols"]["AAPL"]

    assert result["engine_version"] == "1.1.0"
    assert metrics["downside_deviation"] is not None
    assert metrics["sortino_rf0"] is not None
    assert metrics["historical_var_95"] is not None
    assert metrics["historical_cvar_95"] is not None
    assert 0 <= metrics["win_rate"] <= 1
    assert metrics["best_day"] >= metrics["worst_day"]
    assert metrics["max_drawdown_duration_days"] >= 0


def test_engine_versions_are_frozen_and_dispatch_explicitly() -> None:
    datasets = {"AAPL": bars([100, 101, 102, 103])}
    v1 = compute_for_version("1.0.0", datasets)
    v2 = compute_for_version("1.1.0", datasets)

    assert v1 == compute_quant_v1(datasets)
    assert v1["engine_version"] == "1.0.0"
    assert "sortino_rf0" not in v1["symbols"]["AAPL"]
    assert v2["engine_version"] == "1.1.0"
    assert "sortino_rf0" in v2["symbols"]["AAPL"]
    assert v1["correlations"] == v2["correlations"]  # v2 only adds metrics

    try:
        compute_for_version("9.9.9", datasets)
    except ValueError as exc:
        assert "9.9.9" in str(exc)
    else:  # pragma: no cover - explicit failure path
        raise AssertionError("unknown engine version must be rejected")


def test_result_hash_is_stable_and_sensitive() -> None:
    result = compute_quant({"AAPL": bars([100, 101, 102])})
    digest = result_hash(result)
    assert digest.startswith("sha256:")
    assert digest == result_hash(compute_quant({"AAPL": bars([100, 101, 102])}))
    assert digest != result_hash(compute_quant({"AAPL": bars([100, 101, 103])}))


def test_report_markdown_states_sources_and_assumptions() -> None:
    result = compute_quant({"AAPL": bars([100, 101, 102])})
    report = report_markdown(
        "Test run",
        "Does it reproduce?",
        {"symbols": ["AAPL"], "interval": "1d", "range": "1mo"},
        result,
        [
            {
                "label": "AAPL",
                "provider": "fixture",
                "content_hash": "sha256:abc",
                "retrieved_at": "2026-01-10T00:00:00Z",
                "bar_set_id": 42,
            }
        ],
    )
    assert "# Test run" in report
    assert "Does it reproduce?" in report
    assert "sha256:abc" in report
    assert "snapshot 42" in report
    assert "risk_free_rate" in report
    assert "not evidence of future performance" in report
