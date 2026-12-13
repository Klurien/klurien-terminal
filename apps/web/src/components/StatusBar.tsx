"use client";

import { apiBase } from "@/lib/api";
import { delayLabel } from "@/lib/format";
import type { HealthState } from "@/lib/hooks";
import type { ProvenanceMeta } from "@/lib/types";

interface StatusBarProps {
  health: HealthState;
  meta: ProvenanceMeta | null;
  barsError: string | null;
  onOpenDataCenter: () => void;
}

function shortenHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return url;
  }
}

function healthTone(status: string | undefined): string {
  if (status === "ok") return "is-ok";
  if (status === "degraded" || status === "partial") return "is-warn";
  return "is-error";
}

export default function StatusBar({ health, meta, barsError, onOpenDataCenter }: StatusBarProps) {
  const data = health.envelope?.data;
  const providers = data?.checks.providers ?? [];
  const db = data?.checks.database;
  const cache = data?.checks.cache;
  const apiStatus = health.error ? "offline" : data?.status ?? "checking";

  return (
    <footer className="statusbar" aria-label="System status">
      <div className="statusbar-left">
        <span className={`status-item api-status ${healthTone(apiStatus === "checking" ? "degraded" : apiStatus)}`}>
          <span className="status-dot" aria-hidden="true" />
          API {apiStatus.toUpperCase()}
        </span>
        <span className="status-item status-api-host" title={apiBase}>
          {shortenHost(apiBase)}
        </span>
        <span className="status-sep" aria-hidden="true" />
        <span className={`status-item ${healthTone(db?.status)}`}>
          DB {db?.status?.toUpperCase() ?? "—"}
          {db?.latency_ms != null ? ` ${Math.round(db.latency_ms)}ms` : ""}
        </span>
        <span className="status-item">
          CACHE {cache?.backend?.toUpperCase() ?? "—"}
          {cache?.entries != null ? ` / ${cache.entries}` : ""}
        </span>
        <span className="status-sep" aria-hidden="true" />
        <span className="status-providers" aria-label="Provider health">
          {providers.length === 0 ? (
            <span className={`status-provider ${healthTone("error")}`}>NO PROVIDERS</span>
          ) : (
            providers.map((provider) => (
              <span
                key={provider.provider}
                className={`status-provider ${healthTone(provider.status)}`}
                title={provider.detail ?? provider.status}
              >
                <span className="status-dot" aria-hidden="true" />
                {provider.provider.toUpperCase()}
              </span>
            ))
          )}
        </span>
      </div>

      <div className="statusbar-right">
        {meta ? (
          <span className="status-item status-source">
            {meta.provider.toUpperCase()} · {delayLabel(meta.delay)}
            {barsError ? " · ERROR" : ""}
          </span>
        ) : (
          <span className="status-item status-source">{barsError ? "SERIES ERROR" : "NO SERIES"}</span>
        )}
        <span className="status-sep" aria-hidden="true" />
        <button className="status-item status-button" onClick={onOpenDataCenter}>
          DATA CENTER
        </button>
        <span className="status-sep" aria-hidden="true" />
        <span className="status-item lwc-attribution">
          Charts by{" "}
          <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer noopener">
            TradingView
          </a>
        </span>
        <span className="status-sep" aria-hidden="true" />
        <span className="status-item">KLURIEN v{data?.service.version ?? "0.1.0"} · M1</span>
      </div>
    </footer>
  );
}
