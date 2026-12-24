"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { api, ApiError } from "./api";
import {
  fetchBrowserBars,
  fetchCoinbaseBars,
  fetchHyperliquidBars,
  fetchKrakenBars,
  normalizeUsdBase,
} from "./browserBars";
import { normalizeBinanceCatalog } from "./cryptoCatalog";
import type { VenueTrade } from "./liveCandles";
import type {
  CryptoAssetEnvelope,
  CryptoCatalogAsset,
  CryptoCategoriesEnvelope,
  CryptoMarketsEnvelope,
  CryptoOverviewEnvelope,
  HealthEnvelope,
  OhlcvEnvelope,
  ProvidersEnvelope,
  QuoteEnvelope,
  QuoteError,
  QuotesEnvelope,
  User,
} from "./types";

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

export function useNow(intervalMs = 5_000): number {
  // Starts at 0 so prerendering never reads the clock; the first tick enables
  // freshness comparisons in the browser.
  const [now, setNow] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export interface QuotesState {
  bySymbol: Record<string, QuoteEnvelope>;
  errors: QuoteError[];
  loading: boolean;
  error: string | null;
  retrievedAt: string | null;
}

export function useQuotes(symbols: string[], refreshTick = 0): QuotesState {
  const key = symbols.join(",");
  const [state, setState] = useState<QuotesState>({
    bySymbol: {},
    errors: [],
    loading: true,
    error: null,
    retrievedAt: null,
  });

  useEffect(() => {
    const currentSymbols = key.split(",").filter(Boolean);
    if (currentSymbols.length === 0) return;
    let active = true;
    let inFlight = false;
    let controller = new AbortController();

    const load = async (initial: boolean) => {
      if (!active || inFlight) return;
      inFlight = true;
      controller = new AbortController();
      if (initial) {
        setState((prev) => ({ ...prev, loading: true, error: null }));
      }
      try {
        // The quote endpoint accepts at most 12 symbols. The watchlist can hold
        // 12 while the focused and secondary instruments add two more, so split
        // into bounded batches instead of silently dropping symbols.
        const batches: string[][] = [];
        for (let index = 0; index < currentSymbols.length; index += 12) {
          batches.push(currentSymbols.slice(index, index + 12));
        }
        const settled = await Promise.allSettled(
          batches.map((batch) => api.quotes(batch, controller.signal)),
        );
        if (!active) return;
        const fulfilled = settled.filter(
          (item): item is PromiseFulfilledResult<QuotesEnvelope> => item.status === "fulfilled",
        );
        if (fulfilled.length === 0) {
          const first = settled[0];
          throw first?.status === "rejected" ? first.reason : new Error("Quote request failed.");
        }
        const bySymbol: Record<string, QuoteEnvelope> = {};
        let quoteErrors: QuoteError[] = [];
        let retrievedAt: string | null = null;
        for (const item of fulfilled) {
          for (const quote of item.value.data.quotes) {
            bySymbol[quote.data.symbol.toUpperCase()] = quote;
          }
          quoteErrors.push(...item.value.data.errors);
          const stamp = item.value.meta.retrieved_at;
          if (stamp && (retrievedAt == null || stamp > retrievedAt)) retrievedAt = stamp;
        }
        // Aggregate assets such as USYC-USD have no venue-native quote. Fill
        // only the missing/failed tickers from CoinGecko (max 4) so a delayed
        // aggregate price is shown with its own provider instead of "ERR".
        const missing = currentSymbols
          .filter((symbol) => {
            const upper = symbol.toUpperCase();
            return (
              !bySymbol[upper] ||
              quoteErrors.some((error) => error.symbol.toUpperCase() === upper)
            );
          })
          .slice(0, 4);
        if (missing.length > 0) {
          try {
            const aggregate = await api.cryptoQuotes(missing, controller.signal);
            if (!active) return;
            const filled = new Set<string>();
            for (const quote of aggregate.data.quotes) {
              const upper = quote.data.symbol.toUpperCase();
              if (!currentSymbols.some((symbol) => symbol.toUpperCase() === upper)) continue;
              bySymbol[upper] = quote;
              filled.add(upper);
            }
            if (filled.size > 0) {
              quoteErrors = quoteErrors.filter(
                (error) => !filled.has(error.symbol.toUpperCase()),
              );
              const stamp = aggregate.meta.retrieved_at;
              if (stamp && (retrievedAt == null || stamp > retrievedAt)) {
                retrievedAt = stamp;
              }
            }
          } catch (fallbackError) {
            if (fallbackError instanceof DOMException && fallbackError.name === "AbortError") {
              return;
            }
            // Keep the venue-provider error list; the chart/provenance rails
            // still show why the aggregate fallback was used.
          }
        }
        if (!active) return;
        const failedBatches = settled.length - fulfilled.length;
        setState({
          bySymbol,
          errors: quoteErrors,
          loading: false,
          error: failedBatches ? `${failedBatches} quote batch(es) failed.` : null,
          retrievedAt,
        });
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === "AbortError")) return;
        setState((prev) => ({ ...prev, loading: false, error: errorMessage(error) }));
      } finally {
        inFlight = false;
      }
    };

    void load(true);
    const interval = window.setInterval(() => {
      // Do not spend provider/API capacity on a hidden tab, and never overlap
      // requests when a slow provider exceeds the poll cadence.
      if (document.visibilityState === "visible") void load(false);
    }, 30_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void load(false);
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      active = false;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
    };
  }, [key, refreshTick]);

  return state;
}

export interface RealtimeTicker {
  symbol: string;
  price: number;
  at: number;
  /** Rolling session open reported by the venue stream, when available. */
  open?: number | null;
  high?: number | null;
  low?: number | null;
  /** Base-asset 24h volume. */
  volume?: number | null;
  /** Quote-asset (USD) 24h volume. */
  quoteVolume?: number | null;
  /** Rolling 24h change in percent, when the venue provides an open. */
  changePct?: number | null;
  /** Public venue feed that produced this tick. */
  source?: "binance" | "coinbase" | "kraken";
}

/** A venue stream tick older than this is labelled stale rather than live. */
export const TICKER_STALE_MS = 90_000;

export function isTickerFresh(
  ticker: RealtimeTicker | null | undefined,
  now: number,
): boolean {
  if (!ticker) return false;
  return now === 0 || now - ticker.at < TICKER_STALE_MS;
}

export type RealtimeStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "unavailable";

export interface RealtimeTickersState {
  bySymbol: Record<string, RealtimeTicker>;
  status: RealtimeStatus;
  detail: string | null;
}

// Binance public WebSocket streams are free and require no key. They only
// cover the crypto instruments the existing Binance provider supports; there
// is no equivalent free real-time stream for the equity/FX/commodity sources.
const BINANCE_STREAMS: Record<string, string> = {
  "BTC-USD": "BTCUSDT",
  "ETH-USD": "ETHUSDT",
  "SOL-USD": "SOLUSDT",
  "XRP-USD": "XRPUSDT",
  "ADA-USD": "ADAUSDT",
  "DOGE-USD": "DOGEUSDT",
  "BNB-USD": "BNBUSDT",
  "AVAX-USD": "AVAXUSDT",
  "LINK-USD": "LINKUSDT",
  "DOT-USD": "DOTUSDT",
  "LTC-USD": "LTCUSDT",
  "BCH-USD": "BCHUSDT",
};

interface BinancePair {
  pair: string;
  quote: string;
  /** Units of the underlying asset in one pair unit (the 1000 in
   * 1000PEPEUSDT). Absent means 1. */
  scale?: number;
}

type BinancePairMap = Record<string, BinancePair>;

// Binance quotes several assets as 1000X or 1MX so the price sits in a
// readable range. Normalise them back to the symbol the desk uses.
const BINANCE_MULTIPLIERS: Array<{ prefix: string; scale: number }> = [
  { prefix: "1000000", scale: 1_000_000 },
  { prefix: "1000", scale: 1_000 },
  { prefix: "1M", scale: 1_000_000 },
];
// Preference order for pair discovery: USDT first, then other USD-like
// quotes and the majors. Never mix a 1000X pair ahead of an unscaled one.
const BINANCE_QUOTE_PRIORITY = ["USDT", "USDC", "FDUSD", "TUSD", "BTC", "ETH", "BNB"];

const BINANCE_PAIR_CACHE_KEY = "klurien.binancePairs.v1";
const BINANCE_PAIR_TTL_MS = 24 * 60 * 60 * 1000;

let binancePairMemory: BinancePairMap | null = null;
let binancePairDirectoryPromise: Promise<BinancePairMap> | null = null;

function readStoredBinancePairs(): BinancePairMap | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(BINANCE_PAIR_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { storedAt?: unknown; pairs?: unknown };
    if (
      typeof parsed.storedAt !== "number" ||
      Date.now() - parsed.storedAt > BINANCE_PAIR_TTL_MS ||
      !parsed.pairs ||
      typeof parsed.pairs !== "object"
    ) {
      return null;
    }
    return parsed.pairs as BinancePairMap;
  } catch {
    return null;
  }
}

function storeBinancePairs(pairs: BinancePairMap): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      BINANCE_PAIR_CACHE_KEY,
      JSON.stringify({ storedAt: Date.now(), pairs }),
    );
  } catch {
    // Quota or privacy mode: the in-memory map still serves this tab.
  }
}

/** Read the persisted pair map at most once per tab. Only ever called from
 * effects, never during server or first client render. */
function hydrateBinancePairs(): BinancePairMap {
  if (binancePairMemory) return binancePairMemory;
  binancePairMemory = readStoredBinancePairs() ?? {};
  return binancePairMemory;
}

function catalogBinancePair(symbol: string): BinancePair | undefined {
  const asset = cachedBinanceCatalog().find((item) => item.symbol === symbol);
  const venue = asset?.venues.binance;
  return venue ? { pair: venue.symbol, quote: venue.quote } : undefined;
}

/** Streaming pair lookup. Deliberately does not read localStorage during
 * render, so server and first client render agree. */
function streamVenueFor(symbol: string): BinancePair | undefined {
  const key = symbol.toUpperCase();
  const staticPair = BINANCE_STREAMS[key];
  if (staticPair) return { pair: staticPair, quote: "USDT" };
  const cached = binancePairMemory?.[key];
  if (cached) return cached;
  return catalogBinancePair(key);
}

/** Chart lookup: scaled pairs (1000PEPEUSDT etc.) cannot feed raw klines. */
function binanceVenueFor(symbol: string): BinancePair | undefined {
  const pair = streamVenueFor(symbol);
  if (!pair) return undefined;
  return pair.scale && pair.scale !== 1 ? undefined : pair;
}

export function hasBinanceRealtime(symbol: string): boolean {
  return Boolean(streamVenueFor(symbol));
}

interface DirectBarsOptions {
  hyperliquidCoin?: string | null;
  onAttempt?: (provider: string) => void;
}

/**
 * Browser-direct OHLCV chain: Binance → Kraken → Coinbase → Hyperliquid.
 * Binance rejects US browser regions with HTTP 451, so the US-accessible spot
 * venues are tried directly from the browser before giving up. Every provider
 * keeps its own provenance envelope.
 */
