import type { Bar, OhlcvEnvelope } from "./types";

const BINANCE_INTERVALS: Record<string, string> = {
  "10s": "1s",
  "15s": "1s",
  "45s": "1s",
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "1h": "1h",
  "4h": "4h",
  "1d": "1d",
  "1wk": "1w",
  "1mo": "1M",
};

const SUB_MINUTE_SECONDS: Record<string, number> = {
  "10s": 10,
  "15s": 15,
  "45s": 45,
};

const HYPERLIQUID_INTERVALS: Record<string, string> = {
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "1h": "1h",
  "4h": "4h",
  "1d": "1d",
  "1wk": "1w",
  "1mo": "1M",
};

const RANGE_DAYS: Record<string, number> = {
  "1h": 1 / 24,
  "6h": 0.25,
  "24h": 1,
  "7d": 7,
  "30d": 30,
  all: 3653,
  "1d": 1,
  "5d": 5,
  "1mo": 31,
  "3mo": 92,
  "6mo": 183,
  ytd: 366,
  "1y": 366,
  "2y": 732,
  "5y": 1830,
  "10y": 3653,
  max: 3653,
};

const BARS_PER_DAY: Record<string, number> = {
  "1m": 1440,
  "5m": 288,
  "15m": 96,
  "1h": 24,
  "4h": 6,
  "1d": 1,
  "1wk": 1 / 7,
  "1mo": 1 / 30,
};

function limitFor(interval: string, range: string): { limit: number; capped: boolean } {
  const days = RANGE_DAYS[range] ?? 366;
  const subMinute = SUB_MINUTE_SECONDS[interval];
  const perDay = subMinute ? 86_400 / subMinute : (BARS_PER_DAY[interval] ?? 1);
  const wanted = Math.max(1, Math.ceil(days * perDay) + 5);
  return { limit: Math.min(1000, wanted), capped: wanted > 1000 };
}

function aggregateSeconds(bars: Bar[], seconds: number): Bar[] {
  const buckets = new Map<number, Bar[]>();
  for (const bar of bars) {
    const epoch = Number(bar.time);
    if (!Number.isFinite(epoch)) continue;
    const bucket = Math.floor(epoch / seconds) * seconds;
    const group = buckets.get(bucket) ?? [];
    group.push(bar);
    buckets.set(bucket, group);
  }
  return Array.from(buckets.entries())
    .sort(([left], [right]) => left - right)
    .map(([bucket, group]) => {
      const sorted = [...group].sort((left, right) => Number(left.time) - Number(right.time));
      const volumes = sorted.map((item) => item.volume);
      return {
        time: bucket,
        open: sorted[0].open,
        high: Math.max(...sorted.map((item) => item.high)),
        low: Math.min(...sorted.map((item) => item.low)),
        close: sorted[sorted.length - 1].close,
        volume: volumes.every((value) => value == null)
          ? null
          : volumes.reduce<number>((sum, value) => sum + (value ?? 0), 0),
        adj_close: null,
      };
    });
}

export interface BinanceVenue {
  pair: string;
  quote: string;
}

