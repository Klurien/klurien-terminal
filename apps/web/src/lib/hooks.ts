"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { api, ApiError } from "./api";
import { fetchBrowserBars, fetchHyperliquidBars } from "./browserBars";
import { normalizeBinanceCatalog } from "./cryptoCatalog";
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
        const quoteErrors: QuoteError[] = [];
        let retrievedAt: string | null = null;
        for (const item of fulfilled) {
          for (const quote of item.value.data.quotes) {
            bySymbol[quote.data.symbol.toUpperCase()] = quote;
          }
          quoteErrors.push(...item.value.data.errors);
          const stamp = item.value.meta.retrieved_at;
          if (stamp && (retrievedAt == null || stamp > retrievedAt)) retrievedAt = stamp;
        }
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
const BINANCE_BY_STREAM: Record<string, string> = Object.fromEntries(
  Object.entries(BINANCE_STREAMS).map(([symbol, stream]) => [stream, symbol]),
);

function binanceStreamFor(symbol: string): string | undefined {
  const key = symbol.toUpperCase();
  return (
    BINANCE_STREAMS[key] ??
    (/^[A-Z0-9]{1,20}-USD$/.test(key) ? `${key.slice(0, -4)}USDT` : undefined)
  );
}

function symbolForBinanceStream(stream: string): string | undefined {
  return (
    BINANCE_BY_STREAM[stream] ??
    (stream.endsWith("USDT") ? `${stream.slice(0, -4)}-USD` : undefined)
  );
}

export function hasBinanceRealtime(symbol: string): boolean {
  return Boolean(binanceStreamFor(symbol));
}