async function fetchDirectMarketBars(
  symbol: string,
  interval: string,
  range: string,
  signal: AbortSignal,
  options: DirectBarsOptions = {},
): Promise<OhlcvEnvelope> {
  const errors: string[] = [];
  const attempt = (provider: string) => options.onAttempt?.(provider);

  let venue = binanceVenueFor(symbol);
  if (!venue) {
    await resolveBinancePairs([symbol]).catch(() => undefined);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    venue = binanceVenueFor(symbol);
  }
  if (venue) {
    attempt("binance");
    try {
      return await fetchBrowserBars(symbol, interval, range, signal, venue);
    } catch (error) {
      if (signal.aborted) throw error;
      errors.push(`binance: ${errorMessage(error)}`);
    }
  }

  attempt("kraken");
  try {
    return await fetchKrakenBars(symbol, interval, range, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    errors.push(`kraken: ${errorMessage(error)}`);
  }

  attempt("coinbase");
  try {
    return await fetchCoinbaseBars(symbol, interval, range, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    errors.push(`coinbase: ${errorMessage(error)}`);
  }

  const hyperCoin =
    options.hyperliquidCoin ?? HYPERLIQUID_COINS[symbol.toUpperCase()] ?? null;
  if (hyperCoin) {
    attempt("hyperliquid");
    try {
      return await fetchHyperliquidBars(hyperCoin, symbol, interval, range, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      errors.push(`hyperliquid: ${errorMessage(error)}`);
    }
  }

  throw new Error(errors.join(" · ") || `No direct venue returned ${symbol}.`);
}

/**
 * Fetch bars for one pair through the browser-safe venue chain used by the
 * chart hook. Exported for panels that need their own extra series (long
 * history, multi-pair correlation) without duplicating venue resolution.
 */
export async function fetchLiveBrowserBars(
  symbol: string,
  interval: string,
  range: string,
  signal: AbortSignal,
): Promise<OhlcvEnvelope> {
  return fetchDirectMarketBars(symbol, interval, range, signal);
}

function parseBinancePair(
  pair: string,
): { pair: string; base: string; quote: string; scale: number } | null {
  const upper = pair.toUpperCase();
  for (const quote of BINANCE_QUOTE_PRIORITY) {
    if (!upper.endsWith(quote) || upper.length <= quote.length) continue;
    let base = upper.slice(0, -quote.length);
    let scale = 1;
    for (const multiplier of BINANCE_MULTIPLIERS) {
      if (base.startsWith(multiplier.prefix) && base.length > multiplier.prefix.length) {
        base = base.slice(multiplier.prefix.length);
        scale = multiplier.scale;
        break;
      }
    }
    return { pair: upper, base, quote, scale };
  }
  return null;
}

/** One lightweight (~160 KB) request replaces the 18 MB exchangeInfo download
 * for streaming and chart pair resolution. Cached per browser for 24 hours. */
function fetchBinancePairDirectory(): Promise<BinancePairMap> {
  if (binancePairDirectoryPromise) return binancePairDirectoryPromise;
  // A blocked or hanging directory request must not hold every symbol in
  // "connecting"; the fallback venues are tried once this times out.
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 6_000);
  binancePairDirectoryPromise = fetch("https://api.binance.com/api/v3/ticker/price", {
    signal: controller.signal,
  })
    .then((response) => {
      if (!response.ok) throw new Error(`Binance HTTP ${response.status}`);
      return response.json() as Promise<unknown>;
    })
    .then((payload) => {
      if (!Array.isArray(payload)) throw new Error("Binance returned no symbols.");
      const best = new Map<string, { rank: number; pair: BinancePair }>();
      for (const raw of payload) {
        const symbol = String((raw as { symbol?: unknown })?.symbol ?? "");
        const parsed = parseBinancePair(symbol);
        if (!parsed) continue;
        const rank =
          BINANCE_QUOTE_PRIORITY.indexOf(parsed.quote) * 2 + (parsed.scale === 1 ? 0 : 1);
        const previous = best.get(parsed.base);
        if (previous && previous.rank <= rank) continue;
        best.set(parsed.base, {
          rank,
          pair: {
            pair: parsed.pair,
            quote: parsed.quote,
            ...(parsed.scale === 1 ? {} : { scale: parsed.scale }),
          },
        });
      }
      const directory: BinancePairMap = {};
      for (const [base, value] of best) directory[`${base}-USD`] = value.pair;
      const memory = hydrateBinancePairs();
      Object.assign(memory, directory);
      storeBinancePairs(memory);
      return directory;
    })
    .catch((error) => {
      binancePairDirectoryPromise = null;
      throw error;
    })
    .finally(() => {
      window.clearTimeout(timer);
    });
  return binancePairDirectoryPromise;
}

async function resolveBinancePairs(symbols: string[]): Promise<BinancePairMap> {
  const upper = Array.from(new Set(symbols.map((symbol) => symbol.toUpperCase())));
  const resolved: BinancePairMap = {};
  const memory = hydrateBinancePairs();

  for (const symbol of upper) {
    const pair = streamVenueFor(symbol);
    if (pair) resolved[symbol] = pair;
  }

  const missing = upper.filter((symbol) => !resolved[symbol]);
  if (missing.length === 0) return resolved;

  try {
    const directory = await fetchBinancePairDirectory();
    for (const symbol of missing) {
      const pair = directory[symbol] ?? streamVenueFor(symbol);
      if (pair) resolved[symbol] = pair;
    }
  } catch {
    // Binance's REST directory is unreachable. Static majors and cached pairs
    // still stream; unresolved symbols keep the aggregate snapshot.
  }
  // Another hook instance may have resolved more pairs while we awaited.
  for (const symbol of upper) {
    if (!resolved[symbol] && memory[symbol]) resolved[symbol] = memory[symbol];
  }
  return resolved;
}

interface RealtimeTickersInternal extends RealtimeTickersState {
  key: string;
  binanceKey: string;
  fallbackKey: string;
  fallbackStatus: RealtimeStatus;
  fallbackDetail: string | null;
}

interface FallbackPair {
  venue: "coinbase" | "kraken";
  pair: string;
}

type FallbackPairMap = Record<string, FallbackPair>;

const FALLBACK_PAIR_CACHE_KEY = "klurien.tickerFallbackPairs.v1";
const FALLBACK_PAIR_TTL_MS = 24 * 60 * 60 * 1000;
const BINANCE_CONNECT_TIMEOUT_MS = 3_500;

let fallbackPairMemory: FallbackPairMap | null = null;
let fallbackPairPromise: Promise<FallbackPairMap> | null = null;

function readStoredFallbackPairs(): FallbackPairMap | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(FALLBACK_PAIR_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { storedAt?: unknown; pairs?: unknown };
    if (
      typeof parsed.storedAt !== "number" ||
      Date.now() - parsed.storedAt > FALLBACK_PAIR_TTL_MS ||
      !parsed.pairs ||
      typeof parsed.pairs !== "object"
    ) {
      return null;
    }
    return parsed.pairs as FallbackPairMap;
  } catch {
    return null;
  }
}

function hydrateFallbackPairs(): FallbackPairMap {
  if (fallbackPairMemory) return fallbackPairMemory;
  fallbackPairMemory = readStoredFallbackPairs() ?? {};
  return fallbackPairMemory;
}

function storeFallbackPairs(pairs: FallbackPairMap): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      FALLBACK_PAIR_CACHE_KEY,
      JSON.stringify({ storedAt: Date.now(), pairs }),
    );
  } catch {
    // Quota or privacy mode: the in-memory map still serves this tab.
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}.`);
    return await response.json();
  } finally {
    window.clearTimeout(timer);
  }
}

// Kraken's WebSocket v2 ticker channel uses legacy asset codes for a few
// majors while v2 symbols are BTC/USD, DOGE/USD and so on.
const KRAKEN_BASE_ALIASES: Record<string, string> = { XBT: "BTC", XDG: "DOGE" };

/**
 * Directory of USD spot pairs on Coinbase Exchange and Kraken. It is only
 * fetched when a requested symbol has no Binance pair, or when Binance's
 * public WebSocket is unreachable from the browser (for example in a region
 * where Binance blocks US clients). Cached for 24 hours.
 */
function fetchFallbackPairDirectory(): Promise<FallbackPairMap> {
  if (fallbackPairPromise) return fallbackPairPromise;
  fallbackPairPromise = Promise.allSettled([
    fetchJsonWithTimeout("https://api.exchange.coinbase.com/products", 9_000),
    fetchJsonWithTimeout("https://api.kraken.com/0/public/AssetPairs", 9_000),
  ])
    .then(([coinbaseResult, krakenResult]) => {
      const directory: FallbackPairMap = {};
      if (coinbaseResult.status === "fulfilled" && Array.isArray(coinbaseResult.value)) {
        for (const raw of coinbaseResult.value) {
          const product = raw as {
            id?: string;
            base_currency?: string;
            quote_currency?: string;
            status?: string;
            trading_disabled?: boolean;
          };
          if (
            product.quote_currency !== "USD" ||
            product.status !== "online" ||
            product.trading_disabled
          ) {
            continue;
          }
          const base = String(product.base_currency ?? "").toUpperCase();
          const id = String(product.id ?? "").toUpperCase();
          if (!/^[A-Z0-9]{1,20}$/.test(base) || id !== `${base}-USD`) continue;
          directory[`${base}-USD`] = { venue: "coinbase", pair: id };
        }
      }
      if (krakenResult.status === "fulfilled") {
        const payload = krakenResult.value as { result?: Record<string, unknown> } | null;
        const rows =
          payload?.result && typeof payload.result === "object"
            ? Object.values(payload.result)
            : [];
        for (const raw of rows) {
          const pair = raw as { wsname?: string; status?: string };
          if (pair.status && pair.status !== "online") continue;
          const [rawBase, quote] = String(pair.wsname ?? "").split("/");
          if (!rawBase || !quote || !["USD", "ZUSD"].includes(quote)) continue;
          const base = (KRAKEN_BASE_ALIASES[rawBase] ?? rawBase).toUpperCase();
          if (!/^[A-Z0-9]{1,20}$/.test(base)) continue;
          const symbol = `${base}-USD`;
          if (directory[symbol]) continue;
          directory[symbol] = { venue: "kraken", pair: `${base}/USD` };
        }
      }
      if (Object.keys(directory).length === 0) {
        throw new Error("No fallback venue directory is available.");
      }
      const memory = hydrateFallbackPairs();
      Object.assign(memory, directory);
      storeFallbackPairs(memory);
      return directory;
    })
    .catch((error) => {
      fallbackPairPromise = null;
      throw error;
    });
  return fallbackPairPromise;
}

async function resolveFallbackPairs(symbols: string[]): Promise<FallbackPairMap> {
  const upper = Array.from(new Set(symbols.map((symbol) => symbol.toUpperCase())));
  const memory = hydrateFallbackPairs();
  const resolved: FallbackPairMap = {};
  for (const symbol of upper) {
    if (memory[symbol]) resolved[symbol] = memory[symbol];
  }
  const missing = upper.filter((symbol) => !resolved[symbol]);
  if (missing.length === 0) return resolved;
  try {
    const directory = await fetchFallbackPairDirectory();
    for (const symbol of upper) {
      if (!resolved[symbol] && directory[symbol]) resolved[symbol] = directory[symbol];
    }
  } catch {
    // Neither fallback venue answered; callers keep the aggregate snapshot.
  }
  return resolved;
}

const TICKER_SOURCE_LABEL: Record<string, string> = {
  binance: "BINANCE",
  coinbase: "COINBASE",
  kraken: "KRAKEN",
};

/** Human-readable venue name for a live ticker's `source`. */
export function tickerSourceLabel(source: string | null | undefined): string {
  if (!source) return "VENUE";
  return TICKER_SOURCE_LABEL[source] ?? source.toUpperCase();
}

export function useBinanceTickers(symbols: string[]): RealtimeTickersState {
  const key = Array.from(new Set(symbols.map((symbol) => symbol.toUpperCase())))
    .sort()
    .join(",");
  const [state, setState] = useState<RealtimeTickersInternal>({
    key: "",
    bySymbol: {},
    status: "idle",
    detail: null,
    binanceKey: "",
    fallbackKey: "",
    fallbackStatus: "idle",
    fallbackDetail: null,
  });
  const [pairMap, setPairMap] = useState<BinancePairMap>(() => {
    const initial: BinancePairMap = {};
    for (const symbol of key.split(",").filter(Boolean)) {
      const pair = streamVenueFor(symbol);
      if (pair) initial[symbol] = pair;
    }
    return initial;
  });
  const [resolvedKey, setResolvedKey] = useState("");
  const [binanceDown, setBinanceDown] = useState<{ key: string; down: boolean }>({
    key: "",
    down: false,
  });
  const [fallbackPairs, setFallbackPairs] = useState<{
    key: string;
    pairs: FallbackPairMap;
  }>({ key: "", pairs: {} });

  useEffect(() => {
    let active = true;
    const requested = key.split(",").filter(Boolean);
    resolveBinancePairs(requested)
      .catch((): BinancePairMap => ({}))
      .then((pairs) => {
        if (!active) return;
        setPairMap((previous) => {
          const next: BinancePairMap = {};
          for (const symbol of requested) {
            const pair = pairs[symbol] ?? streamVenueFor(symbol);
            if (pair) next[symbol] = pair;
          }
          const same =
            Object.keys(previous).length === Object.keys(next).length &&
            Object.entries(next).every(
              ([symbol, pair]) =>
                previous[symbol]?.pair === pair.pair &&
                previous[symbol]?.quote === pair.quote &&
                previous[symbol]?.scale === pair.scale,
            );
          return same ? previous : next;
        });
        setResolvedKey(key);
      });
    return () => {
      active = false;
    };
  }, [key]);

  const mergeTickers = useCallback((updates: Record<string, RealtimeTicker>) => {
    if (Object.keys(updates).length === 0) return;
    setState((previous) => ({
      ...previous,
      bySymbol: { ...previous.bySymbol, ...updates },
    }));
  }, []);

  const requested = key.split(",").filter(Boolean);
  const streams = requested
    .map((symbol) => ({ symbol, venue: pairMap[symbol] }))
    .filter((item): item is { symbol: string; venue: BinancePair } => Boolean(item.venue));
  const streamKey = streams
    .map((item) => `${item.symbol}=${item.venue.pair}|${item.venue.scale ?? 1}`)
    .sort()
    .join(",");
  const resolving = resolvedKey !== key;
  const binanceIsDown =
    streamKey !== "" && binanceDown.key === streamKey && binanceDown.down;

  // Symbols that need a fallback venue stream: pairs Binance does not list,
  // plus every requested pair once Binance fails to connect from this network.
  const fallbackNeeded =
    resolvedKey === key
      ? binanceIsDown
        ? requested
        : requested.filter((symbol) => !pairMap[symbol])
      : [];
  const fallbackNeededKey = fallbackNeeded.join(",");

  useEffect(() => {
    if (resolvedKey !== key || !fallbackNeededKey) return;
    let active = true;
    resolveFallbackPairs(fallbackNeededKey.split(","))
      .then((pairs) => {
        if (!active || Object.keys(pairs).length === 0) return;
        setFallbackPairs((previous) => {
          const base = previous.key === key ? previous.pairs : {};
          const next = { ...base, ...pairs };
          const unchanged =
            Object.keys(base).length === Object.keys(next).length &&
            Object.entries(pairs).every(
              ([symbol, pair]) =>
                base[symbol]?.venue === pair.venue && base[symbol]?.pair === pair.pair,
            );
          return unchanged ? previous : { key, pairs: next };
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [fallbackNeededKey, key, resolvedKey]);

  const fallbackStreams = fallbackNeeded
    .map((symbol) => ({
      symbol,
      pair: fallbackPairs.key === key ? fallbackPairs.pairs[symbol] : undefined,
    }))
    .filter((item): item is { symbol: string; pair: FallbackPair } => Boolean(item.pair));
  const fallbackStreamKey = fallbackStreams
    .map((item) => `${item.symbol}=${item.pair.venue}:${item.pair.pair}`)
    .sort()
    .join(",");

  /* --------------------------------------------------- primary Binance feed */
  useEffect(() => {
    if (!streamKey) return;
    const items = streamKey.split(",").map((part) => {
      const separator = part.indexOf("=");
      const pairSpec = part.slice(separator + 1);
      const bar = pairSpec.indexOf("|");
      const pair = bar === -1 ? pairSpec : pairSpec.slice(0, bar);
      const scale = bar === -1 ? 1 : Number(pairSpec.slice(bar + 1)) || 1;
      return { symbol: part.slice(0, separator), pair, scale };
    });
    const byPair: Record<string, { symbol: string; scale: number }> = {};
    for (const item of items) {
      byPair[item.pair.toUpperCase()] = { symbol: item.symbol, scale: item.scale };
    }

    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let connectTimer: number | undefined;
    let attempt = 0;
    const pending: Record<string, RealtimeTicker> = {};

    const flush = () => {
      const entries = Object.entries(pending);
      if (entries.length === 0) return;
      const updates: Record<string, RealtimeTicker> = {};
      for (const [symbol, ticker] of entries) {
        updates[symbol] = ticker;
        delete pending[symbol];
      }
      mergeTickers(updates);
    };
    // Mini-ticker frames arrive once per second per pair; coalesce bursts so
    // a hundred rows update together in a few renders per second.
    const flushTimer = window.setInterval(flush, 250);

    const releaseSocket = () => {
      const current = socket;
      socket = null;
      if (!current) return;
      if (current.readyState === WebSocket.CONNECTING) {
        // Closing during CONNECTING makes the browser log "WebSocket is closed
        // before the connection is established". Detach handlers and close only
        // once the handshake finishes.
        current.onmessage = null;
        current.onerror = null;
        current.onclose = null;
        current.onopen = () => {
          current.onopen = null;
          try {
            current.close();
          } catch {
            // Socket already gone.
          }
        };
        return;
      }
      current.onopen = null;
      current.onmessage = null;
      current.onerror = null;
      current.onclose = null;
      try {
        current.close();
      } catch {
        // Socket already gone.
      }
    };

    const setBinanceState = (
      status: RealtimeStatus,
      detail: string | null,
      down?: boolean,
    ) => {
      if (down !== undefined) setBinanceDown({ key: streamKey, down });
      setState((previous) => ({
        ...previous,
        key: streamKey,
        binanceKey: streamKey,
        status,
        detail,
      }));
    };

    const connect = () => {
      if (disposed) return;
      const url = `wss://stream.binance.com:443/stream?streams=${items
        .map((item) => `${item.pair.toLowerCase()}@miniTicker`)
        .join("/")}`;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        setBinanceState(
          "unavailable",
          "The browser could not construct the Binance WebSocket.",
          true,
        );
        return;
      }
      socket = ws;
      connectTimer = window.setTimeout(() => {
        if (disposed || socket !== ws) return;
        if (ws.readyState !== WebSocket.OPEN) {
          setBinanceDown({ key: streamKey, down: true });
          setState((previous) => ({
            ...previous,
            key: streamKey,
            binanceKey: streamKey,
            detail:
              previous.binanceKey === streamKey && previous.detail
                ? previous.detail
                : "Binance WebSocket did not connect; trying fallback venues.",
          }));
        }
      }, BINANCE_CONNECT_TIMEOUT_MS);
      ws.onopen = () => {
        if (connectTimer) {
          window.clearTimeout(connectTimer);
          connectTimer = undefined;
        }
        if (disposed || socket !== ws) {
          try {
            ws.close();
          } catch {
            // Socket already gone.
          }
          return;
        }
        attempt = 0;
        setBinanceState("connected", null, false);
      };
      ws.onmessage = (event) => {
        if (disposed || socket !== ws) return;
        try {
          const payload = JSON.parse(String(event.data)) as {
            data?: {
              s?: string;
              c?: string;
              o?: string;
              h?: string;
              l?: string;
              v?: string;
              q?: string;
              E?: number;
            };
          };
          const streamSymbol = payload.data?.s?.toUpperCase();
          const item = streamSymbol ? byPair[streamSymbol] : undefined;
          const rawPrice = Number(payload.data?.c);
          if (!item || !Number.isFinite(rawPrice) || rawPrice <= 0) return;
          const { scale } = item;
          const price = rawPrice / scale;
          const open = Number(payload.data?.o) / scale;
          const high = Number(payload.data?.h) / scale;
          const low = Number(payload.data?.l) / scale;
          const volume = Number(payload.data?.v) * scale;
          const quoteVolume = Number(payload.data?.q);
          pending[item.symbol] = {
            symbol: item.symbol,
            price,
            at: Number(payload.data?.E) || Date.now(),
            open: Number.isFinite(open) ? open : null,
            high: Number.isFinite(high) ? high : null,
            low: Number.isFinite(low) ? low : null,
            volume: Number.isFinite(volume) ? volume : null,
            quoteVolume: Number.isFinite(quoteVolume) ? quoteVolume : null,
            changePct: Number.isFinite(open) && open > 0 ? (price / open - 1) * 100 : null,
            source: "binance",
          };
        } catch {
          // A malformed frame is ignored; the next valid tick replaces it.
        }
      };
      ws.onerror = () => {
        if (disposed || socket !== ws) return;
        setBinanceDown({ key: streamKey, down: true });
        setState((previous) => ({
          ...previous,
          key: streamKey,
          binanceKey: streamKey,
          detail: "Binance WebSocket could not connect from this network.",
        }));
      };
      ws.onclose = () => {
        if (connectTimer) {
          window.clearTimeout(connectTimer);
          connectTimer = undefined;
        }
        if (disposed || socket !== ws) return;
        socket = null;
        setBinanceDown({ key: streamKey, down: true });
        attempt += 1;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
        setState((previous) => ({
          ...previous,
          key: streamKey,
          binanceKey: streamKey,
          status: "reconnecting",
          detail: previous.detail ?? "Binance WebSocket disconnected; retrying.",
        }));
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };
    // Debounce the first connect: rapid symbol changes (and hydration from
    // persisted watchlists) cancel before a socket is ever opened.
    const firstTimer = window.setTimeout(connect, 200);

    return () => {
      disposed = true;
      window.clearInterval(flushTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (connectTimer) window.clearTimeout(connectTimer);
      window.clearTimeout(firstTimer);
      releaseSocket();
    };
  }, [streamKey, mergeTickers]);

  /* ------------------------------------------ fallback Coinbase / Kraken feed */
  useEffect(() => {
    if (!fallbackStreamKey) return;
    const items = fallbackStreamKey.split(",").map((part) => {
      const separator = part.indexOf("=");
      const spec = part.slice(separator + 1);
      const colon = spec.indexOf(":");
      return {
        symbol: part.slice(0, separator),
        venue: spec.slice(0, colon) as FallbackPair["venue"],
        pair: spec.slice(colon + 1),
      };
    });
    const venueSymbols: Record<FallbackPair["venue"], Record<string, string>> = {
      coinbase: {},
      kraken: {},
    };
    for (const item of items) {
      const lookup = item.venue === "coinbase" ? item.pair.toUpperCase() : item.pair;
      venueSymbols[item.venue][lookup] = item.symbol;
    }
    const activeVenues = (["coinbase", "kraken"] as const).filter(
      (venue) => Object.keys(venueSymbols[venue]).length > 0,
    );
    if (activeVenues.length === 0) return;

    let disposed = false;
    const sockets: Partial<Record<FallbackPair["venue"], WebSocket | null>> = {};
    const reconnectTimers: Partial<Record<FallbackPair["venue"], number | undefined>> = {};
    const connectTimers: Partial<Record<FallbackPair["venue"], number | undefined>> = {};
    const statuses: Partial<Record<FallbackPair["venue"], RealtimeStatus>> = {};
    const details: Partial<Record<FallbackPair["venue"], string | null>> = {};
    const attempts: Partial<Record<FallbackPair["venue"], number>> = {};
    const pending: Record<string, RealtimeTicker> = {};
    const venueLabel = (venue: FallbackPair["venue"]) =>
      venue === "coinbase" ? "Coinbase" : "Kraken";

    const publishStatus = () => {
      if (disposed) return;
      const connected = activeVenues.filter((venue) => statuses[venue] === "connected");
      const firstDetail = activeVenues
        .map((venue) => details[venue])
        .find((value): value is string => Boolean(value));
      let status: RealtimeStatus;
      let detail: string | null;
      if (connected.length > 0) {
        status = "connected";
        detail = `Streaming via ${connected.map(venueLabel).join(" + ")}.`;
      } else {
        const current = activeVenues.map((venue) => statuses[venue] ?? "connecting");
        if (current.includes("connecting")) {
          status = "connecting";
          detail = firstDetail ?? null;
        } else if (current.includes("reconnecting")) {
          status = "reconnecting";
          detail = firstDetail ?? "Fallback venue stream interrupted; retrying.";
        } else if (current.every((item) => item === "unavailable")) {
          status = "unavailable";
          detail = firstDetail ?? "Fallback venue streams are unavailable.";
        } else {
          status = "reconnecting";
          detail = firstDetail ?? "Fallback venue stream reconnecting.";
        }
      }
      setState((previous) => ({
        ...previous,
        fallbackKey: fallbackStreamKey,
        fallbackStatus: status,
        fallbackDetail: detail,
      }));
    };

    const flush = () => {
      const entries = Object.entries(pending);
      if (entries.length === 0) return;
      const updates: Record<string, RealtimeTicker> = {};
      for (const [symbol, ticker] of entries) {
        updates[symbol] = ticker;
        delete pending[symbol];
      }
      mergeTickers(updates);
    };
    const flushTimer = window.setInterval(flush, 500);

    const releaseVenue = (venue: FallbackPair["venue"]) => {
      const current = sockets[venue];
      sockets[venue] = null;
      if (!current) return;
      if (current.readyState === WebSocket.CONNECTING) {
        current.onmessage = null;
        current.onerror = null;
        current.onclose = null;
        current.onopen = () => {
          current.onopen = null;
          try {
            current.close();
          } catch {
            // Socket already gone.
          }
        };
        return;
      }
      current.onopen = null;
      current.onmessage = null;
      current.onerror = null;
      current.onclose = null;
      try {
        current.close();
      } catch {
        // Socket already gone.
      }
    };

    const connect = (venue: FallbackPair["venue"]) => {
      if (disposed) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(
          venue === "coinbase"
            ? "wss://ws-feed.exchange.coinbase.com"
            : "wss://ws.kraken.com/v2",
        );
      } catch {
        statuses[venue] = "unavailable";
        details[venue] = `${venueLabel(venue)} WebSocket could not be created.`;
        publishStatus();
        return;
      }
      sockets[venue] = ws;
      statuses[venue] = "connecting";
      publishStatus();
      connectTimers[venue] = window.setTimeout(() => {
        if (disposed || sockets[venue] !== ws) return;
        if (ws.readyState !== WebSocket.OPEN) {
          statuses[venue] = "unavailable";
          details[venue] = `${venueLabel(venue)} stream did not connect.`;
          publishStatus();
        }
      }, 8_000);
      ws.onopen = () => {
        if (connectTimers[venue]) {
          window.clearTimeout(connectTimers[venue]);
          connectTimers[venue] = undefined;
        }
        if (disposed || sockets[venue] !== ws) {
          try {
            ws.close();
          } catch {
            // Socket already gone.
          }
          return;
        }
        attempts[venue] = 0;
        const symbols = Object.keys(venueSymbols[venue]);
        if (venue === "coinbase") {
          for (let index = 0; index < symbols.length; index += 50) {
            ws.send(
              JSON.stringify({
                type: "subscribe",
                product_ids: symbols.slice(index, index + 50),
                channels: ["ticker"],
              }),
            );
          }
        } else {
          ws.send(
            JSON.stringify({
              method: "subscribe",
              params: { channel: "ticker", symbol: symbols },
            }),
          );
        }
        statuses[venue] = "connected";
        details[venue] = null;
        publishStatus();
      };
      ws.onmessage = (event) => {
        if (disposed || sockets[venue] !== ws) return;
        try {
          const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (venue === "coinbase") {
            if (payload.type === "error") {
              details[venue] = `Coinbase stream error: ${String(payload.message ?? "unknown")}`;
              publishStatus();
              return;
            }
            if (payload.type !== "ticker") return;
            const product = String(payload.product_id ?? "").toUpperCase();
            const symbol = venueSymbols.coinbase[product];
            if (!symbol) return;
            const price = Number(payload.price);
            if (!Number.isFinite(price) || price <= 0) return;
            const open = Number(payload.open_24h);
            const high = Number(payload.high_24h);
            const low = Number(payload.low_24h);
            const volume = Number(payload.volume_24h);
            pending[symbol] = {
              symbol,
              price,
              at: venueTimestamp(payload.time),
              open: Number.isFinite(open) && open > 0 ? open : null,
              high: Number.isFinite(high) ? high : null,
              low: Number.isFinite(low) ? low : null,
              volume: Number.isFinite(volume) ? volume : null,
              quoteVolume: null,
              changePct:
                Number.isFinite(open) && open > 0 ? (price / open - 1) * 100 : null,
              source: "coinbase",
            };
            return;
          }
          if (payload.method === "subscribe" && payload.success === false) {
            details[venue] = `Kraken subscription rejected: ${String(payload.error ?? "unknown")}`;
            publishStatus();
            return;
          }
          if (payload.channel !== "ticker") return;
          const rows = Array.isArray(payload.data) ? payload.data : [];
          for (const raw of rows) {
            const row = raw as Record<string, unknown>;
            const pair = String(row.symbol ?? "");
            const symbol = venueSymbols.kraken[pair];
            if (!symbol) continue;
            const price = Number(row.last);
            if (!Number.isFinite(price) || price <= 0) continue;
            const high = Number(row.high);
            const low = Number(row.low);
            const volume = Number(row.volume);
            const changePct = Number(row.change_pct);
            pending[symbol] = {
              symbol,
              price,
              at: venueTimestamp(row.timestamp),
              open: null,
              high: Number.isFinite(high) ? high : null,
              low: Number.isFinite(low) ? low : null,
              volume: Number.isFinite(volume) ? volume : null,
              quoteVolume: null,
              changePct: Number.isFinite(changePct) ? changePct : null,
              source: "kraken",
            };
          }
        } catch {
          // A malformed frame is ignored; the next valid tick replaces it.
        }
      };
      ws.onerror = () => {
        if (disposed || sockets[venue] !== ws) return;
        statuses[venue] = "unavailable";
        details[venue] = `${venueLabel(venue)} stream could not connect.`;
        publishStatus();
      };
      ws.onclose = () => {
        if (connectTimers[venue]) {
          window.clearTimeout(connectTimers[venue]);
          connectTimers[venue] = undefined;
        }
        if (disposed || sockets[venue] !== ws) return;
        sockets[venue] = null;
        attempts[venue] = (attempts[venue] ?? 0) + 1;
        const delay = Math.min(30_000, 1_500 * 2 ** Math.min(attempts[venue] ?? 1, 5));
        statuses[venue] = "reconnecting";
        details[venue] = `${venueLabel(venue)} disconnected; retrying.`;
        publishStatus();
        reconnectTimers[venue] = window.setTimeout(() => connect(venue), delay);
      };
    };

    for (const venue of activeVenues) connect(venue);

    return () => {
      disposed = true;
      window.clearInterval(flushTimer);
      for (const venue of activeVenues) {
        if (reconnectTimers[venue]) window.clearTimeout(reconnectTimers[venue]);
        if (connectTimers[venue]) window.clearTimeout(connectTimers[venue]);
        releaseVenue(venue);
      }
    };
  }, [fallbackStreamKey, mergeTickers]);

  if (requested.length === 0) {
    return { bySymbol: {}, status: "idle", detail: null };
  }
  const binanceStatus: RealtimeStatus = resolving
    ? "connecting"
    : streamKey
      ? state.binanceKey === streamKey
        ? state.status
        : "connecting"
      : "idle";
  const fallbackStatus: RealtimeStatus = fallbackStreamKey
    ? state.fallbackKey === fallbackStreamKey
      ? state.fallbackStatus
      : "connecting"
    : "idle";
  const binanceDetail =
    streamKey && state.binanceKey === streamKey ? state.detail : null;
  const fallbackDetail =
    fallbackStreamKey && state.fallbackKey === fallbackStreamKey
      ? state.fallbackDetail
      : null;

  let status: RealtimeStatus;
  let detail: string | null = null;
  if (binanceStatus === "connected" || fallbackStatus === "connected") {
    status = "connected";
    if (binanceStatus === "connected") {
      detail =
        fallbackStatus === "connected"
          ? "Binance stream connected; additional pairs via Coinbase or Kraken."
          : binanceDetail;
    } else {
      detail = fallbackDetail ?? "Live venue stream connected.";
    }
  } else if (binanceStatus === "connecting" || fallbackStatus === "connecting") {
    status = "connecting";
    detail = fallbackDetail ?? binanceDetail;
  } else if (binanceStatus === "reconnecting" || fallbackStatus === "reconnecting") {
    status = "reconnecting";
    detail = binanceDetail ?? fallbackDetail;
  } else if (binanceStatus === "unavailable" || fallbackStatus === "unavailable") {
    status = "unavailable";
    detail = binanceDetail ?? fallbackDetail;
  } else {
    status = "idle";
  }

  const bySymbol = Object.fromEntries(
    Object.entries(state.bySymbol).filter(([symbol]) => requested.includes(symbol)),
  );
  return { bySymbol, status, detail };
}

export type VenueStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "unavailable"
  | "not_listed"
  | "stale";

export interface VenueQuote {
  venue: string;
  label: string;
  symbol: string;
  quoteCurrency: string;
  price: number;
  bid: number | null;
  ask: number | null;
  at: number;
}

export interface CryptoVenuesState {
  byVenue: Record<string, VenueQuote>;
  statuses: Record<string, VenueStatus>;
  detail: string | null;
}

export const VENUE_LABELS: Record<string, string> = {
  binance: "BINANCE",
  coinbase: "COINBASE",
  kraken: "KRAKEN",
};

// USD-quoted spot pairs on public exchange WebSockets. A missing venue means
// the asset is not offered there and is shown as NOT LISTED, never substituted.
export const CRYPTO_VENUES: Record<
  string,
  { binance?: string; coinbase?: string; kraken?: string }
> = {
  "BTC-USD": { binance: "BTCUSDT", coinbase: "BTC-USD", kraken: "BTC/USD" },
  "ETH-USD": { binance: "ETHUSDT", coinbase: "ETH-USD", kraken: "ETH/USD" },
  "SOL-USD": { binance: "SOLUSDT", coinbase: "SOL-USD", kraken: "SOL/USD" },
  "XRP-USD": { binance: "XRPUSDT", coinbase: "XRP-USD", kraken: "XRP/USD" },
  "ADA-USD": { binance: "ADAUSDT", coinbase: "ADA-USD", kraken: "ADA/USD" },
  "DOGE-USD": { binance: "DOGEUSDT", coinbase: "DOGE-USD", kraken: "DOGE/USD" },
  "BNB-USD": { binance: "BNBUSDT" },
  "AVAX-USD": { binance: "AVAXUSDT", coinbase: "AVAX-USD", kraken: "AVAX/USD" },
  "LINK-USD": { binance: "LINKUSDT", coinbase: "LINK-USD", kraken: "LINK/USD" },
  "DOT-USD": { binance: "DOTUSDT", coinbase: "DOT-USD", kraken: "DOT/USD" },
  "LTC-USD": { binance: "LTCUSDT", coinbase: "LTC-USD", kraken: "LTC/USD" },
  "BCH-USD": { binance: "BCHUSDT", coinbase: "BCH-USD", kraken: "BCH/USD" },
};

export const CRYPTO_SYMBOLS = Object.keys(CRYPTO_VENUES);

interface CryptoVenuesInternal extends CryptoVenuesState {
  key: string;
}

function venueTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

function resolveVenueMapping(
  key: string,
  binanceSymbol?: string,
  coinbaseSymbol?: string,
  krakenSymbol?: string,
): { binance?: string; coinbase?: string; kraken?: string } {
  const known = CRYPTO_VENUES[key] ?? {};
  return {
    binance: binanceSymbol ?? known.binance,
    coinbase: coinbaseSymbol ?? known.coinbase,
    kraken: krakenSymbol ?? known.kraken,
  };
}

export function useCryptoVenues(
  symbol: string,
  binanceSymbol?: string,
  coinbaseSymbol?: string,
  krakenSymbol?: string,
): CryptoVenuesState {
  const key = symbol.toUpperCase();
  const [state, setState] = useState<CryptoVenuesInternal>({
    key: "",
    byVenue: {},
    statuses: {},
    detail: null,
  });

  useEffect(() => {
    const mapping = resolveVenueMapping(key, binanceSymbol, coinbaseSymbol, krakenSymbol);
    if (!mapping.binance && !mapping.coinbase && !mapping.kraken) return;

    let disposed = false;
    const sockets: Record<string, WebSocket | null> = {};
    const reconnectTimers: Record<string, number | undefined> = {};
    const attempts: Record<string, number> = {};
    const pending: Record<string, VenueQuote> = {};
    const latest: Record<string, VenueQuote> = {};

    const flush = () => {
      const entries = Object.entries(pending);
      if (entries.length === 0) return;
      for (const [venue, quote] of entries) {
        latest[venue] = quote;
        delete pending[venue];
      }
      setState((previous) => ({
        ...previous,
        key,
        byVenue: { ...previous.byVenue, ...latest },
      }));
    };
    const flushTimer = window.setInterval(flush, 500);

    const publish = (venue: string, quote: VenueQuote) => {
      pending[venue] = quote;
    };

    const setStatus = (venue: string, status: VenueStatus, detail: string | null = null) => {
      setState((previous) => ({
        ...previous,
        key,
        statuses: { ...previous.statuses, [venue]: status },
        detail: detail ?? previous.detail,
      }));
    };

    const connect = (venue: string) => {
      if (disposed) return;
      const venueSymbol = mapping[venue as keyof typeof mapping];
      if (!venueSymbol) return;
      let socket: WebSocket;
      try {
        if (venue === "binance") {
          socket = new WebSocket(
            `wss://stream.binance.com:9443/ws/${venueSymbol.toLowerCase()}@ticker`,
          );
        } else if (venue === "coinbase") {
          socket = new WebSocket("wss://ws-feed.exchange.coinbase.com");
        } else {
          socket = new WebSocket("wss://ws.kraken.com/v2");
        }
      } catch {
        setStatus(venue, "unavailable", `${VENUE_LABELS[venue]} WebSocket could not be created.`);
        return;
      }
      sockets[venue] = socket;
      socket.onopen = () => {
        if (disposed || sockets[venue] !== socket) return;
        attempts[venue] = 0;
        if (venue === "coinbase") {
          socket.send(
            JSON.stringify({
              type: "subscribe",
              product_ids: [venueSymbol],
              channels: ["ticker"],
            }),
          );
        } else if (venue === "kraken") {
          socket.send(
            JSON.stringify({
              method: "subscribe",
              params: { channel: "ticker", symbol: [venueSymbol] },
            }),
          );
        }
        setStatus(venue, "connected");
      };
      socket.onmessage = (event) => {
        if (disposed || sockets[venue] !== socket) return;
        try {
          const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
          let price: number | null = null;
          let bid: number | null = null;
          let ask: number | null = null;
          let at = Date.now();
          if (venue === "binance") {
            price = Number(payload.c);
            bid = Number(payload.b);
            ask = Number(payload.a);
            at = venueTimestamp(payload.E);
          } else if (venue === "coinbase" && payload.type === "ticker") {
            price = Number(payload.price);
            bid = Number(payload.best_bid);
            ask = Number(payload.best_ask);
            at = venueTimestamp(payload.time);
          } else if (venue === "kraken" && payload.channel === "ticker") {
            const rows = Array.isArray(payload.data) ? payload.data : [];
            const row = rows[0] as Record<string, unknown> | undefined;
            if (row) {
              price = Number(row.last);
              bid = Number(row.bid);
              ask = Number(row.ask);
              at = venueTimestamp(row.timestamp);
            }
          }
          if (price == null || !Number.isFinite(price) || price <= 0) return;
          publish(venue, {
            venue,
            label: VENUE_LABELS[venue] ?? venue.toUpperCase(),
            symbol: venueSymbol,
            quoteCurrency: venue === "binance" ? "USDT" : "USD",
            price,
            bid: bid != null && Number.isFinite(bid) ? bid : null,
            ask: ask != null && Number.isFinite(ask) ? ask : null,
            at,
          });
        } catch {
          // A malformed frame is ignored; the next valid update replaces it.
        }
      };
      socket.onerror = () => {
        if (disposed || sockets[venue] !== socket) return;
        setStatus(venue, "unavailable", `${VENUE_LABELS[venue]} stream could not connect.`);
      };
      socket.onclose = () => {
        if (disposed || sockets[venue] !== socket) return;
        attempts[venue] = (attempts[venue] ?? 0) + 1;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempts[venue], 5));
        setStatus(venue, "reconnecting", `${VENUE_LABELS[venue]} disconnected; retrying.`);
        reconnectTimers[venue] = window.setTimeout(() => connect(venue), delay);
      };
    };

    for (const venue of Object.keys(VENUE_LABELS)) connect(venue);

    return () => {
      disposed = true;
      window.clearInterval(flushTimer);
      for (const timer of Object.values(reconnectTimers)) {
        if (timer) window.clearTimeout(timer);
      }
      for (const socket of Object.values(sockets)) socket?.close();
    };
  }, [key, binanceSymbol, coinbaseSymbol, krakenSymbol]);

  const mapping = resolveVenueMapping(key, binanceSymbol, coinbaseSymbol, krakenSymbol);
  const statuses: Record<string, VenueStatus> = {};
  for (const venue of Object.keys(VENUE_LABELS)) {
    statuses[venue] = mapping[venue as keyof typeof mapping]
      ? state.key === key
        ? (state.statuses[venue] ?? "connecting")
        : "connecting"
      : "not_listed";
  }
  const byVenue = Object.fromEntries(
    Object.entries(state.byVenue).filter(
      ([venue, quote]) =>
        state.key === key && mapping[venue as keyof typeof mapping] === quote.symbol,
    ),
  );
  return {
    byVenue,
    statuses,
    detail: state.key === key ? state.detail : null,
  };
}

