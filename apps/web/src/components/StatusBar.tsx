"use client";

import {
  DATA_STATUS_LABEL,
  describeStatus,
  healthProviderStatus,
  metaStatus,
  worstStatus,
} from "@/lib/dataStatus";
import { useClock, type HealthState } from "@/lib/hooks";
import type { ProvenanceMeta } from "@/lib/types";
import DataStatusBadge from "./DataStatusBadge";

interface StatusBarProps {
  health: HealthState;
  meta: ProvenanceMeta | null;
  barsError: string | null;
  onOpenDataCenter: () => void;
}

function platformTone(status: string): string {
  if (status === "live") return "is-ok";
  if (status === "unavailable") return "is-error";
  return "is-warn";
}

export default function StatusBar({ health, meta, barsError, onOpenDataCenter }: StatusBarProps) {
  const clock = useClock();
  const time = clock ? `${clock.toISOString().slice(11, 19)}Z` : "--:--:--Z";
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
  const apiStatus = health.error ? "offline" : (data?.status ?? "checking");
  const seriesInfo = metaStatus(meta, barsError);

  const platformStatus =
    health.error || apiStatus === "offline"
      ? "unavailable"
      : apiStatus === "checking"
        ? "checking"
        : apiStatus !== "ok" || (db != null && db.status !== "ok")
          ? "degraded"
          : "live";
  const platformLabel =
    platformStatus === "live"
      ? "Platform LIVE"
      : platformStatus === "checking"
        ? "Platform checking…"
        : platformStatus === "degraded"
          ? "Platform DEGRADED"
          : "Platform UNAVAILABLE";
  const platformTitle = `API ${apiStatus} · DB ${db?.status ?? "—"}`;

  return (
    <footer className="statusbar" aria-label="System status">
      <div className="statusbar-left">
        <span
          className={`status-item api-status ${platformTone(platformStatus)}`}
          title={platformTitle}
        >
          <span className="status-dot" aria-hidden="true" />
          {platformLabel}
        </span>
        <span className="status-sep" aria-hidden="true" />
        <span className="status-providers" aria-label="Source health">
          {health.loading && providers.length === 0 ? (
            <span className="status-provider">Checking sources…</span>
          ) : health.error && providers.length === 0 ? (
            <span className="status-provider is-error" title={health.error}>
              Sources UNAVAILABLE
            </span>
          ) : providers.length === 0 ? (
            <span className="status-provider">Sources not reported</span>
          ) : worst && worst !== "live" ? (
            <button
              type="button"
              className={`status-provider status-data-warning ${platformTone(
                worst === "unavailable" ? "unavailable" : "degraded",
              )}`}
              onClick={onOpenDataCenter}
              title={providerTitle}
            >
              <span className="status-dot" aria-hidden="true" />
              Sources {DATA_STATUS_LABEL[worst]} · {healthyCount}/{providers.length} healthy
            </button>
          ) : (
            <span className="status-provider is-ok" title={providerTitle}>
              <span className="status-dot" aria-hidden="true" />
              Sources LIVE · {healthyCount}/{providers.length} healthy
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
        <span className="status-sep status-sep-clock" aria-hidden="true" />
        <span className="status-item status-clock utc-clock" title="Coordinated Universal Time">
          {time} UTC
        </span>
        <span className="status-sep" aria-hidden="true" />
        <button type="button" className="status-item status-button" onClick={onOpenDataCenter}>
          Data center
        </button>
      </div>
    </footer>
  );
}
