"""Deterministic quantitative primitives for reproducible research.

No randomness, no hidden state: the same bars and assumptions produce the same
result hash. Every formula is listed in CALCULATIONS and echoed into the run.
"""

from __future__ import annotations

import hashlib
import json
import math
import statistics
from datetime import date
from typing import Any

from app.providers.base import Bar

ENGINE = "klurien-quant"
ENGINE_VERSION = "1.0.0"
TRADING_DAYS = 252

ASSUMPTIONS: dict[str, Any] = {
    "return_type": "simple_close_to_close",
    "annualization_days": TRADING_DAYS,
    "risk_free_rate": 0.0,
    "volatility": "sample_stdev(daily_returns) * sqrt(252)",
    "sharpe": "mean(daily_returns) * 252 / annualized_volatility (risk-free = 0)",
    "max_drawdown": "min(close / running_peak - 1)",
    "correlation": "pearson on returns aligned by common calendar date",
    "price_adjustment": "as supplied by the provider (not re-adjusted here)",
}

CALCULATIONS: list[dict[str, str]] = [
    {"name": "cumulative_return", "formula": "last_close / first_close - 1", "unit": "ratio"},
    {"name": "annualized_volatility", "formula": "stdev(daily returns) * sqrt(252)", "unit": "ratio"},
    {"name": "sharpe_rf0", "formula": "mean(daily returns) * 252 / annualized volatility", "unit": "ratio"},
    {"name": "max_drawdown", "formula": "min(close / running peak - 1)", "unit": "ratio"},
    {"name": "correlation", "formula": "pearson(returns_a, returns_b) on common dates", "unit": "ratio"},
]


def _round(value: float | None) -> float | None:
    return None if value is None else round(value, 10)


def close_series(bars: list[Bar]) -> list[tuple[date, float]]:
    """One close per calendar day (last wins), ascending."""
    by_day: dict[date, float] = {}
    for bar in bars:
        by_day[bar.ts.date()] = float(bar.close)
    return sorted(by_day.items())


def daily_returns(series: list[tuple[date, float]]) -> list[tuple[date, float]]:
    output: list[tuple[date, float]] = []
    for (_, previous), (day, current) in zip(series, series[1:], strict=False):
        if previous == 0:
            continue
        output.append((day, current / previous - 1))
    return output


def max_drawdown(values: list[float]) -> float | None:
    if not values:
        return None
    peak = values[0]
    worst = 0.0
    for value in values:
        peak = max(peak, value)
        if peak > 0:
            worst = min(worst, value / peak - 1)
    return worst


def pearson(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) != len(ys) or len(xs) < 3:
        return None
    mean_x = statistics.mean(xs)
    mean_y = statistics.mean(ys)
    covariance = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys, strict=True))
    variance_x = sum((x - mean_x) ** 2 for x in xs)
    variance_y = sum((y - mean_y) ** 2 for y in ys)
    denominator = math.sqrt(variance_x * variance_y)
    if denominator == 0:
        return None
    return covariance / denominator