export interface OrderBookLevel {
  price: number;
  size: number;
  total: number;
}

export interface OrderBookState {
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  at: number | null;
  status: VenueStatus;
  /** Which public venue stream produced this book. */
  venue: string;
}

interface OrderBookInternal extends OrderBookState {
  stream: string;
}

/**
 * Live L2 order book. Binance's depth stream is used when reachable; if the
 * browser cannot connect to Binance (for example a US region block), the hook
 * falls back to Coinbase Exchange's public level2 feed so the book stays live.
 */
export function useBinanceDepth(symbol: string, binanceSymbol?: string): OrderBookState {
  const key = symbol.toUpperCase();
  const stream = binanceSymbol ?? streamVenueFor(key)?.pair ?? CRYPTO_VENUES[key]?.binance ?? "";
  const normalized = normalizeUsdBase(key);
  const product = normalized ? `${normalized.base}-USD` : null;
  const scale = normalized?.scale ?? 1;
  const channel = `${stream}|${product ?? ""}|${scale}`;
  const [state, setState] = useState<OrderBookInternal>({
    stream: "",
    venue: "",
    bids: [],
    asks: [],
    at: null,
    status: "idle",
  });

  useEffect(() => {
    if (!stream && !product) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let fallbackTimer: number | undefined;
    let attempt = 0;
    let fallbackAttempt = 0;
    let fallbackActive = false;
    let fallbackUnsupported = false;
    let binanceReceived = false;
    const coinbaseBook = {
      bids: new Map<string, number>(),
      asks: new Map<string, number>(),
      ready: false,
    };
    let pending: {
      bids: OrderBookLevel[];
      asks: OrderBookLevel[];
      at: number;
      venue: string;
    } | null = null;

    const flush = () => {
      if (!pending) return;
      const next = pending;
      pending = null;
      setState({
        stream: channel,
        venue: next.venue,
        bids: next.bids,
        asks: next.asks,
        at: next.at,
        status: "connected",
      });
    };
    const flushTimer = window.setInterval(flush, 200);

    const closeSocket = () => {
      if (reconnectTimer) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      if (!socket) return;
      const old = socket;
      socket = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      try {
        old.close();
      } catch {
        // Already closed.
      }
    };

    const publishCoinbaseBook = () => {
      if (!coinbaseBook.ready || disposed) return;
      const levels = (book: Map<string, number>, descending: boolean) => {
        const parsed: Array<{ price: number; size: number }> = [];
        for (const [priceText, size] of book) {
          const price = Number(priceText);
          if (!Number.isFinite(price) || !Number.isFinite(size) || size <= 0) continue;
          parsed.push({ price: price * scale, size: size / scale });
        }
        parsed.sort((left, right) =>
          descending ? right.price - left.price : left.price - right.price,
        );
        const output: OrderBookLevel[] = [];
        let total = 0;
        for (const level of parsed.slice(0, 25)) {
          total += level.size;
          output.push({ price: level.price, size: level.size, total });
        }
        return output;
      };
      pending = {
        bids: levels(coinbaseBook.bids, true),
        asks: levels(coinbaseBook.asks, false),
        at: Date.now(),
        venue: "Coinbase Exchange",
      };
    };

    const connectCoinbase = () => {
      if (disposed) return;
      if (!product) {
        setState((previous) => ({
          ...previous,
          stream: channel,
          venue: "",
          status: "unavailable",
        }));
        return;
      }
      if (!fallbackActive) {
        fallbackActive = true;
        if (fallbackTimer) {
          window.clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
        }
        closeSocket();
        coinbaseBook.bids.clear();
        coinbaseBook.asks.clear();
        coinbaseBook.ready = false;
        setState((previous) => ({
          ...previous,
          stream: channel,
          venue: "Coinbase Exchange",
          status: "connecting",
        }));
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket("wss://ws-feed.exchange.coinbase.com");
      } catch {
        setState((previous) => ({
          ...previous,
          stream: channel,
          venue: "Coinbase Exchange",
          status: "unavailable",
        }));
        return;
      }
      socket = ws;
      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        ws.send(
          JSON.stringify({
            type: "subscribe",
            product_ids: [product],
            channels: ["level2_batch"],
          }),
        );
      };
      ws.onmessage = (event) => {
        if (disposed || socket !== ws) return;
        try {
          const payload = JSON.parse(String(event.data)) as {
            type?: string;
            product_id?: string;
            message?: string;
            bids?: Array<[string, string]>;
            asks?: Array<[string, string]>;
            changes?: Array<[string, string, string]>;
          };
          if (payload.type === "error") {
            fallbackUnsupported = true;
            setState({
              stream: channel,
              venue: "Coinbase Exchange",
              bids: [],
              asks: [],
              at: null,
              status: "unavailable",
            });
            try {
              ws.close();
            } catch {
              // Already closed.
            }
            return;
          }
          if (payload.product_id !== product) return;
          if (payload.type === "snapshot") {
            coinbaseBook.bids.clear();
            coinbaseBook.asks.clear();
            for (const [price, size] of payload.bids ?? []) {
              const qty = Number(size);
              if (Number.isFinite(Number(price)) && Number.isFinite(qty) && qty > 0) {
                coinbaseBook.bids.set(price, qty);
              }
            }
            for (const [price, size] of payload.asks ?? []) {
              const qty = Number(size);
              if (Number.isFinite(Number(price)) && Number.isFinite(qty) && qty > 0) {
                coinbaseBook.asks.set(price, qty);
              }
            }
            coinbaseBook.ready = true;
            fallbackAttempt = 0;
            setState((previous) => ({
              ...previous,
              stream: channel,
              venue: "Coinbase Exchange",
              status: "connected",
            }));
            publishCoinbaseBook();
          } else if (payload.type === "l2update") {
            for (const change of payload.changes ?? []) {
              if (!Array.isArray(change) || change.length < 3) continue;
              const [side, price, size] = change;
              const qty = Number(size);
              if (!Number.isFinite(Number(price)) || !Number.isFinite(qty)) continue;
              const target =
                side === "buy"
                  ? coinbaseBook.bids
                  : side === "sell"
                    ? coinbaseBook.asks
                    : null;
              if (!target) continue;
              if (qty > 0) target.set(price, qty);
              else target.delete(price);
            }
            if (coinbaseBook.ready) publishCoinbaseBook();
          }
        } catch {
          // Ignore malformed frames.
        }
      };
      ws.onerror = () => {
        // The close handler decides whether to fall back or reconnect.
      };
      ws.onclose = () => {
        if (disposed || socket !== ws) return;
        socket = null;
        if (fallbackUnsupported) return;
        fallbackAttempt += 1;
        coinbaseBook.ready = false;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(fallbackAttempt, 5));
        setState((previous) => ({
          ...previous,
          stream: channel,
          venue: "Coinbase Exchange",
          status: "reconnecting",
        }));
        reconnectTimer = window.setTimeout(connectCoinbase, delay);
      };
    };

    const connectBinance = () => {
      if (disposed || fallbackActive) return;
      if (!stream) {
        connectCoinbase();
        return;
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(
          `wss://stream.binance.com:9443/ws/${stream.toLowerCase()}@depth20@100ms`,
        );
      } catch {
        connectCoinbase();
        return;
      }
      socket = ws;
      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        attempt = 0;
      };
      ws.onmessage = (event) => {
        if (disposed || socket !== ws) return;
        try {
          const payload = JSON.parse(String(event.data)) as {
            bids?: Array<[string, string]>;
            asks?: Array<[string, string]>;
          };
          const rows = (values: Array<[string, string]> | undefined, ascending: boolean) => {
            const levels: OrderBookLevel[] = [];
            let total = 0;
            const sorted = [...(values ?? [])].sort((a, b) =>
              ascending ? Number(a[0]) - Number(b[0]) : Number(b[0]) - Number(a[0]),
            );
            for (const [priceText, sizeText] of sorted) {
              const price = Number(priceText);
              const size = Number(sizeText);
              if (!Number.isFinite(price) || !Number.isFinite(size) || size <= 0) continue;
              total += size;
              levels.push({ price, size, total });
            }
            return levels;
          };
          binanceReceived = true;
          if (fallbackTimer) {
            window.clearTimeout(fallbackTimer);
            fallbackTimer = undefined;
          }
          pending = {
            bids: rows(payload.bids, false),
            asks: rows(payload.asks, true),
            at: Date.now(),
            venue: "Binance spot",
          };
        } catch {
          // Ignore malformed frames.
        }
      };
      ws.onerror = () => {
        if (disposed || socket !== ws) return;
        if (!binanceReceived && !fallbackActive) {
          connectCoinbase();
          return;
        }
        setState((previous) => ({
          ...previous,
          stream: channel,
          venue: "Binance spot",
          status: "unavailable",
        }));
      };
      ws.onclose = () => {
        if (disposed || socket !== ws) return;
        socket = null;
        if (!binanceReceived && !fallbackActive) {
          connectCoinbase();
          return;
        }
        attempt += 1;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
        setState((previous) => ({
          ...previous,
          stream: channel,
          venue: "Binance spot",
          status: "reconnecting",
        }));
        reconnectTimer = window.setTimeout(connectBinance, delay);
      };
    };

    if (stream) {
      fallbackTimer = window.setTimeout(() => {
        if (!disposed && !binanceReceived && !fallbackActive) connectCoinbase();
      }, 2_500);
      connectBinance();
    } else {
      connectCoinbase();
    }

    return () => {
      disposed = true;
      window.clearInterval(flushTimer);
      if (fallbackTimer) window.clearTimeout(fallbackTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        try {
          socket.close();
        } catch {
          // Already closed.
        }
      }
    };
  }, [channel, product, scale, stream]);

  if (!stream && !product) {
    return { bids: [], asks: [], at: null, status: "idle", venue: "" };
  }
  if (state.stream !== channel) {
    return {
      bids: [],
      asks: [],
      at: null,
      status: "connecting",
      venue: stream ? "Binance spot" : "Coinbase Exchange",
    };
  }
  return {
    bids: state.bids,
    asks: state.asks,
    at: state.at,
    status: state.status,
    venue: state.venue,
  };
}

