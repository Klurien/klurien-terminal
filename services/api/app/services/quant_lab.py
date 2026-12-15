"""Deterministic quantitative research engine (M6).

Every calculation is pure: the same pinned bars, parameters and engine version
produce the same result hash. The engine intentionally uses only the Python
standard library so the deployed API stays small, portable and auditable.

No analysis in this module invents observations. Dates are aligned on common
calendars, missing observations reduce the sample or raise an explicit error,
and backtests execute a signal formed at close t at the next bar's open.
"""

from __future__ import annotations

import hashlib
import json
import math
from datetime import date
from typing import Any

from app.providers.base import Bar

LAB_ENGINE = "klurien-quant-lab"
LAB_ENGINE_VERSION = "1.0.0"
TRADING_DAYS = 252

ANALYSES = ("statistics", "correlation", "volatility", "regression", "risk", "backtest")
STRATEGIES = ("sma_crossover", "momentum", "mean_reversion")

SMA_FAST_DEFAULT = 10
SMA_SLOW_DEFAULT = 30
MOMENTUM_DEFAULT = 20
MEAN_REVERSION_DEFAULT = 20
MEAN_REVERSION_ENTRY_DEFAULT = 0.03
ROLLING_WINDOW_DEFAULT = 30
INITIAL_CAPITAL_DEFAULT = 100_000.0
COST_BPS_DEFAULT = 10.0
SLIPPAGE_BPS_DEFAULT = 5.0

LAB_ASSUMPTIONS: dict[str, Any] = {
    "return_type": "simple_close_to_close",
    "annualization_days": TRADING_DAYS,
    "risk_free_rate": 0.0,
    "date_alignment": "common calendar dates only; missing dates are excluded, never filled",
    "skewness": "sample-adjusted third standardised moment",
    "kurtosis": "sample-adjusted excess fourth standardised moment",
    "correlation": "Pearson on returns; Spearman on ranked returns",
    "regression": "ordinary least squares with intercept on aligned returns",
    "adf": "constant, one lag, log closes; asymptotic MacKinnon critical values",
    "var": "historical nearest-rank 5th percentile of daily returns",
    "drawdown": "close / running peak - 1",
    "backtest_execution": "signal at close t executes at open t+1 with costs and slippage",
    "backtest_position": "long-only, fully invested per-symbol sleeve, fractional shares",
    "backtest_benchmark": "buy and hold from the first open to the last close with costs",
}

LAB_CALCULATIONS: list[dict[str, str]] = [
    {"name": "pearson", "formula": "cov(a,b) / (stdev(a) * stdev(b))", "unit": "ratio"},
    {"name": "spearman", "formula": "pearson(ranks(a), ranks(b))", "unit": "ratio"},
    {"name": "annualized_volatility", "formula": "stdev(daily returns) * sqrt(252)", "unit": "ratio"},
    {"name": "rolling_correlation", "formula": "Pearson over the trailing window", "unit": "ratio"},
    {"name": "ols", "formula": "beta = (X'X)^-1 X'y with intercept", "unit": "coefficient"},
    {
        "name": "adf",
        "formula": "t-stat on lagged log price in a constant, one-lag ADF regression",
        "unit": "t-stat",
    },
    {"name": "historical_var_95", "formula": "sorted(returns)[ceil(0.05*n)-1]", "unit": "ratio"},
    {"name": "historical_cvar_95", "formula": "mean(returns <= VaR95)", "unit": "ratio"},
    {"name": "sharpe_rf0", "formula": "mean(daily returns) * 252 / annualized volatility", "unit": "ratio"},
    {"name": "sortino_rf0", "formula": "mean(daily returns) * 252 / downside deviation", "unit": "ratio"},
    {"name": "max_drawdown", "formula": "min(close / running peak - 1)", "unit": "ratio"},
    {
        "name": "backtest_return",
        "formula": "final equity / initial capital - 1 after costs and slippage",
        "unit": "ratio",
    },
    {
        "name": "backtest_cagr",
        "formula": "(final equity / initial capital)^(1/years) - 1",
        "unit": "ratio",
    },
    {
        "name": "profit_factor",
        "formula": "sum(winning trade pnl) / abs(sum(losing trade pnl))",
        "unit": "ratio",
    },
]


# --------------------------------------------------------------------- number


def _round(value: float | None) -> float | None:
    return None if value is None else round(value, 10)


def _mean(values: list[float]) -> float:
    return sum(values) / len(values)


def _stdev(values: list[float]) -> float | None:
    if len(values) < 2:
        return None
    mean = _mean(values)
    return math.sqrt(sum((value - mean) ** 2 for value in values) / (len(values) - 1))


def _median(values: list[float]) -> float:
    ordered = sorted(values)
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2


def _percentile(values: list[float], fraction: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = max(0, min(len(ordered) - 1, math.ceil(fraction * len(ordered)) - 1))
    return ordered[index]


def _skewness(values: list[float]) -> float | None:
    n = len(values)
    if n < 3:
        return None
    mean = _mean(values)
    stdev = _stdev(values)
    if not stdev:
        return None
    return (n / ((n - 1) * (n - 2))) * sum((value - mean) ** 3 for value in values) / stdev**3


def _kurtosis(values: list[float]) -> float | None:
    n = len(values)
    if n < 4:
        return None
    mean = _mean(values)
    stdev = _stdev(values)
    if not stdev:
        return None
    fourth = sum((value - mean) ** 4 for value in values) / n
    second = sum((value - mean) ** 2 for value in values) / n
    if second == 0:
        return None
    # Population excess kurtosis corrected to the unbiased sample estimator.
    return (n * (n + 1) / ((n - 1) * (n - 2) * (n - 3))) * (fourth / second**2) - (
        3 * (n - 1) ** 2 / ((n - 2) * (n - 3))
    )


def _pearson(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) != len(ys) or len(xs) < 3:
        return None
    mean_x = _mean(xs)
    mean_y = _mean(ys)
    covariance = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys, strict=True))
    variance_x = sum((x - mean_x) ** 2 for x in xs)
    variance_y = sum((y - mean_y) ** 2 for y in ys)
    denominator = math.sqrt(variance_x * variance_y)
    if denominator == 0:
        return None
    return covariance / denominator


def _covariance(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) != len(ys) or len(xs) < 2:
        return None
    mean_x = _mean(xs)
    mean_y = _mean(ys)
    return sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys, strict=True)) / (len(xs) - 1)


def _ranks(values: list[float]) -> list[float]:
    order = sorted(range(len(values)), key=lambda index: values[index])
    ranks = [0.0] * len(values)
    position = 0
    while position < len(order):
        end = position
        while end + 1 < len(order) and values[order[end + 1]] == values[order[position]]:
            end += 1
        average_rank = (position + end) / 2 + 1
        for index in range(position, end + 1):
            ranks[order[index]] = average_rank
        position = end + 1
    return ranks


def _spearman(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) != len(ys) or len(xs) < 3:
        return None
    return _pearson(_ranks(xs), _ranks(ys))


def _betacf(a: float, b: float, x: float) -> float:
    """Continued fraction for the incomplete beta function (Lentz)."""
    tiny = 1e-30
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < tiny:
        d = tiny
    d = 1.0 / d
    value = d
    for m in range(1, 201):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < tiny:
            d = tiny
        c = 1.0 + aa / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        value *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < tiny:
            d = tiny
        c = 1.0 + aa / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        delta = d * c
        value *= delta
        if abs(delta - 1.0) < 3e-14:
            break
    return value


