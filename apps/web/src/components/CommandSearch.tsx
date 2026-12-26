"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";

import { api, ApiError } from "@/lib/api";
import { assetLabel, assetTone } from "@/lib/format";
import { cachedBinanceCatalog, loadCryptoCatalog } from "@/lib/hooks";
import type { CryptoCatalogAsset, SearchHit } from "@/lib/types";

interface CommandSearchProps {
  open: boolean;
  signedIn: boolean;
  isAdmin: boolean;
  recentSymbols: string[];
  onClose: () => void;
  onSelect: (symbol: string) => void;
  onCommand: (commandId: string) => void;
}

interface Command {
  id: string;
  label: string;
  hint: string;
  keywords: string;
}

const BASE_COMMANDS: Command[] = [
  {
    id: "data-center",
    label: "Open Data Center",
    hint: "providers · capabilities · freshness · licenses",
    keywords: "data provider license health",
  },
  {
    id: "alerts",
    label: "Open Alerts",
    hint: "price and change rules · trigger history",
    keywords: "alert monitor notify",
  },
  {
    id: "workspaces",
    label: "Open Workspaces",
    hint: "save or load a layout",
    keywords: "layout workspace save",
  },
  {
    id: "account",
    label: "Account / Sign in",
    hint: "identity · sessions · registration",
    keywords: "login register auth account",
  },
  {
    id: "overview-view",
    label: "Open market overview",
    hint: "global stats, trending and top assets",
    keywords: "overview home market global cap dominance trending",
  },
  {
    id: "markets-view",
    label: "Open markets",
    hint: "ranked crypto universe, filters and pagination",
    keywords: "markets coins ranking screener all assets",
  },
  {
    id: "wallet-view",
    label: "Open wallet",
    hint: "public address, positions, orders and fills",
    keywords: "wallet account positions orders fills hyperliquid address",
  },
  {
    id: "crypto-view",
    label: "Open crypto desk",
    hint: "multi-venue spot prices and order book",
    keywords: "crypto bitcoin ethereum binance coinbase kraken orderbook depth",
  },
  {
    id: "market-view",
    label: "Open trading",
    hint: "chart, order ticket, positions and activity",
    keywords: "market trading trade chart price candles crypto ticket order",
  },
  {
    id: "quant-view",
    label: "Open Quant Lab",
    hint: "statistics, regression, risk and backtests",
    keywords: "quant lab statistics correlation regression volatility risk backtest simulation",
  },
  {
    id: "research-view",
    label: "Open research log",
    hint: "reproducible quantitative runs",
    keywords: "research reproducibility run quant experiment hash",
  },
  {
    id: "visuals-view",
    label: "Open visuals",
    hint: "every visual type for the active pair",
    keywords: "visuals charts gallery order book heatmap tape",
  },
  {
    id: "news-view",
    label: "Open news",
    hint: "publisher headlines with source lineage",
    keywords: "news headlines rss articles press",
  },
  {
    id: "learn-view",
    label: "Open learn",
    hint: "how the terminal and its data policies work",
    keywords: "learn guide glossary help documentation data policy",
  },
  {
    id: "toggle-watchlist",
    label: "Toggle watchlist panel",
    hint: "show or hide the side watchlist",
    keywords: "watchlist panel sidebar hide show",
  },
  {
    id: "toggle-ticket",
    label: "Toggle order ticket rail",
    hint: "show or hide the trading ticket and account rail",
    keywords: "ticket order rail trade hide show",
  },
  {
    id: "shortcuts",
    label: "Keyboard shortcuts",
    hint: "search, workspace jump and chart keys",
    keywords: "keyboard shortcuts keys hotkeys help reference",
  },
  {
    id: "split",
    label: "Toggle split chart",
    hint: "second panel for comparison",
    keywords: "panel split compare chart",
  },
  {
    id: "link",
    label: "Toggle panel symbol link",
    hint: "keep both panels on the same instrument",
    keywords: "link sync panel symbol",
  },
  {
    id: "refresh",
    label: "Refresh market data",
    hint: "quotes and the active chart",
    keywords: "reload update retry",
  },
];

const SIGN_OUT_COMMAND: Command = {
  id: "signout",
  label: "Sign out",
  hint: "revoke the current session",
  keywords: "logout session",
};

const API_KEYS_COMMAND: Command = {
  id: "api-keys",
  label: "Manage API keys",
  hint: "create or revoke programmatic credentials",
  keywords: "api key token bearer credential",
};

const ADMIN_COMMAND: Command = {
  id: "admin",
  label: "Open Admin Center",
  hint: "users · providers · fetch log",
  keywords: "admin operations users roles",
};

// Only pairs the terminal can actually chart and stream; crypto spot is the
// supported universe.
const QUICK_SYMBOLS = [
  "BTC-USD",
  "ETH-USD",
  "SOL-USD",
  "XRP-USD",
  "BNB-USD",
  "DOGE-USD",
  "ADA-USD",
  "AVAX-USD",
];

type Option =
  | { key: string; type: "command"; command: Command }
  | { key: string; type: "instrument"; hit: SearchHit }
  | { key: string; type: "recent"; symbol: string };

