"use client";

import { useClock } from "@/lib/hooks";
import type { User } from "@/lib/types";

interface TopBarProps {
  user: User | null;
  sessionLoading: boolean;
  watchlistOpen: boolean;
  provenanceOpen: boolean;
  onToggleWatchlist: () => void;
  onToggleProvenance: () => void;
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
  provenanceOpen,
  onToggleWatchlist,
  onToggleProvenance,
  onOpenSearch,
  onOpenAuth,
  onOpenWorkspaces,
  onOpenAlerts,
  onOpenAssistant,
  onLogout,
}: TopBarProps) {
  const clock = useClock();
  const time = clock ? `${clock.toISOString().slice(11, 19)}Z` : "--:--:--Z";

  return (
    <header className="topbar">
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

      <div className="topbar-right">
        <button
          className={`topbar-action topbar-toggle ${watchlistOpen ? "is-active" : ""}`}
          onClick={onToggleWatchlist}
          aria-pressed={watchlistOpen}
          title="Show or hide the watchlist"
        >
          Watchlist
        </button>
        <button
          className={`topbar-action topbar-toggle ${provenanceOpen ? "is-active" : ""}`}
          onClick={onToggleProvenance}
          aria-pressed={provenanceOpen}
          title="Show or hide the data lineage panel"
        >
          Lineage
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
    </header>
  );
}
