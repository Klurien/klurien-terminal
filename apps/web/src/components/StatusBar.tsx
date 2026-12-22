"use client";

import { apiBase } from "@/lib/api";
import {
  describeStatus,
  formatAge,
  healthProviderStatus,
  metaStatus,
  worstStatus,
} from "@/lib/dataStatus";
import type { HealthState } from "@/lib/hooks";
import type { ProvenanceMeta } from "@/lib/types";
import DataStatusBadge from "./DataStatusBadge";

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
  coinbase: "Coinbase",
  kraken: "Kraken",
  hyperliquid: "Hyperliquid",
  coingecko: "CoinGecko",
};

function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider.replaceAll("_", " ");
}

function healthTone(status: string | undefined): string {
  if (status === "ok" || status === "live") return "is-ok";
  if (status === "degraded" || status === "partial" || status === "stale") return "is-warn";
  if (status === "error" || status === "unavailable") return "is-error";
  return "";
}

export default function StatusBar({ health, meta, barsError, onOpenDataCenter }: StatusBarProps) {
  const data = health.envelope?.data;
  const providers = data?.checks.providers ?? [];
  const freshness = data?.checks.data_freshness ?? {};
  const providerInfos = providers.map((provider) => ({
    provider,
    info: healthProviderStatus(provider, freshness[provider.provider]),
  }));
  const worst = worstStatus(providerInfos.map((entry) => entry.info));
  const db = data?.checks.database;
  const cache = data?.checks.cache;
  const apiStatus = health.error ? "offline" : data?.status ?? "checking";
  const seriesInfo = metaStatus(meta, barsError);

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
          {health.loading && providers.length === 0 ? (
            <span className="status-provider">Checking providers…</span>
          ) : health.error && providers.length === 0 ? (
            <span className="status-provider is-error" title={health.error}>
              Provider health unavailable
            </span>
          ) : providers.length === 0 ? (
            <span className="status-provider">No providers reported</span>
          ) : (
            providerInfos.map(({ provider, info }) => (
              <span
                key={provider.provider}
                className={`status-provider ${healthTone(info.status)}`}
                title={describeStatus(info)}
              >
                <span className="status-dot" aria-hidden="true" />
                {providerLabel(provider.provider)}
                {info.status !== "live" && info.ageSeconds != null
                  ? ` ${formatAge(info.ageSeconds)}`
                  : ""}
              </span>
            ))
          )}
          {worst && worst !== "live" ? (
            <button
              className={`status-provider status-data-warning ${healthTone(worst)}`}
              onClick={onOpenDataCenter}
              title={providerInfos.map(({ info }) => describeStatus(info)).join("\n\n")}
            >
              <span className="status-dot" aria-hidden="true" />
              Data {worst}
            </button>
          ) : null}
        </span>
      </div>

      <div className="statusbar-right">
        {seriesInfo ? (
          <DataStatusBadge info={seriesInfo} showProvider compact />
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
