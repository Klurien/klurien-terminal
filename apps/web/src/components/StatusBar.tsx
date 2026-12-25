"use client";

import {
  describeStatus,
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

function healthTone(status: string | undefined): string {
  if (status === "ok" || status === "live") return "is-ok";
  if (status === "degraded" || status === "partial" || status === "stale" || status === "delayed") {
    return "is-warn";
  }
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
  const healthyCount = providerInfos.filter((entry) => entry.info.status === "live").length;
  const providerTitle = providerInfos.map(({ info }) => describeStatus(info)).join("\n\n");
  const db = data?.checks.database;
  const apiStatus = health.error ? "offline" : data?.status ?? "checking";
  const seriesInfo = metaStatus(meta, barsError);

  return (
    <footer className="statusbar" aria-label="System status">
      <div className="statusbar-left">
        <span className={`status-item api-status ${healthTone(apiStatus === "checking" ? "degraded" : apiStatus)}`}>
          <span className="status-dot" aria-hidden="true" />
          API {apiStatus}
        </span>
        <span className={`status-item ${healthTone(db?.status)}`}>
          DB {db?.status ?? "—"}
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
          ) : worst && worst !== "live" ? (
            <button
              className={`status-provider status-data-warning ${healthTone(worst)}`}
              onClick={onOpenDataCenter}
              title={providerTitle}
            >
              <span className="status-dot" aria-hidden="true" />
              Providers {healthyCount}/{providers.length} · {worst}
            </button>
          ) : (
            <span className="status-provider is-ok" title={providerTitle}>
              <span className="status-dot" aria-hidden="true" />
              Providers {healthyCount}/{providers.length} live
            </span>
          )}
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
      </div>
    </footer>
  );
}
