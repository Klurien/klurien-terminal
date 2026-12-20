"use client";

import type { ReactNode } from "react";

import {
  cacheLabel,
  delayLabel,
  formatDateOnly,
  formatUtc,
  relativeAge,
} from "@/lib/format";
import type { BarsState } from "@/lib/hooks";
import type { ProvenanceMeta, QuoteEnvelope } from "@/lib/types";

interface ProvenancePanelProps {
  symbol: string;
  bars: BarsState;
  quote?: QuoteEnvelope;
  resizeHandles?: ReactNode;
}

function Row({
  label,
  value,
  tone,
  title,
}: {
  label: string;
  value: string | null | undefined;
  tone?: string;
  title?: string;
}) {
  return (
    <div className="provenance-row" title={title}>
      <span className="provenance-label">{label}</span>
      <span className={`provenance-value ${tone ?? ""}`}>{value || "—"}</span>
    </div>
  );
}

function qualityTone(status: string): string {
  if (status === "ok") return "value-up";
  if (status === "degraded" || status === "partial") return "value-warn";
  return "value-down";
}

function sourceHost(url: string | null | undefined): string {
  if (!url) return "—";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function quoteRows(meta: ProvenanceMeta | undefined) {
  if (!meta) return null;
  return (
    <div className="provenance-block">
      <div className="provenance-block-head">
        <span>Quote snapshot</span>
        <span className={`provenance-status quality-${meta.quality.status}`}>
          {meta.quality.status.toUpperCase()}
        </span>
      </div>
      <Row label="Provider" value={meta.provider_name ?? meta.provider} />
      <Row label="As of" value={formatUtc(meta.market_time, meta.market_time_precision !== "date")} />
      <Row label="Retrieved" value={formatUtc(meta.retrieved_at)} title={meta.retrieved_at} />
      <Row label="Delay" value={delayLabel(meta.delay)} />
      <Row label="Cache" value={cacheLabel(meta.cache)} />
      <Row label="Live" value={meta.is_live ? "Yes" : "No"} tone={meta.is_live ? "value-up" : "value-warn"} />
    </div>
  );
}

export default function ProvenancePanel({
  symbol,
  bars,
  quote,
  resizeHandles,
}: ProvenancePanelProps) {
  const meta = bars.envelope?.meta;
  const quoteMeta = quote?.meta;
  const contentHash = typeof meta?.content_hash === "string" ? meta.content_hash : null;

  return (
    <aside className="provenance-panel panel" aria-label="Data provenance and licensing">
      <div className="panel-head">
        <div>
          <span className="panel-kicker">Data lineage</span>
          <h2 className="panel-title">Provenance</h2>
        </div>
        <span className="panel-count">OHLCV</span>
      </div>

      {!meta ? (
        <div className="provenance-empty">
          <p className="provenance-empty-title">No provenance envelope yet.</p>
          <p>
            Every Klurien response carries provider, timestamps, licensing and quality metadata. Nothing is
            shown here until the API returns a real payload for {symbol}.
          </p>
          {bars.error ? <p className="value-down">{bars.error}</p> : null}
        </div>
      ) : (
        <>
          <div className="provenance-block">
            <div className="provenance-block-head">
              <span>OHLCV series</span>
              <span className={`provenance-status quality-${meta.quality.status}`}>
                {meta.quality.status.toUpperCase()}
              </span>
            </div>
            <Row label="Symbol" value={meta.instrument?.symbol ?? symbol} />
            <Row label="Name" value={meta.instrument?.name ?? symbol} />
            <Row label="Provider" value={meta.provider_name} />
            <Row label="Dataset" value={meta.dataset} />
            <Row
              label="Homepage"
              value={sourceHost(meta.provider_homepage)}
              title={meta.provider_homepage}
            />
            <Row label="Interval" value={meta.frequency} />
            <Row label="Update" value={meta.update_frequency} />
            <Row
              label="Delay"
              value={delayLabel(meta.delay)}
              tone={meta.delay === "end_of_day" ? "value-warn" : ""}
            />
            <Row
              label="Live"
              value={meta.is_live ? "Yes" : "No"}
              tone={meta.is_live ? "value-up" : "value-warn"}
            />
            <Row label="Cache" value={cacheLabel(meta.cache)} />
          </div>

          <div className="provenance-block">
            <div className="provenance-block-head">
              <span>Timestamps</span>
              <span className="provenance-age">{relativeAge(meta.retrieved_at)}</span>
            </div>
            <Row label="Retrieved" value={formatUtc(meta.retrieved_at)} title={meta.retrieved_at} />
            <Row label="Served" value={formatUtc(meta.served_at)} title={meta.served_at ?? undefined} />
            <Row label="Obs. start" value={formatDateOnly(meta.observation_start)} />
            <Row label="Obs. end" value={formatDateOnly(meta.observation_end)} />
            <Row label="Last bar" value={formatUtc(meta.observation_end, meta.bar_time_format === "epoch_seconds")} />
          </div>

          <div className="provenance-block">
            <div className="provenance-block-head">
              <span>Series contract</span>
              <span className="provenance-age">{meta.units.replaceAll("_", " ")}</span>
            </div>
            <Row label="Currency" value={meta.currency} />
            <Row label="Units" value={meta.units.replaceAll("_", " ")} />
            <Row label="Adjustment" value={(meta.price_adjustment ?? "unknown").replaceAll("_", " ")} />
            <Row
              label="Bar clock"
              value={
                meta.bar_time_format === "epoch_seconds"
                  ? "UTC epoch seconds"
                  : "Exchange business day"
              }
            />
            <Row label="Rows" value={meta.quality.rows != null ? String(meta.quality.rows) : null} />
            <Row
              label="Rejected"
              value={meta.quality.excluded_rows != null ? String(meta.quality.excluded_rows) : null}
              tone={meta.quality.excluded_rows ? "value-warn" : ""}
            />
            <Row
              label="Duplicates"
              value={meta.quality.duplicate_rows != null ? String(meta.quality.duplicate_rows) : null}
              tone={meta.quality.duplicate_rows ? "value-warn" : ""}
            />
            <Row
              label="Snapshot"
              value={contentHash ? `${contentHash.slice(0, 24)}…` : "unavailable (pre-M2)"}
              title={contentHash ?? "This bar set predates content-addressed storage."}
            />
          </div>

          <div className="provenance-block">
            <div className="provenance-block-head">
              <span>Instrument master</span>
              <span className="provenance-age">
                {(meta.instrument?.data_status ?? "prototype_public").replaceAll("_", " ")}
              </span>
            </div>
            <Row label="Country" value={meta.instrument?.country} />
            <Row label="Time zone" value={meta.instrument?.timezone} />
            <Row label="Calendar" value={meta.instrument?.trading_calendar} />
            <Row label="Type" value={meta.instrument?.instrument_type} />
            <Row label="ISIN" value={meta.instrument?.isin ?? "not available"} />
            <Row label="FIGI" value={meta.instrument?.figi ?? "not available"} />
            {meta.instrument?.data_status_note ? (
              <p className="license-note">{meta.instrument.data_status_note}</p>
            ) : null}
          </div>

          <div className="provenance-block">
            <div className="provenance-block-head">
              <span>Quality checks</span>
              <span className={`provenance-status ${qualityTone(meta.quality.status)}`}>
                {meta.quality.status.toUpperCase()}
              </span>
            </div>
            {meta.quality.checks && meta.quality.checks.length > 0 ? (
              <div className="check-chips">
                {meta.quality.checks.map((check) => (
                  <span className="check-chip" key={check}>
                    {check.replaceAll("_", " ")}
                  </span>
                ))}
              </div>
            ) : (
              <p className="provenance-muted">No explicit checks reported by the provider adapter.</p>
            )}
            {meta.warnings.length > 0 ? (
              <ul className="warning-list">
                {meta.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : (
              <p className="provenance-muted">No provider warnings on this response.</p>
            )}
          </div>

          <div className="provenance-block license-block">
            <div className="provenance-block-head">
              <span>Licensing</span>
              <span className="provenance-status license-status">
                {(meta.license.redistribution || "unknown").toUpperCase()}
              </span>
            </div>
            <Row label="Terms" value={meta.license.name} />
            <Row
              label="Redistribution"
              value={meta.license.redistribution}
              tone={meta.license.redistribution === "prohibited" ? "value-down" : "value-warn"}
            />
            {meta.license.attribution ? <Row label="Attribution" value={meta.license.attribution} /> : null}
            {meta.license.terms_url ? (
              <a
                className="provenance-link"
                href={meta.license.terms_url}
                target="_blank"
                rel="noreferrer noopener"
              >
                Provider terms ↗
              </a>
            ) : null}
            {meta.license.note ? <p className="license-note">{meta.license.note}</p> : null}
          </div>

          <div className="provenance-disclaimer">
            Data is shown exactly as received from the named provider. Klurien does not fill gaps, infer
            prints, or label delayed observations as live. Verify with the provider before trading or
            redistribution.
          </div>
        </>
      )}

      {quoteRows(quoteMeta)}

      {resizeHandles}
    </aside>
  );
}
