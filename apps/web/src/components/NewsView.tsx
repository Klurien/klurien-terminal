"use client";

import { useEffect, useMemo, useState } from "react";

import { api } from "@/lib/api";
import { formatUtc, relativeAge } from "@/lib/format";
import type { NewsEnvelope, NewsItem } from "@/lib/types";

const REFRESH_MS = 300_000;

interface NewsState {
  envelope: NewsEnvelope | null;
  loading: boolean;
  error: string | null;
}

function NewsRow({ item, featured = false }: { item: NewsItem; featured?: boolean }) {
  return (
    <article className={`news-item ${featured ? "is-featured" : ""}`}>
      <div className="news-item-meta">
        <span className="news-source">{item.source}</span>
        <span className="news-time" title={item.published_at ?? undefined}>
          {relativeAge(item.published_at)}
        </span>
        {item.published_at ? (
          <span className="news-stamp">{formatUtc(item.published_at)}</span>
        ) : (
          <span className="news-stamp">No publisher timestamp</span>
        )}
      </div>
      <h3 className="news-title">
        <a href={item.url} target="_blank" rel="noopener noreferrer">
          {item.title}
        </a>
      </h3>
      {item.summary ? <p className="news-summary">{item.summary}</p> : null}
      <a
        className="news-open"
        href={item.url}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Read ${item.title} at ${item.source}`}
      >
        Read at {item.source} ↗
      </a>
    </article>
  );
}

export default function NewsView() {
  const [state, setState] = useState<NewsState>({
    envelope: null,
    loading: true,
    error: null,
  });
  const [source, setSource] = useState("all");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    api
      .news(60, controller.signal)
      .then((envelope) => {
        if (!active) return;
        setState({ envelope, loading: false, error: null });
      })
      .catch((error) => {
        if (!active || (error instanceof DOMException && error.name === "AbortError")) return;
        setState((previous) => ({
          ...previous,
          loading: false,
          error: error instanceof Error ? error.message : "Could not load news.",
        }));
      });
    const timer = window.setInterval(() => setTick((value) => value + 1), REFRESH_MS);
    return () => {
      active = false;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [tick]);

  const items = useMemo(() => state.envelope?.data.items ?? [], [state.envelope]);
  const feeds = state.envelope?.data.feeds ?? [];
  const sources = useMemo(() => {
    const counts = new Map<string, { name: string; count: number }>();
    for (const item of items) {
      const existing = counts.get(item.source_id) ?? { name: item.source, count: 0 };
      existing.count += 1;
      counts.set(item.source_id, existing);
    }
    return [...counts.entries()].map(([id, value]) => ({ id, ...value }));
  }, [items]);
  const filtered = source === "all" ? items : items.filter((item) => item.source_id === source);
  const [featured, ...rest] = filtered;

  return (
    <section className="news-view" aria-label="Crypto news">
      <header className="view-head">
        <div>
          <h2>News</h2>
          <p>
            Headlines from publisher RSS feeds. Klurien links to the original article and never
            republishes it.
          </p>
        </div>
        <div className="view-provenance">
          <div className="provenance-line">
            <span className="source-pill">
              {state.envelope?.meta.feeds_ok ?? "—"}/{state.envelope?.meta.feeds_total ?? "—"} feeds
            </span>
            <span>{state.envelope?.meta.stale ? "cached · stale" : "public RSS"}</span>
          </div>
          <span className="provenance-time">
            {state.envelope
              ? `Fetched ${formatUtc(state.envelope.meta.fetched_at)} · refresh 5m`
              : "Fetching headlines…"}
          </span>
        </div>
      </header>

      <div className="news-toolbar">
        <div className="news-filters" role="group" aria-label="News source">
          <button
            className={`news-filter ${source === "all" ? "is-active" : ""}`}
            onClick={() => setSource("all")}
            aria-pressed={source === "all"}
          >
            All <span>{items.length}</span>
          </button>
          {sources.map((entry) => (
            <button
              key={entry.id}
              className={`news-filter ${source === entry.id ? "is-active" : ""}`}
              onClick={() => setSource(entry.id)}
              aria-pressed={source === entry.id}
            >
              {entry.name} <span>{entry.count}</span>
            </button>
          ))}
        </div>
        <button
          className="workspace-action"
          onClick={() => {
            setState((previous) => ({ ...previous, loading: true }));
            setTick((value) => value + 1);
          }}
          disabled={state.loading}
        >
          {state.loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {state.error && items.length === 0 ? (
        <div className="company-state" role="alert">
          <span className="state-kicker">News unavailable</span>
          <p className="state-title">The headline feeds could not be reached.</p>
          <p className="state-detail">{state.error}</p>
          <p className="state-note">
            No placeholder headlines are shown. Retry, or check the API status in the footer.
          </p>
          <button className="state-action" onClick={() => setTick((value) => value + 1)}>
            Retry
          </button>
        </div>
      ) : null}

      {state.error && items.length > 0 ? (
        <div className="chart-inline-error" role="status">
          Refresh failed · {state.error} · showing the last fetched headlines
        </div>
      ) : null}

      {state.loading && items.length === 0 ? (
        <div className="company-state">
          <span className="state-kicker">Loading headlines</span>
          <p className="state-title">Reading public publisher feeds…</p>
          <p className="state-note">No placeholder content is rendered while waiting.</p>
          <div className="loading-track" aria-hidden="true">
            <span />
          </div>
        </div>
      ) : null}

      {!state.loading && !state.error && items.length === 0 ? (
        <div className="company-state">
          <span className="state-kicker">No headlines</span>
          <p className="state-title">Every feed returned zero usable items.</p>
          <p className="state-note">
            The publishers may be rate-limiting or changing their feed format. Nothing is
            fabricated to fill the page.
          </p>
        </div>
      ) : null}

      {filtered.length > 0 ? (
        <div className="news-grid">
          {featured ? <NewsRow item={featured} featured /> : null}
          <div className="news-list">
            {rest.map((item) => (
              <NewsRow key={item.id} item={item} />
            ))}
          </div>
        </div>
      ) : null}

      {feeds.length > 0 ? (
        <footer className="news-foot">
          <span>Feeds</span>
          {feeds.map((feed) => (
            <span
              key={feed.id}
              className={feed.status === "ok" ? "news-feed is-ok" : "news-feed is-error"}
              title={feed.detail ?? undefined}
            >
              {feed.name} · {feed.status === "ok" ? `${feed.items} items` : "unavailable"}
            </span>
          ))}
          <span className="news-foot-note">
            {state.envelope?.meta.note ??
              "Headlines are the publishers' own public feeds; summaries are trimmed plain text."}
          </span>
        </footer>
      ) : null}
    </section>
  );
}