export interface TradesState {
  trades: VenueTrade[];
  last: VenueTrade | null;
  status: RealtimeStatus;
  detail: string | null;
  pair: string | null;
}

const MAX_VISIBLE_TRADES = 400;

/**
 * Binance aggregate-trade stream for one instrument.
 *
 * `aggTrade` is an aggregation of same-price, same-side fills performed by the
 * matching engine, not an OHLC candle. It carries the aggressor flag (`m`,
 * buyer-is-maker), so the side shown is provider-supplied: when `m` is true the
 * seller was the taker, otherwise the buyer was. Nothing is inferred from the
 * price direction. Ids are de-duplicated across reconnects and late frames.
 */
export function useBinanceTrades(symbol: string): TradesState {
  const key = symbol.toUpperCase();
  const normalized = normalizeUsdBase(key);
  const product = normalized ? `${normalized.base}-USD` : null;
  const fallbackScale = normalized?.scale ?? 1;
  const [state, setState] = useState<TradesState>({
    trades: [],
    last: null,
    status: "idle",
    detail: null,
    pair: null,
  });
  const [streamKey, setStreamKey] = useState("");

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let fallbackTimer: number | undefined;
    let attempt = 0;
    let fallbackAttempt = 0;
    let fallbackActive = false;
    let fallbackUnsupported = false;
    let binanceConnected = false;
    let buffer: VenueTrade[] = [];
    const seen = new Set<string>();

    const remember = (id: string): boolean => {
      if (!id || seen.has(id)) return false;
      seen.add(id);
      if (seen.size > 4_000) {
        // Keep memory bounded on long sessions; the tape only retains the
        // latest few hundred trades anyway.
        const trimmed = Array.from(seen).slice(-2_000);
        seen.clear();
        for (const value of trimmed) seen.add(value);
      }
      return true;
    };

    const closeSocket = () => {
      if (reconnectTimer) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      if (!socket) return;
      const old = socket;
      socket = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      try {
        old.close();
      } catch {
        // Already closed.
      }
    };

    const flushTimer = window.setInterval(() => {
      if (buffer.length === 0) return;
      const incoming = buffer;
      buffer = [];
      setState((previous) => {
        const merged = [...previous.trades, ...incoming]
          .sort((left, right) => left.tradeAt - right.tradeAt)
          .slice(-MAX_VISIBLE_TRADES);
        return {
          ...previous,
          trades: merged,
          last: merged[merged.length - 1] ?? null,
        };
      });
    }, 250);

    const startCoinbase = () => {
      if (disposed || fallbackActive) return;
      fallbackActive = true;
      if (fallbackTimer) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
      }
      closeSocket();
      if (!product) {
        setStreamKey(key);
        setState({
          trades: [],
          last: null,
          status: "unavailable",
          detail: `No Binance or Coinbase market mapping is known for ${key}.`,
          pair: null,
        });
        return;
      }
      setStreamKey(key);
      setState({
        trades: [],
        last: null,
        status: "connecting",
        detail: null,
        pair: product,
      });

      const connectCoinbase = () => {
        if (disposed) return;
        let ws: WebSocket;
        try {
          ws = new WebSocket("wss://ws-feed.exchange.coinbase.com");
        } catch {
          setState((previous) => ({
            ...previous,
            status: "unavailable",
            detail: "The browser could not construct the Coinbase trade stream.",
          }));
          return;
        }
        socket = ws;
        ws.onopen = () => {
          if (disposed || socket !== ws) return;
          ws.send(
            JSON.stringify({
              type: "subscribe",
              product_ids: [product],
              channels: ["matches"],
            }),
          );
        };
        ws.onmessage = (event) => {
          if (disposed || socket !== ws) return;
          try {
            const payload = JSON.parse(String(event.data)) as {
              type?: string;
              product_id?: string;
              message?: string;
              trade_id?: number;
              price?: string;
              size?: string;
              side?: string;
              time?: string;
            };
            if (payload.type === "error") {
              fallbackUnsupported = true;
              setState((previous) => ({
                ...previous,
                status: "unavailable",
                detail: `Coinbase trade feed: ${payload.message ?? "subscription failed"}.`,
              }));
              try {
                ws.close();
              } catch {
                // Already closed.
              }
              return;
            }
            if (payload.type === "subscriptions") {
              fallbackAttempt = 0;
              setState((previous) => ({ ...previous, status: "connected", detail: null }));
              return;
            }
            if (payload.type !== "match" || payload.product_id !== product) return;
            const id = payload.trade_id != null ? `coinbase-${payload.trade_id}` : "";
            const price = Number(payload.price) * fallbackScale;
            const qty = Number(payload.size) / fallbackScale;
            const tradeAt = payload.time ? Date.parse(payload.time) : NaN;
            if (
              !id ||
              !Number.isFinite(price) ||
              !Number.isFinite(qty) ||
              !Number.isFinite(tradeAt)
            ) {
              return;
            }
            if (!remember(id)) return;
            // Coinbase's `matches` feed reports the maker side; the taker
            // (aggressor) is the opposite side. Nothing is inferred from price.
            const makerSide =
              payload.side === "buy" || payload.side === "sell" ? payload.side : null;
            const side = makerSide === "buy" ? "sell" : makerSide === "sell" ? "buy" : null;
            buffer.push({
              id,
              symbol: key,
              pair: product,
              venue: "Coinbase",
              price,
              qty,
              at: tradeAt,
              tradeAt,
              side,
              sideSource: side ? "provider" : "unavailable",
              source: "coinbase.matches",
            });
          } catch {
            // Malformed frame: ignored, the next valid one replaces it.
          }
        };
        ws.onerror = () => {
          // The close handler decides whether to reconnect.
        };
        ws.onclose = () => {
          if (disposed || socket !== ws) return;
          socket = null;
          if (fallbackUnsupported) return;
          fallbackAttempt += 1;
          const delay = Math.min(30_000, 1_000 * 2 ** Math.min(fallbackAttempt, 5));
          setState((previous) => ({
            ...previous,
            status: "reconnecting",
            detail: "Coinbase trade stream disconnected; retrying.",
          }));
          reconnectTimer = window.setTimeout(connectCoinbase, delay);
        };
      };
      connectCoinbase();
    };

    resolveBinancePairs([key])
      .catch((): BinancePairMap => ({}))
      .then((pairs) => {
        if (disposed) return;
        const pair = pairs[key] ?? streamVenueFor(key);
        if (!pair) {
          startCoinbase();
          return;
        }
        const scale = pair.scale && pair.scale > 0 ? pair.scale : 1;
        setStreamKey(key);
        setState({
          trades: [],
          last: null,
          status: "connecting",
          detail: null,
          pair: pair.pair,
        });

        const connect = () => {
          if (disposed || fallbackActive) return;
          let ws: WebSocket;
          try {
            ws = new WebSocket(
              `wss://stream.binance.com:9443/ws/${pair.pair.toLowerCase()}@aggTrade`,
            );
          } catch {
            startCoinbase();
            return;
          }
          socket = ws;
          ws.onopen = () => {
            if (disposed || socket !== ws) return;
            attempt = 0;
            binanceConnected = true;
            if (fallbackTimer) {
              window.clearTimeout(fallbackTimer);
              fallbackTimer = undefined;
            }
            setState((previous) => ({ ...previous, status: "connected", detail: null }));
          };
          ws.onmessage = (event) => {
            if (disposed || socket !== ws) return;
            try {
              const payload = JSON.parse(String(event.data)) as {
                e?: string;
                a?: number;
                p?: string;
                q?: string;
                T?: number;
                E?: number;
                m?: boolean;
              };
              if (payload.e !== "aggTrade") return;
              const id = String(payload.a ?? "");
              const price = Number(payload.p) / scale;
              const qty = Number(payload.q) * scale;
              const tradeAt = Number(payload.T);
              const at = Number(payload.E) || tradeAt;
              if (
                !id ||
                !Number.isFinite(price) ||
                !Number.isFinite(qty) ||
                !Number.isFinite(tradeAt)
              ) {
                return;
              }
              if (!remember(id)) return;
              buffer.push({
                id,
                symbol: key,
                pair: pair.pair,
                venue: "Binance",
                price,
                qty,
                at,
                tradeAt,
                side: typeof payload.m === "boolean" ? (payload.m ? "sell" : "buy") : null,
                sideSource:
                  typeof payload.m === "boolean" ? "provider" : "unavailable",
                source: "binance.aggTrade",
              });
            } catch {
              // Malformed frame: ignored, the next valid one replaces it.
            }
          };
          ws.onerror = () => {
            if (disposed || socket !== ws) return;
            if (!binanceConnected && !fallbackActive) {
              startCoinbase();
              return;
            }
            setState((previous) => ({
              ...previous,
              detail: "Binance trade stream could not connect from this network.",
            }));
          };
          ws.onclose = () => {
            if (disposed || socket !== ws) return;
            socket = null;
            if (!binanceConnected && !fallbackActive) {
              startCoinbase();
              return;
            }
            attempt += 1;
            const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
            setState((previous) => ({
              ...previous,
              status: "reconnecting",
              detail: previous.detail ?? "Binance trade stream disconnected; retrying.",
            }));
            reconnectTimer = window.setTimeout(connect, delay);
          };
        };
        fallbackTimer = window.setTimeout(() => {
          if (!disposed && !binanceConnected && !fallbackActive) startCoinbase();
        }, 2_500);
        // Debounce like the ticker hook so rapid symbol changes never open a
        // socket that is immediately discarded.
        reconnectTimer = window.setTimeout(connect, 150);
      });

    return () => {
      disposed = true;
      window.clearInterval(flushTimer);
      if (fallbackTimer) window.clearTimeout(fallbackTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        try {
          socket.close();
        } catch {
          // Already closed.
        }
      }
    };
  }, [fallbackScale, key, product]);

  const trades = state.trades.filter((trade) => trade.symbol === key);
  const current = streamKey === key;
  return {
    trades,
    last:
      current && state.last && state.last.symbol === key
        ? state.last
        : (trades[trades.length - 1] ?? null),
    status: current ? state.status : key ? "connecting" : "idle",
    detail: current ? state.detail : null,
    pair: current ? state.pair : null,
  };
}