def _regularized_beta(x: float, a: float, b: float) -> float:
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    log_front = math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b) + a * math.log(x) + b * math.log1p(-x)
    front = math.exp(log_front)
    if x < (a + 1.0) / (a + b + 2.0):
        return front * _betacf(a, b, x) / a
    return 1.0 - front * _betacf(b, a, 1.0 - x) / b


def _t_two_tailed_p(t_stat: float | None, degrees: float) -> float | None:
    if t_stat is None or degrees <= 0:
        return None
    x = degrees / (degrees + t_stat * t_stat)
    return _regularized_beta(x, degrees / 2.0, 0.5)


def _f_p_value(f_stat: float | None, df1: int, df2: int) -> float | None:
    if f_stat is None or df1 <= 0 or df2 <= 0 or f_stat < 0:
        return None
    x = (df1 * f_stat) / (df1 * f_stat + df2)
    return 1.0 - _regularized_beta(x, df1 / 2.0, df2 / 2.0)


# ------------------------------------------------------------------- matrices


def _transpose(matrix: list[list[float]]) -> list[list[float]]:
    return [list(row) for row in zip(*matrix, strict=True)]


def _matmul(a: list[list[float]], b: list[list[float]]) -> list[list[float]]:
    return [[sum(a[i][k] * b[k][j] for k in range(len(b))) for j in range(len(b[0]))] for i in range(len(a))]


def _matvec(matrix: list[list[float]], vector: list[float]) -> list[float]:
    return [sum(value * item for value, item in zip(row, vector, strict=True)) for row in matrix]


def _invert(matrix: list[list[float]]) -> list[list[float]] | None:
    size = len(matrix)
    augmented = [list(row) + [1.0 if i == j else 0.0 for j in range(size)] for i, row in enumerate(matrix)]
    for column in range(size):
        pivot = max(range(column, size), key=lambda row: abs(augmented[row][column]))
        if abs(augmented[pivot][column]) < 1e-12:
            return None
        if pivot != column:
            augmented[column], augmented[pivot] = augmented[pivot], augmented[column]
        divisor = augmented[column][column]
        augmented[column] = [value / divisor for value in augmented[column]]
        for row in range(size):
            if row == column:
                continue
            factor = augmented[row][column]
            if factor == 0:
                continue
            augmented[row] = [
                value - factor * pivot_value
                for value, pivot_value in zip(augmented[row], augmented[column], strict=True)
            ]
    return [row[size:] for row in augmented]


def _ols(dependent: list[float], independent: list[list[float]]) -> dict[str, Any]:
    """Ordinary least squares with an intercept.

    ``independent`` holds one row per observation, each row holding the
    non-intercept regressors. The returned coefficient list starts with the
    intercept.
    """
    n = len(dependent)
    if n == 0 or len(independent) != n:
        raise ValueError("Regression inputs must be non-empty and aligned.")
    rows = [[1.0, *row] for row in independent]
    k = len(rows[0])
    if n <= k:
        raise ValueError("Not enough observations for the regression.")

    xt = _transpose(rows)
    xtx = _matmul(xt, rows)
    xty = _matvec(xt, dependent)
    inverse = _invert(xtx)
    if inverse is None:
        raise ValueError("Regression design is singular; regressors are collinear.")
    beta = _matvec(inverse, xty)
    fitted = _matvec(rows, beta)
    residuals = [actual - predicted for actual, predicted in zip(dependent, fitted, strict=True)]
    ss_res = sum(value * value for value in residuals)
    mean_y = _mean(dependent)
    ss_tot = sum((value - mean_y) ** 2 for value in dependent)
    degrees = n - k
    sigma2 = ss_res / degrees if degrees > 0 else None
    standard_errors: list[float | None] = []
    for index in range(k):
        variance = sigma2 * inverse[index][index] if sigma2 is not None else None
        standard_errors.append(math.sqrt(variance) if variance is not None and variance >= 0 else None)
    t_stats = [
        beta[index] / standard_errors[index] if standard_errors[index] not in (None, 0) else None
        for index in range(k)
    ]
    p_values = [_t_two_tailed_p(value, degrees) for value in t_stats]
    r_squared = 1 - ss_res / ss_tot if ss_tot else None
    adjusted = 1 - (1 - r_squared) * (n - 1) / degrees if r_squared is not None and degrees > 0 else None
    f_stat = (
        ((ss_tot - ss_res) / (k - 1)) / (ss_res / degrees) if k > 1 and ss_res > 0 and degrees > 0 else None
    )
    durbin_watson = (
        sum((residuals[index] - residuals[index - 1]) ** 2 for index in range(1, n)) / ss_res
        if ss_res > 0 and n > 1
        else None
    )
    return {
        "observations": n,
        "parameters": k,
        "beta": beta,
        "standard_errors": standard_errors,
        "t_stats": t_stats,
        "p_values": p_values,
        "residuals": residuals,
        "r_squared": r_squared,
        "adjusted_r_squared": adjusted,
        "f_stat": f_stat,
        "f_p_value": _f_p_value(f_stat, k - 1, degrees),
        "durbin_watson": durbin_watson,
        "residual_stdev": math.sqrt(sigma2) if sigma2 is not None else None,
    }


# ---------------------------------------------------------------------- series


def close_series(bars: list[Bar]) -> list[tuple[date, float]]:
    by_day: dict[date, float] = {}
    for bar in bars:
        by_day[bar.ts.date()] = float(bar.close)
    return sorted(by_day.items())


def bar_series(bars: list[Bar]) -> dict[date, Bar]:
    by_day: dict[date, Bar] = {}
    for bar in bars:
        by_day[bar.ts.date()] = bar
    return dict(sorted(by_day.items()))


def daily_returns(points: list[tuple[date, float]]) -> list[tuple[date, float]]:
    output: list[tuple[date, float]] = []
    for (_, previous), (day, current) in zip(points, points[1:], strict=False):
        if previous == 0:
            continue
        output.append((day, current / previous - 1))
    return output


def _common_returns(
    datasets: dict[str, list[Bar]], symbols: list[str]
) -> tuple[list[date], dict[str, list[float]]]:
    maps = {symbol: dict(close_series(datasets[symbol])) for symbol in symbols}
    if not maps:
        return [], {}
    common = sorted(set.intersection(*(set(mapping) for mapping in maps.values())))
    if len(common) < 3:
        raise ValueError("Insufficient common dates across the selected symbols.")
    output: dict[str, list[float]] = {symbol: [] for symbol in symbols}
    return_dates: list[date] = []
    for previous, current in zip(common, common[1:], strict=False):
        return_dates.append(current)
        for symbol in symbols:
            previous_close = maps[symbol][previous]
            current_close = maps[symbol][current]
            if previous_close <= 0 or current_close <= 0:
                raise ValueError(
                    f"Non-positive close for {symbol} on {previous.isoformat()} or "
                    f"{current.isoformat()}; returns are undefined."
                )
            output[symbol].append(current_close / previous_close - 1)
    return return_dates, output