interface RealtimeTickersInternal extends RealtimeTickersState {
  key: string;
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
  });

  useEffect(() => {
    const requested = key.split(",").filter(Boolean);
    const streams = requested
      .map((symbol) => ({ symbol, stream: binanceStreamFor(symbol) }))
      .filter((item): item is { symbol: string; stream: string } => Boolean(item.stream));
    if (streams.length === 0) return;

    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let attempt = 0;
    const pending: Record<string, RealtimeTicker> = {};
    const latest: Record<string, RealtimeTicker> = {};

    const flush = () => {
      const entries = Object.entries(pending);
      if (entries.length === 0) return;
      for (const [symbol, ticker] of entries) {
        latest[symbol] = ticker;
        delete pending[symbol];
      }
      setState((previous) => ({
        ...previous,
        key,
        bySymbol: { ...previous.bySymbol, ...latest },
      }));
    };
    // Trade streams can emit many frames per second. Coalesce them into one
    // render per second so the terminal stays responsive.
    const flushTimer = window.setInterval(flush, 1_000);

    const connect = () => {
      if (disposed) return;
      const url = `wss://stream.binance.com:9443/stream?streams=${streams
        .map((item) => `${item.stream.toLowerCase()}@trade`)
        .join("/")}`;
      try {
        socket = new WebSocket(url);
      } catch {
        setState((previous) => ({
          ...previous,
          key,
          status: "unavailable",
          detail: "The browser could not construct the Binance WebSocket.",
        }));
        return;
      }
      socket.onopen = () => {
        attempt = 0;
        setState((previous) => ({ ...previous, key, status: "connected", detail: null }));
      };
      socket.onmessage = (event) => {
        try {
          const payload = JSON.parse(String(event.data)) as {
            data?: { s?: string; p?: string; T?: number };
          };
          const streamSymbol = payload.data?.s;
          const symbol = streamSymbol ? symbolForBinanceStream(streamSymbol) : undefined;
          const price = Number(payload.data?.p);
          if (!symbol || !Number.isFinite(price) || price <= 0) return;
          pending[symbol] = {
            symbol,
            price,
            at: Number(payload.data?.T) || Date.now(),
          };
        } catch {
          // A malformed frame is ignored; the next valid trade replaces it.
        }
      };
      socket.onerror = () => {
        setState((previous) => ({
          ...previous,
          key,
          detail: "Binance WebSocket could not connect from this network.",
        }));
      };
      socket.onclose = () => {
        if (disposed) return;
        attempt += 1;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
        setState((previous) => ({
          ...previous,
          key,
          status: "reconnecting",
          detail: previous.detail ?? "Binance WebSocket disconnected; retrying.",
        }));
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };
    connect();

    return () => {
      disposed = true;
      window.clearInterval(flushTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [key]);

  const requested = key.split(",").filter(Boolean);
  const eligible = requested.some((symbol) => BINANCE_STREAMS[symbol]);
  if (!eligible) return { bySymbol: {}, status: "idle", detail: null };
  const bySymbol = Object.fromEntries(
    Object.entries(state.bySymbol).filter(([symbol]) => requested.includes(symbol)),
  );
  const current = state.key === key;
  return {
    bySymbol,
    status: current && state.status !== "idle" ? state.status : "connecting",
    detail: current ? state.detail : null,
  };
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
}

interface OrderBookInternal extends OrderBookState {
  stream: string;
}

export function useBinanceDepth(symbol: string, binanceSymbol?: string): OrderBookState {
  const key = symbol.toUpperCase();
  const stream = binanceSymbol ?? CRYPTO_VENUES[key]?.binance ?? "";
  const [state, setState] = useState<OrderBookInternal>({
    stream: "",
    bids: [],
    asks: [],
    at: null,
    status: "idle",
  });

  useEffect(() => {
    if (!stream) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let attempt = 0;
    let pending: { bids: OrderBookLevel[]; asks: OrderBookLevel[]; at: number } | null = null;

    const flush = () => {
      if (!pending) return;
      const next = pending;
      pending = null;
      setState({
        stream,
        bids: next.bids,
        asks: next.asks,
        at: next.at,
        status: "connected",
      });
    };
    const flushTimer = window.setInterval(flush, 250);

    const connect = () => {
      if (disposed) return;
      socket = new WebSocket(
        `wss://stream.binance.com:9443/ws/${stream.toLowerCase()}@depth20@100ms`,
      );
      socket.onopen = () => {
        attempt = 0;
      };
      socket.onmessage = (event) => {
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
          pending = {
            bids: rows(payload.bids, false),
            asks: rows(payload.asks, true),
            at: Date.now(),
          };
        } catch {
          // Ignore malformed frames.
        }
      };
      socket.onerror = () => {
        setState((previous) => ({ ...previous, stream, status: "unavailable" }));
      };
      socket.onclose = () => {
        if (disposed) return;
        attempt += 1;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
        setState((previous) => ({ ...previous, stream, status: "reconnecting" }));
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };
    connect();

    return () => {
      disposed = true;
      window.clearInterval(flushTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [stream]);

  if (!stream) return { bids: [], asks: [], at: null, status: "idle" };
  if (state.stream !== stream) {
    return { bids: [], asks: [], at: null, status: "connecting" };
  }
  return { bids: state.bids, asks: state.asks, at: state.at, status: state.status };
}

export interface CryptoCatalogState {
  assets: CryptoCatalogAsset[];
  loading: boolean;
  error: string | null;
}

let binanceCatalogMemory: CryptoCatalogAsset[] | null = null;
let cryptoCatalogMemory: CryptoCatalogAsset[] | null = null;
let cryptoCatalogPromise: Promise<CryptoCatalogAsset[]> | null = null;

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
  return binanceCatalogMemory ?? [];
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
    fetch("https://api.binance.com/api/v3/exchangeInfo")
      .then((response) => {
        if (!response.ok) throw new Error(`Binance HTTP ${response.status}`);
        return response.json() as Promise<unknown>;
      })
      .then((payload) => {
        const assets = normalizeBinanceCatalog(payload);
        binanceCatalogMemory = assets;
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

export function useCryptoOverview(): CryptoResourceState<CryptoOverviewEnvelope> {
  const [state, setState] = useState<CryptoResourceState<CryptoOverviewEnvelope>>({
    data: null,
    loading: true,
    error: null,
  });
  useEffect(() => {
    const controller = new AbortController();
    api
      .cryptoOverview(controller.signal)
      .then((data) => setState({ data, loading: false, error: null }))
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({ data: null, loading: false, error: errorMessage(error) });
      });
    return () => controller.abort();
  }, []);
  return state;
}

export function useCryptoMarkets(
  page: number,
  perPage: number,
  order: string,
  category: string | null = null,
): CryptoResourceState<CryptoMarketsEnvelope> {
  const requestKey = `${page}|${perPage}|${order}|${category ?? ""}`;
  const [state, setState] = useState<{
    key: string;
    data: CryptoMarketsEnvelope | null;
    error: string | null;
  }>({ key: "", data: null, error: null });
  useEffect(() => {
    const controller = new AbortController();
    api
      .cryptoMarkets(page, perPage, order, category, controller.signal)
      .then((data) => setState({ key: requestKey, data, error: null }))
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({ key: requestKey, data: null, error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [category, order, page, perPage, requestKey]);
  return {
    data: state.key === requestKey ? state.data : null,
    loading: state.key !== requestKey,
    error: state.key === requestKey ? state.error : null,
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
}

interface BarsSnapshot {
  requestKey: string;
  displayKey: string;
  envelope: OhlcvEnvelope | null;
  error: string | null;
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
  const [snapshot, setSnapshot] = useState<BarsSnapshot>({
    requestKey: "",
    displayKey: "",
    envelope: null,
    error: null,
  });

  useEffect(() => {
    if (!symbol || !live) return;
    const id = window.setInterval(() => {
      // Never cancel a slow request just to start another one. The next tick
      // is skipped while the current request is still in flight.
      if (document.visibilityState === "visible" && !inFlightKey.current) {
        setAutoTick((tick) => tick + 1);
      }
    }, barRefreshMs(interval));
    return () => window.clearInterval(id);
  }, [symbol, interval, live]);

  useEffect(() => {
    if (!symbol) return;
    const controller = new AbortController();
    const requested = requestKey;
    const shown = displayKey;
    inFlightKey.current = requested;

    const settle = (envelope: OhlcvEnvelope) => {
      if (controller.signal.aborted) return;
      setSnapshot({ requestKey: requested, displayKey: shown, envelope, error: null });
    };

    const load = async () => {
      let browserError: string | null = null;
      try {
        // Crypto charts prefer the browser's direct venue connection: the API
        // region is blocked by Binance, and this avoids a guaranteed failed
        // server request before the fallback.
        if (/^[A-Z0-9]{1,20}-USD$/.test(symbol)) {
          const known = cryptoCatalogMemory?.find((asset) => asset.symbol === symbol);
          let hyperCoin = known?.venues.hyperliquid?.symbol;
          const binanceKnownMissing = known != null && known.venues.binance == null;

          const tryHyperliquid = async (): Promise<boolean> => {
            if (!hyperCoin) {
              try {
                await loadCryptoCatalog();
              } catch {
                // The API fallback below still gets a chance.
              }
              hyperCoin = cryptoCatalogMemory?.find((asset) => asset.symbol === symbol)
                ?.venues.hyperliquid?.symbol;
            }
            if (!hyperCoin || controller.signal.aborted) return false;
            try {
              settle(
                await fetchHyperliquidBars(
                  hyperCoin,
                  symbol,
                  interval,
                  range,
                  controller.signal,
                ),
              );
              return true;
            } catch (error) {
              if (error instanceof DOMException && error.name === "AbortError") {
                return false;
              }
              browserError = `${
                browserError ? `${browserError} · ` : ""
              }hyperliquid: ${errorMessage(error)}`;
              return false;
            }
          };

          if (binanceKnownMissing) {
            if (await tryHyperliquid()) return;
          } else {
            try {
              settle(
                await fetchBrowserBars(symbol, interval, range, controller.signal),
              );
              return;
            } catch (error) {
              if (error instanceof DOMException && error.name === "AbortError") return;
              browserError = errorMessage(error);
            }
            if (await tryHyperliquid()) return;
          }
        }
        try {
          settle(await api.ohlcv(symbol, interval, range, controller.signal));
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return;
          const providerError = errorMessage(error);
          setSnapshot((previous) => ({
            requestKey: requested,
            displayKey: shown,
            // Keep the last good series visible when a background refresh fails;
            // the error is still surfaced next to it.
            envelope: previous.displayKey === shown ? previous.envelope : null,
            error: browserError
              ? `${providerError} · browser fallback: ${browserError}`
              : providerError,
          }));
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
