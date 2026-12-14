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
    let controller = new AbortController();

    const load = async (initial: boolean) => {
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
      }
    };

    void load(true);
    const interval = window.setInterval(() => {
      controller.abort();
      controller = new AbortController();
      void load(false);
    }, 30_000);

    return () => {
      active = false;
      window.clearInterval(interval);
      controller.abort();
    };
  }, [key, refreshTick]);

  return state;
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