def _series_points(groups: dict[str, list[tuple[date, float]]]) -> list[dict[str, Any]]:
    points: list[dict[str, Any]] = []
    for group in sorted(groups):
        for moment, value in groups[group]:
            points.append({"date": moment.isoformat(), "group": group, "value": _round(value)})
    return points


def _summary(label: str, value: Any, format_: str = "text", tone: str = "neutral") -> dict[str, Any]:
    return {"label": label, "value": value, "format": format_, "tone": tone}


def _column(key: str, label: str, format_: str = "text") -> dict[str, str]:
    return {"key": key, "label": label, "format": format_}


def _table(title: str, columns: list[dict[str, str]], rows: list[dict[str, Any]]) -> dict[str, Any]:
    return {"title": title, "columns": columns, "rows": rows}


def _line(title: str, points: list[dict[str, Any]]) -> dict[str, Any]:
    return {"title": title, "points": points}


def _metric_fields(
    points: list[tuple[date, float]],
) -> dict[str, Any]:
    values = [value for _, value in points]
    returns = [value for _, value in daily_returns(points)]
    volatility = _stdev(returns) * math.sqrt(TRADING_DAYS) if returns and _stdev(returns) else None
    sharp = _mean(returns) * TRADING_DAYS / volatility if volatility not in (None, 0) and returns else None
    downside = [min(value, 0.0) for value in returns]
    downside_deviation = (
        math.sqrt(sum(value * value for value in downside) / len(downside)) * math.sqrt(TRADING_DAYS)
        if downside
        else None
    )
    sortino = (
        _mean(returns) * TRADING_DAYS / downside_deviation
        if downside_deviation not in (None, 0) and returns
        else None
    )
    drawdowns = _drawdown_points(points)
    worst_drawdown = min((value for _, value in drawdowns), default=None)
    value_at_risk = _percentile(returns, 0.05)
    tail = [value for value in returns if value_at_risk is not None and value <= value_at_risk]
    cumulative = values[-1] / values[0] - 1 if len(values) >= 2 and values[0] else None
    return {
        "observations": len(values),
        "start": points[0][0].isoformat() if points else None,
        "end": points[-1][0].isoformat() if points else None,
        "start_close": _round(values[0]) if values else None,
        "end_close": _round(values[-1]) if values else None,
        "cumulative_return": _round(cumulative),
        "mean_daily_return": _round(_mean(returns)) if returns else None,
        "daily_stdev": _round(_stdev(returns)),
        "annualized_volatility": _round(volatility),
        "sharpe_rf0": _round(sharp),
        "sortino_rf0": _round(sortino),
        "downside_deviation": _round(downside_deviation),
        "max_drawdown": _round(worst_drawdown),
        "max_drawdown_duration_days": _drawdown_duration(points),
        "historical_var_95": _round(value_at_risk),
        "historical_cvar_95": _round(_mean(tail)) if tail else None,
        "win_rate": _round(sum(1 for value in returns if value > 0) / len(returns)) if returns else None,
        "best_day": _round(max(returns)) if returns else None,
        "worst_day": _round(min(returns)) if returns else None,
        "skewness": _round(_skewness(returns)),
        "excess_kurtosis": _round(_kurtosis(returns)),
    }


def _drawdown_points(points: list[tuple[date, float]]) -> list[tuple[date, float]]:
    output: list[tuple[date, float]] = []
    peak = points[0][1] if points else 0.0
    for moment, value in points:
        peak = max(peak, value)
        output.append((moment, value / peak - 1 if peak else 0.0))
    return output


def _drawdown_duration(points: list[tuple[date, float]]) -> int | None:
    if not points:
        return None
    peak_value = points[0][1]
    peak_day = points[0][0]
    worst = 0
    for moment, value in points:
        if value >= peak_value:
            peak_value = value
            peak_day = moment
        else:
            worst = max(worst, (moment - peak_day).days)
    return worst


def _autocorrelations(returns: list[float], max_lag: int = 5) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for lag in range(1, max_lag + 1):
        if len(returns) <= lag + 2:
            break
        rows.append({"lag": lag, "correlation": _round(_pearson(returns[:-lag], returns[lag:]))})
    return rows


def _jarque_bera(returns: list[float]) -> dict[str, Any] | None:
    skewness = _skewness(returns)
    kurtosis = _kurtosis(returns)
    if skewness is None or kurtosis is None:
        return None
    statistic = len(returns) / 6 * (skewness**2 + kurtosis**2 / 4)
    # For chi-square with two degrees of freedom, survival = exp(-x/2).
    return {
        "statistic": _round(statistic),
        "p_value": _round(math.exp(-statistic / 2)),
        "skewness": _round(skewness),
        "excess_kurtosis": _round(kurtosis),
    }


def _adf_test(closes: list[float], lag: int = 1) -> dict[str, Any] | None:
    if len(closes) < 30 or any(value <= 0 for value in closes):
        return None
    log_prices = [math.log(value) for value in closes]
    differences = [log_prices[index] - log_prices[index - 1] for index in range(1, len(log_prices))]
    y: list[float] = []
    independent: list[list[float]] = []
    for index in range(lag + 1, len(log_prices)):
        y.append(differences[index - 1])
        row = [log_prices[index - 1]]
        for back in range(1, lag + 1):
            row.append(differences[index - 1 - back])
        independent.append(row)
    try:
        regression = _ols(y, independent)
    except ValueError:
        return None
    coefficient = regression["beta"][1]
    standard_error = regression["standard_errors"][1]
    t_stat = regression["t_stats"][1]
    return {
        "statistic": _round(t_stat),
        "coefficient": _round(coefficient),
        "standard_error": _round(standard_error),
        "observations": regression["observations"],
        "lag": lag,
        "critical_1pct": -3.43,
        "critical_5pct": -2.86,
        "critical_10pct": -2.57,
        "stationary_at_5pct": t_stat is not None and t_stat < -2.86,
    }


# ------------------------------------------------------------------ analyses


