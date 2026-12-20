/**
 * Pure analytical kernels for the visualization engine.
 *
 * Every function states its convention in a comment because the studio
 * surfaces those conventions next to the rendered chart. Nothing here invents
 * observations: callers receive empty results when the input cannot support
 * the method.
 */

export function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Sample standard deviation (n − 1). */
export function stdev(values: number[]): number | null {
  if (values.length < 2) return null;
  const average = mean(values);
  if (average == null) return null;
  const variance =
    values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export function quantileSorted(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const clamped = Math.min(1, Math.max(0, q));
  const position = (sorted.length - 1) * clamped;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  const weight = position - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

export function quantile(values: number[], q: number): number | null {
  const sorted = [...values].sort((left, right) => left - right);
  return quantileSorted(sorted, q);
}

/** Simple returns: r_t = v_t / v_{t−1} − 1. Non-positive prices are skipped. */
export function simpleReturns(values: number[]): number[] {
  const output: number[] = [];
  for (let index = 1; index < values.length; index += 1) {
    const previous = values[index - 1];
    const current = values[index];
    if (!Number.isFinite(previous) || !Number.isFinite(current) || previous <= 0) continue;
    output.push(current / previous - 1);
  }
  return output;
}

/** Log returns: ln(v_t / v_{t−1}). Used only where a method says so. */
export function logReturns(values: number[]): number[] {
  const output: number[] = [];
  for (let index = 1; index < values.length; index += 1) {
    const previous = values[index - 1];
    const current = values[index];
    if (
      !Number.isFinite(previous) ||
      !Number.isFinite(current) ||
      previous <= 0 ||
      current <= 0
    ) {
      continue;
    }
    output.push(Math.log(current / previous));
  }
  return output;
}

/**
 * Align several date-indexed series on their common dates and convert each to
 * simple returns. The returned matrix is observations × assets, so every row
 * is one date where every asset has a value.
 */
export function alignedReturns(
  groups: Array<{ label: string; points: Array<{ date: string; value: number }> }>,
): { dates: string[]; assets: string[]; matrix: number[][] } {
  if (groups.length === 0) return { dates: [], assets: [], matrix: [] };
  const byDate = groups.map((group) => {
    const map = new Map<string, number>();
    for (const point of group.points) {
      if (Number.isFinite(point.value) && point.value > 0) map.set(point.date, point.value);
    }
    return map;
  });
  const common = [...byDate[0].keys()]
    .filter((date) => byDate.every((map) => map.has(date)))
    .sort();
  const observations: number[][] = [];
  const dates: string[] = [];
  for (let index = 1; index < common.length; index += 1) {
    const previous = common[index - 1];
    const current = common[index];
    const row: number[] = [];
    let valid = true;
    for (const map of byDate) {
      const before = map.get(previous);
      const after = map.get(current);
      if (before == null || after == null || before <= 0 || after <= 0) {
        valid = false;
        break;
      }
      row.push(after / before - 1);
    }
    if (!valid) continue;
    observations.push(row);
    dates.push(current);
  }
  return { dates, assets: groups.map((group) => group.label), matrix: observations };
}

export interface HistogramBin {
  x0: number;
  x1: number;
  count: number;
}

export function histogram(values: number[], binCount = 24): HistogramBin[] {
  const finite = values.filter((value) => Number.isFinite(value));
  if (finite.length === 0) return [];
  let minimum = Math.min(...finite);
  let maximum = Math.max(...finite);
  if (minimum === maximum) {
    minimum -= 0.5;
    maximum += 0.5;
  }
  const bins = Math.max(4, Math.min(80, Math.round(binCount)));
  const width = (maximum - minimum) / bins;
  const output: HistogramBin[] = Array.from({ length: bins }, (_, index) => ({
    x0: minimum + index * width,
    x1: minimum + (index + 1) * width,
    count: 0,
  }));
  for (const value of finite) {
    const index = Math.min(bins - 1, Math.max(0, Math.floor((value - minimum) / width)));
    output[index].count += 1;
  }
  return output;
}

export interface DensityPoint {
  x: number;
  y: number;
}

/**
 * Gaussian kernel density estimate. Bandwidth uses Silverman's rule of thumb:
 * h = 0.9 · min(σ, IQR/1.34) · n^(−1/5). Ranked on the same x grid as the
 * histogram so the two representations are comparable.
 */
export function gaussianDensity(values: number[], points = 64): DensityPoint[] {
  const finite = values.filter((value) => Number.isFinite(value));
  if (finite.length < 3) return [];
  const sigma = stdev(finite);
  if (sigma == null || sigma === 0) return [];
  const sorted = [...finite].sort((left, right) => left - right);
  const iqr = (quantileSorted(sorted, 0.75) ?? 0) - (quantileSorted(sorted, 0.25) ?? 0);
  const spread = iqr > 0 ? Math.min(sigma, iqr / 1.34) : sigma;
  const bandwidth = 0.9 * spread * Math.pow(finite.length, -0.2);
  if (!(bandwidth > 0)) return [];
  const minimum = sorted[0] - bandwidth * 3;
  const maximum = sorted[sorted.length - 1] + bandwidth * 3;
  const step = (maximum - minimum) / Math.max(1, points - 1);
  const output: DensityPoint[] = [];
  for (let index = 0; index < points; index += 1) {
    const x = minimum + index * step;
    let density = 0;
    for (const value of finite) {
      const z = (x - value) / bandwidth;
      density += Math.exp(-0.5 * z * z);
    }
    density /= finite.length * bandwidth * Math.sqrt(2 * Math.PI);
    output.push({ x, y: density });
  }
  return output;
}

/** Acklam's inverse normal CDF approximation (|error| < 1.15e-9). */
export function inverseNormal(p: number): number {
  if (p <= 0) return Number.NEGATIVE_INFINITY;
  if (p >= 1) return Number.POSITIVE_INFINITY;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  const phigh = 1 - plow;
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p > phigh) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

export interface QqPoint {
  theoretical: number;
  sample: number;
}

/**
 * Q-Q against a normal distribution. The sample is standardised with its own
 * mean and sample standard deviation; plotting positions use (i − 0.5) / n.
 */
export function qqNormal(values: number[]): QqPoint[] {
  const finite = values.filter((value) => Number.isFinite(value)).sort((left, right) => left - right);
  if (finite.length < 3) return [];
  const average = mean(finite) ?? 0;
  const sigma = stdev(finite) ?? 1;
  if (!(sigma > 0)) return [];
  return finite.map((value, index) => ({
    theoretical: inverseNormal((index + 0.5) / finite.length),
    sample: (value - average) / sigma,
  }));
}

export interface OlsFit {
  slope: number;
  intercept: number;
  r2: number;
  residuals: number[];
  fitted: number[];
  slopeStdError: number | null;
  n: number;
}

/** Ordinary least squares y = a + b·x with residual diagnostics. */
export function ols(xs: number[], ys: number[]): OlsFit | null {
  const pairs = xs
    .map((x, index) => ({ x, y: ys[index] }))
    .filter((pair) => Number.isFinite(pair.x) && Number.isFinite(pair.y));
  const n = pairs.length;
  if (n < 3) return null;
  const meanX = pairs.reduce((sum, pair) => sum + pair.x, 0) / n;
  const meanY = pairs.reduce((sum, pair) => sum + pair.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const pair of pairs) {
    sxx += (pair.x - meanX) ** 2;
    sxy += (pair.x - meanX) * (pair.y - meanY);
    syy += (pair.y - meanY) ** 2;
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  const fitted = pairs.map((pair) => intercept + slope * pair.x);
  const residuals = pairs.map((pair, index) => pair.y - fitted[index]);
  const rss = residuals.reduce((sum, value) => sum + value * value, 0);
  const r2 = syy > 0 ? 1 - rss / syy : 0;
  const slopeStdError = n > 2 ? Math.sqrt(rss / (n - 2) / sxx) : null;
  return { slope, intercept, r2, residuals, fitted, slopeStdError, n };
}

export function pearson(xs: number[], ys: number[]): number | null {
  const pairs = xs
    .map((x, index) => ({ x, y: ys[index] }))
    .filter((pair) => Number.isFinite(pair.x) && Number.isFinite(pair.y));
  if (pairs.length < 3) return null;
  const meanX = pairs.reduce((sum, pair) => sum + pair.x, 0) / pairs.length;
  const meanY = pairs.reduce((sum, pair) => sum + pair.y, 0) / pairs.length;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const pair of pairs) {
    sxx += (pair.x - meanX) ** 2;
    syy += (pair.y - meanY) ** 2;
    sxy += (pair.x - meanX) * (pair.y - meanY);
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** Pearson correlation matrix for observations × variables. */
export function correlationMatrix(matrix: number[][]): Array<Array<number | null>> {
  const columns = matrix[0]?.length ?? 0;
  const output: Array<Array<number | null>> = [];
  for (let left = 0; left < columns; left += 1) {
    const row: Array<number | null> = [];
    for (let right = 0; right < columns; right += 1) {
      row.push(
        pearson(
          matrix.map((observation) => observation[left]),
          matrix.map((observation) => observation[right]),
        ),
      );
    }
    output.push(row);
  }
  return output;
}

/** Sample covariance matrix (n − 1) for observations × variables. */
export function covarianceMatrix(matrix: number[][]): number[][] {
  const columns = matrix[0]?.length ?? 0;
  const n = matrix.length;
  const means = Array.from({ length: columns }, (_, index) => {
    const values = matrix.map((observation) => observation[index]);
    return mean(values) ?? 0;
  });
  const output = Array.from({ length: columns }, () => Array<number>(columns).fill(0));
  if (n < 2) return output;
  for (let left = 0; left < columns; left += 1) {
    for (let right = left; right < columns; right += 1) {
      let sum = 0;
      for (const observation of matrix) {
        sum += (observation[left] - means[left]) * (observation[right] - means[right]);
      }
      const value = sum / (n - 1);
      output[left][right] = value;
      output[right][left] = value;
    }
  }
  return output;
}

export interface DrawdownPoint {
  date: string;
  drawdown: number;
}

/** Peak-to-trough drawdown as a fraction of the running peak. */
export function drawdownSeries(
  points: Array<{ date: string; value: number }>,
): DrawdownPoint[] {
  let peak = Number.NEGATIVE_INFINITY;
  const output: DrawdownPoint[] = [];
  for (const point of points) {
    if (!Number.isFinite(point.value)) continue;
    peak = Math.max(peak, point.value);
    if (!Number.isFinite(peak) || peak <= 0) continue;
    output.push({ date: point.date, drawdown: point.value / peak - 1 });
  }
  return output;
}

export interface VarEs {
  confidence: number;
  var: number | null;
  es: number | null;
  observations: number;
}

/**
 * Historical Value at Risk and Expected Shortfall on simple returns.
 * Losses are positive numbers: VaR(95%) is the 95th percentile of −return,
 * and ES is the mean loss beyond it. No distribution is assumed.
 */
export function varEs(values: number[], confidence = 0.95): VarEs {
  const finite = values.filter((value) => Number.isFinite(value)).sort((left, right) => left - right);
  if (finite.length < 10) return { confidence, var: null, es: null, observations: finite.length };
  const lossQuantile = quantileSorted(finite, 1 - confidence);
  if (lossQuantile == null) return { confidence, var: null, es: null, observations: finite.length };
  const tail = finite.filter((value) => value <= lossQuantile);
  const tailMean = mean(tail);
  return {
    confidence,
    var: -lossQuantile,
    es: tailMean == null ? null : -tailMean,
    observations: finite.length,
  };
}

export interface PortfolioPoint {
  volatility: number;
  expectedReturn: number;
  sharpe: number;
  weights: number[];
}

export interface EfficientFrontier {
  points: PortfolioPoint[];
  maxSharpe: PortfolioPoint | null;
  minVariance: PortfolioPoint | null;
  assets: string[];
  assumptions: string[];
}

/**
 * Long-only, fully invested efficient frontier over a deterministic weight
 * grid. Returns and covariance are per observation (daily bars), so the chart
 * is a relative risk/return map, not an annualised forecast. No risk-free rate
 * is assumed: Sharpe here is mean / standard deviation.
 */
export function efficientFrontier(
  matrix: number[][],
  assets: string[],
  steps = 20,
): EfficientFrontier | null {
  const count = assets.length;
  const observations = matrix.length;
  if (count < 2 || observations < 10) return null;
  const means = assets.map((_, index) => mean(matrix.map((row) => row[index])) ?? 0);
  const covariance = covarianceMatrix(matrix);

  const weightsList: number[][] = [];
  const step = 1 / steps;
  const recurse = (prefix: number[], remainingSlots: number, remaining: number) => {
    if (remainingSlots === 1) {
      weightsList.push([...prefix, remaining]);
      return;
    }
    for (let index = 0; index <= Math.round(remaining / step); index += 1) {
      const value = index * step;
      recurse([...prefix, value], remainingSlots - 1, remaining - value);
    }
  };
  if (count <= 4) {
    recurse([], count, 1);
  } else {
    // Many assets: deterministic vertex + equal weight + pseudo-random simplex
    // points. The method is disclosed rather than implying an optimiser.
    weightsList.push(Array<number>(count).fill(1 / count));
    for (let index = 0; index < count; index += 1) {
      const weights = Array<number>(count).fill(0);
      weights[index] = 1;
      weightsList.push(weights);
    }
    let seed = 7;
    for (let index = 0; index < 400; index += 1) {
      const raw = Array.from({ length: count }, () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed / 2_147_483_648;
      });
      const sum = raw.reduce((total, value) => total + value, 0);
      weightsList.push(raw.map((value) => value / sum));
    }
  }

  const points: PortfolioPoint[] = [];
  for (const weights of weightsList) {
    const expectedReturn = weights.reduce((sum, weight, index) => sum + weight * means[index], 0);
    let variance = 0;
    for (let left = 0; left < count; left += 1) {
      for (let right = 0; right < count; right += 1) {
        variance += weights[left] * weights[right] * covariance[left][right];
      }
    }
    const volatility = Math.sqrt(Math.max(0, variance));
    if (!(volatility > 0)) continue;
    points.push({
      volatility,
      expectedReturn,
      sharpe: expectedReturn / volatility,
      weights,
    });
  }
  if (points.length === 0) return null;
  const maxSharpe = points.reduce((best, point) => (point.sharpe > best.sharpe ? point : best));
  const minVariance = points.reduce((best, point) =>
    point.volatility < best.volatility ? point : best,
  );
  return {
    points: points.sort((left, right) => left.volatility - right.volatility),
    maxSharpe,
    minVariance,
    assets,
    assumptions: [
      "Long-only, fully invested weights on a deterministic grid",
      "Sample covariance of aligned simple returns; no shrinkage",
      "Per-observation return/volatility, not annualised",
      "Zero risk-free rate: Sharpe = mean / standard deviation",
    ],
  };
}

export interface RiskContributionRow {
  asset: string;
  weight: number;
  contribution: number;
  share: number;
}

/**
 * Euler risk decomposition for an equal-weight portfolio:
 * contribution_i = w_i · (Σw)_i / σ, share = contribution_i / σ.
 */
export function riskContribution(
  matrix: number[][],
  assets: string[],
  weightsInput?: number[],
): RiskContributionRow[] {
  const count = assets.length;
  if (count === 0 || matrix.length < 10) return [];
  const weights =
    weightsInput && weightsInput.length === count
      ? weightsInput
      : Array<number>(count).fill(1 / count);
  const covariance = covarianceMatrix(matrix);
  const sigma = Array<number>(count).fill(0);
  for (let left = 0; left < count; left += 1) {
    for (let right = 0; right < count; right += 1) {
      sigma[left] += covariance[left][right] * weights[right];
    }
  }
  let variance = 0;
  for (let index = 0; index < count; index += 1) variance += weights[index] * sigma[index];
  const portfolioSigma = Math.sqrt(Math.max(variance, 0));
  if (!(portfolioSigma > 0)) return [];
  return assets.map((asset, index) => {
    const contribution = (weights[index] * sigma[index]) / portfolioSigma;
    return {
      asset,
      weight: weights[index],
      contribution,
      share: contribution / portfolioSigma,
    };
  });
}

export interface PcaProjection {
  points: Array<{ x: number; y: number; label: string }>;
  explained: [number, number];
  loadings: Array<[number, number]>;
}

function dominantEigenvector(matrix: number[][], iterations = 200): number[] {
  const size = matrix.length;
  let vector = Array<number>(size).fill(1 / Math.sqrt(Math.max(1, size)));
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const next = matrix.map((row) =>
      row.reduce((sum, value, index) => sum + value * vector[index], 0),
    );
    const norm = Math.sqrt(next.reduce((sum, value) => sum + value * value, 0));
    if (!(norm > 0)) break;
    vector = next.map((value) => value / norm);
  }
  return vector;
}

/**
 * PCA on standardised returns (zero mean, unit sample variance), using power
 * iteration on the covariance matrix with one deflation step. Signs are fixed
 * so the first loading is positive for stable display.
 */
export function pca2(
  matrix: number[][],
  labels: string[],
): PcaProjection | null {
  if (matrix.length < 5 || (matrix[0]?.length ?? 0) < 2) return null;
  const columns = matrix[0].length;
  const means = Array.from({ length: columns }, (_, index) => mean(matrix.map((row) => row[index])) ?? 0);
  const sigmas = Array.from({ length: columns }, (_, index) =>
    stdev(matrix.map((row) => row[index])),
  );
  if (sigmas.some((value) => value == null || !(value > 0))) return null;
  const standardised = matrix.map((row) =>
    row.map((value, index) => (value - means[index]) / (sigmas[index] as number)),
  );
  const covariance = covarianceMatrix(standardised);
  const totalVariance = covariance.reduce((sum, row, index) => sum + row[index], 0);
  if (!(totalVariance > 0)) return null;
  const first = dominantEigenvector(covariance);
  const firstValue = covariance
    .map((row, index) => row.reduce((sum, value, column) => sum + value * first[column], 0) * first[index])
    .reduce((sum, value) => sum + value, 0);
  const deflated = covariance.map((row, index) =>
    row.map((value, column) => value - firstValue * first[index] * first[column]),
  );
  const second = dominantEigenvector(deflated);
  const secondValue = deflated
    .map((row, index) => row.reduce((sum, value, column) => sum + value * second[column], 0) * second[index])
    .reduce((sum, value) => sum + value, 0);
  const sign1 = first[0] < 0 ? -1 : 1;
  const sign2 = second[0] < 0 ? -1 : 1;
  const points = standardised.map((row, index) => ({
    x: row.reduce((sum, value, column) => sum + value * first[column] * sign1, 0),
    y: row.reduce((sum, value, column) => sum + value * second[column] * sign2, 0),
    label: `Obs ${index + 1}`,
  }));
  return {
    points,
    explained: [firstValue / totalVariance, secondValue / totalVariance],
    loadings: labels.map((_, index) => [first[index] * sign1, second[index] * sign2]),
  };
}

/**
 * Rolling annualised volatility of simple returns. `periodsPerYear` is
 * explicit (365 for calendar-day crypto bars, 252 for trading-day series).
 */
export function rollingVolatility(
  values: number[],
  window: number,
  periodsPerYear: number,
  annualize: boolean,
): Array<number | null> {
  const returns = simpleReturns(values);
  const output: Array<number | null> = Array<number | null>(returns.length).fill(null);
  for (let index = window - 1; index < returns.length; index += 1) {
    const slice = returns.slice(index - window + 1, index + 1);
    const sigma = stdev(slice);
    if (sigma == null) continue;
    output[index] = annualize ? sigma * Math.sqrt(periodsPerYear) : sigma;
  }
  return output;
}

export interface FactorExposureRow {
  asset: string;
  beta: number;
  alpha: number;
  r2: number;
}

/**
 * Single-factor market model: each asset's returns regressed on the equal-
 * weight portfolio of all assets in the aligned set. Betas are sensitivities,
 * not causal exposures; the market proxy is disclosed.
 */
export function factorExposure(matrix: number[][], assets: string[]): FactorExposureRow[] {
  if (matrix.length < 10 || assets.length < 2) return [];
  const market = matrix.map(
    (row) => row.reduce((sum, value) => sum + value, 0) / Math.max(1, row.length),
  );
  const output: FactorExposureRow[] = [];
  assets.forEach((asset, index) => {
    const fit = ols(market, matrix.map((row) => row[index]));
    if (!fit) return;
    output.push({ asset, beta: fit.slope, alpha: fit.intercept, r2: fit.r2 });
  });
  return output;
}

/**
 * Rolling Pearson correlation of two equally long series, in a trailing
 * window. Positions before the first full window are null, never zero.
 */
export function rollingCorrelation(
  xs: number[],
  ys: number[],
  window: number,
): Array<number | null> {
  const length = Math.min(xs.length, ys.length);
  const output: Array<number | null> = Array<number | null>(length).fill(null);
  if (window < 3) return output;
  for (let index = window - 1; index < length; index += 1) {
    const correlation = pearson(
      xs.slice(index - window + 1, index + 1),
      ys.slice(index - window + 1, index + 1),
    );
    if (correlation != null) output[index] = correlation;
  }
  return output;
}

/**
 * Sample autocorrelation at lags 1..maxLag using the standard (biased)
 * estimator: ρ_k = Σ(x_t − x̄)(x_{t−k} − x̄) / Σ(x_t − x̄)².
 */
export function autocorrelation(values: number[], maxLag: number): Array<number | null> {
  const average = mean(values);
  if (average == null) return [];
  const denominator = values.reduce((sum, value) => sum + (value - average) ** 2, 0);
  const lags = Math.max(1, Math.min(maxLag, values.length - 2));
  if (denominator === 0) return Array<number | null>(lags).fill(null);
  const output: Array<number | null> = [];
  for (let lag = 1; lag <= lags; lag += 1) {
    let numerator = 0;
    for (let index = lag; index < values.length; index += 1) {
      numerator += (values[index] - average) * (values[index - lag] - average);
    }
    output.push(numerator / denominator);
  }
  return output;
}

/** Deterministic 32-bit PRNG so a saved artifact reproduces the same paths. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export interface MonteCarloFan {
  horizon: number;
  paths: number;
  seed: number;
  bands: Array<{ label: string; quantile: number; values: number[] }>;
}

/**
 * Monte Carlo fan of cumulative returns under an iid normal model fitted to
 * the observed simple returns (mean and sample σ). This is a simulation of
 * that assumption, not a forecast. Seeded, so the same input reproduces the
 * same fan.
 */
export function monteCarloFan(
  returns: number[],
  horizon: number,
  paths: number,
  seed = 7,
): MonteCarloFan | null {
  if (returns.length < 10 || horizon < 1 || paths < 20) return null;
  const mu = mean(returns);
  const sigma = stdev(returns);
  if (mu == null || sigma == null) return null;
  const random = mulberry32(seed);
  const simulations: number[][] = [];
  for (let path = 0; path < paths; path += 1) {
    let cumulative = 0;
    const values = [0];
    for (let step = 1; step <= horizon; step += 1) {
      const u1 = Math.max(random(), 1e-12);
      const u2 = random();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      cumulative += mu + sigma * z;
      values.push(cumulative);
    }
    simulations.push(values);
  }
  const quantiles = [0.1, 0.25, 0.5, 0.75, 0.9];
  const bands = quantiles.map((q) => ({
    label: `p${Math.round(q * 100)}`,
    quantile: q,
    values: Array.from({ length: horizon + 1 }, (_, step) => {
      const column = simulations.map((values) => values[step]).sort((left, right) => left - right);
      return quantileSorted(column, q) ?? 0;
    }),
  }));
  return { horizon, paths, seed, bands };
}
