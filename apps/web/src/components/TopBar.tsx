"use client";

import { useClock } from "@/lib/hooks";

interface TopBarProps {
  onOpenSearch: () => void;
}

export default function TopBar({ onOpenSearch }: TopBarProps) {
  const clock = useClock();
  const time = clock
    ? `${clock.toISOString().slice(11, 19)}Z`
    : "--:--:--Z";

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

      <nav className="topnav" aria-label="Modules">
        <span className="nav-active">MARKETS</span>
        <span className="nav-pending">
          ECONOMICS <em>M2</em>
        </span>
        <span className="nav-pending">
          FILINGS <em>M2</em>
        </span>
        <span className="nav-pending">
          RESEARCH <em>M3</em>
        </span>
      </nav>

      <button className="search-trigger" onClick={onOpenSearch} aria-keyshortcuts="Meta+K Control+K">
        <span className="search-glyph" aria-hidden="true">
          ⌕
        </span>
        <span className="search-trigger-label">Search instruments</span>
        <kbd>⌘K</kbd>
      </button>

      <div className="topbar-right">
        <span className="build-chip">RESEARCH BUILD</span>
        <span className="utc-clock" title="Coordinated Universal Time">
          {time}
        </span>
      </div>
    </header>
  );
}
