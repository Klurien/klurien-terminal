"use client";

import { useState } from "react";

import { useProviders } from "@/lib/hooks";
import { formatUtc, relativeAge } from "@/lib/format";
import Dialog from "./Dialog";

interface DataCenterProps {
  open: boolean;
  onClose: () => void;
}

function statusTone(status: string | null | undefined): string {
  if (status === "ok" || status === "fresh" || status === "live") return "value-up";
  if (status === "degraded" || status === "stale" || status === "partial" || status === "delayed") {
    return "value-warn";
  }
  if (status === "error" || status === "unavailable") return "value-down";
  return "";
}

function badgeLabel(status: string | null | undefined): string {
  if (status === "ok" || status === "fresh" || status === "live") return "LIVE";
  if (status === "degraded" || status === "partial") return "DEGRADED";
  if (status === "delayed") return "DELAYED";
  if (status === "stale") return "STALE";
  if (status === "error" || status === "unavailable") return "UNAVAILABLE";
  if (status === "replay") return "REPLAY";
  return (status ?? "unknown").replaceAll("_", " ").toUpperCase();
}

export default function DataCenter({ open, onClose }: DataCenterProps) {
  const [refreshTick, setRefreshTick] = useState(0);
  const providers = useProviders(open, refreshTick);

  if (!open) return null;

  const envelope = providers.envelope;

  return (
    <Dialog open={open} label="Data center" className="data-center" onClose={onClose}>
        <div className="command-head">
          <span className="command-kicker">DATA CENTER · PROVIDERS, CAPABILITIES, FRESHNESS</span>
          <div className="data-center-head-actions">
            <button
              type="button"
              className="workspace-action data-center-refresh"
              onClick={() => setRefreshTick((tick) => tick + 1)}
            >
              Refresh
            </button>
            <button type="button" className="command-close" onClick={onClose} aria-label="Close data center">
              Close ✕
            </button>
          </div>
        </div>

        <div className="data-center-body">
          {providers.error ? (
            <div className="command-error" role="alert">
              {providers.error}
            </div>
          ) : null}
          {providers.loading && !envelope ? (
            <div className="data-center-loading" role="status">
              <span>Loading provider directory…</span>
              <div className="data-center-skeleton-grid" aria-hidden="true">
                {[0, 1, 2].map((item) => (
                  <div className="data-center-skeleton-card" key={item}>
                    <i />
                    <i />
                    <i />
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {envelope ? (
            <>
              <div className="data-center-summary">
                <span>
                  CACHE <b>{envelope.data.cache.backend.toUpperCase()}</b>
                </span>
                <span>
                  CONFIGURED <b>{envelope.data.configured.join(" · ")}</b>
                </span>
                <span>
                  NOT CONFIGURED <b>{envelope.data.not_configured.join(" · ") || "—"}</b>
                </span>
                <span className="data-center-retrieved">
                  {formatUtc(envelope.meta.retrieved_at)}
                </span>
              </div>

              <div className="provider-grid">
                {envelope.data.providers.map((provider) => (
                  <article className="provider-card" key={provider.id}>
                    <header className="provider-card-head">
                      <div>
                        <h3>{provider.id.toUpperCase()}</h3>
                        <p>{provider.name}</p>
                      </div>
                      <div className="provider-badges">
                        <span
                          className={`provider-badge ${statusTone(provider.health?.status)}`}
                          title={`Health status: ${provider.health?.status ?? "unknown"}`}
                        >
                          Health {badgeLabel(provider.health?.status)}
                        </span>
                        <span
                          className={`provider-badge ${statusTone(provider.freshness.status)}`}
                          title={`Data freshness: ${provider.freshness.status}`}
                        >
                          Data {badgeLabel(provider.freshness.status)}
                        </span>
                      </div>
                    </header>

                    <dl className="provider-facts">
                      <div>
                        <dt>Last success</dt>
                        <dd>
                          {provider.freshness.last_success_at
                            ? `${formatUtc(provider.freshness.last_success_at)} · ${relativeAge(provider.freshness.last_success_at)}`
                            : "No recorded success"}
                        </dd>
                      </div>
                      <div>
                        <dt>Last attempt</dt>
                        <dd>
                          {provider.freshness.last_attempt_at
                            ? `${formatUtc(provider.freshness.last_attempt_at)} · ${provider.freshness.last_attempt_status?.toUpperCase()}`
                            : "Never fetched"}
                        </dd>
                      </div>
                      <div>
                        <dt>Latency</dt>
                        <dd>
                          {provider.freshness.latency_ms != null
                            ? `${Math.round(provider.freshness.latency_ms)} ms`
                            : provider.health?.latency_ms != null
                              ? `${Math.round(provider.health.latency_ms)} ms`
                              : "—"}
                        </dd>
                      </div>
                      <div>
                        <dt>Last error</dt>
                        <dd className={provider.freshness.last_error_code ? "value-warn" : ""}>
                          {provider.freshness.last_error_code ?? provider.health?.detail ?? "None recorded"}
                        </dd>
                      </div>
                      <div>
                        <dt>Recovery</dt>
                        <dd>
                          {provider.freshness.last_attempt_status === "error"
                            ? provider.freshness.last_success_at
                              ? `Last attempt failed · serving data from ${relativeAge(provider.freshness.last_success_at)} ago`
                              : "Last attempt failed · no successful fetch recorded"
                            : provider.freshness.last_attempt_at
                              ? "Last attempt succeeded"
                              : "No attempt recorded"}
                        </dd>
                      </div>
                      <div>
                        <dt>Real-time</dt>
                        <dd>{provider.capabilities.realtime.replaceAll("_", " ")}</dd>
                      </div>
                      <div>
                        <dt>Auth</dt>
                        <dd>{provider.capabilities.authentication.replaceAll("_", " ")}</dd>
                      </div>
                      <div>
                        <dt>Redistribution</dt>
                        <dd className={provider.capabilities.redistribution === "prohibited" ? "value-down" : "value-warn"}>
                          {provider.capabilities.redistribution.replaceAll("_", " ")}
                        </dd>
                      </div>
                    </dl>

                    <div className="provider-section">
                      <span className="provider-section-label">ASSET CLASSES</span>
                      <div className="check-chips">
                        {provider.capabilities.asset_classes.map((assetClass) => (
                          <span className="check-chip" key={assetClass}>
                            {assetClass.replaceAll("_", " ")}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="provider-section">
                      <span className="provider-section-label">INTERVALS</span>
                      <div className="check-chips">
                        {provider.capabilities.intervals.map((interval) => (
                          <span className="check-chip" key={interval}>
                            {interval}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="provider-section">
                      <span className="provider-section-label">HISTORICAL DEPTH</span>
                      <p className="provider-text">{provider.capabilities.historical_depth}</p>
                    </div>

                    <div className="provider-section">
                      <span className="provider-section-label">LICENSE</span>
                      <p className="provider-text">
                        {provider.license.name} ·{" "}
                        <span className="value-down">{provider.license.redistribution}</span>
                      </p>
                      <a
                        className="provenance-link"
                        href={provider.license.terms_url}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        PROVIDER TERMS ↗
                      </a>
                      {provider.license.note ? (
                        <p className="provider-note">{provider.license.note}</p>
                      ) : null}
                    </div>

                    {provider.capabilities.notes.length > 0 ? (
                      <ul className="warning-list">
                        {provider.capabilities.notes.map((note) => (
                          <li key={note}>{note}</li>
                        ))}
                      </ul>
                    ) : null}
                  </article>
                ))}
              </div>

              <div className="data-center-foot">
                {envelope.meta.note} Data freshness becomes stale after{" "}
                {Math.round(envelope.meta.freshness_stale_after_s / 60)} minutes without a
                successful fetch.
              </div>
            </>
          ) : null}
        </div>
    </Dialog>
  );
}
