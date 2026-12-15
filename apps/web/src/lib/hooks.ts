"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { api, ApiError } from "./api";
import type {
  HealthEnvelope,
  OhlcvEnvelope,
  ProvidersEnvelope,
  QuoteEnvelope,
  QuoteError,
  User,
} from "./types";

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Unknown error";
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
        const response = await api.quotes(currentSymbols, controller.signal);
        if (!active) return;
        const bySymbol: Record<string, QuoteEnvelope> = {};
        for (const quote of response.data.quotes) {
          bySymbol[quote.data.symbol.toUpperCase()] = quote;
        }
        setState({
          bySymbol,
          errors: response.data.errors,
          loading: false,
          error: null,
          retrievedAt: response.meta.retrieved_at,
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

export function hasBinanceRealtime(symbol: string): boolean {
  return Boolean(BINANCE_STREAMS[symbol.toUpperCase()]);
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
      .map((symbol) => ({ symbol, stream: BINANCE_STREAMS[symbol] }))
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
          const symbol = streamSymbol ? BINANCE_BY_STREAM[streamSymbol] : undefined;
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
  const [snapshot, setSnapshot] = useState<BarsSnapshot>({
    requestKey: "",
    displayKey: "",
    envelope: null,
    error: null,
  });

  useEffect(() => {
    if (!symbol || !live) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") setAutoTick((tick) => tick + 1);
    }, barRefreshMs(interval));
    return () => window.clearInterval(id);
  }, [symbol, interval, live]);

  useEffect(() => {
    if (!symbol) return;
    const controller = new AbortController();
    const requested = requestKey;
    const shown = displayKey;
    api
      .ohlcv(symbol, interval, range, controller.signal)
      .then((envelope) =>
        setSnapshot({ requestKey: requested, displayKey: shown, envelope, error: null }),
      )
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setSnapshot((previous) => ({
          requestKey: requested,
          displayKey: shown,
          // Keep the last good series visible when a background refresh fails;
          // the error is still surfaced next to it.
          envelope: previous.displayKey === shown ? previous.envelope : null,
          error: errorMessage(error),
        }));
      });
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
