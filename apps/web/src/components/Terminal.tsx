"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import AlertsPanel from "./AlertsPanel";
import AuthPanel from "./AuthPanel";
import ChartPanel from "./ChartPanel";
import CommandSearch from "./CommandSearch";
import DataCenter from "./DataCenter";
import InstrumentHeader from "./InstrumentHeader";
import ProvenancePanel from "./ProvenancePanel";
import StatusBar from "./StatusBar";
import TopBar from "./TopBar";
import Watchlist from "./Watchlist";
import WorkspacePanel from "./WorkspacePanel";
import { api } from "@/lib/api";
import {
  useBars,
  useHealth,
  usePersistentState,
  useQuotes,
  useSession,
} from "@/lib/hooks";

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
  const [storedRecent, setStoredRecent] = usePersistentState<string[]>(
    "klurien.recentSymbols.v1",
    [],
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchIntent, setSearchIntent] = useState<SearchIntent>("view");
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [authOpen, setAuthOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [dataCenterOpen, setDataCenterOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);

  const session = useSession();
  const [serverWatchlist, setServerWatchlist] = useState<{ userId: string; id: string } | null>(
    null,
  );
  const watchlistSynced = useRef(false);
  const lastPushedWatchlist = useRef("");
  const serverWatchlistId =
    session.user && serverWatchlist?.userId === session.user.id ? serverWatchlist.id : null;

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

  const recentSymbols = useMemo(() => {
    if (!Array.isArray(storedRecent)) return [];
    const seen = new Set<string>();
    const output: string[] = [];
    for (const item of storedRecent) {
      if (typeof item !== "string") continue;
      const symbol = cleanSymbol(item);
      if (!symbol || seen.has(symbol)) continue;
      seen.add(symbol);
      output.push(symbol);
    }
    return output.slice(0, 8);
  }, [storedRecent]);

  const selectSymbol = useCallback(
    (raw: string) => {
      const symbol = cleanSymbol(raw);
      if (!symbol) return;
      setStoredActive(symbol);
      setStoredRecent((previous) => {
        const list = Array.isArray(previous)
          ? previous.filter((item): item is string => typeof item === "string")
          : [];
        return [symbol, ...list.filter((item) => cleanSymbol(item) !== symbol)].slice(0, 8);
      });
    },
    [setStoredActive, setStoredRecent],
  );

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

  const runCommand = (id: string) => {
    switch (id) {
      case "data-center":
        setDataCenterOpen(true);
        break;
      case "alerts":
        setAlertsOpen(true);
        break;
      case "workspaces":
        setWorkspaceOpen(true);
        break;
      case "account":
        setAuthOpen(true);
        break;
      case "refresh":
        refresh();
        break;
      case "signout":
        api
          .logout()
          .catch(() => undefined)
          .finally(() => session.refresh());
        break;
      default:
        break;
    }
  };

  const addToWatchlist = useCallback(
    (raw: string) => {
      const symbol = cleanSymbol(raw);
      if (!symbol) return;
      selectSymbol(symbol);
      if (watchlist.includes(symbol)) return;
      if (watchlist.length >= MAX_WATCHLIST) {
        setNotice(`Watchlist limit reached (${MAX_WATCHLIST}). Remove an instrument before adding ${symbol}.`);
        return;
      }
      setStoredWatchlist([...watchlist, symbol]);
    },
    [watchlist, selectSymbol, setStoredWatchlist],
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

  // When a session appears, the server's default watchlist becomes the source
  // of truth. Local storage keeps working when signed out.
  useEffect(() => {
    if (!session.user) {
      watchlistSynced.current = false;
      lastPushedWatchlist.current = "";
      return;
    }
    const userId = session.user.id;
    let active = true;
    api
      .watchlists()
      .then((response) => {
        if (!active) return;
        const watchlists = response.data.watchlists;
        const primary = watchlists.find((item) => item.is_default) ?? watchlists[0];
        if (!primary) return;
        setServerWatchlist({ userId, id: primary.id });
        lastPushedWatchlist.current = JSON.stringify(primary.symbols);
        watchlistSynced.current = true;
        if (primary.symbols.length > 0) setStoredWatchlist(primary.symbols);
      })
      .catch(() => {
        watchlistSynced.current = false;
      });
    return () => {
      active = false;
    };
  }, [session.user, setStoredWatchlist]);

  // Push local edits to the server, debounced. Setting the watchlist from the
  // server above updates lastPushedWatchlist so it does not echo back.
  useEffect(() => {
    if (!session.user || !serverWatchlistId || !watchlistSynced.current) return;
    const serialized = JSON.stringify(watchlist);
    if (serialized === lastPushedWatchlist.current) return;
    const timer = window.setTimeout(() => {
      api
        .replaceWatchlistItems(serverWatchlistId, watchlist)
        .then(() => {
          lastPushedWatchlist.current = serialized;
        })
        .catch(() => {
          setNotice("Watchlist changes could not be saved to the server.");
        });
    }, 600);
    return () => window.clearTimeout(timer);
  }, [watchlist, serverWatchlistId, session.user]);

  const currentLayout = useMemo(
    () => ({ symbol: active, interval, range: effectiveRange, watchlist }),
    [active, interval, effectiveRange, watchlist],
  );

  const applyLayout = useCallback(
    (layout: Record<string, unknown>) => {
      if (typeof layout.symbol === "string" && layout.symbol.trim()) {
        setStoredActive(cleanSymbol(layout.symbol));
      }
      if (typeof layout.interval === "string") setInterval(layout.interval);
      if (typeof layout.range === "string") setRange(layout.range);
      if (Array.isArray(layout.watchlist)) {
        const symbols = layout.watchlist
          .filter((item): item is string => typeof item === "string")
          .map(cleanSymbol)
          .filter(Boolean)
          .slice(0, MAX_WATCHLIST);
        if (symbols.length > 0) setStoredWatchlist(symbols);
      }
    },
    [setInterval, setRange, setStoredActive, setStoredWatchlist],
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
      <TopBar
        user={session.user}
        sessionLoading={session.loading}
        onOpenSearch={() => openSearch("view")}
        onOpenAuth={() => setAuthOpen(true)}
        onOpenWorkspaces={() => setWorkspaceOpen(true)}
        onOpenAlerts={() => setAlertsOpen(true)}
        onLogout={async () => {
          try {
            await api.logout();
          } catch {
            // The local session state is refreshed regardless.
          }
          session.refresh();
        }}
      />

      <main className="terminal-grid">
        <Watchlist
          symbols={watchlist}
          selected={active}
          quotes={quotes}
          onSelect={selectSymbol}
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

      <StatusBar
        health={health}
        meta={meta}
        barsError={bars.error}
        onOpenDataCenter={() => setDataCenterOpen(true)}
      />

      <CommandSearch
        key={searchOpen ? "search-open" : "search-closed"}
        open={searchOpen}
        signedIn={Boolean(session.user)}
        recentSymbols={recentSymbols}
        onClose={() => setSearchOpen(false)}
        onSelect={(symbol) => {
          if (searchIntent === "add") {
            addToWatchlist(symbol);
          } else {
            selectSymbol(symbol);
          }
        }}
        onCommand={runCommand}
      />

      <AuthPanel
        key={authOpen ? "auth-open" : "auth-closed"}
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onSuccess={session.refresh}
      />

      <WorkspacePanel
        open={workspaceOpen}
        signedIn={Boolean(session.user)}
        currentLayout={currentLayout}
        onClose={() => setWorkspaceOpen(false)}
        onLoad={applyLayout}
        onRequestSignIn={() => {
          setWorkspaceOpen(false);
          setAuthOpen(true);
        }}
      />

      <DataCenter open={dataCenterOpen} onClose={() => setDataCenterOpen(false)} />

      <AlertsPanel
        open={alertsOpen}
        signedIn={Boolean(session.user)}
        defaultSymbol={active}
        onClose={() => setAlertsOpen(false)}
        onRequestSignIn={() => {
          setAlertsOpen(false);
          setAuthOpen(true);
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