export interface CryptoCatalogState {
  assets: CryptoCatalogAsset[];
  loading: boolean;
  error: string | null;
}

let binanceCatalogMemory: CryptoCatalogAsset[] | null = null;
let binanceCatalogPromise: Promise<CryptoCatalogAsset[]> | null = null;
let cryptoCatalogMemory: CryptoCatalogAsset[] | null = null;
let cryptoCatalogPromise: Promise<CryptoCatalogAsset[]> | null = null;

const BINANCE_DIRECTORY_KEY = "klurien.binanceDirectory.v1";
const BINANCE_DIRECTORY_TTL_MS = 24 * 60 * 60 * 1000;

function readStoredBinanceDirectory(): CryptoCatalogAsset[] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(BINANCE_DIRECTORY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { storedAt?: unknown; assets?: unknown };
    if (
      typeof parsed.storedAt !== "number" ||
      Date.now() - parsed.storedAt > BINANCE_DIRECTORY_TTL_MS ||
      !Array.isArray(parsed.assets)
    ) {
      return null;
    }
    return parsed.assets as CryptoCatalogAsset[];
  } catch {
    return null;
  }
}

function storeBinanceDirectory(assets: CryptoCatalogAsset[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      BINANCE_DIRECTORY_KEY,
      JSON.stringify({ storedAt: Date.now(), assets }),
    );
  } catch {
    // Quota or privacy mode: the in-memory directory still works for this tab.
  }
}

