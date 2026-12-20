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

const PROVIDER_LABELS: Record<string, string> = {
  binance: "Binance",
  cnbc: "CNBC",
  nasdaq: "Nasdaq",
  yahoo: "Yahoo",
  sec_edgar: "SEC EDGAR",
};

function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider.replaceAll("_", " ");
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
          API {apiStatus}
        </span>
        <span className="status-item status-api-host" title={apiBase}>
          {shortenHost(apiBase)}
        </span>
        <span className="status-sep" aria-hidden="true" />
        <span className={`status-item ${healthTone(db?.status)}`}>
          DB {db?.status ?? "—"}
          {db?.latency_ms != null ? ` ${Math.round(db.latency_ms)}ms` : ""}
        </span>
        <span className="status-item">
          Cache {cache?.backend ?? "—"}
          {cache?.entries != null ? ` / ${cache.entries}` : ""}
        </span>
        <span className="status-sep" aria-hidden="true" />
        <span className="status-providers" aria-label="Provider health">
          {providers.length === 0 ? (
            <span className={`status-provider ${healthTone("error")}`}>No providers</span>
          ) : (
            providers.map((provider) => (
              <span
                key={provider.provider}
                className={`status-provider ${healthTone(provider.status)}`}
                title={provider.detail ?? provider.status}
              >
                <span className="status-dot" aria-hidden="true" />
                {providerLabel(provider.provider)}
              </span>
            ))
          )}
        </span>
      </div>

      <div className="statusbar-right">
        {meta ? (
          <span className="status-item status-source">
            {meta.provider} · {delayLabel(meta.delay)}
            {barsError ? " · error" : ""}
          </span>
        ) : (
          <span className="status-item status-source">{barsError ? "Series error" : "No series"}</span>
        )}
        <span className="status-sep" aria-hidden="true" />
        <button className="status-item status-button" onClick={onOpenDataCenter}>
          Data center
        </button>
        <span className="status-sep" aria-hidden="true" />
        <span className="status-item">KLURIEN v{data?.service.version ?? "0.1.0"} · M1</span>
      </div>
    </footer>
  );
}