function catalogHit(asset: CryptoCatalogAsset): SearchHit {
  return {
    symbol: asset.symbol,
    name: `${asset.base} · ${Object.keys(asset.venues).length} venues`,
    asset_class: "crypto",
    exchange: "MULTI",
    currency: "USD",
    units: "price",
    provider: "catalog",
    in_catalog: true,
    score: 0,
  };
}

function matchesQuery(text: string, query: string): boolean {
  const haystack = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => haystack.includes(token));
}

type CommandGroup = "navigate" | "tools" | "account";

const COMMAND_GROUP_ORDER: Record<CommandGroup, number> = {
  navigate: 0,
  tools: 1,
  account: 2,
};

function commandGroup(command: Command): CommandGroup {
  if (command.id.endsWith("-view")) return "navigate";
  if (
    command.id === "account" ||
    command.id === "api-keys" ||
    command.id === "admin" ||
    command.id === "signout"
  ) {
    return "account";
  }
  return "tools";
}

function commandGroupLabel(group: CommandGroup): string {
  if (group === "navigate") return "Navigate";
  if (group === "account") return "Account";
  return "Tools";
}

function optionSection(option: Option): string {
  if (option.type === "command") return commandGroupLabel(commandGroup(option.command));
  if (option.type === "recent") return "Recent instruments";
  return "Instruments";
}

