"use client";

import { useEffect, useRef, useState } from "react";

import { useClock } from "@/lib/hooks";
import type { User } from "@/lib/types";

interface TopBarProps {
  user: User | null;
  sessionLoading: boolean;
  watchlistOpen: boolean;
  onToggleWatchlist: () => void;
  onOpenSearch: () => void;
  onOpenAuth: () => void;
  onOpenWorkspaces: () => void;
  onOpenAlerts: () => void;
  onOpenAssistant: () => void;
  onLogout: () => void;
}

export default function TopBar({
  user,
  sessionLoading,
  watchlistOpen,
  onToggleWatchlist,
  onOpenSearch,
  onOpenAuth,
  onOpenWorkspaces,
  onOpenAlerts,
  onOpenAssistant,
  onLogout,
}: TopBarProps) {
  const clock = useClock();
  const time = clock ? `${clock.toISOString().slice(11, 19)}Z` : "--:--:--Z";
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    const onPointer = (event: globalThis.PointerEvent) => {
      if (!headerRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [menuOpen]);

  return (
    <header className="topbar" ref={headerRef}>
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          K
        </span>
        <span className="brand-lockup">
          <span className="brand-name">KLURIEN</span>
          <span className="brand-sub">TERMINAL</span>
        </span>
      </div>

      <button
        className="search-trigger"
        onClick={onOpenSearch}
        aria-keyshortcuts="Meta+K Control+K"
      >
        <span className="search-glyph" aria-hidden="true">
          ⌕
        </span>
        <span className="search-trigger-label">Search markets &amp; commands</span>
        <kbd>⌘K</kbd>
      </button>

      <div
        id="topbar-actions"
        className={`topbar-right ${menuOpen ? "is-mobile-open" : ""}`}
        onClickCapture={(event) => {
          if ((event.target as HTMLElement).closest("button")) setMenuOpen(false);
        }}
      >
        <span className="topbar-market-status" title="Crypto markets trade continuously">
          <span className="topbar-market-dot" aria-hidden="true" />
          Crypto · 24/7
        </span>
        <button
          className={`topbar-action topbar-toggle ${watchlistOpen ? "is-active" : ""}`}
          onClick={onToggleWatchlist}
          aria-pressed={watchlistOpen}
          title="Show or hide the watchlist"
        >
          Watchlist
        </button>
        <button className="topbar-action" onClick={onOpenAlerts} title="Price and change alerts">
          Alerts
        </button>
        <button className="topbar-action" onClick={onOpenWorkspaces} title="Saved workspace layouts">
          Layouts
        </button>
        <button
          className="topbar-action topbar-assistant"
          onClick={onOpenAssistant}
          title="Ask the Klurien assistant"
          aria-keyshortcuts="Meta+/ Control+/"
        >
          Assistant
        </button>
        {sessionLoading ? (
          <span className="session-chip is-loading">Loading…</span>
        ) : user ? (
          <span className="session-chip">
            <span className="session-name" title={user.email}>
              {user.display_name}
            </span>
            <button className="session-signout" onClick={onLogout}>
              Sign out
            </button>
          </span>
        ) : (
          <button className="session-chip session-signin" onClick={onOpenAuth}>
            Sign in
          </button>
        )}
        <span className="utc-clock" title="Coordinated Universal Time">
          {time}
        </span>
      </div>
      <button
        type="button"
        className={`topbar-more ${menuOpen ? "is-active" : ""}`}
        onClick={() => setMenuOpen((value) => !value)}
        aria-label={menuOpen ? "Close navigation menu" : "Open navigation menu"}
        aria-expanded={menuOpen}
        aria-controls="topbar-actions"
        title="Navigation menu"
      >
        <span aria-hidden="true">{menuOpen ? "✕" : "☰"}</span>
      </button>
    </header>
  );
}