def compute_quant(datasets: dict[str, list[Bar]]) -> dict[str, Any]:
    symbols = sorted(datasets)
    series = {symbol: close_series(datasets[symbol]) for symbol in symbols}

    per_symbol: dict[str, Any] = {}
    for symbol in symbols:
        points = series[symbol]
        values = [value for _, value in points]
        returns = [value for _, value in daily_returns(points)]
        volatility = statistics.stdev(returns) * math.sqrt(TRADING_DAYS) if len(returns) >= 2 else None
        sharpe = statistics.mean(returns) * TRADING_DAYS / volatility if volatility not in (None, 0) else None
        per_symbol[symbol] = {
            "observations": len(values),
            "start": points[0][0].isoformat() if points else None,
            "end": points[-1][0].isoformat() if points else None,
            "start_close": values[0] if values else None,
            "end_close": values[-1] if values else None,
            "cumulative_return": (
                _round(values[-1] / values[0] - 1) if len(values) >= 2 and values[0] else None
            ),
            "annualized_volatility": _round(volatility),
            "sharpe_rf0": _round(sharpe),
            "max_drawdown": _round(max_drawdown(values)),
            "mean_daily_return": _round(statistics.mean(returns)) if returns else None,
        }

    correlations: list[dict[str, Any]] = []
    for index, first in enumerate(symbols):
        for second in symbols[index + 1 :]:
            map_a = dict(series[first])
            map_b = dict(series[second])
            common = sorted(set(map_a) & set(map_b))
            returns_a: list[float] = []
            returns_b: list[float] = []
            for previous, current in zip(common, common[1:], strict=False):
                if map_a[previous] == 0 or map_b[previous] == 0:
                    continue
                returns_a.append(map_a[current] / map_a[previous] - 1)
                returns_b.append(map_b[current] / map_b[previous] - 1)
            correlations.append(
                {
                    "a": first,
                    "b": second,
                    "observations": len(returns_a),
                    "correlation": _round(pearson(returns_a, returns_b)),
                }
            )

    return {
        "engine": ENGINE,
        "engine_version": ENGINE_VERSION,
        "assumptions": ASSUMPTIONS,
        "calculations": CALCULATIONS,
        "symbols": per_symbol,
        "correlations": correlations,
    }


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)


def result_hash(result: dict[str, Any]) -> str:
    return f"sha256:{hashlib.sha256(canonical_json(result).encode('utf-8')).hexdigest()}"


def _pct(value: float | None) -> str:
    return "—" if value is None else f"{value * 100:+.2f}%"


def _num(value: float | None, digits: int = 3) -> str:
    return "—" if value is None else f"{value:.{digits}f}"


def report_markdown(
    title: str,
    question: str | None,
    inputs: dict[str, Any],
    result: dict[str, Any],
    sources: list[dict[str, Any]],
) -> str:
    lines = [f"# {title}", ""]
    if question:
        lines += [f"**Question:** {question}", ""]
    lines += [
        f"**Universe:** {', '.join(inputs.get('symbols', []))}",
        f"**Interval / range:** {inputs.get('interval')} / {inputs.get('range')}",
        f"**Engine:** {ENGINE} v{ENGINE_VERSION}",
        "",
        "## Datasets",
        "",
    ]
    for source in sources:
        lines.append(
            f"- `{source['label']}` · {source.get('provider') or 'unknown provider'} · "
            f"{source.get('content_hash') or 'no hash'} · retrieved {source.get('retrieved_at')}"
        )
    lines += [
        "",
        "## Results",
        "",
        "| Symbol | Observations | Cumulative | Ann. vol | Sharpe (rf=0) | Max DD |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for symbol, metrics in result["symbols"].items():
        lines.append(
            f"| {symbol} | {metrics['observations']} | {_pct(metrics['cumulative_return'])} | "
            f"{_pct(metrics['annualized_volatility'])} | {_num(metrics['sharpe_rf0'])} | "
            f"{_pct(metrics['max_drawdown'])} |"
        )
    if result["correlations"]:
        lines += ["", "## Correlations", "", "| Pair | N | Correlation |", "|---|---:|---:|"]
        for item in result["correlations"]:
            lines.append(
                f"| {item['a']} / {item['b']} | {item['observations']} | {_num(item['correlation'])} |"
            )
    lines += ["", "## Assumptions", ""]
    for key, value in result["assumptions"].items():
        lines.append(f"- `{key}`: {value}")
    lines += [
        "",
        "## Limitations",
        "",
        "- As-reported provider closes; no independent corporate-action adjustment.",
        "- No transaction costs, taxes, dividends (unless the provider adjusted), or liquidity model.",
        "- Correlations use common calendar dates only and are sample estimates, not causal claims.",
        "- Past statistics are not evidence of future performance.",
    ]
    return "\n".join(lines)