def _statistics(datasets: dict[str, list[Bar]], symbols: list[str], params: dict[str, Any]) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    autocorrelation_rows: list[dict[str, Any]] = []
    adf_rows: list[dict[str, Any]] = []
    series: dict[str, list[tuple[date, float]]] = {}
    warnings: list[str] = [
        "Statistics describe the selected sample; they are not forecasts or causal claims.",
    ]
    for symbol in symbols:
        points = close_series(datasets[symbol])
        metrics = _metric_fields(points)
        row = {"symbol": symbol, **metrics}
        jb = _jarque_bera([value for _, value in daily_returns(points)])
        if jb:
            row.update(
                {
                    "jb_statistic": jb["statistic"],
                    "jb_p_value": jb["p_value"],
                    "skewness": jb["skewness"],
                    "excess_kurtosis": jb["excess_kurtosis"],
                }
            )
        rows.append(row)
        autocorrelations = _autocorrelations([value for _, value in daily_returns(points)])
        for item in autocorrelations:
            autocorrelation_rows.append({"symbol": symbol, **item})
        adf = _adf_test([value for _, value in points])
        if adf:
            adf_rows.append({"symbol": symbol, **adf})
        if points:
            base = points[0][1]
            series[symbol] = [(moment, value / base * 100 if base else value) for moment, value in points]
    if not adf_rows:
        warnings.append("ADF stationarity test needs at least 30 positive closes per symbol.")
    return {
        "summary": [
            _summary("Symbols", len(symbols), "int"),
            _summary(
                "Observations",
                sum(row["observations"] for row in rows),
                "int",
            ),
            _summary(
                "Earliest start",
                min((row["start"] for row in rows if row["start"]), default=None),
                "date",
            ),
            _summary(
                "Latest end",
                max((row["end"] for row in rows if row["end"]), default=None),
                "date",
            ),
        ],
        "tables": [
            _table(
                "Descriptive statistics",
                [
                    _column("symbol", "Symbol"),
                    _column("observations", "N", "int"),
                    _column("start", "Start", "date"),
                    _column("end", "End", "date"),
                    _column("cumulative_return", "Cumulative", "percent"),
                    _column("annualized_volatility", "Ann. vol", "percent"),
                    _column("mean_daily_return", "Mean daily", "percent"),
                    _column("skewness", "Skew", "number"),
                    _column("excess_kurtosis", "Excess kurt", "number"),
                    _column("win_rate", "Up days", "percent"),
                ],
                rows,
            ),
            _table(
                "Autocorrelation of daily returns",
                [
                    _column("symbol", "Symbol"),
                    _column("lag", "Lag", "int"),
                    _column("correlation", "Autocorrelation", "number"),
                ],
                autocorrelation_rows,
            ),
            _table(
                "Stationarity (ADF, constant, one lag)",
                [
                    _column("symbol", "Symbol"),
                    _column("statistic", "ADF t-stat", "number"),
                    _column("critical_5pct", "5% critical", "number"),
                    _column("stationary_at_5pct", "Reject unit root at 5%", "boolean"),
                    _column("observations", "N", "int"),
                ],
                adf_rows,
            ),
        ],
        "series": [
            _line(
                "Indexed closes (first observation = 100)",
                _series_points(series),
            )
        ],
        "warnings": warnings,
    }


def _correlation(
    datasets: dict[str, list[Bar]], symbols: list[str], params: dict[str, Any]
) -> dict[str, Any]:
    if len(symbols) < 2:
        raise ValueError("Correlation requires at least two symbols.")
    window = int(params.get("window") or ROLLING_WINDOW_DEFAULT)
    if window < 5 or window > 200:
        raise ValueError("Rolling window must be between 5 and 200 observations.")
    return_dates, returns = _common_returns(datasets, symbols)
    rows: list[dict[str, Any]] = []
    series: dict[str, list[tuple[date, float]]] = {}
    matrix_rows: list[dict[str, Any]] = []
    for first_index, first in enumerate(symbols):
        matrix_row: dict[str, Any] = {"symbol": first}
        for second in symbols:
            matrix_row[second] = _round(_pearson(returns[first], returns[second])) if first != second else 1.0
        matrix_rows.append(matrix_row)
        for second in symbols[first_index + 1 :]:
            pearson = _pearson(returns[first], returns[second])
            spearman = _spearman(returns[first], returns[second])
            rows.append(
                {
                    "pair": f"{first} / {second}",
                    "observations": len(returns[first]),
                    "pearson": _round(pearson),
                    "spearman": _round(spearman),
                    "covariance": _round(_covariance(returns[first], returns[second])),
                }
            )
            if len(returns[first]) >= window:
                rolling: list[tuple[date, float]] = []
                for index in range(window, len(returns[first]) + 1):
                    value = _pearson(
                        returns[first][index - window : index],
                        returns[second][index - window : index],
                    )
                    if value is not None:
                        rolling.append((return_dates[index - 1], value))
                if rolling:
                    series[f"{first} / {second}"] = rolling
    return {
        "summary": [
            _summary("Symbols", ", ".join(symbols), "text"),
            _summary("Common return observations", len(returns[symbols[0]]), "int"),
            _summary("Rolling window", window, "int"),
            _summary("Pairs", len(rows), "int"),
        ],
        "tables": [
            _table(
                "Correlation matrix (Pearson)",
                [_column("symbol", "Symbol")] + [_column(symbol, symbol, "number") for symbol in symbols],
                matrix_rows,
            ),
            _table(
                "Pair details",
                [
                    _column("pair", "Pair"),
                    _column("observations", "N", "int"),
                    _column("pearson", "Pearson", "number"),
                    _column("spearman", "Spearman", "number"),
                    _column("covariance", "Covariance", "number"),
                ],
                rows,
            ),
        ],
        "series": [_line(f"Rolling {window}-observation correlation", _series_points(series))]
        if series
        else [],
        "warnings": [
            "Correlation is a sample association on common dates, not a causal relationship.",
            "Spearman handles monotonic relationships; Pearson measures linear association.",
        ],
    }


def _volatility(datasets: dict[str, list[Bar]], symbols: list[str], params: dict[str, Any]) -> dict[str, Any]:
    window = int(params.get("window") or 20)
    if window < 5 or window > 200:
        raise ValueError("Rolling window must be between 5 and 200 observations.")
    rows: list[dict[str, Any]] = []
    series: dict[str, list[tuple[date, float]]] = {}
    for symbol in symbols:
        points = close_series(datasets[symbol])
        returns = daily_returns(points)
        values = [value for _, value in returns]
        rolling: list[tuple[date, float]] = []
        for index in range(window, len(values) + 1):
            volatility = _stdev(values[index - window : index])
            if volatility is not None:
                rolling.append((returns[index - 1][0], volatility * math.sqrt(TRADING_DAYS)))
        median = _median([value for _, value in rolling]) if rolling else None
        current = rolling[-1][1] if rolling else None
        rows.append(
            {
                "symbol": symbol,
                "annualized_volatility": _round(_stdev(values) * math.sqrt(TRADING_DAYS))
                if values and _stdev(values)
                else None,
                "current_rolling": _round(current),
                "median_rolling": _round(median),
                "min_rolling": _round(min((value for _, value in rolling), default=None)),
                "max_rolling": _round(max((value for _, value in rolling), default=None)),
                "regime": (
                    "insufficient rolling history"
                    if current is None or median is None
                    else "above median"
                    if current > median
                    else "at or below median"
                ),
                "observations": len(values),
            }
        )
        if rolling:
            series[symbol] = rolling
    return {
        "summary": [
            _summary("Symbols", ", ".join(symbols), "text"),
            _summary("Rolling window", window, "int"),
            _summary("Annualization", TRADING_DAYS, "int"),
        ],
        "tables": [
            _table(
                "Volatility",
                [
                    _column("symbol", "Symbol"),
                    _column("observations", "N", "int"),
                    _column("annualized_volatility", "Full-sample ann. vol", "percent"),
                    _column("current_rolling", "Current rolling", "percent"),
                    _column("median_rolling", "Median rolling", "percent"),
                    _column("min_rolling", "Min rolling", "percent"),
                    _column("max_rolling", "Max rolling", "percent"),
                    _column("regime", "Regime"),
                ],
                rows,
            )
        ],
        "series": [_line(f"Rolling {window}-observation annualized volatility", _series_points(series))]
        if series
        else [],
        "warnings": [
            "Volatility is measured from close-to-close returns and is not a forecast.",
            "Regime labels compare the current rolling value with the sample median.",
        ],
    }


