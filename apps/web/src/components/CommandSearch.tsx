"use client";

import { useEffect, useRef, useState } from "react";

import { api, ApiError } from "@/lib/api";
import { assetLabel, assetTone } from "@/lib/format";
import type { SearchHit } from "@/lib/types";

interface CommandSearchProps {
  open: boolean;
  onClose: () => void;
  onSelect: (symbol: string) => void;
}

const QUICK_SYMBOLS = ["AAPL", "MSFT", "NVDA", "SPY", "BTC-USD", "^GSPC", "EURUSD=X", "GC=F"];

export default function CommandSearch({ open, onClose, onSelect }: CommandSearchProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchHit[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length === 0) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const response = await api.search(trimmed, controller.signal);
        setResults(response.data.results);
        setWarnings(response.meta.warnings);
        setActiveIndex(0);
      } catch (caught) {
        if (caught instanceof DOMException && caught.name === "AbortError") return;
        setResults([]);
        setWarnings([]);
        setError(caught instanceof ApiError ? caught.message : "Search failed.");
      } finally {
        setLoading(false);
      }
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, open]);

  if (!open) return null;

  // State from a previous query can linger for a debounce tick; only the
  // results belonging to the current, non-empty query are displayed.
  const hasQuery = query.trim().length > 0;
  const shownResults = hasQuery ? results : [];
  const shownWarnings = hasQuery ? warnings : [];
  const shownError = hasQuery ? error : null;
  const shownLoading = hasQuery && loading;

  const choose = (symbol: string) => {
    onSelect(symbol);
    onClose();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(index + 1, Math.max(shownResults.length - 1, 0)));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const hit = shownResults[activeIndex];
      if (hit) choose(hit.symbol);
    }
  };

  return (
    <div className="command-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="command-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Instrument search"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-head">
          <span className="command-kicker">GLOBAL INSTRUMENT SEARCH</span>
          <button className="command-close" onClick={onClose} aria-label="Close search">
            ESC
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
            placeholder="Ticker, company, index, currency or future…"
            autoComplete="off"
            spellCheck={false}
            aria-controls="command-results"
            aria-activedescendant={shownResults[activeIndex] ? `search-${shownResults[activeIndex].symbol}` : undefined}
          />
          {shownLoading ? <span className="command-loading">SCANNING</span> : null}
        </div>

        <div className="command-results" id="command-results" role="listbox">
          {query.trim().length === 0 ? (
            <div className="command-empty">
              <p className="command-hint">
                Search the curated catalog and the external instrument directory.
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

          {shownResults.map((hit, index) => (
            <button
              key={`${hit.symbol}-${hit.provider}`}
              id={`search-${hit.symbol}`}
              className={`command-result ${index === activeIndex ? "is-active" : ""}`}
              role="option"
              aria-selected={index === activeIndex}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => choose(hit.symbol)}
            >
              <span className={`asset-dot ${assetTone(hit.asset_class)}`} aria-hidden="true" />
              <span className="result-symbol">{hit.symbol}</span>
              <span className="result-name">{hit.name}</span>
              <span className="result-class">{assetLabel(hit.asset_class)}</span>
              <span className="result-exchange">{hit.exchange ?? "—"}</span>
              <span className={`result-origin ${hit.in_catalog ? "is-local" : ""}`}>
                {hit.in_catalog ? "CATALOG" : "EXTERNAL"}
              </span>
            </button>
          ))}

          {hasQuery && !shownLoading && shownResults.length === 0 && !shownError ? (
            <div className="command-empty">
              <p className="command-hint">No instruments matched “{query.trim()}”.</p>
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
            <kbd>↵</kbd> open
          </span>
          <span>
            <kbd>esc</kbd> close
          </span>
          <span className="command-foot-note">Catalog first · external via provider</span>
        </div>
      </div>
    </div>
  );
}