export default function CommandSearch({
  open,
  signedIn,
  isAdmin,
  recentSymbols,
  onClose,
  onSelect,
  onCommand,
}: CommandSearchProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchHit[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    // The input is part of the same commit as the dialog; focus immediately so
    // fast keyboard users do not lose the first characters.
    inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length === 0) return;
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      const [searchSettled, catalogSettled] = await Promise.allSettled([
        api.search(trimmed, controller.signal),
        loadCryptoCatalog(),
      ]);
      if (!active) return;

      const queryText = trimmed.toUpperCase();
      const catalog = [
        ...(catalogSettled.status === "fulfilled" ? catalogSettled.value : []),
        ...cachedBinanceCatalog(),
      ];
      const merged = new Map<string, SearchHit>();
      if (searchSettled.status === "fulfilled") {
        for (const hit of searchSettled.value.data.results) {
          if (hit.asset_class === "crypto") merged.set(hit.symbol.toUpperCase(), hit);
        }
      }
      for (const asset of catalog) {
        if (!asset.symbol.includes(queryText) && !asset.base.includes(queryText)) continue;
        if (!merged.has(asset.symbol)) merged.set(asset.symbol, catalogHit(asset));
      }
      const rank = (value: string) =>
        value === queryText || value.startsWith(`${queryText}-`)
          ? 0
          : value.startsWith(queryText)
            ? 1
            : 2;
      const ranked = Array.from(merged.values()).sort((left, right) => {
        const leftSymbol = left.symbol.toUpperCase();
        const rightSymbol = right.symbol.toUpperCase();
        return rank(leftSymbol) - rank(rightSymbol) || leftSymbol.localeCompare(rightSymbol);
      });

      const nextWarnings: string[] = [];
      if (searchSettled.status === "fulfilled") {
        nextWarnings.push(...searchSettled.value.meta.warnings);
      } else if (
        !(searchSettled.reason instanceof DOMException &&
        searchSettled.reason.name === "AbortError")
      ) {
        nextWarnings.push(
          searchSettled.reason instanceof ApiError
            ? searchSettled.reason.message
            : "Instrument search unavailable; showing the local crypto directory.",
        );
      }
      if (catalogSettled.status === "rejected") nextWarnings.push("Crypto directory unavailable.");
      setResults(ranked.slice(0, 30));
      setWarnings(nextWarnings);
      setActiveIndex(0);
      if (searchSettled.status === "rejected" && catalogSettled.status === "rejected") {
        setError(
          searchSettled.reason instanceof ApiError ? searchSettled.reason.message : "Search failed.",
        );
      }
      setLoading(false);
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, open]);

  const commands = useMemo(() => {
    const list = signedIn
      ? BASE_COMMANDS.filter((command) => command.id !== "account")
      : [...BASE_COMMANDS];
    if (signedIn) list.push(API_KEYS_COMMAND);
    if (isAdmin) list.push(ADMIN_COMMAND);
    if (signedIn) list.push(SIGN_OUT_COMMAND);
    return list
      .map((command, index) => ({ command, index }))
      .sort(
        (left, right) =>
          COMMAND_GROUP_ORDER[commandGroup(left.command)] -
            COMMAND_GROUP_ORDER[commandGroup(right.command)] || left.index - right.index,
      )
      .map((entry) => entry.command);
  }, [isAdmin, signedIn]);

  const hasQuery = query.trim().length > 0;
  const shownWarnings = hasQuery ? warnings : [];
  const shownError = hasQuery ? error : null;
  const shownLoading = hasQuery && loading;

  const options = useMemo<Option[]>(() => {
    const commandOptions: Option[] = commands
      .filter((command) => !hasQuery || matchesQuery(`${command.label} ${command.hint} ${command.keywords}`, query))
      .map((command) => ({ key: `cmd-${command.id}`, type: "command", command }));
    const instrumentOptions: Option[] = (hasQuery ? results : []).map((hit) => ({
      key: `sym-${hit.symbol}-${hit.provider}`,
      type: "instrument",
      hit,
    }));
    const recentOptions: Option[] = hasQuery
      ? []
      : recentSymbols.map((symbol) => ({ key: `recent-${symbol}`, type: "recent", symbol }));
    return [...commandOptions, ...instrumentOptions, ...recentOptions];
  }, [commands, hasQuery, query, recentSymbols, results]);

  if (!open) return null;

  const safeIndex = Math.min(activeIndex, Math.max(options.length - 1, 0));
  const activeOption = options[safeIndex];

  const choose = (symbol: string) => {
    onSelect(symbol);
    onClose();
  };

  const run = (option: Option) => {
    if (option.type === "command") {
      onCommand(option.command.id);
      onClose();
      return;
    }
    choose(option.type === "instrument" ? option.hit.symbol : option.symbol);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => (options.length ? (index + 1) % options.length : 0));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) =>
        options.length ? (index - 1 + options.length) % options.length : 0,
      );
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (hasQuery && activeOption) run(activeOption);
    }
  };

  const activeDescendant = activeOption
    ? activeOption.type === "instrument"
      ? `search-${activeOption.hit.symbol}`
      : activeOption.type === "command"
        ? `search-cmd-${activeOption.command.id}`
        : `search-recent-${activeOption.symbol}`
    : undefined;

  return (
    <div className="command-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="command-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Global command and instrument search"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-head">
          <span className="command-kicker">Search instruments &amp; commands</span>
          <button type="button" className="command-close" onClick={onClose} aria-label="Close search">
            Close ✕
          </button>
        </div>
        <div className="command-input-row">
          <span className="command-prompt" aria-hidden="true">
            &gt;
          </span>
          <input
            ref={inputRef}
            className="command-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Crypto pair, command or panel…"
            autoComplete="off"
            spellCheck={false}
            aria-controls="command-results"
            aria-activedescendant={activeDescendant}
          />
          {shownLoading ? <span className="command-loading">SCANNING</span> : null}
        </div>

        <div className="command-results" id="command-results" role="listbox">
          {query.trim().length === 0 ? (
            <div className="command-empty">
              <p className="command-hint">
                Search crypto instruments, run a command, or jump to a quick pair.
              </p>
              <div className="quick-symbols">
                {QUICK_SYMBOLS.map((symbol) => (
                  <button key={symbol} className="quick-symbol" onClick={() => choose(symbol)}>
                    {symbol}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {options.map((option, index) => {
            const previous = options[index - 1];
            const section = optionSection(option);
            const showSection = !previous || optionSection(previous) !== section;
            const active = index === safeIndex;
            return (
              <Fragment key={option.key}>
                {showSection ? <div className="command-section">{section}</div> : null}
                {option.type === "command" ? (
                  <button
                    id={`search-cmd-${option.command.id}`}
                    className={`command-result command-compact ${active ? "is-active" : ""}`}
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => run(option)}
                  >
                    <span className="command-glyph" aria-hidden="true">
                      ⌘
                    </span>
                    <span className="result-symbol">{option.command.label}</span>
                    <span className="result-name">{option.command.hint}</span>
                  </button>
                ) : option.type === "recent" ? (
                  <button
                    id={`search-recent-${option.symbol}`}
                    className={`command-result command-compact ${active ? "is-active" : ""}`}
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => run(option)}
                  >
                    <span className="command-glyph" aria-hidden="true">
                      ↺
                    </span>
                    <span className="result-symbol">{option.symbol}</span>
                    <span className="result-name">Recently viewed</span>
                  </button>
                ) : (
                  <button
                    id={`search-${option.hit.symbol}`}
                    className={`command-result ${active ? "is-active" : ""}`}
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => run(option)}
                  >
                    <span className={`asset-dot ${assetTone(option.hit.asset_class)}`} aria-hidden="true" />
                    <span className="result-symbol">{option.hit.symbol}</span>
                    <span className="result-name">{option.hit.name}</span>
                    <span className="result-class">{assetLabel(option.hit.asset_class)}</span>
                    <span className="result-exchange">{option.hit.exchange ?? "—"}</span>
                    <span className={`result-origin ${option.hit.in_catalog ? "is-local" : ""}`}>
                      {option.hit.in_catalog ? "CATALOG" : "EXTERNAL"}
                    </span>
                  </button>
                )}
              </Fragment>
            );
          })}

          {hasQuery && !shownLoading && options.length === 0 && !shownError ? (
            <div className="command-empty">
              <p className="command-hint">No instruments or commands matched “{query.trim()}”.</p>
            </div>
          ) : null}
          {shownError ? <div className="command-error">{shownError}</div> : null}
          {shownWarnings.map((warning) => (
            <div className="command-warning" key={warning}>
              {warning}
            </div>
          ))}
        </div>

        <div className="command-foot">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> navigate
          </span>
          <span>
            <kbd>↵</kbd> run
          </span>
          <span>
            <kbd>esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