def _regression(datasets: dict[str, list[Bar]], symbols: list[str], params: dict[str, Any]) -> dict[str, Any]:
    if len(symbols) < 2:
        raise ValueError("Regression requires a dependent and at least one independent symbol.")
    dependent_symbol, independent_symbols = symbols[0], symbols[1:]
    dates, returns = _common_returns(datasets, symbols)
    dependent = returns[dependent_symbol]
    independent = [returns[symbol] for symbol in independent_symbols]
    matrix = [[values[index] for values in independent] for index in range(len(dependent))]
    regression = _ols(dependent, matrix)
    labels = ["intercept", *independent_symbols]
    coefficient_rows = [
        {
            "name": label,
            "estimate": _round(regression["beta"][index]),
            "std_error": _round(regression["standard_errors"][index]),
            "t_stat": _round(regression["t_stats"][index]),
            "p_value": _round(regression["p_values"][index]),
        }
        for index, label in enumerate(labels)
    ]
    residual_series = [(moment, value) for moment, value in zip(dates, regression["residuals"], strict=True)]
    return {
        "summary": [
            _summary("Dependent", dependent_symbol, "text"),
            _summary("Regressors", ", ".join(independent_symbols), "text"),
            _summary("Observations", regression["observations"], "int"),
            _summary("R squared", _round(regression["r_squared"]), "number"),
            _summary("Adjusted R squared", _round(regression["adjusted_r_squared"]), "number"),
        ],
        "tables": [
            _table(
                "OLS coefficients",
                [
                    _column("name", "Term"),
                    _column("estimate", "Estimate", "number"),
                    _column("std_error", "Std. error", "number"),
                    _column("t_stat", "t-stat", "number"),
                    _column("p_value", "p-value", "number"),
                ],
                coefficient_rows,
            ),
            _table(
                "Model diagnostics",
                [
                    _column("metric", "Metric"),
                    _column("value", "Value", "number"),
                    _column("note", "Note"),
                ],
                [
                    {
                        "metric": "R squared",
                        "value": _round(regression["r_squared"]),
                        "note": "share of dependent variance explained",
                    },
                    {
                        "metric": "Adjusted R squared",
                        "value": _round(regression["adjusted_r_squared"]),
                        "note": "penalised for regressor count",
                    },
                    {
                        "metric": "F statistic",
                        "value": _round(regression["f_stat"]),
                        "note": "joint significance of regressors",
                    },
                    {
                        "metric": "F p-value",
                        "value": _round(regression["f_p_value"]),
                        "note": "model-level significance",
                    },
                    {
                        "metric": "Residual stdev",
                        "value": _round(regression["residual_stdev"]),
                        "note": "daily return units",
                    },
                    {
                        "metric": "Durbin-Watson",
                        "value": _round(regression["durbin_watson"]),
                        "note": "2 suggests no first-order autocorrelation",
                    },
                ],
            ),
        ],
        "series": [_line("Regression residuals", _series_points({"residual": residual_series}))],
        "warnings": [
            "Regression reports association, not causation.",
            "Regressors are same-day returns; autocorrelation, heteroskedasticity and omitted "
            "variables are not corrected.",
            "p-values assume independent, normally distributed residuals and are approximate.",
        ],
    }


def _risk(datasets: dict[str, list[Bar]], symbols: list[str], params: dict[str, Any]) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    drawdowns: dict[str, list[tuple[date, float]]] = {}
    for symbol in symbols:
        points = close_series(datasets[symbol])
        metrics = _metric_fields(points)
        rows.append({"symbol": symbol, **metrics})
        if points:
            drawdowns[symbol] = _drawdown_points(points)

    dates, returns = _common_returns(datasets, symbols)
    portfolio_metrics: dict[str, Any] = {}
    if len(symbols) >= 2:
        portfolio_returns = [
            _mean([returns[symbol][index] for symbol in symbols]) for index in range(len(returns[symbols[0]]))
        ]
        portfolio_var = _percentile(portfolio_returns, 0.05)
        portfolio_tail = (
            [value for value in portfolio_returns if value <= portfolio_var]
            if portfolio_var is not None
            else []
        )
        portfolio_metrics = {
            "annualized_volatility": _round(_stdev(portfolio_returns) * math.sqrt(TRADING_DAYS))
            if portfolio_returns and _stdev(portfolio_returns)
            else None,
            "historical_var_95": _round(portfolio_var),
            "historical_cvar_95": _round(_mean(portfolio_tail)) if portfolio_tail else None,
            "observations": len(portfolio_returns),
        }
        correlations = [
            {
                "pair": f"{first} / {second}",
                "pearson": _round(_pearson(returns[first], returns[second])),
            }
            for index, first in enumerate(symbols)
            for second in symbols[index + 1 :]
        ]
    else:
        correlations = []
    return {
        "summary": [
            _summary("Symbols", ", ".join(symbols), "text"),
            _summary(
                "Portfolio basis",
                "equal weight, daily rebalanced" if len(symbols) > 1 else "single asset",
                "text",
            ),
            _summary("Observations", len(returns[symbols[0]]) if symbols else 0, "int"),
            _summary(
                "Equal-weight portfolio vol",
                portfolio_metrics.get("annualized_volatility"),
                "percent",
            ),
        ],
        "tables": [
            _table(
                "Risk metrics",
                [
                    _column("symbol", "Symbol"),
                    _column("observations", "N", "int"),
                    _column("annualized_volatility", "Ann. vol", "percent"),
                    _column("sharpe_rf0", "Sharpe (rf=0)", "number"),
                    _column("sortino_rf0", "Sortino (rf=0)", "number"),
                    _column("max_drawdown", "Max drawdown", "percent"),
                    _column("max_drawdown_duration_days", "Max DD days", "int"),
                    _column("historical_var_95", "VaR 95 (1d)", "percent"),
                    _column("historical_cvar_95", "CVaR 95 (1d)", "percent"),
                ],
                rows,
            ),
            _table(
                "Portfolio and correlation",
                [
                    _column("metric", "Metric"),
                    _column("value", "Value", "number"),
                    _column("note", "Note"),
                ],
                [
                    {
                        "metric": "Equal-weight portfolio volatility",
                        "value": portfolio_metrics.get("annualized_volatility"),
                        "note": "annualized",
                        "format": "percent",
                    },
                    {
                        "metric": "Equal-weight portfolio VaR 95",
                        "value": portfolio_metrics.get("historical_var_95"),
                        "note": "1-day historical",
                        "format": "percent",
                    },
                    {
                        "metric": "Equal-weight portfolio CVaR 95",
                        "value": portfolio_metrics.get("historical_cvar_95"),
                        "note": "1-day historical tail mean",
                        "format": "percent",
                    },
                    *[
                        {
                            "metric": f"Correlation {item['pair']}",
                            "value": item["pearson"],
                            "note": "same-day returns",
                        }
                        for item in correlations
                    ],
                ],
            ),
        ],
        "series": [_line("Drawdown", _series_points(drawdowns))] if drawdowns else [],
        "warnings": [
            "Risk metrics are historical sample statistics, not forecasts.",
            "The equal-weight portfolio rebalances daily in this calculation; no transaction costs "
            "are applied.",
            "VaR and CVaR use the 5% historical tail of the selected sample.",
        ],
    }


# ------------------------------------------------------------------ backtest