/** Binance's exchangeInfo is ~18 MB raw, so normalize it to the compact venue
 * list once and reuse/persist it for 24h. The API region cannot reach Binance;
 * this runs in the browser. */
export function loadBinanceDirectory(): Promise<CryptoCatalogAsset[]> {
  if (binanceCatalogMemory) return Promise.resolve(binanceCatalogMemory);
  const stored = readStoredBinanceDirectory();
  if (stored) {
    binanceCatalogMemory = stored;
    return Promise.resolve(stored);
  }
  if (!binanceCatalogPromise) {
    binanceCatalogPromise = fetch("https://api.binance.com/api/v3/exchangeInfo")
      .then((response) => {
        if (!response.ok) throw new Error(`Binance HTTP ${response.status}`);
        return response.json() as Promise<unknown>;
      })
      .then((payload) => {
        const assets = normalizeBinanceCatalog(payload);
        if (assets.length === 0) throw new Error("Binance returned no eligible spot markets.");
        binanceCatalogMemory = assets;
        storeBinanceDirectory(assets);
        return assets;
      })
      .catch((error) => {
        binanceCatalogPromise = null;
        throw error;
      });
  }
  return binanceCatalogPromise;
}

/** Share one catalog request across the desk, command palette and any future
 * consumer. A failed request is cleared so a later retry can succeed. */
