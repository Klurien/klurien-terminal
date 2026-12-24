"use client";

import { useEffect, useRef } from "react";

import { WORKSPACE_NAV } from "@/lib/workspaceNav";
import WorkspaceIcon from "./WorkspaceIcon";

interface SideNavProps {
  open: boolean;
  currentView: string;
  signedIn: boolean;
  userName?: string | null;
  isAdmin?: boolean;
  watchlistOpen: boolean;
  onClose: () => void;
  onSelectView: (view: string) => void;
  onOpenSearch: () => void;
  onOpenShortcuts: () => void;
  onToggleWatchlist: () => void;
  onOpenAlerts: () => void;
  onOpenWorkspaces: () => void;
  onOpenAssistant: () => void;
  onOpenDataCenter: () => void;
  onOpenApiKeys: () => void;
  onOpenAdmin?: () => void;
  onOpenAuth: () => void;
  onLogout: () => void;
}

const GROUPS: Array<{ id: "market" | "account" | "analysis" | "reading"; label: string }> = [
  { id: "market", label: "Market" },
  { id: "account", label: "Account" },
  { id: "analysis", label: "Analysis" },
  { id: "reading", label: "Reading" },
];

export default function SideNav({
  open,
  currentView,
  signedIn,
  userName,
  isAdmin = false,
  watchlistOpen,
  onClose,
  onSelectView,
  onOpenSearch,
  onOpenShortcuts,
  onToggleWatchlist,
  onOpenAlerts,
  onOpenWorkspaces,
  onOpenAssistant,
  onOpenDataCenter,
  onOpenApiKeys,
  onOpenAdmin,
  onOpenAuth,
  onLogout,
}: SideNavProps) {
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    document.body.classList.add("is-nav-open");
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.body.classList.remove("is-nav-open");
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  return (
    <>
      <div className="side-nav-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        id="terminal-side-nav"
        className="side-nav"
        role="dialog"
        aria-modal="true"
        aria-label="Terminal navigation"
      >
        <header className="side-nav-head">
          <div className="side-nav-brand">
            <span className="brand-mark" aria-hidden="true">
              K
            </span>
            <span>
              <b>KLURIEN</b>
              <small>TERMINAL</small>
            </span>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="side-nav-close"
            onClick={onClose}
            aria-label="Close navigation"
            title="Close navigation"
          >
            ✕
          </button>
        </header>

        <div className="side-nav-scroll">
          {GROUPS.map((group) => {
            const items = WORKSPACE_NAV.filter((item) => item.group === group.id);
            if (items.length === 0) return null;
            return (
              <section className="side-nav-section" key={group.id}>
                <span className="side-nav-kicker">{group.label}</span>
                <nav className="side-nav-list" aria-label={`${group.label} pages`}>
                  {items.map((item) => (
                    <button
                      key={item.id}
                      className={currentView === item.id ? "is-active" : ""}
                      aria-current={currentView === item.id ? "page" : undefined}
                      onClick={run(() => onSelectView(item.id))}
                    >
                      <span className="side-nav-icon" aria-hidden="true">
                        <WorkspaceIcon id={item.id} />
                      </span>
                      <span className="side-nav-copy">
                        <span className="side-nav-label">{item.label}</span>
                        <small>{item.description}</small>
                      </span>
                    </button>
                  ))}
                </nav>
              </section>
            );
          })}

          <section className="side-nav-section">
            <span className="side-nav-kicker">Tools</span>
            <nav className="side-nav-list" aria-label="Terminal tools">
              <button onClick={run(onOpenSearch)}>
                <span className="side-nav-label">
                  Search <kbd>⌘K</kbd>
                </span>
                <small>Assets, markets and commands</small>
              </button>
              <button onClick={run(onOpenShortcuts)}>
                <span className="side-nav-label">Keyboard shortcuts</span>
                <small>Search, workspace jump and chart keys</small>
              </button>
              <button onClick={run(onToggleWatchlist)}>
                <span className="side-nav-label">
                  Watchlist <em>{watchlistOpen ? "shown" : "hidden"}</em>
                </span>
                <small>Show or hide the instrument column</small>
              </button>
              <button onClick={run(onOpenAlerts)}>
                <span className="side-nav-label">Alerts</span>
                <small>Price and change notifications</small>
              </button>
              <button onClick={run(onOpenWorkspaces)}>
                <span className="side-nav-label">Layouts</span>
                <small>Saved workspace configurations</small>
              </button>
              <button onClick={run(onOpenAssistant)}>
                <span className="side-nav-label">Assistant</span>
                <small>Read-only research helper</small>
              </button>
              <button onClick={run(onOpenDataCenter)}>
                <span className="side-nav-label">Data center</span>
                <small>Providers, freshness, licenses</small>
              </button>
              <button onClick={run(onOpenApiKeys)}>
                <span className="side-nav-label">API keys</span>
                <small>Programmatic access to this account</small>
              </button>
              {isAdmin && onOpenAdmin ? (
                <button onClick={run(onOpenAdmin)}>
                  <span className="side-nav-label">Admin center</span>
                  <small>Users, providers and mainnet authorization</small>
                </button>
              ) : null}
            </nav>
          </section>
        </div>

        <footer className="side-nav-foot">
          {signedIn ? (
            <>
              <span className="side-nav-user" title={userName ?? undefined}>
                Signed in · {userName ?? "account"}
              </span>
              <div className="side-nav-foot-actions">
                <button onClick={run(onOpenAuth)}>Account</button>
                <button className="is-danger" onClick={run(onLogout)}>
                  Sign out
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="side-nav-user">Browsing signed out</span>
              <div className="side-nav-foot-actions">
                <button onClick={run(onOpenAuth)}>Sign in</button>
              </div>
            </>
          )}
          <span className="side-nav-policy">Non-custodial · crypto 24/7</span>
        </footer>
      </aside>
    </>
  );
}