def _sma(values: list[float], index: int, window: int) -> float | None:
    if index + 1 < window:
        return None
    return _mean(values[index - window + 1 : index + 1])


def _signals(closes: list[float], strategy: str, params: dict[str, Any]) -> list[int | None]:
    output: list[int | None] = []
    state = 0
    if strategy == "sma_crossover":
        fast = int(params.get("fast") or SMA_FAST_DEFAULT)
        slow = int(params.get("slow") or SMA_SLOW_DEFAULT)
        if fast < 2 or slow < 3 or fast >= slow:
            raise ValueError("SMA requires 2 <= fast < slow.")
        for index in range(len(closes)):
            fast_value = _sma(closes, index, fast)
            slow_value = _sma(closes, index, slow)
            if fast_value is None or slow_value is None:
                output.append(None)
            else:
                output.append(1 if fast_value > slow_value else 0)
        return output
    if strategy == "momentum":
        lookback = int(params.get("lookback") or MOMENTUM_DEFAULT)
        if lookback < 2 or lookback > 200:
            raise ValueError("Momentum lookback must be between 2 and 200.")
        for index in range(len(closes)):
            output.append(None if index < lookback else 1 if closes[index] > closes[index - lookback] else 0)
        return output
    if strategy == "mean_reversion":
        window = int(params.get("window") or MEAN_REVERSION_DEFAULT)
        entry_pct = float(params.get("entry_pct") or MEAN_REVERSION_ENTRY_DEFAULT)
        if window < 5 or window > 200:
            raise ValueError("Mean-reversion window must be between 5 and 200.")
        if entry_pct <= 0 or entry_pct >= 0.5:
            raise ValueError("Mean-reversion entry percentage must be between 0 and 0.5.")
        for index in range(len(closes)):
            average = _sma(closes, index, window)
            if average is None:
                output.append(None)
                continue
            if closes[index] < average * (1 - entry_pct):
                state = 1
            elif closes[index] >= average:
                state = 0
            output.append(state)
        return output
    raise ValueError(f"Unsupported strategy: {strategy}")


def _validate_backtest_params(params: dict[str, Any]) -> dict[str, Any]:
    strategy = str(params.get("strategy") or "sma_crossover")
    if strategy not in STRATEGIES:
        raise ValueError(f"Unsupported strategy: {strategy}")
    initial_capital = float(params.get("initial_capital") or INITIAL_CAPITAL_DEFAULT)
    cost_bps = float(params.get("cost_bps") if params.get("cost_bps") is not None else COST_BPS_DEFAULT)
    slippage_bps = float(
        params.get("slippage_bps") if params.get("slippage_bps") is not None else SLIPPAGE_BPS_DEFAULT
    )
    if initial_capital < 1_000 or initial_capital > 100_000_000:
        raise ValueError("Initial capital must be between 1,000 and 100,000,000.")
    if cost_bps < 0 or cost_bps > 500:
        raise ValueError("Transaction cost must be between 0 and 500 bps.")
    if slippage_bps < 0 or slippage_bps > 500:
        raise ValueError("Slippage must be between 0 and 500 bps.")
    cleaned = {
        "strategy": strategy,
        "initial_capital": initial_capital,
        "cost_bps": cost_bps,
        "slippage_bps": slippage_bps,
    }
    if strategy == "sma_crossover":
        cleaned["fast"] = int(params.get("fast") or SMA_FAST_DEFAULT)
        cleaned["slow"] = int(params.get("slow") or SMA_SLOW_DEFAULT)
        if cleaned["fast"] < 2 or cleaned["slow"] < 3 or cleaned["fast"] >= cleaned["slow"]:
            raise ValueError("SMA requires 2 <= fast < slow.")
    elif strategy == "momentum":
        cleaned["lookback"] = int(params.get("lookback") or MOMENTUM_DEFAULT)
        if cleaned["lookback"] < 2 or cleaned["lookback"] > 200:
            raise ValueError("Momentum lookback must be between 2 and 200.")
    else:
        cleaned["window"] = int(params.get("window") or MEAN_REVERSION_DEFAULT)
        cleaned["entry_pct"] = float(
            params.get("entry_pct") if params.get("entry_pct") is not None else MEAN_REVERSION_ENTRY_DEFAULT
        )
        if cleaned["window"] < 5 or cleaned["window"] > 200:
            raise ValueError("Mean-reversion window must be between 5 and 200.")
        if cleaned["entry_pct"] <= 0 or cleaned["entry_pct"] >= 0.5:
            raise ValueError("Mean-reversion entry percentage must be between 0 and 0.5.")
    return cleaned


def _trade_return(pnl: float, entry_price: float, shares: float, entry_cost: float) -> float | None:
    invested = entry_price * shares + entry_cost
    return pnl / invested if invested else None