export async function fetchBrowserBars(
  symbol: string,
  interval: string,
  range: string,
  signal: AbortSignal,
  venue: BinanceVenue,
): Promise<OhlcvEnvelope> {
  const binanceInterval = BINANCE_INTERVALS[interval];
  if (!binanceInterval) throw new Error(`No browser fallback for interval ${interval}.`);
  if (!venue.pair) throw new Error(`No Binance venue mapping for ${symbol}.`);
  const { limit, capped } = limitFor(interval, range);
  // The venue mapping comes from Binance's own exchange directory (or the
  // curated major list). Never guess a pair here: guessing produced HTTP 400
  // noise for assets such as USYC-USD that Binance does not list.
  const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(
    venue.pair,
  )}&interval=${binanceInterval}&limit=${limit}`;
  const response = await fetch(url, { signal });
  if (!response.ok) {
    if (response.status === 451) {
      throw new Error("Binance is unavailable from this browser region.");
    }
    if (response.status === 429) {
      throw new Error("Binance browser rate limit reached.");
    }
    if (response.status === 400) {
      throw new Error(`Binance does not list ${venue.pair}.`);
    }
    throw new Error(`Binance browser request failed (HTTP ${response.status}).`);
  }
  const rows: unknown = await response.json();
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`Binance returned no candles for ${venue.pair}.`);
  }
  const pair = venue.pair;
  const quote = venue.quote;

  let excluded = 0;
  let duplicates = 0;
  const byTime = new Map<number, Bar>();
  for (const raw of rows) {
    if (!Array.isArray(raw) || raw.length < 6) {
      excluded += 1;
      continue;
    }
    const openTime = Number(raw[0]);
    const open = Number(raw[1]);
    const high = Number(raw[2]);
    const low = Number(raw[3]);
    const close = Number(raw[4]);
    const volume = raw[5] == null ? null : Number(raw[5]);
    if (
      !Number.isFinite(openTime) ||
      ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0) ||
      (volume != null && !Number.isFinite(volume))
    ) {
      excluded += 1;
      continue;
    }
    const time = Math.floor(openTime / 1000);
    if (byTime.has(time)) duplicates += 1;
    byTime.set(time, {
      time,
      open,
      high,
      low,
      close,
      volume,
      adj_close: null,
    });
  }

  const daily = ["1d", "1wk", "1mo"].includes(interval);
  const subMinute = SUB_MINUTE_SECONDS[interval];
  let bars = Array.from(byTime.values()).sort(
    (left, right) => Number(left.time) - Number(right.time),
  );
  if (subMinute) bars = aggregateSeconds(bars, subMinute);
  bars = bars.map((bar) => ({
    ...bar,
    time: daily
      ? new Date(Number(bar.time) * 1000).toISOString().slice(0, 10)
      : bar.time,
  }));
  if (bars.length === 0) throw new Error("Binance returned no usable browser bars.");

  const first = bars[0];
  const last = bars[bars.length - 1];
  const iso = (value: Bar["time"]) =>
    typeof value === "number"
      ? new Date(value * 1000).toISOString()
      : `${value}T00:00:00Z`;
  const now = new Date().toISOString();
  const base = symbol.replace("-USD", "");
  return {
    data: { symbol, interval, range, bars },
    meta: {
      provider: "binance",
      provider_name: "Binance public market data (browser direct)",
      dataset: "market.ohlcv",
      retrieved_at: now,
      served_at: now,
      observation_start: iso(first.time),
      observation_end: iso(last.time),
      frequency: interval,
      update_frequency: "provider-dependent",
      delay: "near_realtime_public",
      is_live: false,
      cache: "browser_direct",
      quality: {
        status: capped ? "partial" : "ok",
        rows: bars.length,
        excluded_rows: excluded,
        duplicate_rows: duplicates,
        checks: ["ohlc present", "prices positive", "timestamps sorted", "duplicates removed"],
        warnings: capped ? ["Requested range exceeds Binance's 1000-bar browser limit."] : [],
      },
      warnings: [
        "Browser-direct Binance fallback: the Klurien API region cannot reach Binance, so this series comes from your browser connection.",
        "Public endpoint with no SLA; not an execution quote.",
        ...(capped ? ["Only the most recent 1000 bars were requested."] : []),
      ],
      license: {
        name: "Binance public API terms",
        redistribution: "check_terms",
        terms_url: "https://www.binance.com/en/terms",
        attribution: "Data via Binance",
        note: "Availability depends on jurisdiction. Public endpoints are rate-limited and have no SLA.",
      },
      instrument: {
        symbol,
        name: `${base} / ${quote}`,
        asset_class: "crypto",
        exchange: "BINANCE",
        currency: quote,
        units: "price",
        in_catalog: false,
        instrument_type: "CRYPTOCURRENCY",
        data_status: "prototype_public",
        data_status_note: "Browser-direct public venue data; ticker identity is not contract-verified.",
      },
      currency: quote,
      units: "price",
      bar_time_format: daily ? "business_day" : "epoch_seconds",
      market_time: iso(last.time),
      market_time_precision: daily ? "date" : "timestamp",
      provider_homepage: "https://www.binance.com",
      provider_selection: { preferred: "binance", used: "binance", fallback: true },
      source: `https://api.binance.com/api/v3/klines?symbol=${pair}`,
    },
  };
}

