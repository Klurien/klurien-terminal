"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import AdminPanel from "./AdminPanel";
import AlertsPanel from "./AlertsPanel";
import ApiKeysPanel from "./ApiKeysPanel";
import AuthPanel from "./AuthPanel";
import ChartPanel from "./ChartPanel";
import CommandSearch from "./CommandSearch";
import CompanyView from "./CompanyView";
import CryptoView from "./CryptoView";
import DataCenter from "./DataCenter";
import InstrumentHeader from "./InstrumentHeader";
import MarketTape from "./MarketTape";
import ProvenancePanel from "./ProvenancePanel";
import QuantLabView from "./QuantLabView";
import ResearchView from "./ResearchView";
import ScreenerView from "./ScreenerView";
import StatusBar from "./StatusBar";
import TopBar from "./TopBar";
import Watchlist from "./Watchlist";
import WorkspacePanel from "./WorkspacePanel";
import { api } from "@/lib/api";
import {
  hasBinanceRealtime,
  useBars,
  useBinanceTickers,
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

const SUB_MINUTE_INTERVALS = new Set(["10s", "15s", "45s"]);
const INTRADAY_INTERVALS = new Set(["1h", "15m", "5m", "1m", "45s", "15s", "10s"]);
const INTRADAY_RANGES = new Set(["1d", "5d"]);

type SearchIntent = "view" | "add";
type PanelFocus = "primary" | "secondary";

interface SecondaryPanel {
  enabled: boolean;
  symbol: string;
  interval: string;
  range: string;
}

const DEFAULT_SECONDARY: SecondaryPanel = {
  enabled: false,
  symbol: "SPY",
  interval: "5m",
  range: "1d",
};

function cleanSymbol(raw: string): string {
  return raw.trim().toUpperCase();
}

function normalizeRange(interval: string, range: string): string {
  if (SUB_MINUTE_INTERVALS.has(interval)) return "1d";
  if (INTRADAY_INTERVALS.has(interval)) {
    return INTRADAY_RANGES.has(range) ? range : "1d";
  }
  return INTRADAY_RANGES.has(range) ? "3mo" : range;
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
  // Intraday by default: the free equity feeds are delayed, but a 5-minute
  // series still updates through the session instead of showing one frozen
  // end-of-day bar. Crypto additionally gets the Binance WebSocket overlay.
  const [interval, setInterval] = usePersistentState<string>("klurien.interval.v2", "5m");
  const [range, setRange] = usePersistentState<string>("klurien.range.v2", "1d");
  const [storedRecent, setStoredRecent] = usePersistentState<string[]>(
    "klurien.recentSymbols.v1",
    [],
  );
  const [cryptoViewSymbol, setCryptoViewSymbol] = usePersistentState<string>(
    "klurien.cryptoViewSymbol.v1",
    "BTC-USD",
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchIntent, setSearchIntent] = useState<SearchIntent>("view");
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [live, setLive] = usePersistentState<boolean>("klurien.live.v1", true);
  const [authOpen, setAuthOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [dataCenterOpen, setDataCenterOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [apiKeysOpen, setApiKeysOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);

  const [storedSecondary, setStoredSecondary] = usePersistentState<SecondaryPanel>(
    "klurien.secondaryPanel.v1",
    DEFAULT_SECONDARY,
  );
  const [splitPct, setSplitPct] = usePersistentState<number>("klurien.splitPct.v1", 50);
  const [linkPanels, setLinkPanels] = usePersistentState<boolean>("klurien.linkPanels.v1", false);
  const [storedView, setStoredView] = usePersistentState<string>(
    "klurien.workspaceView.v2",
    "crypto",
  );
  const workspaceView: "crypto" | "market" | "company" | "screener" | "quant" | "research" =
    storedView === "market"
      ? "market"
      : storedView === "company"
        ? "company"
        : storedView === "screener"
          ? "screener"
          : storedView === "quant"
            ? "quant"
            : storedView === "research"
              ? "research"
              : "crypto";
  const [focusedPanel, setFocusedPanel] = useState<PanelFocus>("primary");
  const [draggingSplit, setDraggingSplit] = useState(false);
  const chartStackRef = useRef<HTMLDivElement | null>(null);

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

  const secondary = useMemo<SecondaryPanel>(() => {
    const raw = (storedSecondary ?? {}) as Partial<SecondaryPanel>;
    return {
      enabled: Boolean(raw.enabled),
      symbol:
        typeof raw.symbol === "string" && raw.symbol.trim()
          ? cleanSymbol(raw.symbol)
          : DEFAULT_SECONDARY.symbol,
      interval: typeof raw.interval === "string" ? raw.interval : DEFAULT_SECONDARY.interval,
      range: typeof raw.range === "string" ? raw.range : DEFAULT_SECONDARY.range,
    };
  }, [storedSecondary]);

  const updateSecondary = useCallback(
    (patch: Partial<SecondaryPanel>) => {
      setStoredSecondary((previous) => ({
        ...DEFAULT_SECONDARY,
        ...(previous && typeof previous === "object" ? previous : {}),
        ...patch,
      }));
    },
    [setStoredSecondary],
  );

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
      const targetIsSecondary = focusedPanel === "secondary" && secondary.enabled;
      if (targetIsSecondary) {
        updateSecondary({ symbol });
      } else {
        setStoredActive(symbol);
      }
      if (linkPanels && secondary.enabled) {
        if (targetIsSecondary) setStoredActive(symbol);
        else updateSecondary({ symbol });
      }
      setStoredRecent((previous) => {
        const list = Array.isArray(previous)
          ? previous.filter((item): item is string => typeof item === "string")
          : [];
        return [symbol, ...list.filter((item) => cleanSymbol(item) !== symbol)].slice(0, 8);
      });
    },
    [
      focusedPanel,
      linkPanels,
      secondary.enabled,
      setStoredActive,
      setStoredRecent,
      updateSecondary,
    ],
  );

  // Persisted preferences can be stale or contradictory (e.g. 15m + 3mo).
  // Normalise at read time instead of writing state from an effect.
  const effectiveRange = normalizeRange(interval, range);
  const secondaryRange = normalizeRange(secondary.interval, secondary.range);

  const panelBFocused = focusedPanel === "secondary" && secondary.enabled;
  const focusSymbol = panelBFocused ? secondary.symbol : active;

  const quoteSymbols = useMemo(() => {
    const ordered: string[] = [];
    const add = (value: string) => {
      const symbol = cleanSymbol(value);
      if (symbol && !ordered.includes(symbol)) ordered.push(symbol);
    };
    add(focusSymbol);
    if (secondary.enabled) add(secondary.symbol);
    add(active);
    watchlist.forEach(add);
    return ordered;
  }, [active, focusSymbol, secondary.enabled, secondary.symbol, watchlist]);

  const quotes = useQuotes(quoteSymbols, refreshTick);
  const realtime = useBinanceTickers(quoteSymbols);
  const bars = useBars(active, interval, effectiveRange, refreshTick, live);
  const secondaryBars = useBars(
    secondary.enabled ? secondary.symbol : "",
    secondary.interval,
    secondaryRange,
    refreshTick,
    live,
  );
  const focusBars = panelBFocused ? secondaryBars : bars;
  const health = useHealth(refreshTick);

  const activeQuote = quotes.bySymbol[focusSymbol.toUpperCase()];
  const activeRealtime = realtime.bySymbol[focusSymbol.toUpperCase()] ?? null;
  const panelAQuote = quotes.bySymbol[active.toUpperCase()] ?? null;
  const panelARealtime = realtime.bySymbol[active.toUpperCase()] ?? null;
  const secondaryQuote = secondary.enabled
    ? (quotes.bySymbol[secondary.symbol.toUpperCase()] ?? null)
    : null;
  const secondaryRealtime = secondary.enabled
    ? (realtime.bySymbol[secondary.symbol.toUpperCase()] ?? null)
    : null;
  const activeRealtimeStatus = hasBinanceRealtime(focusSymbol) ? realtime.status : "idle";
  const panelARealtimeStatus = hasBinanceRealtime(active) ? realtime.status : "idle";
  const secondaryRealtimeStatus =
    secondary.enabled && hasBinanceRealtime(secondary.symbol) ? realtime.status : "idle";
  const activeQuoteError = quotes.errors.find(
    (error) => error.symbol.toUpperCase() === focusSymbol.toUpperCase(),
  );
  const meta = focusBars.envelope?.meta ?? null;
  const inWatchlist = watchlist.includes(focusSymbol);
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
      case "api-keys":
        setApiKeysOpen(true);
        break;
      case "admin":
        setAdminOpen(true);
        break;
      case "company-view":
        setStoredView("company");
        break;
      case "crypto-view":
        setStoredView("crypto");
        break;
      case "market-view":
        setStoredView("market");
        break;
      case "quant-view":
        setStoredView("quant");
        break;
      case "research-view":
        setStoredView("research");
        break;
      case "split":
        if (secondary.enabled) {
          updateSecondary({ enabled: false });
          setFocusedPanel("primary");
        } else {
          updateSecondary({ enabled: true });
        }
        break;
      case "link":
        setLinkPanels((value) => !value);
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
      removeFromWatchlist(focusSymbol);
    } else {
      addToWatchlist(focusSymbol);
    }
  }, [addToWatchlist, focusSymbol, inWatchlist, removeFromWatchlist]);

  const changeInterval = useCallback(
    (next: string) => {
      setRange(normalizeRange(next, range));
      setInterval(next);
    },
    [range, setInterval, setRange],
  );

  const changeSecondaryInterval = useCallback(
    (next: string) => {
      updateSecondary({
        interval: next,
        range: normalizeRange(next, secondary.range),
      });
    },
    [secondary.range, updateSecondary],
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
    () => ({
      symbol: active,
      interval,
      range: effectiveRange,
      watchlist,
      secondary,
      splitPct,
      linkPanels,
      focusedPanel,
      workspaceView,
    }),
    [
      active,
      interval,
      effectiveRange,
      watchlist,
      secondary,
      splitPct,
      linkPanels,
      focusedPanel,
      workspaceView,
    ],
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
      if (layout.secondary && typeof layout.secondary === "object") {
        const source = layout.secondary as Record<string, unknown>;
        updateSecondary({
          enabled: Boolean(source.enabled),
          symbol: typeof source.symbol === "string" ? source.symbol : DEFAULT_SECONDARY.symbol,
          interval: typeof source.interval === "string" ? source.interval : DEFAULT_SECONDARY.interval,
          range: typeof source.range === "string" ? source.range : DEFAULT_SECONDARY.range,
        });
      }
      if (typeof layout.splitPct === "number") {
        setSplitPct(Math.min(75, Math.max(25, layout.splitPct)));
      }
      if (typeof layout.linkPanels === "boolean") setLinkPanels(layout.linkPanels);
      if (layout.workspaceView === "crypto") setStoredView("crypto");
      if (layout.workspaceView === "company") setStoredView("company");
      if (layout.workspaceView === "screener") setStoredView("screener");
      if (layout.workspaceView === "quant") setStoredView("quant");
      if (layout.workspaceView === "research") setStoredView("research");
      if (layout.workspaceView === "market") setStoredView("market");
      if (layout.focusedPanel === "secondary") setFocusedPanel("secondary");
      if (layout.focusedPanel === "primary") setFocusedPanel("primary");
    },
    [
      setInterval,
      setLinkPanels,
      setRange,
      setSplitPct,
      setStoredActive,
      setStoredView,
      setStoredWatchlist,
      updateSecondary,
    ],
  );

  useEffect(() => {
    if (!draggingSplit) return;
    const onMove = (event: PointerEvent) => {
      const element = chartStackRef.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0) return;
      const pct = ((event.clientX - rect.left) / rect.width) * 100;
      setSplitPct(Math.min(75, Math.max(25, Math.round(pct))));
    };
    const stop = () => setDraggingSplit(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
    };
  }, [draggingSplit, setSplitPct]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        Boolean(target?.isContentEditable);

      if (event.altKey && !typing) {
        if (event.key === "1") {
          event.preventDefault();
          setFocusedPanel("primary");
          return;
        }
        if (event.key === "2") {
          event.preventDefault();
          if (!secondary.enabled) updateSecondary({ enabled: true });
          setFocusedPanel("secondary");
          return;
        }
        if (event.key.toLowerCase() === "l") {
          event.preventDefault();
          setLinkPanels((value) => !value);
          return;
        }
      }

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
  }, [searchOpen, secondary.enabled, setLinkPanels, updateSecondary]);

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

      <MarketTape
        symbols={watchlist}
        quotes={quotes.bySymbol}
        selected={focusSymbol}
        onSelect={selectSymbol}
      />

      <main className="terminal-grid">
        <Watchlist
          symbols={watchlist}
          selected={focusSymbol}
          quotes={quotes}
          onSelect={selectSymbol}
          onRemove={removeFromWatchlist}
          onAdd={() => openSearch("add")}
          canAdd={watchlist.length < MAX_WATCHLIST}
        />

        <section className="workspace" aria-label="Market workspace">
          {workspaceView === "crypto" ? null : (
            <InstrumentHeader
              symbol={focusSymbol}
              bars={focusBars}
              quotes={quotes}
              quoteError={activeQuoteError}
              realtime={activeRealtime}
              realtimeStatus={activeRealtimeStatus}
              inWatchlist={inWatchlist}
              watchLimitReached={watchLimitReached}
              onToggleWatch={toggleWatch}
            />
          )}

          <div className="workspace-tabs" role="tablist" aria-label="Workspace modules">
            <button
              role="tab"
              aria-selected={workspaceView === "crypto"}
              className={`workspace-tab ${workspaceView === "crypto" ? "is-active" : ""}`}
              onClick={() => setStoredView("crypto")}
            >
              CRYPTO DESK
            </button>
            <button
              role="tab"
              aria-selected={workspaceView === "market"}
              className={`workspace-tab ${workspaceView === "market" ? "is-active" : ""}`}
              onClick={() => setStoredView("market")}
            >
              MARKET
            </button>
            <button
              role="tab"
              aria-selected={workspaceView === "company"}
              className={`workspace-tab ${workspaceView === "company" ? "is-active" : ""}`}
              onClick={() => setStoredView("company")}
            >
              COMPANY RESEARCH
            </button>
            <button
              role="tab"
              aria-selected={workspaceView === "screener"}
              className={`workspace-tab ${workspaceView === "screener" ? "is-active" : ""}`}
              onClick={() => setStoredView("screener")}
            >
              SCREENER
            </button>
            <button
              role="tab"
              aria-selected={workspaceView === "quant"}
              className={`workspace-tab ${workspaceView === "quant" ? "is-active" : ""}`}
              onClick={() => setStoredView("quant")}
            >
              QUANT LAB
            </button>
            <button
              role="tab"
              aria-selected={workspaceView === "research"}
              className={`workspace-tab ${workspaceView === "research" ? "is-active" : ""}`}
              onClick={() => setStoredView("research")}
            >
              RESEARCH LOG
            </button>
            <span className="workspace-tabs-note">
              {workspaceView === "crypto"
                ? "PUBLIC EXCHANGE WEBSOCKETS · VENUE-LEVEL TRUTH"
                : workspaceView === "company"
                  ? "SEC EDGAR · AS-REPORTED XBRL"
                  : workspaceView === "screener"
                    ? "STORED SEC UNIVERSE · NOT SEC-WIDE"
                    : workspaceView === "quant"
                      ? "DAILY BARS · PINNED SNAPSHOTS · NEXT-OPEN EXECUTION"
                      : workspaceView === "research"
                        ? "REPRODUCIBLE RUNS · HASHES"
                        : "DELAYED PUBLIC MARKET DATA"}
            </span>
          </div>

          {workspaceView === "crypto" ? (
            <CryptoView symbol={cryptoViewSymbol} onSymbolChange={setCryptoViewSymbol} />
          ) : workspaceView === "company" ? (
            <CompanyView
              key={focusSymbol}
              symbol={focusSymbol}
              signedIn={Boolean(session.user)}
              onRequestSignIn={() => setAuthOpen(true)}
            />
          ) : workspaceView === "screener" ? (
            <ScreenerView
              onOpenCompany={(next) => {
                setStoredActive(next);
                setStoredView("company");
              }}
            />
          ) : workspaceView === "quant" ? (
            <QuantLabView
              symbol={focusSymbol}
              signedIn={Boolean(session.user)}
              onRequestSignIn={() => setAuthOpen(true)}
              onOpenResearch={() => setStoredView("research")}
            />
          ) : workspaceView === "research" ? (
            <ResearchView
              symbol={focusSymbol}
              signedIn={Boolean(session.user)}
              onRequestSignIn={() => setAuthOpen(true)}
            />
          ) : (
            <>
          <div className="workspace-controls">
            <span className="workspace-controls-label">WORKSPACE</span>
            <button
              className={`workspace-control ${secondary.enabled ? "is-active" : ""}`}
              onClick={() => {
                if (secondary.enabled) {
                  updateSecondary({ enabled: false });
                  setFocusedPanel("primary");
                } else {
                  updateSecondary({ enabled: true });
                }
              }}
            >
              {secondary.enabled ? "CLOSE PANEL B" : "SPLIT VIEW"}
            </button>
            <button
              className={`workspace-control ${linkPanels ? "is-active" : ""}`}
              onClick={() => setLinkPanels((value) => !value)}
              disabled={!secondary.enabled}
              title="Keep both panels on the same instrument"
            >
              LINK SYMBOLS {linkPanels ? "ON" : "OFF"}
            </button>
            <span className="workspace-focus">
              FOCUS: PANEL {panelBFocused ? "B" : "A"} · <kbd>Alt</kbd>+<kbd>1</kbd>/<kbd>2</kbd>{" "}
              switch · <kbd>Alt</kbd>+<kbd>L</kbd> link
            </span>
          </div>

          <div
            ref={chartStackRef}
            className={`chart-stack ${secondary.enabled ? "is-split" : ""} ${
              draggingSplit ? "is-dragging" : ""
            }`}
            style={
              secondary.enabled
                ? { gridTemplateColumns: `${100 - splitPct}fr 6px ${splitPct}fr` }
                : undefined
            }
          >
            <ChartPanel
              symbol={active}
              interval={interval}
              range={effectiveRange}
              bars={bars}
              onIntervalChange={changeInterval}
              onRangeChange={setRange}
              onRefresh={refresh}
              live={live}
              onToggleLive={() => setLive((value) => !value)}
              allowSubMinute={bars.envelope?.meta.provider === "binance"}
              quote={panelAQuote}
              realtime={panelARealtime}
              realtimeStatus={panelARealtimeStatus}
              panelLabel="PANEL A · PRIMARY"
              focused={!panelBFocused}
              onFocus={() => setFocusedPanel("primary")}
            />
            {secondary.enabled ? (
              <>
                <div
                  className="panel-splitter"
                  role="separator"
                  aria-orientation="vertical"
                  aria-valuenow={splitPct}
                  aria-label="Resize chart panels"
                  onPointerDown={(event) => {
                    event.preventDefault();
                    setDraggingSplit(true);
                  }}
                />
                <ChartPanel
                  symbol={secondary.symbol}
                  interval={secondary.interval}
                  range={secondaryRange}
                  bars={secondaryBars}
                  onIntervalChange={changeSecondaryInterval}
                  onRangeChange={(next) => updateSecondary({ range: next })}
                  onRefresh={refresh}
                  live={live}
                  onToggleLive={() => setLive((value) => !value)}
                  allowSubMinute={secondaryBars.envelope?.meta.provider === "binance"}
                  quote={secondaryQuote}
                  realtime={secondaryRealtime}
                  realtimeStatus={secondaryRealtimeStatus}
                  panelLabel="PANEL B · COMPARISON"
                  focused={panelBFocused}
                  onFocus={() => setFocusedPanel("secondary")}
                  onClose={() => {
                    updateSecondary({ enabled: false });
                    setFocusedPanel("primary");
                  }}
                />
              </>
            ) : null}
          </div>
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
                <kbd>⌘K</kbd> / <kbd>Ctrl K</kbd> opens the command palette.{" "}
                <kbd>Alt</kbd>+<kbd>1</kbd>/<kbd>2</kbd> focuses a panel, <kbd>Alt</kbd>+<kbd>L</kbd>{" "}
                links their symbols. Watchlist clicks load into the focused panel.
              </p>
            </div>
          </div>
            </>
          )}
        </section>

        <ProvenancePanel symbol={focusSymbol} bars={focusBars} quote={activeQuote} />
      </main>

      <StatusBar
        health={health}
        meta={meta}
        barsError={focusBars.error}
        onOpenDataCenter={() => setDataCenterOpen(true)}
      />

      <CommandSearch
        key={searchOpen ? "search-open" : "search-closed"}
        open={searchOpen}
        signedIn={Boolean(session.user)}
        isAdmin={session.user?.role === "admin"}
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

      <ApiKeysPanel
        open={apiKeysOpen}
        signedIn={Boolean(session.user)}
        onClose={() => setApiKeysOpen(false)}
        onRequestSignIn={() => {
          setApiKeysOpen(false);
          setAuthOpen(true);
        }}
      />

      {session.user?.role === "admin" ? (
        <AdminPanel open={adminOpen} onClose={() => setAdminOpen(false)} />
      ) : null}

      <AlertsPanel
        open={alertsOpen}
        signedIn={Boolean(session.user)}
        defaultSymbol={focusSymbol}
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
