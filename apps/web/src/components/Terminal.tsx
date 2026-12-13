"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import ChartPanel from "./ChartPanel";
import CommandSearch from "./CommandSearch";
import InstrumentHeader from "./InstrumentHeader";
import ProvenancePanel from "./ProvenancePanel";
import StatusBar from "./StatusBar";
import TopBar from "./TopBar";
import Watchlist from "./Watchlist";
import { useBars, useHealth, usePersistentState, useQuotes } from "@/lib/hooks";

const MAX_WATCHLIST = 12;

const DEFAULT_WATCHLIST = [
  "AAPL",
  "MSFT",
  "NVDA",
  "SPY",
  "^GSPC",
  "BTC-USD",
  "EURUSD=X",
  "GC=F",
];

const INTRADAY_INTERVALS = new Set(["1h", "15m", "5m"]);
const INTRADAY_RANGES = new Set(["1d", "5d"]);

type SearchIntent = "view" | "add";

function cleanSymbol(raw: string): string {
  return raw.trim().toUpperCase();
}

export default function Terminal() {
  const [storedWatchlist, setStoredWatchlist] = usePersistentState<string[]>(
    "klurien.watchlist.v1",
    DEFAULT_WATCHLIST,
  );
  const [storedActive, setStoredActive] = usePersistentState<string>(
    "klurien.activeSymbol.v1",
    "AAPL",
  );
  const [interval, setInterval] = usePersistentState<string>("klurien.interval.v1", "1d");
  const [range, setRange] = usePersistentState<string>("klurien.range.v1", "3mo");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchIntent, setSearchIntent] = useState<SearchIntent>("view");
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const watchlist = useMemo(() => {
    if (!Array.isArray(storedWatchlist)) return DEFAULT_WATCHLIST;
    const seen = new Set<string>();
    const sanitized: string[] = [];
    for (const item of storedWatchlist) {
      if (typeof item !== "string") continue;
      const symbol = cleanSymbol(item);
      if (!symbol || seen.has(symbol)) continue;
      seen.add(symbol);
      sanitized.push(symbol);
    }
    return sanitized.slice(0, MAX_WATCHLIST);
  }, [storedWatchlist]);

  const active = typeof storedActive === "string" && storedActive.trim()
    ? storedActive.trim().toUpperCase()
    : "AAPL";

  const quoteSymbols = useMemo(() => {
    const ordered = watchlist.includes(active) ? watchlist : [active, ...watchlist];
    return ordered.slice(0, MAX_WATCHLIST);
  }, [watchlist, active]);

  // Persisted preferences can be stale or contradictory (e.g. 15m + 3mo).
  // Normalise at read time instead of writing state from an effect.
  const effectiveRange = INTRADAY_INTERVALS.has(interval)
    ? INTRADAY_RANGES.has(range)
      ? range
      : "1d"
    : INTRADAY_RANGES.has(range)
      ? "3mo"
      : range;

  const quotes = useQuotes(quoteSymbols, refreshTick);
  const bars = useBars(active, interval, effectiveRange, refreshTick);
  const health = useHealth(refreshTick);

  const activeQuote = quotes.bySymbol[active.toUpperCase()];
  const activeQuoteError = quotes.errors.find(
    (error) => error.symbol.toUpperCase() === active.toUpperCase(),
  );
  const meta = bars.envelope?.meta ?? null;
  const inWatchlist = watchlist.includes(active);
  const watchLimitReached = !inWatchlist && watchlist.length >= MAX_WATCHLIST;

  const refresh = useCallback(() => setRefreshTick((tick) => tick + 1), []);

  const openSearch = useCallback((intent: SearchIntent = "view") => {
    setSearchIntent(intent);
    setSearchOpen(true);
  }, []);

  const addToWatchlist = useCallback(
    (raw: string) => {
      const symbol = cleanSymbol(raw);
      if (!symbol) return;
      setStoredActive(symbol);
      if (watchlist.includes(symbol)) return;
      if (watchlist.length >= MAX_WATCHLIST) {
        setNotice(`Watchlist limit reached (${MAX_WATCHLIST}). Remove an instrument before adding ${symbol}.`);
        return;
      }
      setStoredWatchlist([...watchlist, symbol]);
    },
    [watchlist, setStoredActive, setStoredWatchlist],
  );

  const removeFromWatchlist = useCallback(
    (symbol: string) => {
      const clean = cleanSymbol(symbol);
      setStoredWatchlist(watchlist.filter((item) => item !== clean));
    },
    [watchlist, setStoredWatchlist],
  );

  const toggleWatch = useCallback(() => {
    if (inWatchlist) {
      removeFromWatchlist(active);
    } else {
      addToWatchlist(active);
    }
  }, [active, addToWatchlist, inWatchlist, removeFromWatchlist]);

  const changeInterval = useCallback(
    (next: string) => {
      const nextIsIntraday = INTRADAY_INTERVALS.has(next);
      if (nextIsIntraday && !INTRADAY_RANGES.has(range)) setRange("1d");
      if (!nextIsIntraday && INTRADAY_RANGES.has(range)) setRange("3mo");
      setInterval(next);
    },
    [range, setInterval, setRange],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        Boolean(target?.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchIntent("view");
        setSearchOpen((open) => !open);
        return;
      }
      if (event.key === "/" && !typing && !searchOpen) {
        event.preventDefault();
        setSearchIntent("view");
        setSearchOpen(true);
        return;
      }
      if (event.key === "Escape" && searchOpen) {
        setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchOpen]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return (
    <div className="terminal-shell">
      <TopBar onOpenSearch={() => openSearch("view")} />

      <main className="terminal-grid">
        <Watchlist
          symbols={watchlist}
          selected={active}
          quotes={quotes}
          onSelect={setStoredActive}
          onRemove={removeFromWatchlist}
          onAdd={() => openSearch("add")}
          canAdd={watchlist.length < MAX_WATCHLIST}
        />

        <section className="workspace" aria-label="Market workspace">
          <InstrumentHeader
            symbol={active}
            bars={bars}
            quotes={quotes}
            quoteError={activeQuoteError}
            inWatchlist={inWatchlist}
            watchLimitReached={watchLimitReached}
            onToggleWatch={toggleWatch}
          />
          <ChartPanel
            symbol={active}
            interval={interval}
            range={effectiveRange}
            bars={bars}
            onIntervalChange={changeInterval}
            onRangeChange={setRange}
            onRefresh={refresh}
          />
          <div className="workspace-notes">
            <div className="workspace-note">
              <span className="note-kicker">DISPLAY POLICY</span>
              <p>
                Candles are rendered only from provider-returned OHLCV. Missing rows remain missing. A
                delayed or end-of-day series is never labelled as live.
              </p>
            </div>
            <div className="workspace-note">
              <span className="note-kicker">SOURCE POLICY</span>
              <p>
                Public endpoints are used for research and prototyping. Provider terms and redistribution
                limits are attached to every response and shown in the provenance rail.
              </p>
            </div>
            <div className="workspace-note">
              <span className="note-kicker">KEYBOARD</span>
              <p>
                <kbd>⌘K</kbd> / <kbd>Ctrl K</kbd> opens search. <kbd>/</kbd> focuses search outside inputs.
                Click any watchlist row to load its series.
              </p>
            </div>
          </div>
        </section>

        <ProvenancePanel symbol={active} bars={bars} quote={activeQuote} />
      </main>

      <StatusBar health={health} meta={meta} barsError={bars.error} />

      <CommandSearch
        key={searchOpen ? "search-open" : "search-closed"}
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelect={(symbol) => {
          if (searchIntent === "add") {
            addToWatchlist(symbol);
          } else {
            setStoredActive(cleanSymbol(symbol));
          }
        }}
      />

      {notice ? (
        <div className="terminal-toast" role="status">
          <span>{notice}</span>
          <button onClick={() => setNotice(null)} aria-label="Dismiss notice">
            ×
          </button>
        </div>
      ) : null}
    </div>
  );
}
