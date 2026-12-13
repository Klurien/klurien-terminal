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
  error: string | null;
}

interface BarsSnapshot {
  key: string;
  envelope: OhlcvEnvelope | null;
  error: string | null;
}

export function useBars(
  symbol: string,
  interval: string,
  range: string,
  refreshTick = 0,
): BarsState {
  const key = `${symbol}|${interval}|${range}|${refreshTick}`;
  const [snapshot, setSnapshot] = useState<BarsSnapshot>({
    key: "",
    envelope: null,
    error: null,
  });

  useEffect(() => {
    if (!symbol) return;
    const controller = new AbortController();
    const requestKey = key;
    api
      .ohlcv(symbol, interval, range, controller.signal)
      .then((envelope) => setSnapshot({ key: requestKey, envelope, error: null }))
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setSnapshot({ key: requestKey, envelope: null, error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [key, symbol, interval, range]);

  // Loading is derived from the request key instead of being set inside the
  // effect: a snapshot for an older key is never displayed under new controls.
  const current = snapshot.key === key;
  return {
    envelope: current ? snapshot.envelope : null,
    loading: Boolean(symbol) && !current,
    error: current ? snapshot.error : null,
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