export function loadCryptoCatalog(): Promise<CryptoCatalogAsset[]> {
  if (cryptoCatalogMemory) return Promise.resolve(cryptoCatalogMemory);
  if (!cryptoCatalogPromise) {
    cryptoCatalogPromise = api
      .cryptoCatalog()
      .then((response) => {
        cryptoCatalogMemory = response.data.assets;
        return cryptoCatalogMemory;
      })
      .catch((error) => {
        cryptoCatalogPromise = null;
        throw error;
      });
  }
  return cryptoCatalogPromise;
}

export function cachedCryptoCatalog(): CryptoCatalogAsset[] {
  return cryptoCatalogMemory ?? [];
}

export function cachedBinanceCatalog(): CryptoCatalogAsset[] {
  return binanceCatalogMemory ?? readStoredBinanceDirectory() ?? [];
}

export interface BinanceCatalogState extends CryptoCatalogState {
  loaded: boolean;
  retry: () => void;
}

/** Binance's directory is fetched by the browser, not the API, because the
 * deployment region is blocked by Binance. This is an on-demand sync. */
export function useBinanceCatalog(enabled: boolean): BinanceCatalogState {
  const [result, setResult] = useState<{
    assets: CryptoCatalogAsset[];
    error: string | null;
  } | null>(() =>
    binanceCatalogMemory ? { assets: binanceCatalogMemory, error: null } : null,
  );

  useEffect(() => {
    if (!enabled || result) return;
    let active = true;
    loadBinanceDirectory()
      .then((assets) => {
        if (active) setResult({ assets, error: null });
      })
      .catch((error) => {
        if (!active) return;
        setResult({
          assets: [],
          error: error instanceof Error ? error.message : "Binance catalog unavailable",
        });
      });
    return () => {
      active = false;
    };
  }, [enabled, result]);

  return {
    assets: result?.assets ?? [],
    loading: enabled && !result,
    error: result?.error ?? null,
    loaded: Boolean(result),
    retry: () => setResult(null),
  };
}

export function useCryptoCatalog(): CryptoCatalogState {
  const [state, setState] = useState<CryptoCatalogState>({
    assets: [],
    loading: true,
    error: null,
  });
  useEffect(() => {
    let active = true;
    loadCryptoCatalog()
      .then((assets) => {
        if (active) setState({ assets, loading: false, error: null });
      })
      .catch((error) => {
        if (active) setState({ assets: [], loading: false, error: errorMessage(error) });
      });
    return () => {
      active = false;
    };
  }, []);
  return state;
}

export interface CryptoResourceState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
}

export interface CryptoAssetState extends CryptoResourceState<CryptoAssetEnvelope> {
  reload: () => void;
}

export interface CryptoOverviewState extends CryptoResourceState<CryptoOverviewEnvelope> {
  refreshing: boolean;
  reload: () => void;
}

export function useCryptoOverview(refreshMs = 60_000): CryptoOverviewState {
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [state, setState] = useState<CryptoResourceState<CryptoOverviewEnvelope>>({
    data: null,
    loading: true,
    error: null,
  });
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let controller = new AbortController();
    const load = async (background: boolean) => {
      if (cancelled || inFlight) return;
      inFlight = true;
      controller = new AbortController();
      if (background) setRefreshing(true);
      try {
        const data = await api.cryptoOverview(controller.signal);
        if (!cancelled) setState({ data, loading: false, error: null });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (cancelled) return;
        // Keep the last good overview on a failed background refresh.
        setState((previous) =>
          background && previous.data
            ? { ...previous, error: errorMessage(error) }
            : { data: null, loading: false, error: errorMessage(error) },
        );
      } finally {
        inFlight = false;
        if (!cancelled && background) setRefreshing(false);
      }
    };
    void load(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, refreshMs);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void load(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshMs, tick]);
  return {
    ...state,
    refreshing,
    reload: () => setTick((value) => value + 1),
  };
}

export interface CryptoMarketsState extends CryptoResourceState<CryptoMarketsEnvelope> {
  refreshing: boolean;
  reload: () => void;
}

export function useCryptoMarkets(
  page: number,
  perPage: number,
  order: string,
  category: string | null = null,
  refreshMs = 30_000,
): CryptoMarketsState {
  const requestKey = `${page}|${perPage}|${order}|${category ?? ""}`;
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [state, setState] = useState<{
    key: string;
    data: CryptoMarketsEnvelope | null;
    error: string | null;
  }>({ key: "", data: null, error: null });
  useEffect(() => {
    let cancelled = false;
    const load = async (background: boolean) => {
      if (background) setRefreshing(true);
      try {
        const data = await api.cryptoMarkets(page, perPage, order, category);
        if (!cancelled) setState({ key: requestKey, data, error: null });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (cancelled) return;
        // A failed background refresh keeps the last good table on screen and
        // only surfaces the error; it never blanks loaded rows.
        setState((previous) =>
          background && previous.key === requestKey && previous.data
            ? { ...previous, error: errorMessage(error) }
            : { key: requestKey, data: null, error: errorMessage(error) },
        );
      } finally {
        if (!cancelled && background) setRefreshing(false);
      }
    };
    void load(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, refreshMs);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void load(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [category, order, page, perPage, requestKey, refreshMs, tick]);
  return {
    data: state.key === requestKey ? state.data : null,
    loading: state.key !== requestKey,
    error: state.key === requestKey ? state.error : null,
    refreshing,
    reload: () => setTick((value) => value + 1),
  };
}

export function useCryptoCategories(): CryptoResourceState<CryptoCategoriesEnvelope> {
  const [state, setState] = useState<CryptoResourceState<CryptoCategoriesEnvelope>>({
    data: null,
    loading: true,
    error: null,
  });
  useEffect(() => {
    const controller = new AbortController();
    api
      .cryptoCategories(controller.signal)
      .then((data) => setState({ data, loading: false, error: null }))
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({ data: null, loading: false, error: errorMessage(error) });
      });
    return () => controller.abort();
  }, []);
  return state;
}