export async function fetchHyperliquidBars(
  coin: string,
  symbol: string,
  interval: string,
  range: string,
  signal: AbortSignal,
): Promise<OhlcvEnvelope> {
  const hyperliquidInterval = HYPERLIQUID_INTERVALS[interval];
  if (!hyperliquidInterval) {
    throw new Error(`Hyperliquid has no ${interval} candles.`);
  }
  const endTime = Date.now();
  const startTime = endTime - (RANGE_DAYS[range] ?? 366) * 86_400_000;
  const response = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: { coin, interval: hyperliquidInterval, startTime, endTime },
    }),
    signal,
  });
  if (!response.ok) throw new Error(`Hyperliquid HTTP ${response.status}`);
  const payload = (await response.json()) as unknown;
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new Error(`Hyperliquid returned no candles for ${coin}.`);
  }

  const daily = ["1d", "1wk", "1mo"].includes(interval);
  const byTime = new Map<number, Bar>();
  let excluded = 0;
  let duplicates = 0;
  for (const raw of payload) {
    const item = raw as Record<string, unknown>;
    const epoch = Number(item.t);
    const open = Number(item.o);
    const high = Number(item.h);
    const low = Number(item.l);
    const close = Number(item.c);
    const volume = item.v == null ? null : Number(item.v);
    if (
      !Number.isFinite(epoch) ||
      ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0) ||
      (volume != null && !Number.isFinite(volume))
    ) {
      excluded += 1;
      continue;
    }
    const time = Math.floor(epoch / 1000);
    if (byTime.has(time)) duplicates += 1;
    byTime.set(time, {
      time: daily ? new Date(epoch).toISOString().slice(0, 10) : time,
      open,
      high,
      low,
      close,
      volume,
      adj_close: null,
    });
  }
  const bars = Array.from(byTime.values()).sort(
    (left, right) => Number(left.time) - Number(right.time),
  );
  if (bars.length === 0) throw new Error(`Hyperliquid returned no usable ${coin} candles.`);

  const iso = (value: Bar["time"]) =>
    typeof value === "number"
      ? new Date(value * 1000).toISOString()
      : `${value}T00:00:00Z`;
  const now = new Date().toISOString();
  return {
    data: { symbol, interval, range, bars },
    meta: {
      provider: "hyperliquid",
      provider_name: "Hyperliquid public market data (browser direct)",
      dataset: "market.ohlcv",
      retrieved_at: now,
      served_at: now,
      observation_start: iso(bars[0].time),
      observation_end: iso(bars[bars.length - 1].time),
      frequency: interval,
      update_frequency: "provider-dependent",
      delay: "near_realtime_public",
      is_live: false,
      cache: "browser_direct",
      quality: {
        status: "ok",
        rows: bars.length,
        excluded_rows: excluded,
        duplicate_rows: duplicates,
        checks: ["ohlc present", "prices positive", "timestamps sorted", "duplicates removed"],
        warnings: [],
      },
      warnings: [
        "Browser-direct Hyperliquid fallback for a perpetual market.",
        "Perpetual candles are not spot prices and carry funding, margin and liquidation risk.",
        "Public endpoint with no SLA; not an execution quote.",
      ],
      license: {
        name: "Hyperliquid terms",
        redistribution: "check_terms",
        terms_url: "https://hyperliquid.gitbook.io/hyperliquid-docs/",
        attribution: "Data via Hyperliquid",
        note: "Public API data; availability and jurisdiction restrictions apply.",
      },
      instrument: {
        symbol,
        name: `${coin} perpetual`,
        asset_class: "crypto",
        exchange: "HYPERLIQUID",
        currency: "USDC",
        units: "price",
        in_catalog: false,
        instrument_type: "PERPETUAL",
        data_status: "prototype_public",
        data_status_note: "Browser-direct public venue data; contract identity is venue-native.",
      },
      currency: "USDC",
      units: "price",
      bar_time_format: daily ? "business_day" : "epoch_seconds",
      market_time: iso(bars[bars.length - 1].time),
      market_time_precision: daily ? "date" : "timestamp",
      provider_homepage: "https://hyperliquid.xyz",
      provider_selection: { preferred: "hyperliquid", used: "hyperliquid", fallback: true },
      source: "https://api.hyperliquid.xyz/info#candleSnapshot",
    },
  };
}