def _backtest(datasets: dict[str, list[Bar]], symbols: list[str], params: dict[str, Any]) -> dict[str, Any]:
    options = _validate_backtest_params(params)
    maps = {symbol: bar_series(datasets[symbol]) for symbol in symbols}
    common = sorted(set.intersection(*(set(mapping) for mapping in maps.values())))
    if len(common) < 40:
        raise ValueError("Backtest needs at least 40 common bars across the selected symbols.")
    initial_capital = options["initial_capital"]
    cost_rate = options["cost_bps"] / 10_000
    slippage_rate = options["slippage_bps"] / 10_000
    sleeve_capital = initial_capital / len(symbols)

    signals: dict[str, list[int | None]] = {}
    for symbol in symbols:
        closes = [float(maps[symbol][moment].close) for moment in common]
        signals[symbol] = _signals(closes, options["strategy"], options)

    sleeves = {
        symbol: {
            "cash": sleeve_capital,
            "shares": 0.0,
            "entry_price": None,
            "entry_date": None,
            "entry_cost": 0.0,
        }
        for symbol in symbols
    }
    trades: list[dict[str, Any]] = []
    equity_curve: list[tuple[date, float]] = []
    invested_days = 0
    fees_paid = 0.0

    for index, moment in enumerate(common):
        if index > 0:
            # A signal formed at close t-1 is filled at open t. The final open
            # can still fill an exit; any remaining position is liquidated at
            # the final close below.
            execution_moment = moment
            signal_index = index - 1
            for symbol in symbols:
                sleeve = sleeves[symbol]
                target = signals[symbol][signal_index]
                target = 0 if target is None else target
                current = 1 if sleeve["shares"] > 0 else 0
                if target == current:
                    continue
                bar = maps[symbol][execution_moment]
                if target == 1:
                    price = float(bar.open) * (1 + slippage_rate)
                    if price <= 0:
                        continue
                    shares = sleeve["cash"] / (price * (1 + cost_rate))
                    notional = shares * price
                    cost = notional * cost_rate
                    if shares <= 0 or notional + cost > sleeve["cash"] + 1e-9:
                        continue
                    sleeve["cash"] -= notional + cost
                    sleeve["shares"] = shares
                    sleeve["entry_price"] = price
                    sleeve["entry_date"] = execution_moment.isoformat()
                    sleeve["entry_cost"] = cost
                    fees_paid += cost
                else:
                    price = float(bar.open) * (1 - slippage_rate)
                    notional = sleeve["shares"] * price
                    cost = notional * cost_rate
                    proceeds = notional - cost
                    sleeve["cash"] += proceeds
                    fees_paid += cost
                    entry_price = sleeve["entry_price"] or price
                    entry_cost = sleeve["entry_cost"]
                    pnl = (price - entry_price) * sleeve["shares"] - entry_cost - cost
                    trades.append(
                        {
                            "symbol": symbol,
                            "entry_date": sleeve["entry_date"],
                            "exit_date": execution_moment.isoformat(),
                            "entry_price": _round(entry_price),
                            "exit_price": _round(price),
                            "shares": _round(sleeve["shares"]),
                            "pnl": _round(pnl),
                            "return": _round(_trade_return(pnl, entry_price, sleeve["shares"], entry_cost)),
                            "exit_reason": "signal_exit",
                        }
                    )
                    sleeve["shares"] = 0.0
                    sleeve["entry_price"] = None
                    sleeve["entry_date"] = None
                    sleeve["entry_cost"] = 0.0

        equity = sum(
            sleeve["cash"] + sleeve["shares"] * float(maps[symbol][moment].close)
            for symbol, sleeve in sleeves.items()
        )
        equity_curve.append((moment, equity))
        if any(sleeve["shares"] > 0 for sleeve in sleeves.values()):
            invested_days += 1

    final_moment = common[-1]
    for symbol in symbols:
        sleeve = sleeves[symbol]
        if sleeve["shares"] <= 0:
            continue
        bar = maps[symbol][final_moment]
        price = float(bar.close) * (1 - slippage_rate)
        notional = sleeve["shares"] * price
        cost = notional * cost_rate
        sleeve["cash"] += notional - cost
        fees_paid += cost
        entry_price = sleeve["entry_price"] or price
        entry_cost = sleeve["entry_cost"]
        pnl = (price - entry_price) * sleeve["shares"] - entry_cost - cost
        trades.append(
            {
                "symbol": symbol,
                "entry_date": sleeve["entry_date"],
                "exit_date": final_moment.isoformat(),
                "entry_price": _round(entry_price),
                "exit_price": _round(price),
                "shares": _round(sleeve["shares"]),
                "pnl": _round(pnl),
                "return": _round(_trade_return(pnl, entry_price, sleeve["shares"], entry_cost)),
                "exit_reason": "end_of_test",
            }
        )
        sleeve["shares"] = 0.0
        sleeve["entry_price"] = None
        sleeve["entry_date"] = None
        sleeve["entry_cost"] = 0.0
    final_equity = sum(sleeve["cash"] for sleeve in sleeves.values())
    equity_curve[-1] = (final_moment, final_equity)

    benchmark_curve: list[tuple[date, float]] = []
    benchmark_sleeves = {
        symbol: {"cash": sleeve_capital, "shares": 0.0, "entry_cost": 0.0} for symbol in symbols
    }
    for symbol in symbols:
        first_price = float(maps[symbol][common[0]].open) * (1 + slippage_rate)
        shares = sleeve_capital / (first_price * (1 + cost_rate))
        cost = shares * first_price * cost_rate
        benchmark_sleeves[symbol]["cash"] -= shares * first_price + cost
        benchmark_sleeves[symbol]["shares"] = shares
        benchmark_sleeves[symbol]["entry_cost"] = cost
    for moment in common:
        value = sum(
            sleeve["cash"] + sleeve["shares"] * float(maps[symbol][moment].close)
            for symbol, sleeve in benchmark_sleeves.items()
        )
        benchmark_curve.append((moment, value))
    for symbol in symbols:
        bar = maps[symbol][common[-1]]
        price = float(bar.close) * (1 - slippage_rate)
        sleeve = benchmark_sleeves[symbol]
        notional = sleeve["shares"] * price
        cost = notional * cost_rate
        sleeve["cash"] += notional - cost
        sleeve["shares"] = 0.0
    benchmark_final = sum(sleeve["cash"] for sleeve in benchmark_sleeves.values())
    benchmark_curve[-1] = (common[-1], benchmark_final)

    metrics = _backtest_metrics(equity_curve, initial_capital)
    benchmark_metrics = _backtest_metrics(benchmark_curve, initial_capital)
    winning = [trade for trade in trades if (trade["pnl"] or 0) > 0]
    losing = [trade for trade in trades if (trade["pnl"] or 0) < 0]
    profit_factor = (
        sum(trade["pnl"] for trade in winning) / abs(sum(trade["pnl"] for trade in losing))
        if losing
        else None
    )
    exposure = invested_days / len(common) if common else None
    metrics.update(
        {
            "win_rate": _round(len(winning) / len(trades)) if trades else None,
            "profit_factor": _round(profit_factor),
            "trades": len(trades),
            "exposure": _round(exposure),
            "fees_paid": _round(fees_paid),
            "final_equity": _round(final_equity),
        }
    )
    benchmark_metrics.update({"final_equity": _round(benchmark_final)})

    trade_rows = [
        {
            **trade,
            "entry_price": trade["entry_price"],
            "exit_price": trade["exit_price"],
            "pnl": trade["pnl"],
            "return": trade["return"],
        }
        for trade in trades
    ]
    return {
        "summary": [
            _summary("Strategy", options["strategy"].replace("_", " ").upper(), "text"),
            _summary("Final equity", _round(final_equity), "currency"),
            _summary("Total return", metrics["total_return"], "percent"),
            _summary("CAGR", metrics["cagr"], "percent"),
            _summary("Max drawdown", metrics["max_drawdown"], "percent"),
            _summary("Trades", len(trades), "int"),
            _summary("Sharpe (rf=0)", metrics["sharpe_rf0"], "number"),
            _summary("Win rate", metrics["win_rate"], "percent"),
            _summary("Profit factor", metrics["profit_factor"], "number"),
            _summary("Exposure", exposure, "percent"),
        ],
        "tables": [
            _table(
                "Performance",
                [
                    _column("metric", "Metric"),
                    _column("strategy", "Strategy", "number"),
                    _column("benchmark", "Buy & hold", "number"),
                ],
                [
                    {
                        "metric": "Total return",
                        "strategy": metrics["total_return"],
                        "benchmark": benchmark_metrics["total_return"],
                        "format": "percent",
                    },
                    {
                        "metric": "CAGR",
                        "strategy": metrics["cagr"],
                        "benchmark": benchmark_metrics["cagr"],
                        "format": "percent",
                    },
                    {
                        "metric": "Annualized volatility",
                        "strategy": metrics["annualized_volatility"],
                        "benchmark": benchmark_metrics["annualized_volatility"],
                        "format": "percent",
                    },
                    {
                        "metric": "Sharpe (rf=0)",
                        "strategy": metrics["sharpe_rf0"],
                        "benchmark": benchmark_metrics["sharpe_rf0"],
                        "format": "number",
                    },
                    {
                        "metric": "Max drawdown",
                        "strategy": metrics["max_drawdown"],
                        "benchmark": benchmark_metrics["max_drawdown"],
                        "format": "percent",
                    },
                    {
                        "metric": "Win rate",
                        "strategy": metrics["win_rate"],
                        "benchmark": None,
                        "format": "percent",
                    },
                    {
                        "metric": "Profit factor",
                        "strategy": metrics["profit_factor"],
                        "benchmark": None,
                        "format": "number",
                    },
                    {
                        "metric": "Exposure",
                        "strategy": exposure,
                        "benchmark": None,
                        "format": "percent",
                    },
                    {
                        "metric": "Fees paid",
                        "strategy": metrics["fees_paid"],
                        "benchmark": None,
                        "format": "currency",
                    },
                    {
                        "metric": "Trades",
                        "strategy": len(trades),
                        "benchmark": None,
                        "format": "int",
                    },
                    {
                        "metric": "Final equity",
                        "strategy": metrics["final_equity"],
                        "benchmark": benchmark_metrics["final_equity"],
                        "format": "currency",
                    },
                ],
            ),
            _table(
                "Trades",
                [
                    _column("symbol", "Symbol"),
                    _column("entry_date", "Entry", "date"),
                    _column("exit_date", "Exit", "date"),
                    _column("entry_price", "Entry px", "number"),
                    _column("exit_price", "Exit px", "number"),
                    _column("shares", "Shares", "number"),
                    _column("pnl", "P&L", "currency"),
                    _column("return", "Return", "percent"),
                    _column("exit_reason", "Exit"),
                ],
                trade_rows,
            ),
            _table(
                "Assumptions",
                [
                    _column("assumption", "Assumption"),
                    _column("value", "Value"),
                ],
                [
                    {"assumption": "Initial capital", "value": f"{initial_capital:,.2f}"},
                    {"assumption": "Cost per trade", "value": f"{options['cost_bps']:.0f} bps"},
                    {"assumption": "Slippage per trade", "value": f"{options['slippage_bps']:.0f} bps"},
                    {"assumption": "Position", "value": "long-only, fully invested per-symbol sleeve"},
                    {"assumption": "Execution", "value": "signal at close t, execute at open t+1"},
                    {"assumption": "Benchmark", "value": "equal-weight buy and hold with costs"},
                    {"assumption": "Universe", "value": ", ".join(symbols)},
                ],
            ),
        ],
        "series": [
            _line(
                "Equity curve",
                _series_points({"strategy": equity_curve, "buy_and_hold": benchmark_curve}),
            ),
            _line("Drawdown", _series_points({"strategy": _drawdown_points(equity_curve)})),
        ],
        "warnings": [
            "The universe is explicitly selected; this is not a survivorship-free market backtest.",
            "Signals use close t and execute at open t+1. No future bar is read.",
            "Costs and slippage are applied per trade; dividends, taxes, borrow and liquidity are omitted.",
            "Long-only, no leverage or short selling; fractional shares are assumed.",
            "Only common dates across the selected symbols are used; missing dates are excluded, not filled.",
            "Past simulated performance is not evidence of future results.",
        ],
    }