export function useCryptoAsset(assetId: string | null): CryptoAssetState {
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{
    key: string;
    data: CryptoAssetEnvelope | null;
    error: string | null;
  }>({ key: "", data: null, error: null });
  useEffect(() => {
    if (!assetId) return;
    const controller = new AbortController();
    api
      .cryptoAsset(assetId, controller.signal)
      .then((data) => setState({ key: assetId, data, error: null }))
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({ key: assetId, data: null, error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [assetId, tick]);
  const reload = () => setTick((value) => value + 1);
  if (!assetId) return { data: null, loading: false, error: null, reload };
  return {
    data: state.key === assetId ? state.data : null,
    loading: state.key !== assetId,
    error: state.key === assetId ? state.error : null,
    reload,
  };
}

export const HYPERLIQUID_COINS: Record<string, string> = {
  "BTC-USD": "BTC",
  "ETH-USD": "ETH",
  "SOL-USD": "SOL",
  "XRP-USD": "XRP",
  "ADA-USD": "ADA",
  "DOGE-USD": "DOGE",
  "AVAX-USD": "AVAX",
  "LINK-USD": "LINK",
  "DOT-USD": "DOT",
  "LTC-USD": "LTC",
  "BCH-USD": "BCH",
};

export interface HyperliquidMarketState {
  coin: string;
  mid: number | null;
  mark: number | null;
  oracle: number | null;
  funding: number | null;
  openInterest: number | null;
  dayVolume: number | null;
  at: number | null;
  status: VenueStatus;
  detail: string | null;
}

interface HyperliquidInternal extends HyperliquidMarketState {
  requestCoin: string;
}

export function useHyperliquidMarket(
  symbol: string,
  hyperliquidCoin?: string,
): HyperliquidMarketState {
  const coin = hyperliquidCoin ?? HYPERLIQUID_COINS[symbol.toUpperCase()] ?? "";
  const [state, setState] = useState<HyperliquidInternal>({
    requestCoin: "",
    coin: "",
    mid: null,
    mark: null,
    oracle: null,
    funding: null,
    openInterest: null,
    dayVolume: null,
    at: null,
    status: "idle",
    detail: null,
  });

  useEffect(() => {
    if (!coin) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let attempt = 0;
    let pendingMid: number | null = null;
    let pendingAt = 0;
    const flushMid = () => {
      if (pendingMid == null) return;
      const value = pendingMid;
      const at = pendingAt;
      pendingMid = null;
      setState((previous) => ({
        ...previous,
        requestCoin: coin,
        coin,
        mid: value,
        at,
      }));
    };
    const midTimer = window.setInterval(flushMid, 500);

    const connect = () => {
      if (disposed) return;
      socket = new WebSocket("wss://api.hyperliquid.xyz/ws");
      const current = socket;
      current.onopen = () => {
        if (disposed || socket !== current) return;
        attempt = 0;
        current.send(
          JSON.stringify({ method: "subscribe", subscription: { type: "allMids" } }),
        );
        setState((previous) => ({
          ...previous,
          requestCoin: coin,
          coin,
          status: "connected",
        }));
      };
      current.onmessage = (event) => {
        if (disposed || socket !== current) return;
        try {
          const payload = JSON.parse(String(event.data)) as {
            channel?: string;
            data?: { mids?: Record<string, string> };
          };
          if (payload.channel !== "allMids") return;
          const value = Number(payload.data?.mids?.[coin]);
          if (!Number.isFinite(value) || value <= 0) return;
          pendingMid = value;
          pendingAt = Date.now();
        } catch {
          // Ignore malformed frames.
        }
      };
      current.onerror = () => {
        if (disposed || socket !== current) return;
        setState((previous) => ({
          ...previous,
          requestCoin: coin,
          coin,
          detail: "Hyperliquid WebSocket could not connect.",
        }));
      };
      current.onclose = () => {
        if (disposed || socket !== current) return;
        attempt += 1;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
        setState((previous) => ({
          ...previous,
          requestCoin: coin,
          coin,
          status: "reconnecting",
        }));
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };
    connect();

    return () => {
      disposed = true;
      window.clearInterval(midTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [coin]);

  useEffect(() => {
    if (!coin) return;
    let active = true;
    let timer: number | undefined;
    let inFlight = false;

    const load = async () => {
      if (!active || inFlight) return;
      if (document.visibilityState !== "visible") {
        timer = window.setTimeout(load, 30_000);
        return;
      }
      inFlight = true;
      try {
        const response = await fetch("https://api.hyperliquid.xyz/info", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "metaAndAssetCtxs" }),
        });
        if (!response.ok) throw new Error(`Hyperliquid HTTP ${response.status}`);
        const payload = (await response.json()) as [
          { universe?: Array<{ name?: string }> },
          Array<Record<string, unknown>>,
        ];
        if (!active) return;
        const universe = payload[0]?.universe ?? [];
        const index = universe.findIndex((asset) => asset.name === coin);
        const context = index >= 0 ? payload[1]?.[index] : undefined;
        if (!context) throw new Error(`Hyperliquid has no context for ${coin}`);
        const number = (value: unknown): number | null => {
          const parsed = Number(value);
          return Number.isFinite(parsed) ? parsed : null;
        };
        setState((previous) => ({
          ...previous,
          requestCoin: coin,
          coin,
          mark: number(context.markPx),
          oracle: number(context.oraclePx),
          funding: number(context.funding),
          openInterest: number(context.openInterest),
          dayVolume: number(context.dayNtlVlm),
          detail: null,
        }));
      } catch (error) {
        if (!active) return;
        setState((previous) => ({
          ...previous,
          requestCoin: coin,
          coin,
          detail: error instanceof Error ? error.message : "Hyperliquid context unavailable.",
        }));
      } finally {
        inFlight = false;
        if (active) timer = window.setTimeout(load, 30_000);
      }
    };
    void load();

    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [coin]);

  if (!coin) {
    return {
      coin: "",
      mid: null,
      mark: null,
      oracle: null,
      funding: null,
      openInterest: null,
      dayVolume: null,
      at: null,
      status: "idle",
      detail: null,
    };
  }
  if (state.requestCoin !== coin) {
    return {
      coin,
      mid: null,
      mark: null,
      oracle: null,
      funding: null,
      openInterest: null,
      dayVolume: null,
      at: null,
      status: "connecting",
      detail: null,
    };
  }
  return {
    coin: state.coin,
    mid: state.mid,
    mark: state.mark,
    oracle: state.oracle,
    funding: state.funding,
    openInterest: state.openInterest,
    dayVolume: state.dayVolume,
    at: state.at,
    status: state.status,
    detail: state.detail,
  };
}

export interface BarsState {
  envelope: OhlcvEnvelope | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  /**
   * Providers tried for the visible series, in order. More than one entry
   * means a fallback produced the chart, which the UI must state rather than
   * presenting the series as if it came from the preferred venue.
   */
  attempts: string[];
}

interface BarsSnapshot {
  requestKey: string;
  displayKey: string;
  envelope: OhlcvEnvelope | null;
  error: string | null;
  attempts: string[];
}

// Poll cadence per interval. The API caches each interval server-side, so a
// faster poll usually returns the stored bar set rather than hitting a
// provider again.
const BAR_REFRESH_MS: Record<string, number> = {
  "10s": 10_000,
  "15s": 15_000,
  "45s": 30_000,
  "1m": 30_000,
  "5m": 60_000,
  "15m": 90_000,
  "1h": 120_000,
  "1d": 300_000,
  "1wk": 600_000,
  "1mo": 600_000,
};

export function barRefreshMs(interval: string): number {
  return BAR_REFRESH_MS[interval] ?? 300_000;
}

// The server-side aggregate fallback only understands the original range
// vocabulary. Chart ranges are finer-grained, so map them to the nearest
// documented aggregate window; the envelope still reports what was served.
const API_RANGE: Record<string, string> = {
  "1h": "1d",
  "6h": "1d",
  "24h": "1d",
  "7d": "5d",
  "30d": "1mo",
  all: "max",
};

function apiRangeFor(range: string): string {
  return API_RANGE[range] ?? range;
}

export function useBars(
  symbol: string,
  interval: string,
  range: string,
  refreshTick = 0,
  live = true,
): BarsState {
  const displayKey = `${symbol}|${interval}|${range}`;
  const [autoTick, setAutoTick] = useState(0);
  const requestKey = `${displayKey}|${refreshTick}|${autoTick}`;
  const inFlightKey = useRef<string | null>(null);
  // Which provider produced the visible series, and how many consecutive
  // failures the current symbol/interval/range has had. Aggregate CoinGecko
  // OHLC is not auto-polled (its native resolution is coarse); two consecutive
  // failures pause polling so a rate-limited source is not hammered every tick.
  const sourceRef = useRef<string | null>(null);
  const sourceKeyRef = useRef("");
  const failuresRef = useRef<{ key: string; count: number }>({ key: "", count: 0 });
  const [snapshot, setSnapshot] = useState<BarsSnapshot>({
    requestKey: "",
    displayKey: "",
    envelope: null,
    error: null,
    attempts: [],
  });

  useEffect(() => {
    if (!symbol || !live) return;
    const id = window.setInterval(() => {
      // Never cancel a slow request just to start another one. The next tick
      // is skipped while the current request is still in flight.
      if (document.visibilityState !== "visible" || inFlightKey.current) return;
      if (sourceRef.current === "coingecko" && sourceKeyRef.current === displayKey) return;
      const failures = failuresRef.current;
      if (failures.key === displayKey && failures.count >= 2) return;
      setAutoTick((tick) => tick + 1);
    }, barRefreshMs(interval));
    return () => window.clearInterval(id);
  }, [displayKey, symbol, interval, live]);

  useEffect(() => {
    if (!symbol) return;
    const controller = new AbortController();
    const requested = requestKey;
    const shown = displayKey;
    inFlightKey.current = requested;
    // Ordered provider chain for this request. It is attached to the snapshot
    // so the UI can state a fallback instead of silently switching venues.
    const attempts: string[] = [];

    const settle = (envelope: OhlcvEnvelope) => {
      if (controller.signal.aborted) return;
      sourceRef.current = envelope.meta.provider;
      sourceKeyRef.current = shown;
      failuresRef.current = { key: shown, count: 0 };
      setSnapshot({
        requestKey: requested,
        displayKey: shown,
        envelope,
        error: null,
        attempts: [...attempts],
      });
    };
    const fail = (message: string) => {
      if (controller.signal.aborted) return;
      const previous = failuresRef.current.key === shown ? failuresRef.current.count : 0;
      failuresRef.current = { key: shown, count: previous + 1 };
      setSnapshot((previousSnapshot) => ({
        requestKey: requested,
        displayKey: shown,
        // Keep the last good series visible when a background refresh fails;
        // the error is still surfaced next to it.
        envelope: previousSnapshot.displayKey === shown ? previousSnapshot.envelope : null,
        error: message,
        attempts: [...attempts],
      }));
    };

    const load = async () => {
      try {
        if (/^[A-Z0-9]{1,20}-USD$/.test(symbol)) {
          const errors: string[] = [];
          // Never await the catalog API before trying direct venues: a slow
          // backend must not block live bars. Static Hyperliquid mappings are
          // enough for the hot path; the catalog is only a memory lookup.
          const catalogAsset =
            cryptoCatalogMemory?.find((asset) => asset.symbol === symbol) ?? null;
          const hyperCoin =
            catalogAsset?.venues.hyperliquid?.symbol ??
            HYPERLIQUID_COINS[symbol.toUpperCase()] ??
            null;
          try {
            settle(
              await fetchDirectMarketBars(symbol, interval, range, controller.signal, {
                hyperliquidCoin: hyperCoin,
                onAttempt: (provider) => attempts.push(provider),
              }),
            );
            return;
          } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") return;
            errors.push(errorMessage(error));
          }
          if (controller.signal.aborted) return;
          try {
            if (interval === "4h") {
              throw new Error("the aggregate fallback has no 4H interval");
            }
            attempts.push("coingecko");
            settle(await api.cryptoOhlcv(symbol, interval, apiRangeFor(range), controller.signal));
            return;
          } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") return;
            errors.push(`coingecko: ${errorMessage(error)}`);
          }
          fail(`No chart source returned ${symbol}. ${errors.join(" · ")}`);
          return;
        }
        // Kept for ad-hoc non-crypto API instruments; the terminal is crypto-first
        // and never sends crypto symbols to the rate-limited Yahoo fallback.
        try {
          if (interval === "4h") {
            throw new Error("the aggregate fallback has no 4H interval");
          }
          attempts.push("api");
          settle(await api.ohlcv(symbol, interval, apiRangeFor(range), controller.signal));
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return;
          fail(errorMessage(error));
        }
      } finally {
        if (inFlightKey.current === requested) inFlightKey.current = null;
      }
    };
    void load();
    return () => controller.abort();
  }, [requestKey, symbol, interval, range, displayKey]);

  const belongs = snapshot.displayKey === displayKey;
  const pending = belongs && snapshot.requestKey !== requestKey;
  const hasSeries = belongs && snapshot.envelope !== null;
  return {
    envelope: belongs ? snapshot.envelope : null,
    loading: Boolean(symbol) && (!belongs || (pending && !hasSeries)),
    refreshing: pending && hasSeries,
    error: belongs ? snapshot.error : null,
    attempts: belongs ? snapshot.attempts : [],
  };
}

export interface HealthState {
  envelope: HealthEnvelope | null;
  loading: boolean;
  error: string | null;
  latencyMs: number | null;
}

export function useHealth(refreshTick = 0): HealthState {
  const [state, setState] = useState<HealthState>({
    envelope: null,
    loading: true,
    error: null,
    latencyMs: null,
  });

  useEffect(() => {
    let active = true;
    let controller: AbortController | null = null;

    const load = async (initial: boolean) => {
      controller?.abort();
      controller = new AbortController();
      const started = performance.now();
      if (initial) setState((prev) => ({ ...prev, loading: true }));
      try {
        const envelope = await api.health(controller.signal);
        if (!active) return;
        setState({
          envelope,
          loading: false,
          error: null,
          latencyMs: Math.round(performance.now() - started),
        });
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === "AbortError")) return;
        setState((prev) => ({ ...prev, loading: false, error: errorMessage(error) }));
      }
    };

    void load(true);
    const interval = window.setInterval(() => void load(false), 30_000);
    return () => {
      active = false;
      window.clearInterval(interval);
      controller?.abort();
    };
  }, [refreshTick]);

  return state;
}

export interface SessionState {
  user: User | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export function useSession(): SessionState {
  const [state, setState] = useState<{ user: User | null; loading: boolean; error: string | null }>({
    user: null,
    loading: true,
    error: null,
  });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let active = true;
    api
      .me()
      .then((response) => {
        if (active) setState({ user: response.data.user, loading: false, error: null });
      })
      .catch((error) => {
        if (active) setState({ user: null, loading: false, error: errorMessage(error) });
      });
    return () => {
      active = false;
    };
  }, [tick]);

  return { ...state, refresh: () => setTick((value) => value + 1) };
}

export interface ProvidersState {
  envelope: ProvidersEnvelope | null;
  loading: boolean;
  error: string | null;
}

export function useProviders(open: boolean, refreshTick = 0): ProvidersState {
  const [state, setState] = useState<ProvidersState>({
    envelope: null,
    loading: false,
    error: null,
  });

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    api
      .providers(controller.signal)
      .then((envelope) => setState({ envelope, loading: false, error: null }))
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({ envelope: null, loading: false, error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [open, refreshTick]);

  return {
    ...state,
    loading: open && state.envelope === null && state.error === null,
  };
}

export function useClock(): Date | null {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- subscribes to the wall clock; the value cannot be computed during SSR
    setNow(new Date());
    const interval = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  return now;
}

export function usePersistentState<T>(
  key: string,
  initial: T,
): [T, (value: T | ((previous: T) => T)) => void] {
  const [value, setValue] = useState<T>(initial);
  const hydratedFor = useRef<string | null>(null);
  const dirty = useRef(false);

  // Read once per key. React StrictMode re-runs effects; the ref makes the
  // second run a no-op so a just-read value cannot be clobbered.
  useEffect(() => {
    if (hydratedFor.current === key) return;
    hydratedFor.current = key;
    dirty.current = false;
    try {
      const stored = window.localStorage.getItem(key);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage is only readable after hydration
      if (stored !== null) setValue(JSON.parse(stored) as T);
    } catch {
      // Corrupt or unavailable storage: keep the in-memory value.
    }
  }, [key]);

  // Only values written through the setter are persisted. Hydration never
  // echoes back, which is what makes reloads safe.
  useEffect(() => {
    if (!dirty.current) return;
    dirty.current = false;
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Quota or privacy mode: preferences remain in memory.
    }
  }, [key, value]);

  const update = useCallback((next: T | ((previous: T) => T)) => {
    dirty.current = true;
    setValue(next);
  }, []);

  return [value, update];
}
