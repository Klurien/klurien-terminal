"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";

import AdminPanel from "./AdminPanel";
import AlertsPanel from "./AlertsPanel";
import ApiKeysPanel from "./ApiKeysPanel";
import AssetDrawer from "./AssetDrawer";
import AssistantPanel from "./AssistantPanel";
import AuthPanel from "./AuthPanel";
import ChartPanel from "./ChartPanel";
import ChartStatistics from "./ChartStatistics";
import CommandSearch from "./CommandSearch";
import CryptoView from "./CryptoView";
import DataCenter from "./DataCenter";
import MarketActivity from "./MarketActivity";
import MarketsView from "./MarketsView";
import NewsView from "./NewsView";
import OverviewView from "./OverviewView";
import InstrumentChip from "./InstrumentChip";
import InstrumentHeader from "./InstrumentHeader";
import LearnView from "./LearnView";
import MarketTape from "./MarketTape";
import ProvenancePanel, { type NewsLineageState } from "./ProvenancePanel";
import QuantLabView from "./QuantLabView";
import ResearchView from "./ResearchView";
import ShortcutsDialog from "./ShortcutsDialog";
import SideNav from "./SideNav";

import StatusBar from "./StatusBar";
import TopBar from "./TopBar";
import TradeRail from "./TradeRail";
import TradingVisuals from "./TradingVisuals";
import WalletView from "./WalletView";
import Watchlist from "./Watchlist";
import WorkspaceIcon from "./WorkspaceIcon";
import WorkspacePanel from "./WorkspacePanel";
import { api } from "@/lib/api";
import { useEnsureBookRecording } from "@/lib/bookmapRecorder";
import { PRIMARY_WORKSPACE_NAV, workspaceLabel } from "@/lib/workspaceNav";
import type { VenueTrade } from "@/lib/liveCandles";
import type { AssistantAction, VenueAccountEnvelope, VenueFill } from "@/lib/types";
import {
  CRYPTO_SYMBOLS,
  hasBinanceRealtime,
  useBars,
  useBinanceTickers,
  useBinanceTrades,
  useHealth,
  usePersistentState,
  useQuotes,
  useSession,
  tickerSourceLabel,
} from "@/lib/hooks";

const MAX_WATCHLIST = 12;
const KNOWN_CRYPTO = new Set(CRYPTO_SYMBOLS);

function isCryptoSymbol(symbol: string): boolean {
  return KNOWN_CRYPTO.has(symbol) || /^[A-Z0-9]{1,20}-USD$/.test(symbol);
}

const DEFAULT_WATCHLIST = [
  "BTC-USD",
  "ETH-USD",
  "SOL-USD",
  "XRP-USD",
  "ADA-USD",
  "DOGE-USD",
  "AVAX-USD",
  "LINK-USD",
];

const CHART_INTERVALS = new Set(["15s", "1m", "5m", "15m", "1h", "4h", "1d", "1wk"]);
const CHART_RANGES = new Set(["1h", "6h", "24h", "7d", "30d", "all"]);
// Navigation targets the assistant may propose. The server already drops
// anything else; this is the client-side second check.
const ASSISTANT_VIEWS = new Set([
  "overview",
  "markets",
  "crypto",
  "market",
  "wallet",
  "quant",
  "visuals",
  "research",
  "news",
  "learn",
]);
// Persisted values from earlier builds used provider ranges. Map them onto the
// visible-history vocabulary instead of silently changing the window.
const RANGE_ALIASES: Record<string, string> = {
  "1d": "24h",
  "5d": "7d",
  "1mo": "30d",
  "3mo": "30d",
  "6mo": "30d",
  ytd: "30d",
  "1y": "30d",
  "2y": "all",
  "5y": "all",
  "10y": "all",
  max: "all",
};

function normalizeInterval(interval: string): string {
  return CHART_INTERVALS.has(interval) ? interval : "5m";
}

function normalizeRange(range: string): string {
  if (CHART_RANGES.has(range)) return range;
  return RANGE_ALIASES[range] ?? "24h";
}

// Deep links. The URL names the visible workspace, active pair and chart
// window so any screen can be bookmarked or shared; `trading` is accepted as a
// friendlier alias for the internal `market` view.
const WORKSPACE_VIEW_IDS = new Set([
  "overview",
  "markets",
  "crypto",
  "market",
  "wallet",
  "quant",
  "visuals",
  "research",
  "news",
  "learn",
]);

const URL_VIEW_ALIASES: Record<string, string> = {
  trading: "market",
  trade: "market",
  desk: "crypto",
};

