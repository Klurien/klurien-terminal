"use client";

import { useEffect, useRef, type ReactNode } from "react";

import {
  cacheLabel,
  delayLabel,
  formatDateOnly,
  formatUtc,
  relativeAge,
} from "@/lib/format";
import type { BarsState } from "@/lib/hooks";
import type { NewsEnvelope, ProvenanceMeta, QuoteEnvelope } from "@/lib/types";

export interface NewsLineageState {
  envelope: NewsEnvelope | null;
  loading: boolean;
  error: string | null;
}

interface ProvenancePanelProps {
  symbol: string;
  bars: BarsState;
  quote?: QuoteEnvelope;
  mode?: "series" | "news";
  news?: NewsLineageState | null;
  onClose?: () => void;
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
    <div className="lineage-row" title={title}>
      <span className="lineage-label">{label}</span>
      <span className={`lineage-value ${tone ?? ""}`}>{value || "—"}</span>
    </div>
  );
}

function qualityTone(status: string): string {
  if (status === "ok") return "is-ok";
  if (status === "degraded" || status === "partial") return "is-warn";
  return "is-error";
}

function sourceHost(url: string | null | undefined): string {
  if (!url) return "—";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function LineageGroup({
  title,
  meta,
  tone,
  defaultOpen = false,
  children,
}: {
  title: string;
  meta?: string;
  tone?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="lineage-group" open={defaultOpen || undefined}>
      <summary className="lineage-group-head">
        <span className="lineage-group-title">{title}</span>
        <span className="lineage-group-meta">
          {meta ? <span className={`lineage-badge ${tone ?? ""}`}>{meta}</span> : null}
          <span className="lineage-chevron" aria-hidden="true">
            ›
          </span>
        </span>
      </summary>
      <div className="lineage-group-body">{children}</div>
    </details>
  );
}

function SeriesLineage({
  symbol,
  bars,
  quote,
}: {
  symbol: string;
  bars: BarsState;
  quote?: QuoteEnvelope;
}) {
  const meta: ProvenanceMeta | undefined = bars.envelope?.meta;
  const quoteMeta = quote?.meta;
  const contentHash = typeof meta?.content_hash === "string" ? meta.content_hash : null;
  const version =
    typeof meta?.version === "string"
      ? meta.version
      : typeof meta?.schema_version === "string"
        ? meta.schema_version
        : null;

  if (!meta) {
    return (
      <div className="lineage-empty">
        <p className="lineage-empty-title">No provenance envelope yet.</p>
        <p>
          Every Klurien response carries provider, timestamps, licensing and quality metadata.
          Nothing is shown here until the API returns a real payload for {symbol}.
        </p>
        {bars.error ? <p className="value-down">{bars.error}</p> : null}
      </div>
    );
  }

  return (
    <>
      <LineageGroup
        title="Dataset identity"
        meta={meta.quality.status.toUpperCase()}
        tone={qualityTone(meta.quality.status)}
        defaultOpen
      >
        <Row label="OHLCV symbol" value={meta.instrument?.symbol ?? symbol} />
        <Row label="Instrument name" value={meta.instrument?.name ?? symbol} />
        <Row label="Provider" value={meta.provider_name ?? meta.provider} />
        <Row label="Dataset" value={meta.dataset} />
        <Row
          label="Homepage"
          value={sourceHost(meta.provider_homepage)}
          title={meta.provider_homepage}
        />
        <Row label="Exchange" value={meta.instrument?.exchange ?? "—"} />
        <Row label="Asset class" value={(meta.instrument?.asset_class ?? "—").replaceAll("_", " ")} />
        <Row label="Instrument type" value={meta.instrument?.instrument_type} />
      </LineageGroup>

      <LineageGroup
        title="Data quality & availability"
        meta={`${meta.quality.rows ?? "—"} rows`}
        defaultOpen
      >
        <Row
          label="Status"
          value={meta.quality.status.toUpperCase()}
          tone={meta.quality.status === "ok" ? "value-up" : "value-warn"}
        />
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
        <Row label="Rows accepted" value={meta.quality.rows != null ? String(meta.quality.rows) : null} />
        <Row
          label="Rows rejected"
          value={meta.quality.excluded_rows != null ? String(meta.quality.excluded_rows) : null}
          tone={meta.quality.excluded_rows ? "value-warn" : ""}
        />
        <Row
          label="Duplicates found"
          value={meta.quality.duplicate_rows != null ? String(meta.quality.duplicate_rows) : null}
          tone={meta.quality.duplicate_rows ? "value-warn" : ""}
        />
        {meta.quality.checks && meta.quality.checks.length > 0 ? (
          <div className="check-chips">
            {meta.quality.checks.map((check) => (
              <span className="check-chip" key={check}>
                {check.replaceAll("_", " ")}
              </span>
            ))}
          </div>
        ) : (
          <p className="lineage-muted">No explicit checks reported by the provider adapter.</p>
        )}
        {meta.warnings.length > 0 ? (
          <ul className="warning-list">
            {meta.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        ) : (
          <p className="lineage-muted">No provider warnings on this response.</p>
        )}
      </LineageGroup>

      <LineageGroup title="Timestamps" meta={relativeAge(meta.retrieved_at)}>
        <Row label="Retrieved" value={formatUtc(meta.retrieved_at)} title={meta.retrieved_at} />
        <Row label="Served" value={formatUtc(meta.served_at)} title={meta.served_at ?? undefined} />
        <Row label="Market time" value={formatUtc(meta.market_time, meta.market_time_precision !== "date")} />
        <Row label="Observation start" value={formatDateOnly(meta.observation_start)} />
        <Row label="Observation end" value={formatDateOnly(meta.observation_end)} />
        <Row
          label="Last bar"
          value={formatUtc(meta.observation_end, meta.bar_time_format === "epoch_seconds")}
        />
      </LineageGroup>

      <LineageGroup title="Series contract" meta={meta.units.replaceAll("_", " ")}>
        <Row label="Currency" value={meta.currency} />
        <Row label="Units" value={meta.units.replaceAll("_", " ")} />
        <Row label="Adjustment" value={(meta.price_adjustment ?? "unknown").replaceAll("_", " ")} />
        <Row label="Interval" value={meta.frequency} />
        <Row label="Update frequency" value={meta.update_frequency} />
        <Row
          label="Bar clock"
          value={
            meta.bar_time_format === "epoch_seconds"
              ? "UTC epoch seconds"
              : "Exchange business day"
          }
        />
      </LineageGroup>

      <LineageGroup title="Reproducibility" meta={contentHash ? "snapshot recorded" : "pre-M2 snapshot"}>
        <Row
          label="Snapshot"
          value={contentHash ? `${contentHash.slice(0, 24)}…` : "unavailable (pre-M2)"}
          title={contentHash ?? "This bar set predates content-addressed storage."}
        />
        <Row label="Snapshot ID" value={contentHash} />
        <Row label="Version" value={version} />
        <Row
          label="Source"
          value={typeof meta.source === "string" ? meta.source : null}
          title={typeof meta.source === "string" ? meta.source : undefined}
        />
      </LineageGroup>

      <LineageGroup
        title="Instrument reference"
        meta={(meta.instrument?.data_status ?? "prototype_public").replaceAll("_", " ")}
      >
        <Row label="Country" value={meta.instrument?.country} />
        <Row label="Time zone" value={meta.instrument?.timezone} />
        <Row label="Trading calendar" value={meta.instrument?.trading_calendar} />
        <Row label="ISIN" value={meta.instrument?.isin ?? "not available"} />
        <Row label="FIGI" value={meta.instrument?.figi ?? "not available"} />
        {meta.instrument?.data_status_note ? (
          <p className="lineage-note">{meta.instrument.data_status_note}</p>
        ) : null}
      </LineageGroup>

      <LineageGroup
        title="Licensing & attribution"
        meta={(meta.license.redistribution || "unknown").toUpperCase()}
        tone={meta.license.redistribution === "prohibited" ? "is-error" : "is-warn"}
      >
        <Row label="Terms" value={meta.license.name} />
        <Row
          label="Redistribution"
          value={meta.license.redistribution}
          tone={meta.license.redistribution === "prohibited" ? "value-down" : "value-warn"}
        />
        {meta.license.attribution ? <Row label="Attribution" value={meta.license.attribution} /> : null}
        {meta.license.note ? <p className="lineage-note">{meta.license.note}</p> : null}
        {meta.license.terms_url ? (
          <a
            className="lineage-link"
            href={meta.license.terms_url}
            target="_blank"
            rel="noreferrer noopener"
          >
            Provider terms ↗
          </a>
        ) : null}
      </LineageGroup>

      {quoteMeta ? (
        <LineageGroup title="Quote snapshot" meta={quoteMeta.quality.status.toUpperCase()}>
          <Row label="Provider" value={quoteMeta.provider_name ?? quoteMeta.provider} />
          <Row
            label="As of"
            value={formatUtc(quoteMeta.market_time, quoteMeta.market_time_precision !== "date")}
          />
          <Row label="Retrieved" value={formatUtc(quoteMeta.retrieved_at)} title={quoteMeta.retrieved_at} />
          <Row label="Delay" value={delayLabel(quoteMeta.delay)} />
          <Row label="Cache" value={cacheLabel(quoteMeta.cache)} />
          <Row
            label="Live"
            value={quoteMeta.is_live ? "Yes" : "No"}
            tone={quoteMeta.is_live ? "value-up" : "value-warn"}
          />
        </LineageGroup>
      ) : null}
    </>
  );
}

function NewsLineage({ news }: { news: NewsLineageState | null | undefined }) {
  const envelope = news?.envelope ?? null;
  if (!envelope) {
    return (
      <div className="lineage-empty">
        <p className="lineage-empty-title">
          {news?.loading ? "Reading publisher feeds…" : "No news provenance envelope yet."}
        </p>
        <p>
          Feed status, fetch timestamps and attribution appear here once the news API responds.
        </p>
        {news?.error ? <p className="value-down">{news.error}</p> : null}
      </div>
    );
  }
  const { data, meta } = envelope;
  return (
    <>
      <LineageGroup title="Feed snapshot" meta={`${meta.feeds_ok}/${meta.feeds_total} feeds ok`} defaultOpen>
        <Row label="Source" value={meta.source} />
        <Row label="Aggregation" value={meta.provider} />
        <Row label="Fetched" value={formatUtc(meta.fetched_at)} title={meta.fetched_at} />
        <Row label="Cache" value={meta.cache} />
        <Row label="Cache TTL" value={`${meta.cache_ttl_seconds}s`} />
        <Row label="Stale" value={meta.stale ? "Yes — serving cached items" : "No"} tone={meta.stale ? "value-warn" : "value-up"} />
        <Row label="Items returned" value={String(data.items.length)} />
        <Row label="Reported count" value={String(meta.count)} />
        <p className="lineage-note">{meta.note}</p>
      </LineageGroup>

      <LineageGroup title="Publisher feeds" meta={`${data.feeds.length} configured`} defaultOpen>
        <div className="lineage-feed-list">
          {data.feeds.map((feed) => (
            <div className="lineage-feed-row" key={feed.id}>
              <div>
                <b>{feed.name}</b>
                <span>{feed.id}</span>
              </div>
              <div className="lineage-feed-status">
                <span className={`lineage-badge ${feed.status === "ok" ? "is-ok" : "is-error"}`}>
                  {feed.status === "ok" ? `${feed.items} items` : "unavailable"}
                </span>
              </div>
              {feed.detail ? <small>{feed.detail}</small> : null}
            </div>
          ))}
        </div>
      </LineageGroup>

      <LineageGroup title="Attribution policy">
        <p className="lineage-note">
          Headlines link directly to the original publisher. Klurien does not republish full
          articles, strip attribution or fabricate summaries. Items without a publisher timestamp
          are labelled accordingly rather than back-filled.
        </p>
      </LineageGroup>
    </>
  );
}

export default function ProvenancePanel({
  symbol,
  bars,
  quote,
  mode = "series",
  news = null,
  onClose,
  resizeHandles,
}: ProvenancePanelProps) {
  const meta = bars.envelope?.meta;
  const isNews = mode === "news";
  const quality = meta?.quality.status ?? "pending";
  const closeRef = useRef<HTMLButtonElement | null>(null);

  // The drawer is a modal inspector: Escape closes it and focus returns to
  // whatever opened it, so keyboard users are never dropped at the top of the
  // document after inspection.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose?.();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [onClose]);

  return (
    <>
      <div className="lineage-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="lineage-drawer panel"
        aria-label="Data lineage and inspection"
        role="dialog"
        aria-modal="true"
      >
        <header className="lineage-head">
          <div>
            <span className="panel-kicker">Data lineage</span>
            <h2 className="panel-title">{isNews ? "News inspector" : "Series inspector"}</h2>
            <p className="lineage-sub">
              {isNews
                ? "Publisher feeds, fetch metadata and attribution behind this workspace."
                : `${symbol} · provider envelope, quality checks and licensing.`}
            </p>
          </div>
          <div className="lineage-head-actions">
            <span className={`lineage-badge lineage-head-badge ${isNews ? "is-info" : qualityTone(quality)}`}>
              {isNews ? "RSS" : "OHLCV"}
            </span>
            <button
              ref={closeRef}
              type="button"
              className="lineage-close"
              onClick={onClose}
              aria-label="Close data lineage"
              title="Close data lineage"
            >
              ✕
            </button>
          </div>
        </header>
        <div className="lineage-scroll">
          {isNews ? <NewsLineage news={news} /> : <SeriesLineage symbol={symbol} bars={bars} quote={quote} />}
          <p className="lineage-disclaimer">
            Data is shown as received from the named provider. Klurien does not fill gaps, infer
            prints, or label delayed observations as live. Verify with the provider before trading
            or redistribution.
          </p>
        </div>
        {resizeHandles}
      </aside>
    </>
  );
}