def _backtest_metrics(points: list[tuple[date, float]], initial: float) -> dict[str, Any]:
    values = [value for _, value in points]
    returns = [value for _, value in daily_returns(points)]
    total_return = values[-1] / initial - 1 if values and initial else None
    years = (points[-1][0] - points[0][0]).days / 365.25 if len(points) > 1 else 0
    cagr = (
        (values[-1] / initial) ** (1 / years) - 1
        if values and initial > 0 and years > 0 and values[-1] > 0
        else None
    )
    volatility = _stdev(returns) * math.sqrt(TRADING_DAYS) if returns and _stdev(returns) else None
    sharpe = _mean(returns) * TRADING_DAYS / volatility if volatility not in (None, 0) and returns else None
    return {
        "total_return": _round(total_return),
        "cagr": _round(cagr),
        "annualized_volatility": _round(volatility),
        "sharpe_rf0": _round(sharpe),
        "max_drawdown": _round(min((value for _, value in _drawdown_points(points)), default=None)),
        "max_drawdown_duration_days": _drawdown_duration(points),
    }


# ----------------------------------------------------------------- dispatcher


def compute_lab(
    analysis: str,
    symbols: list[str],
    params: dict[str, Any],
    datasets: dict[str, list[Bar]],
) -> dict[str, Any]:
    if analysis not in ANALYSES:
        raise ValueError(f"Unsupported analysis: {analysis}")
    if not symbols:
        raise ValueError("At least one symbol is required.")
    missing = [symbol for symbol in symbols if symbol not in datasets]
    if missing:
        raise ValueError(f"Missing datasets for: {', '.join(missing)}")
    for symbol in symbols:
        for bar in datasets[symbol]:
            if float(bar.close) <= 0 or float(bar.open) <= 0:
                raise ValueError(
                    f"Non-positive close or open price for {symbol} at "
                    f"{bar.ts.isoformat()}; returns and fills are undefined."
                )
    handlers = {
        "statistics": _statistics,
        "correlation": _correlation,
        "volatility": _volatility,
        "regression": _regression,
        "risk": _risk,
        "backtest": _backtest,
    }
    payload = handlers[analysis](datasets, symbols, params)
    return {
        "engine": LAB_ENGINE,
        "engine_version": LAB_ENGINE_VERSION,
        "analysis": analysis,
        "symbols": symbols,
        "params": params,
        "summary": payload["summary"],
        "tables": payload["tables"],
        "series": payload["series"],
        "warnings": payload["warnings"],
        "assumptions": LAB_ASSUMPTIONS,
        "calculations": LAB_CALCULATIONS,
    }


def compute_lab_for_version(
    version: str,
    analysis: str,
    symbols: list[str],
    params: dict[str, Any],
    datasets: dict[str, list[Bar]],
) -> dict[str, Any]:
    if version != LAB_ENGINE_VERSION:
        raise ValueError(f"Unsupported lab engine version: {version}")
    return compute_lab(analysis, symbols, params, datasets)


def lab_report_markdown(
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
        f"- Engine: `{result['engine']}` `{result['engine_version']}`",
        f"- Analysis: {result['analysis']}",
        f"- Universe: {', '.join(result['symbols'])}",
        f"- Range: {inputs.get('range')}",
        "",
        "## Summary",
        "",
        "| Metric | Value |",
        "|---|---:|",
    ]
    for item in result["summary"]:
        lines.append(f"| {item['label']} | {item['value']} |")
    for table in result["tables"]:
        lines += ["", f"## {table['title']}", ""]
        headers = [column["label"] for column in table["columns"]]
        lines.append("| " + " | ".join(headers) + " |")
        lines.append("|" + "|".join("---" for _ in headers) + "|")
        for row in table["rows"]:
            lines.append(
                "| " + " | ".join(str(row.get(column["key"], "")) for column in table["columns"]) + " |"
            )
    lines += ["", "## Sources", ""]
    for source in sources:
        lines.append(
            f"- `{source['label']}` · {source.get('provider') or 'unknown'} · "
            f"`{source.get('content_hash') or 'no hash'}` · "
            f"snapshot {source.get('bar_set_id') if source.get('bar_set_id') is not None else 'none'}"
        )
    lines += ["", "## Warnings", ""]
    for warning in result["warnings"]:
        lines.append(f"- {warning}")
    lines += ["", "## Assumptions", ""]
    for key, value in result["assumptions"].items():
        lines.append(f"- `{key}`: {value}")
    return "\n".join(lines)


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)


def result_hash(result: dict[str, Any]) -> str:
    return f"sha256:{hashlib.sha256(canonical_json(result).encode('utf-8')).hexdigest()}"