function viewFromUrlParam(value: string | null): string | null {
  if (!value) return null;
  const raw = value.trim().toLowerCase();
  const mapped = URL_VIEW_ALIASES[raw] ?? raw;
  return WORKSPACE_VIEW_IDS.has(mapped) ? mapped : null;
}

function viewToUrlParam(view: string): string {
  return view === "market" ? "trading" : view;
}

// Two-key workspace jump (`g` then the mapped letter).
const GO_TO_VIEWS: Record<string, string> = {
  o: "overview",
  m: "markets",
  t: "market",
  c: "crypto",
  w: "wallet",
  q: "quant",
  v: "visuals",
  r: "research",
  n: "news",
  l: "learn",
};

function applyUrlParams(params: URLSearchParams): {
  view: string | null;
  symbol: string | null;
  interval: string | null;
  range: string | null;
} {
  const view = viewFromUrlParam(params.get("view"));
  const rawSymbol = params.get("symbol");
  const symbol = rawSymbol && isCryptoSymbol(cleanSymbol(rawSymbol)) ? cleanSymbol(rawSymbol) : null;
  const rawInterval = params.get("interval");
  const interval = rawInterval && CHART_INTERVALS.has(rawInterval) ? rawInterval : null;
  const rawRange = params.get("range");
  const mappedRange = rawRange ? (RANGE_ALIASES[rawRange] ?? rawRange) : null;
  const range = mappedRange && CHART_RANGES.has(mappedRange) ? mappedRange : null;
  return { view, symbol, interval, range };
}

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
  symbol: "ETH-USD",
  interval: "5m",
  range: "24h",
};

function cleanSymbol(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * Drag-to-resize state for a side panel. `direction` is +1 when the handle is
 * on the panel's right edge and −1 when it is on the left edge. The value is
 * committed to persistence on pointer-up, not on every move.
 */
function useEdgeResize(
  initial: number,
  minimum: number,
  maximum: number,
  direction: 1 | -1,
  persist: (value: number) => void,
  axis: "x" | "y" = "x",
) {
  const [drag, setDrag] = useState<number | null>(null);
  const size = Math.min(maximum, Math.max(minimum, drag ?? initial));
  const clamp = useCallback(
    (value: number) => Math.min(maximum, Math.max(minimum, value)),
    [maximum, minimum],
  );
  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const start = axis === "x" ? event.clientX : event.clientY;
      const startSize = size;
      let latest = startSize;
      const onMove = (move: PointerEvent) => {
        const current = axis === "x" ? move.clientX : move.clientY;
        latest = clamp(startSize + direction * (current - start));
        setDrag(latest);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.classList.remove("is-resizing", "is-resizing-y");
        persist(latest);
        setDrag(null);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      document.body.classList.add("is-resizing");
      if (axis === "y") document.body.classList.add("is-resizing-y");
    },
    [axis, clamp, direction, persist, size],
  );
  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 48 : 16;
      const decreaseKey = axis === "x" ? "ArrowLeft" : "ArrowUp";
      const increaseKey = axis === "x" ? "ArrowRight" : "ArrowDown";
      let next: number | null = null;
      if (event.key === decreaseKey) next = clamp(size - step * direction);
      if (event.key === increaseKey) next = clamp(size + step * direction);
      if (event.key === "Home") next = minimum;
      if (event.key === "End") next = maximum;
      if (next == null) return;
      event.preventDefault();
      persist(next);
    },
    [axis, clamp, direction, maximum, minimum, persist, size],
  );
  return { size, onPointerDown, onKeyDown };
}

const NO_EXECUTIONS: VenueFill[] = [];

export default function Terminal() {
  const [storedWatchlist, setStoredWatchlist] = usePersistentState<string[]>(
    "klurien.watchlist.v2",
    DEFAULT_WATCHLIST,
  );
  const [storedActive, setStoredActive] = usePersistentState<string>(
    "klurien.activeSymbol.v2",
    "BTC-USD",
  );
  // Intraday by default: the free equity feeds are delayed, but a 5-minute
  // series still updates through the session instead of showing one frozen
  // end-of-day bar. Crypto additionally gets the venue WebSocket overlay
  // (Binance, with Coinbase/Kraken fallback when Binance is unavailable).
  const [storedInterval, setInterval] = usePersistentState<string>("klurien.interval.v2", "5m");
  const interval = normalizeInterval(storedInterval);
  const [storedRange, setRange] = usePersistentState<string>("klurien.range.v2", "24h");
  const range = normalizeRange(storedRange);
  const [tradeRailOpen, setTradeRailOpen] = usePersistentState<boolean>(
    "klurien.tradeRail.v1",
    true,
  );
  const [storedWatchWidth, setWatchWidth] = usePersistentState<number>(
    "klurien.watchlistWidth.v1",
    252,
  );
  const [storedRailWidth, setRailWidth] = usePersistentState<number>(
    "klurien.tradeRailWidth.v1",
    300,
  );
  const watchResize = useEdgeResize(storedWatchWidth, 200, 420, 1, setWatchWidth);
  const railResize = useEdgeResize(storedRailWidth, 280, 520, -1, setRailWidth);
  // Lineage is an on-demand inspector, not a docked column: it never takes
  // space away from the chart, news or research workspace and starts closed
  // on every load.
  const [lineageMode, setLineageMode] = useState<"series" | "news" | null>(null);
  const [newsLineage, setNewsLineage] = useState<NewsLineageState | null>(null);
  const [venueAccount, setVenueAccount] = useState<VenueAccountEnvelope["data"] | null>(null);
  const handleAccountSnapshot = useCallback(
    (snapshot: VenueAccountEnvelope["data"] | null) => setVenueAccount(snapshot),
    [],
  );
  const executionsByCoin = useMemo(() => {
    const byCoin: Record<string, VenueFill[]> = {};
    for (const fill of venueAccount?.fills.fills ?? []) {
      const coin = fill.coin?.toUpperCase();
      if (!coin) continue;
      (byCoin[coin] ??= []).push(fill);
    }
    return byCoin;
  }, [venueAccount]);
  const executionsFor = useCallback(
    (chartSymbol: string) => {
      const base = chartSymbol.split(/[-/]/)[0]?.toUpperCase() ?? "";
      return executionsByCoin[base] ?? NO_EXECUTIONS;
    },
    [executionsByCoin],
  );
  const positionFor = useCallback(
    (chartSymbol: string) => {
      const base = chartSymbol.split(/[-/]/)[0]?.toUpperCase();
      const found = venueAccount?.perps.state.assetPositions?.find(
        ({ position }) => position.coin.toUpperCase() === base,
      );
      if (!found) return null;
      return {
        coin: found.position.coin,
        szi: found.position.szi,
        entryPx: found.position.entryPx ?? null,
        liquidationPx: found.position.liquidationPx ?? null,
      };
    },
    [venueAccount],
  );
  const [focusTrade, setFocusTrade] = useState<VenueTrade | null>(null);
  const [chartFocus, setChartFocus] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [storedRecent, setStoredRecent] = usePersistentState<string[]>(
    "klurien.recentSymbols.v1",
    [],
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchIntent, setSearchIntent] = useState<SearchIntent>("view");
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [live, setLive] = usePersistentState<boolean>("klurien.live.v1", true);
  const [watchlistOpen, setWatchlistOpen] = usePersistentState<boolean>(
    "klurien.watchlistPanel.v1",
    true,
  );
  const [authOpen, setAuthOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [dataCenterOpen, setDataCenterOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [apiKeysOpen, setApiKeysOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [assetId, setAssetId] = useState<string | null>(null);

  const [storedSecondary, setStoredSecondary] = usePersistentState<SecondaryPanel>(
    "klurien.secondaryPanel.v1",
    DEFAULT_SECONDARY,
  );
  const [splitPct, setSplitPct] = usePersistentState<number>("klurien.splitPct.v1", 50);
  const [linkPanels, setLinkPanels] = usePersistentState<boolean>("klurien.linkPanels.v1", false);
  const [storedView, setStoredView] = usePersistentState<string>(
    "klurien.workspaceView.v3",
    "overview",
  );
  const workspaceView:
    | "overview"
    | "markets"
    | "crypto"
    | "market"
    | "wallet"
    | "quant"
    | "visuals"
    | "research"
    | "news"
    | "learn" =
    storedView === "markets"
      ? "markets"
      : storedView === "crypto"
        ? "crypto"
        : storedView === "market"
          ? "market"
          : storedView === "wallet"
            ? "wallet"
            : storedView === "quant"
              ? "quant"
              : storedView === "visuals"
                ? "visuals"
                : storedView === "research"
                  ? "research"
                  : storedView === "news"
                    ? "news"
                    : storedView === "learn"
                      ? "learn"
                      : "overview";
  const [focusedPanel, setFocusedPanel] = useState<PanelFocus>("primary");
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [urlReady, setUrlReady] = useState(false);
  const chartStackRef = useRef<HTMLDivElement | null>(null);
  const moreNavRef = useRef<HTMLDetailsElement | null>(null);
  const pendingGoRef = useRef(0);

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
    const cryptoOnly = sanitized.filter(isCryptoSymbol);
    if (sanitized.length > 0 && cryptoOnly.length === 0) return DEFAULT_WATCHLIST;
    return cryptoOnly.slice(0, MAX_WATCHLIST);
  }, [storedWatchlist]);

  const active =
    typeof storedActive === "string" &&
    storedActive.trim() &&
    isCryptoSymbol(storedActive.trim().toUpperCase())
      ? storedActive.trim().toUpperCase()
      : "BTC-USD";

  const secondary = useMemo<SecondaryPanel>(() => {
    const raw = (storedSecondary ?? {}) as Partial<SecondaryPanel>;
    return {
      enabled: Boolean(raw.enabled),
      symbol:
        typeof raw.symbol === "string" &&
        raw.symbol.trim() &&
        isCryptoSymbol(cleanSymbol(raw.symbol))
          ? cleanSymbol(raw.symbol)
          : DEFAULT_SECONDARY.symbol,
      interval: normalizeInterval(
        typeof raw.interval === "string" ? raw.interval : DEFAULT_SECONDARY.interval,
      ),
      range: normalizeRange(typeof raw.range === "string" ? raw.range : DEFAULT_SECONDARY.range),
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
      if (!symbol || seen.has(symbol) || !isCryptoSymbol(symbol)) continue;
      seen.add(symbol);
      output.push(symbol);
    }
    return output.slice(0, 8);
  }, [storedRecent]);

  const selectSymbol = useCallback(
    (raw: string) => {
      const symbol = cleanSymbol(raw);
      if (!symbol || !isCryptoSymbol(symbol)) return;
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
  const effectiveRange = range;
  const secondaryRange = secondary.range;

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
  // One aggregate-trade stream feeds both the chart markers and the tape.
  const trades = useBinanceTrades(active);
  // Keep the forward full-depth book recording running for the active pair
  // even while the Visuals panel is closed; it does not re-render this shell.
  useEnsureBookRecording(active);
  // The Crypto Desk has no candlestick panel, so do not spend an OHLCV
  // request (or a provider fallback chain) on a hidden chart.
  const bars = useBars(
    workspaceView === "crypto" ||
    workspaceView === "overview" ||
    workspaceView === "markets" ||
    workspaceView === "visuals" ||
    workspaceView === "wallet"
      ? ""
      : active,
    interval,
    effectiveRange,
    refreshTick,
    live,
  );
  const secondaryBars = useBars(
    workspaceView === "market" && secondary.enabled ? secondary.symbol : "",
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
  const tradePrice = panelARealtime?.price ?? panelAQuote?.data.price ?? null;
  const tradePriceSource = panelARealtime
    ? `${tickerSourceLabel(panelARealtime.source)} WS`
    : panelAQuote
      ? panelAQuote.meta.provider.toUpperCase()
      : null;
  const tradeAt = panelARealtime?.at ?? (panelAQuote ? Date.parse(panelAQuote.meta.retrieved_at) : null);
  const secondaryQuote = secondary.enabled
    ? (quotes.bySymbol[secondary.symbol.toUpperCase()] ?? null)
    : null;
  const secondaryRealtime = secondary.enabled
    ? (realtime.bySymbol[secondary.symbol.toUpperCase()] ?? null)
    : null;
  const activeRealtimeStatus =
    activeRealtime || hasBinanceRealtime(focusSymbol) ? realtime.status : "idle";
  const panelARealtimeStatus =
    panelARealtime || hasBinanceRealtime(active) ? realtime.status : "idle";
  const secondaryRealtimeStatus =
    secondary.enabled && (secondaryRealtime || hasBinanceRealtime(secondary.symbol))
      ? realtime.status
      : "idle";
  const activeQuoteError = quotes.errors.find(
    (error) => error.symbol.toUpperCase() === focusSymbol.toUpperCase(),
  );
  const panelAQuoteError = quotes.errors.find(
    (error) => error.symbol.toUpperCase() === active.toUpperCase(),
  );
  const meta = focusBars.envelope?.meta ?? null;
  const inWatchlist = watchlist.includes(focusSymbol);
  const watchLimitReached = !inWatchlist && watchlist.length >= MAX_WATCHLIST;

  const refresh = useCallback(() => setRefreshTick((tick) => tick + 1), []);
  const closeLineage = useCallback(() => setLineageMode(null), []);
  const handleLogout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // The local session state is refreshed regardless.
    }
    session.refresh();
  }, [session]);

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
      case "overview-view":
        setStoredView("overview");
        break;
      case "markets-view":
        setStoredView("markets");
        break;
      case "crypto-view":
        setStoredView("crypto");
        break;
      case "market-view":
        setStoredView("market");
        break;
      case "wallet-view":
        setStoredView("wallet");
        break;
      case "quant-view":
        setStoredView("quant");
        break;
      case "research-view":
        setStoredView("research");
        break;
      case "visuals-view":
        setStoredView("visuals");
        break;
      case "news-view":
        setStoredView("news");
        break;
      case "learn-view":
        setStoredView("learn");
        break;
      case "toggle-watchlist":
        setWatchlistOpen((value) => !value);
        break;
      case "toggle-ticket":
        setTradeRailOpen((value) => !value);
        break;
      case "shortcuts":
        setShortcutsOpen(true);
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
      if (!symbol || !isCryptoSymbol(symbol)) return;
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
      setInterval(normalizeInterval(next));
    },
    [setInterval],
  );

  const changeSecondaryInterval = useCallback(
    (next: string) => {
      updateSecondary({ interval: normalizeInterval(next) });
    },
    [updateSecondary],
  );

  // Deep links: read the query string once after persisted preferences hydrate
  // (URL values win), then keep the address bar in sync with the visible
  // workspace, active pair and chart window.
  useEffect(() => {
    const { view, symbol, interval: urlInterval, range: urlRange } = applyUrlParams(
      new URLSearchParams(window.location.search),
    );
    if (view) setStoredView(view);
    if (symbol) setStoredActive(symbol);
    if (urlInterval) setInterval(urlInterval);
    if (urlRange) setRange(urlRange);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- URL params are only readable after hydration and must override persisted preferences
    setUrlReady(true);
  }, [setInterval, setRange, setStoredActive, setStoredView]);

  useEffect(() => {
    if (!urlReady) return;
    const params = new URLSearchParams();
    if (workspaceView !== "overview") params.set("view", viewToUrlParam(workspaceView));
    params.set("symbol", active);
    if (interval !== "5m") params.set("interval", interval);
    if (effectiveRange !== "24h") params.set("range", effectiveRange);
    const nextUrl = `${window.location.pathname}?${params.toString()}`;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl !== currentUrl) {
      window.history.replaceState(window.history.state, "", nextUrl);
    }
    document.title = `${active} · ${workspaceLabel(workspaceView)} · Klurien Terminal`;
  }, [urlReady, workspaceView, active, interval, effectiveRange]);

  // Browser back/forward between deep links applies the URL state again.
  useEffect(() => {
    if (!urlReady) return;
    const onPopState = () => {
      const next = applyUrlParams(new URLSearchParams(window.location.search));
      if (next.view) setStoredView(next.view);
      if (next.symbol) setStoredActive(next.symbol);
      if (next.interval) setInterval(next.interval);
      if (next.range) setRange(next.range);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [urlReady, setInterval, setRange, setStoredActive, setStoredView]);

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
      if (layout.workspaceView === "overview") setStoredView("overview");
      if (layout.workspaceView === "markets") setStoredView("markets");
      if (layout.workspaceView === "crypto") setStoredView("crypto");
      if (layout.workspaceView === "wallet") setStoredView("wallet");
      if (layout.workspaceView === "quant") setStoredView("quant");
      if (layout.workspaceView === "visuals") setStoredView("visuals");
      if (layout.workspaceView === "research") setStoredView("research");
      if (layout.workspaceView === "news") setStoredView("news");
      if (layout.workspaceView === "learn") setStoredView("learn");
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
      if (event.key === "Escape" && chartFocus) {
        setChartFocus(false);
        return;
      }
      if (event.key === "Escape" && searchOpen) {
        setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chartFocus, searchOpen, secondary.enabled, setLinkPanels, updateSecondary]);

  // `?` opens the shortcut reference and `g` followed by a mapped letter
  // switches workspace. Both are ignored while typing or while an overlay is
  // open so a dialog can never be navigated out from under the user.
  useEffect(() => {
    const overlayOpen =
      navOpen ||
      searchOpen ||
      authOpen ||
      workspaceOpen ||
      alertsOpen ||
      dataCenterOpen ||
      apiKeysOpen ||
      adminOpen ||
      assistantOpen ||
      shortcutsOpen;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        Boolean(target?.isContentEditable);
      if (typing || event.metaKey || event.ctrlKey || event.altKey || overlayOpen) return;
      if (event.key === "?") {
        event.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      const key = event.key.toLowerCase();
      const now = Date.now();
      if (key === "g") {
        pendingGoRef.current = now;
        return;
      }
      if (pendingGoRef.current && now - pendingGoRef.current < 1_500) {
        pendingGoRef.current = 0;
        const destination = GO_TO_VIEWS[key];
        if (destination) {
          event.preventDefault();
          setStoredView(destination);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    adminOpen,
    alertsOpen,
    apiKeysOpen,
    assistantOpen,
    authOpen,
    dataCenterOpen,
    navOpen,
    searchOpen,
    setStoredView,
    shortcutsOpen,
    workspaceOpen,
  ]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const handleAssistantAction = useCallback(
    (action: AssistantAction) => {
      if (action.type === "open_view") {
        if (ASSISTANT_VIEWS.has(action.view)) setStoredView(action.view);
      } else {
        setStoredActive(cleanSymbol(action.symbol));
        setStoredView("market");
      }
      setAssistantOpen(false);
    },
    [setStoredActive, setStoredView],
  );

  // Keep the active module visible in the horizontally scrollable tab strip.
  useEffect(() => {
    document
      .querySelector<HTMLElement>(".workspace-tab.is-active")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [workspaceView]);

  return (
    <div className="terminal-shell">
      <TopBar
        user={session.user}
        sessionLoading={session.loading}
        watchlistOpen={watchlistOpen}
        navOpen={navOpen}
        onToggleNav={() => setNavOpen((value) => !value)}
        onToggleWatchlist={() => setWatchlistOpen((value) => !value)}
        onOpenSearch={() => openSearch("view")}
        onOpenAuth={() => setAuthOpen(true)}
        onOpenWorkspaces={() => setWorkspaceOpen(true)}
        onOpenAlerts={() => setAlertsOpen(true)}
        onOpenAssistant={() => setAssistantOpen((value) => !value)}
        onLogout={() => void handleLogout()}
      />

      <SideNav
        open={navOpen}
        currentView={workspaceView}
        signedIn={Boolean(session.user)}
        userName={session.user?.display_name ?? null}
        isAdmin={session.user?.role === "admin"}
        watchlistOpen={watchlistOpen}
        onClose={() => setNavOpen(false)}
        onSelectView={(view) => setStoredView(view)}
        onOpenSearch={() => openSearch("view")}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onToggleWatchlist={() => setWatchlistOpen((value) => !value)}
        onOpenAlerts={() => setAlertsOpen(true)}
        onOpenWorkspaces={() => setWorkspaceOpen(true)}
        onOpenAssistant={() => setAssistantOpen(true)}
        onOpenDataCenter={() => setDataCenterOpen(true)}
        onOpenApiKeys={() => setApiKeysOpen(true)}
        onOpenAdmin={session.user?.role === "admin" ? () => setAdminOpen(true) : undefined}
        onOpenAuth={() => setAuthOpen(true)}
        onLogout={() => void handleLogout()}
      />

      <MarketTape
        symbols={watchlist}
        quotes={quotes.bySymbol}
        realtime={realtime.bySymbol}
        selected={focusSymbol}
        onSelect={selectSymbol}
      />

      <main
        className="terminal-grid"
        data-watchlist={watchlistOpen}
        style={
          {
            "--layout-watch-w": `${watchResize.size}px`,
          } as CSSProperties
        }
      >
        {watchlistOpen ? (
          <Watchlist
            symbols={watchlist}
            selected={focusSymbol}
            quotes={quotes}
            realtime={realtime.bySymbol}
            onSelect={selectSymbol}
            onRemove={removeFromWatchlist}
            onAdd={() => openSearch("add")}
            canAdd={watchlist.length < MAX_WATCHLIST}
            onResizeStart={watchResize.onPointerDown}
            onResizeKeyDown={watchResize.onKeyDown}
          />
        ) : null}

        <section
          className={`workspace ${workspaceView === "market" ? "workspace-trade" : ""} ${
            chartFocus ? "is-chart-focus" : ""
          }`}
          data-view={workspaceView}
          aria-label="Market workspace"
        >
          <div className="workspace-tabs" role="tablist" aria-label="Workspace modules">
            {PRIMARY_WORKSPACE_NAV.map((item) => (
              <button
                key={item.id}
                role="tab"
                aria-selected={workspaceView === item.id}
                className={`workspace-tab ${workspaceView === item.id ? "is-active" : ""}`}
                onClick={() => setStoredView(item.id)}
              >
                <WorkspaceIcon id={item.id} />
                <span>{item.label}</span>
              </button>
            ))}
            <details className="workspace-more" ref={moreNavRef}>
              <summary
                className={`workspace-more-trigger ${workspaceView === "learn" ? "is-active" : ""}`}
                title="More modules"
              >
                More
              </summary>
              <div className="workspace-more-menu" role="menu" aria-label="More modules">
                <button
                  role="menuitem"
                  className={workspaceView === "learn" ? "is-active" : ""}
                  onClick={() => {
                    setStoredView("learn");
                    moreNavRef.current?.removeAttribute("open");
                  }}
                >
                  Learn
                  <small>How the terminal and its data policies work</small>
                </button>
                <button
                  role="menuitem"
                  onClick={() => {
                    setShortcutsOpen(true);
                    moreNavRef.current?.removeAttribute("open");
                  }}
                >
                  Keyboard shortcuts
                  <small>Search, workspace jump and chart panels</small>
                </button>
              </div>
            </details>
            <button
              role="tab"
              aria-selected={workspaceView === "learn"}
              className={`workspace-tab workspace-tab-mobile ${
                workspaceView === "learn" ? "is-active" : ""
              }`}
              onClick={() => setStoredView("learn")}
            >
              <WorkspaceIcon id="learn" />
              <span>Learn</span>
            </button>
            <div className="workspace-tab-tail">
              <InstrumentChip
                symbol={active}
                quote={panelAQuote}
                realtime={panelARealtime}
                realtimeStatus={panelARealtimeStatus}
                quoteError={panelAQuoteError ?? null}
                onOpen={() => setStoredView("market")}
              />
            </div>
          </div>

          {workspaceView === "market" ? (
            <div className="trade-subbar" aria-label="Trading workspace controls">
              <div className="trade-subbar-group">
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
                  aria-pressed={secondary.enabled}
                >
                  {secondary.enabled ? "Close split" : "Split view"}
                </button>
                <button
                  className={`workspace-control ${linkPanels ? "is-active" : ""}`}
                  onClick={() => setLinkPanels((value) => !value)}
                  disabled={!secondary.enabled}
                  aria-pressed={linkPanels}
                  title="Keep both panels on the same instrument"
                >
                  Link {linkPanels ? "on" : "off"}
                </button>
                <button
                  className={`workspace-control ${tradeRailOpen ? "is-active" : ""}`}
                  onClick={() => setTradeRailOpen((value) => !value)}
                  aria-pressed={tradeRailOpen}
                  title="Show or hide the order ticket and account rail"
                >
                  Ticket
                </button>
                <span
                  className="workspace-focus"
                  title="Alt+1 / Alt+2 switches the focused panel; Alt+L toggles symbol linking"
                >
                  Panel {panelBFocused ? "B" : "A"} · Alt+1/2
                </span>
              </div>
              <div className="trade-subbar-group">
                <button
                  className="workspace-control"
                  onClick={() => setLineageMode("series")}
                  title="Inspect provider, quality and licensing metadata for this series"
                >
                  Data lineage
                </button>
              </div>
            </div>
          ) : null}

          {workspaceView === "market" ? (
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
          ) : null}

          {workspaceView === "overview" ? (
            <OverviewView
              onOpenAsset={(row) => {
                if (row.id) setAssetId(row.id);
              }}
              onOpenMarkets={() => setStoredView("markets")}
              watchlist={watchlist}
              watchlistOpen={watchlistOpen}
              onSelectSymbol={selectSymbol}
            />
          ) : workspaceView === "markets" ? (
            <MarketsView
              onOpenAsset={(row) => {
                if (row.id) setAssetId(row.id);
              }}
            />
          ) : workspaceView === "crypto" ? (
            <CryptoView symbol={active} onSymbolChange={selectSymbol} />
          ) : workspaceView === "wallet" ? (
            <WalletView
              signedIn={Boolean(session.user)}
              onRequestSignIn={() => setAuthOpen(true)}
            />
          ) : workspaceView === "quant" ? (
            <QuantLabView
              symbol={focusSymbol}
              bars={bars}
              signedIn={Boolean(session.user)}
              onRequestSignIn={() => setAuthOpen(true)}
              onOpenResearch={() => setStoredView("research")}
            />
          ) : workspaceView === "visuals" ? (
            <section className="visuals-page" aria-label="Visualization gallery">
              <header className="view-head">
                <div>
                  <h2>Visuals</h2>
                  <p>Every audited representation of the active pair.</p>
                </div>
                <div className="view-provenance">
                  <div className="provenance-line">
                    <span className="source-pill">Live chart context</span>
                    <span>Active pair · not a pinned snapshot</span>
                  </div>
                </div>
              </header>
              <div className="visuals-page-body">
                <TradingVisuals
                  symbol={active}
                  interval={interval}
                  range={effectiveRange}
                  symbols={watchlist}
                  onSelectSymbol={selectSymbol}
                />
              </div>
            </section>
          ) : workspaceView === "research" ? (
            <ResearchView
              symbol={focusSymbol}
              signedIn={Boolean(session.user)}
              onRequestSignIn={() => setAuthOpen(true)}
            />
          ) : workspaceView === "news" ? (
            <NewsView
              onInspect={(state) => {
                setNewsLineage(state);
                setLineageMode("news");
              }}
            />
          ) : workspaceView === "learn" ? (
            <LearnView />
          ) : (
            <div
              className={`trade-layout ${tradeRailOpen ? "" : "is-rail-closed"}`}
              style={{ "--trade-rail-w": `${railResize.size}px` } as CSSProperties}
            >
              {tradeRailOpen ? (
                <TradeRail
                  symbol={active}
                  price={tradePrice}
                  priceSource={tradePriceSource}
                  at={tradeAt}
                  signedIn={Boolean(session.user)}
                  onRequestSignIn={() => setAuthOpen(true)}
                  onOpenWallet={() => setStoredView("wallet")}
                  onResizeStart={railResize.onPointerDown}
                  onResizeKeyDown={railResize.onKeyDown}
                  onAccountSnapshot={handleAccountSnapshot}
                  onSelectSymbol={selectSymbol}
                />
              ) : null}
              <div className="trade-chart-area">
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
              trades={trades.trades}
              tradesStatus={trades.status}
              focusTrade={focusTrade}
              panelLabel={secondary.enabled ? "Primary chart" : undefined}
              focused={!panelBFocused}
              onFocus={() => setFocusedPanel("primary")}
              chartFocus={chartFocus}
              position={positionFor(active)}
              executions={executionsFor(active)}
              onToggleFocus={() => setChartFocus((value) => !value)}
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
                  panelLabel="Comparison"
                  focused={panelBFocused}
                  onFocus={() => setFocusedPanel("secondary")}
                  position={positionFor(secondary.symbol)}
                  executions={executionsFor(secondary.symbol)}
                  chartFocus={chartFocus}
                  onToggleFocus={() => setChartFocus((value) => !value)}
                  onClose={() => {
                    updateSecondary({ enabled: false });
                    setFocusedPanel("primary");
                  }}
                />
              </>
            ) : null}
          </div>
          <MarketActivity
            symbol={active}
            trades={trades.trades}
            tradesStatus={trades.status}
            tradesDetail={trades.detail}
            onSelectTrade={setFocusTrade}
            performance={venueAccount?.performance ?? null}
            signedIn={Boolean(session.user)}
            network={venueAccount?.network ?? "testnet"}
            onRequestSignIn={() => setAuthOpen(true)}
            statistics={
              <ChartStatistics
                symbol={active}
                bars={bars}
                realtime={panelARealtime}
                realtimeStatus={panelARealtimeStatus}
                interval={interval}
                range={effectiveRange}
              />
            }
            visuals={
              <TradingVisuals
                symbol={active}
                interval={interval}
                range={effectiveRange}
                symbols={watchlist}
                onSelectSymbol={selectSymbol}
              />
            }
          />
              </div>
            </div>
          )}
        </section>
      </main>

      {lineageMode ? (
        <ProvenancePanel
          symbol={focusSymbol}
          bars={focusBars}
          quote={activeQuote}
          mode={lineageMode}
          news={newsLineage}
          onClose={closeLineage}
        />
      ) : null}

      <StatusBar
        health={health}
        meta={meta}
        barsError={focusBars.error}
        onOpenDataCenter={() => setDataCenterOpen(true)}
      />

      <AssistantPanel
        open={assistantOpen}
        signedIn={Boolean(session.user)}
        context={{ view: workspaceView, symbol: focusSymbol }}
        onClose={() => setAssistantOpen(false)}
        onRequestSignIn={() => {
          setAssistantOpen(false);
          setAuthOpen(true);
        }}
        onAction={handleAssistantAction}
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

      <AssetDrawer
        assetId={assetId}
        onClose={() => setAssetId(null)}
        onOpenChart={(symbol) => {
          selectSymbol(symbol);
          setStoredView("market");
          setAssetId(null);
        }}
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

      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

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
