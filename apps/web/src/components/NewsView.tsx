"use client";

import { useEffect, useMemo, useState } from "react";

import { api } from "@/lib/api";
import { formatUtc, relativeAge } from "@/lib/format";
import { useNow, usePersistentState } from "@/lib/hooks";
import type { NewsEnvelope, NewsItem } from "@/lib/types";

const REFRESH_MS = 300_000;

type NewsMode = "editorial" | "compact" | "grid";
type DateFilter = "all" | "24h" | "7d";
type LoadState = {
  envelope: NewsEnvelope | null;
  loading: boolean;
  error: string | null;
};

interface NewsViewProps {
  /** Opens the shell lineage drawer with the current feed snapshot. */
  onInspect?: (state: {
    envelope: NewsEnvelope | null;
    loading: boolean;
    error: string | null;
  }) => void;
}

// Topic tags are literal keyword matches on the headline text, nothing more.
// They are shown with that caveat in the UI instead of pretending to be an
// editorial taxonomy.
const TOPIC_RULES: Array<{ id: string; label: string; pattern: RegExp }> = [
  { id: "bitcoin", label: "Bitcoin", pattern: /\b(bitcoin|btc)\b/i },
  { id: "ethereum", label: "Ethereum", pattern: /\b(ethereum|ether|eth)\b/i },
  { id: "solana", label: "Solana", pattern: /\b(solana|sol)\b/i },
  { id: "xrp", label: "XRP", pattern: /\b(xrp|ripple)\b/i },
  { id: "etf", label: "ETFs", pattern: /\b(etf|etfs|exchange-traded)\b/i },
  { id: "regulation", label: "Regulation", pattern: /\b(sec|cftc|regulat\w*|lawsuit|court|congress|senate|bill|policy|mica|fca)\b/i },
  { id: "defi", label: "DeFi", pattern: /\b(defi|dex|uniswap|aave|lending|liquidity)\b/i },
  { id: "stablecoins", label: "Stablecoins", pattern: /\b(stablecoin|usdt|usdc|tether|circle)\b/i },
  { id: "security", label: "Security", pattern: /\b(hack\w*|exploit\w*|breach\w*|stolen|phishing|scam\w*)\b/i },
  { id: "exchanges", label: "Exchanges", pattern: /\b(exchange|binance|coinbase|kraken|okx|bybit|hyperliquid)\b/i },
  { id: "macro", label: "Macro", pattern: /\b(fed|federal reserve|inflation|rate cut|rates|treasury|tariff\w*|stocks|equities)\b/i },
  { id: "ai", label: "AI", pattern: /\b(ai|artificial intelligence|machine learning|agent\w*)\b/i },
  { id: "nft", label: "NFTs", pattern: /\b(nft|nfts|opensea)\b/i },
];

const ASSET_RULES: Array<{ symbol: string; pattern: RegExp }> = [
  { symbol: "BTC", pattern: /\b(bitcoin|btc)\b/i },
  { symbol: "ETH", pattern: /\b(ethereum|ether|eth)\b/i },
  { symbol: "SOL", pattern: /\b(solana|sol)\b/i },
  { symbol: "XRP", pattern: /\b(xrp|ripple)\b/i },
  { symbol: "USDC", pattern: /\b(usdc|circle)\b/i },
  { symbol: "USDT", pattern: /\b(usdt|tether)\b/i },
  { symbol: "DOGE", pattern: /\b(dogecoin|doge)\b/i },
  { symbol: "ADA", pattern: /\b(cardano|ada)\b/i },
  { symbol: "HYPE", pattern: /\b(hyperliquid|hype)\b/i },
];

const REGULATORY_PATTERN =
  /\b(sec|cftc|regulat\w*|lawsuit|court|congress|senate|bill|treasury|doj|fca|mica|policy)\b/i;

const MODES: Array<{ id: NewsMode; label: string }> = [
  { id: "editorial", label: "Editorial" },
  { id: "compact", label: "Compact" },
  { id: "grid", label: "Grid" },
];

const DATE_FILTERS: Array<{ id: DateFilter; label: string; hours: number | null }> = [
  { id: "all", label: "All time", hours: null },
  { id: "24h", label: "24h", hours: 24 },
  { id: "7d", label: "7d", hours: 24 * 7 },
];

function topicsFor(item: NewsItem): string[] {
  return TOPIC_RULES.filter((rule) => rule.pattern.test(item.title)).map((rule) => rule.id);
}

function assetsFor(item: NewsItem): string[] {
  return ASSET_RULES.filter((rule) => rule.pattern.test(item.title)).map((rule) => rule.symbol);
}

function timestampOf(item: NewsItem): number | null {
  if (!item.published_at) return null;
  const parsed = Date.parse(item.published_at);
  return Number.isFinite(parsed) ? parsed : null;
}

function ItemMeta({ item }: { item: NewsItem }) {
  return (
    <div className="news-item-meta">
      <span className="news-source">{item.source}</span>
      <span className="news-time" title={item.published_at ?? undefined}>
        {relativeAge(item.published_at)}
      </span>
      {item.published_at ? (
        <span className="news-stamp">{formatUtc(item.published_at)}</span>
      ) : (
        <span className="news-stamp is-missing">No publisher timestamp</span>
      )}
    </div>
  );
}

function ItemTags({ item }: { item: NewsItem }) {
  const topics = topicsFor(item);
  const assets = assetsFor(item);
  if (topics.length === 0 && assets.length === 0) return null;
  return (
    <div className="news-item-tags">
      {assets.map((symbol) => (
        <span className="news-tag is-asset" key={`asset-${symbol}`}>
          {symbol}
        </span>
      ))}
      {topics.map((id) => {
        const topic = TOPIC_RULES.find((rule) => rule.id === id);
        return topic ? (
          <span className="news-tag" key={id}>
            {topic.label}
          </span>
        ) : null;
      })}
    </div>
  );
}

interface ItemActionsProps {
  item: NewsItem;
  saved: boolean;
  copied: boolean;
  read: boolean;
  onToggleSaved: () => void;
  onCopy: () => void;
  onOpen: () => void;
}

function ItemActions({
  item,
  saved,
  copied,
  read,
  onToggleSaved,
  onCopy,
  onOpen,
}: ItemActionsProps) {
  return (
    <div className="news-item-actions">
      <a
        className="news-open"
        href={item.url}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Read ${item.title} at ${item.source}`}
        onClick={onOpen}
      >
        Read at {item.source} ↗
      </a>
      <button
        type="button"
        className={`news-icon-action ${saved ? "is-on" : ""}`}
        onClick={onToggleSaved}
        aria-pressed={saved}
        aria-label={saved ? `Remove ${item.title} from saved` : `Save ${item.title}`}
        title={saved ? "Remove from saved" : "Save for later"}
      >
        {saved ? "★" : "☆"}
      </button>
      <button
        type="button"
        className={`news-icon-action ${copied ? "is-on" : ""}`}
        onClick={onCopy}
        aria-label={`Copy link to ${item.title}`}
        title="Copy the publisher link"
      >
        {copied ? "Copied" : "Copy link"}
      </button>
      <span
        className={`news-read-state ${read ? "is-read" : ""}`}
        title={read ? "Read in this browser" : "Unread"}
      >
        {read ? "read" : "unread"}
      </span>
    </div>
  );
}

export default function NewsView({ onInspect }: NewsViewProps) {
  const [state, setState] = useState<LoadState>({ envelope: null, loading: true, error: null });
  const [tick, setTick] = useState(0);
  const [source, setSource] = useState("all");
  const [topic, setTopic] = useState("all");
  const [query, setQuery] = useState("");
  const [dateFilter, setDateFilter] = useState<DateFilter>("all");
  const [onlySaved, setOnlySaved] = useState(false);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [mode, setMode] = usePersistentState<NewsMode>("klurien.newsMode.v1", "editorial");
  const [bookmarks, setBookmarks] = usePersistentState<string[]>("klurien.newsBookmarks.v1", []);
  const [readIds, setReadIds] = usePersistentState<string[]>("klurien.newsRead.v1", []);
  const now = useNow(60_000);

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
  // The same story can arrive from several feeds. Collapse identical links and
  // normalized titles for display only; every count below says what it counts.
  const deduped = useMemo(() => {
    const seen = new Set<string>();
    const unique: NewsItem[] = [];
    for (const item of items) {
      const key = (item.url || item.title)
        .toLowerCase()
        .replace(/[?#].*$/, "")
        .replace(/\/+$/, "")
        .replace(/\s+/g, " ")
        .trim();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(item);
    }
    return { items: unique, hidden: items.length - unique.length };
  }, [items]);
  const uniqueItems = deduped.items;
  const readSet = useMemo(() => new Set(readIds), [readIds]);
  const unreadCount = uniqueItems.filter((item) => !readSet.has(item.id)).length;

  const sources = useMemo(() => {
    const counts = new Map<string, { name: string; count: number }>();
    for (const item of items) {
      const existing = counts.get(item.source_id) ?? { name: item.source, count: 0 };
      existing.count += 1;
      counts.set(item.source_id, existing);
    }
    return [...counts.entries()]
      .map(([id, value]) => ({ id, ...value }))
      .sort((left, right) => right.count - left.count);
  }, [items]);

  const topicCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      for (const id of topicsFor(item)) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return TOPIC_RULES.map((rule) => ({ ...rule, count: counts.get(rule.id) ?? 0 }))
      .filter((rule) => rule.count > 0)
      .sort((left, right) => right.count - left.count);
  }, [items]);

  const assetCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      for (const symbol of assetsFor(item)) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([symbol, count]) => ({ symbol, count }))
      .sort((left, right) => right.count - left.count);
  }, [items]);

  const regulatoryItems = useMemo(
    () => items.filter((item) => REGULATORY_PATTERN.test(item.title)).slice(0, 5),
    [items],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const hours = DATE_FILTERS.find((entry) => entry.id === dateFilter)?.hours ?? null;
    const windowMs = hours != null ? hours * 3_600_000 : null;
    return uniqueItems.filter((item) => {
      if (source !== "all" && item.source_id !== source) return false;
      if (topic !== "all" && !topicsFor(item).includes(topic)) return false;
      if (onlySaved && !bookmarks.includes(item.id)) return false;
      if (onlyUnread && readSet.has(item.id)) return false;
      if (windowMs != null) {
        const stamp = timestampOf(item);
        if (stamp == null || now === 0 || now - stamp > windowMs) return false;
      }
      if (needle) {
        const haystack = `${item.title} ${item.summary} ${item.source}`.toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
  }, [
    bookmarks,
    dateFilter,
    uniqueItems,
    now,
    onlySaved,
    onlyUnread,
    query,
    readSet,
    source,
    topic,
  ]);

  const [lead, ...rest] = filtered;
  const dateFilterActive = dateFilter !== "all";
  const hiddenForTimestamp = dateFilterActive
    ? items.filter((item) => timestampOf(item) == null).length
    : 0;

  const toggleSaved = (id: string) => {
    setBookmarks(bookmarks.includes(id) ? bookmarks.filter((entry) => entry !== id) : [id, ...bookmarks]);
  };

  const copyLink = async (item: NewsItem) => {
    try {
      await navigator.clipboard.writeText(item.url);
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId((current) => (current === item.id ? null : current)), 2000);
    } catch {
      setCopiedId(null);
    }
  };

  const refresh = () => {
    setState((previous) => ({ ...previous, loading: true }));
    setTick((value) => value + 1);
  };

  const markRead = (id: string) => {
    setReadIds((previous) =>
      previous.includes(id) ? previous : [id, ...previous].slice(0, 1000),
    );
  };

  const actionProps = (item: NewsItem) => ({
    item,
    saved: bookmarks.includes(item.id),
    copied: copiedId === item.id,
    read: readSet.has(item.id),
    onToggleSaved: () => toggleSaved(item.id),
    onCopy: () => void copyLink(item),
    onOpen: () => markRead(item.id),
  });

  return (
    <section className="news-workspace" aria-label="Crypto news">
      <header className="news-ws-head">
        <div className="news-ws-title">
          <span className="view-kicker">Intelligence</span>
          <h2>News</h2>
          <p>
            Publisher headlines from public RSS feeds, linked to the original article. Klurien
            never republishes the body or invents summaries.
          </p>
        </div>
        <div className="news-ws-status">
          <div className="news-ws-status-line">
            <span className="source-pill">
              {state.envelope?.meta.feeds_ok ?? "—"}/{state.envelope?.meta.feeds_total ?? "—"} feeds
            </span>
            <span className={state.envelope?.meta.stale ? "value-warn" : ""}>
              {state.envelope?.meta.stale ? "cached · stale" : "public RSS"}
            </span>
          </div>
          <span className="news-ws-fetched">
            {state.envelope
              ? `Fetched ${formatUtc(state.envelope.meta.fetched_at)} · auto 5m`
              : "Fetching headlines…"}
          </span>
          <div className="news-ws-actions">
            <button className="workspace-action" onClick={refresh} disabled={state.loading}>
              {state.loading ? "Refreshing…" : "Refresh"}
            </button>
            {onInspect ? (
              <button
                className="workspace-action"
                onClick={() =>
                  onInspect({ envelope: state.envelope, loading: state.loading, error: state.error })
                }
                title="Open the lineage drawer with feed status and attribution"
              >
                Data lineage
              </button>
            ) : null}
          </div>
        </div>
      </header>

      <div className="news-ws-toolbar">
        <label className="news-ws-search">
          <span className="visually-hidden">Search news</span>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search headlines, summaries, publishers…"
          />
          {query ? (
            <button type="button" onClick={() => setQuery("")} aria-label="Clear search">
              ✕
            </button>
          ) : null}
        </label>
        <div className="news-ws-modes" role="group" aria-label="News layout">
          {MODES.map((entry) => (
            <button
              key={entry.id}
              className={mode === entry.id ? "is-active" : ""}
              onClick={() => setMode(entry.id)}
              aria-pressed={mode === entry.id}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <div className="news-ws-dates" role="group" aria-label="Published date filter">
          {DATE_FILTERS.map((entry) => (
            <button
              key={entry.id}
              className={dateFilter === entry.id ? "is-active" : ""}
              onClick={() => setDateFilter(entry.id)}
              aria-pressed={dateFilter === entry.id}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <button
          className={`news-saved-filter ${onlySaved ? "is-active" : ""}`}
          onClick={() => setOnlySaved((value) => !value)}
          aria-pressed={onlySaved}
        >
          Saved <em>{bookmarks.length}</em>
        </button>
        <button
          className={`news-saved-filter ${onlyUnread ? "is-active" : ""}`}
          onClick={() => setOnlyUnread((value) => !value)}
          aria-pressed={onlyUnread}
          title="Show only headlines you have not opened in this browser"
        >
          Unread <em>{unreadCount}</em>
        </button>
      </div>

      <div className="news-ws-filters">
        <div className="news-ws-filter-group" role="group" aria-label="Publisher">
          <span className="filter-label">Publisher</span>
          <button
            className={source === "all" ? "is-active" : ""}
            onClick={() => setSource("all")}
            aria-pressed={source === "all"}
          >
            All <em>{items.length}</em>
          </button>
          {sources.map((entry) => (
            <button
              key={entry.id}
              className={source === entry.id ? "is-active" : ""}
              onClick={() => setSource(entry.id)}
              aria-pressed={source === entry.id}
            >
              {entry.name} <em>{entry.count}</em>
            </button>
          ))}
        </div>
        <div className="news-ws-filter-group" role="group" aria-label="Topic">
          <span className="filter-label">Topic</span>
          <button
            className={topic === "all" ? "is-active" : ""}
            onClick={() => setTopic("all")}
            aria-pressed={topic === "all"}
          >
            All
          </button>
          {topicCounts.map((entry) => (
            <button
              key={entry.id}
              className={topic === entry.id ? "is-active" : ""}
              onClick={() => setTopic(topic === entry.id ? "all" : entry.id)}
              aria-pressed={topic === entry.id}
              title="Keyword tag derived from headline text, not an editorial category"
            >
              {entry.label} <em>{entry.count}</em>
            </button>
          ))}
        </div>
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

      {items.length > 0 ? (
        <div className="news-ws-body">
          <div className="news-ws-main">
            <div className="news-ws-result-line">
              <span>
                {filtered.length} of {uniqueItems.length} headlines
                {deduped.hidden > 0 ? ` · ${deduped.hidden} duplicate${deduped.hidden === 1 ? "" : "s"} hidden` : ""}
                {topic !== "all"
                  ? ` · topic ${TOPIC_RULES.find((rule) => rule.id === topic)?.label ?? topic}`
                  : ""}
                {source !== "all" ? ` · ${sources.find((entry) => entry.id === source)?.name ?? source}` : ""}
              </span>
              <span>
                {onlySaved ? "Saved only · " : ""}
                {onlyUnread ? "Unread only · " : ""}
                {dateFilterActive
                  ? `${DATE_FILTERS.find((entry) => entry.id === dateFilter)?.label} window`
                  : "newest first"}
              </span>
            </div>
            {hiddenForTimestamp > 0 ? (
              <p className="news-ws-note">
                {hiddenForTimestamp} {hiddenForTimestamp === 1 ? "item has" : "items have"} no
                publisher timestamp and {hiddenForTimestamp === 1 ? "is" : "are"} hidden while a
                date filter is active. Timestamps are never back-filled.
              </p>
            ) : null}

            {filtered.length === 0 ? (
              <div className="news-ws-empty">
                <b>No headlines match these filters.</b>
                <p>Clear the search or filters to see the full feed.</p>
                <button
                  className="workspace-action"
                  onClick={() => {
                    setQuery("");
                    setSource("all");
                    setTopic("all");
                    setDateFilter("all");
                    setOnlySaved(false);
                    setOnlyUnread(false);
                  }}
                >
                  Reset filters
                </button>
              </div>
            ) : null}

            {lead ? (
              <article className={`news-lead ${readSet.has(lead.id) ? "is-read" : ""}`}>
                <ItemMeta item={lead} />
                <h3 className="news-lead-title">
                  <a href={lead.url} target="_blank" rel="noopener noreferrer">
                    {lead.title}
                  </a>
                </h3>
                {lead.summary ? <p className="news-lead-summary">{lead.summary}</p> : null}
                <ItemTags item={lead} />
                <ItemActions {...actionProps(lead)} />
              </article>
            ) : null}

            {rest.length > 0 ? (
              <>
                <div className="news-feed-divider">
                  <span>Earlier headlines</span>
                  <em>{rest.length}</em>
                </div>
                <div className={`news-ws-feed is-${mode}`}>
                {rest.map((item) =>
                  mode === "grid" ? (
                    <article
                      className={`news-card ${readSet.has(item.id) ? "is-read" : ""}`}
                      key={item.id}
                    >
                      <ItemMeta item={item} />
                      <h3 className="news-card-title">
                        <a href={item.url} target="_blank" rel="noopener noreferrer">
                          {item.title}
                        </a>
                      </h3>
                      {item.summary ? <p className="news-card-summary">{item.summary}</p> : null}
                      <ItemTags item={item} />
                      <ItemActions {...actionProps(item)} />
                    </article>
                  ) : (
                    <article
                      className={`news-row ${mode === "compact" ? "is-compact" : ""} ${
                        readSet.has(item.id) ? "is-read" : ""
                      }`}
                      key={item.id}
                    >
                      <div className="news-row-body">
                        <ItemMeta item={item} />
                        <h3 className="news-row-title">
                          <a href={item.url} target="_blank" rel="noopener noreferrer">
                            {item.title}
                          </a>
                        </h3>
                        {mode === "editorial" && item.summary ? (
                          <p className="news-row-summary">{item.summary}</p>
                        ) : null}
                        <ItemTags item={item} />
                      </div>
                      <ItemActions {...actionProps(item)} />
                    </article>
                  ),
                )}
                </div>
              </>
            ) : null}
          </div>

          <aside className="news-ws-side" aria-label="Feed signals">
            <section className="news-side-block">
              <h3>Topic mix</h3>
              <p className="news-side-note">
                Counts of headline keyword matches in the loaded items. Not an editorial
                classification.
              </p>
              <div className="news-side-bars">
                {topicCounts.slice(0, 8).map((entry) => (
                  <button
                    key={entry.id}
                    onClick={() => setTopic(topic === entry.id ? "all" : entry.id)}
                    className={topic === entry.id ? "is-active" : ""}
                  >
                    <span>{entry.label}</span>
                    <i
                      aria-hidden="true"
                      style={{ width: `${(entry.count / Math.max(1, topicCounts[0]?.count ?? 1)) * 100}%` }}
                    />
                    <b>{entry.count}</b>
                  </button>
                ))}
                {topicCounts.length === 0 ? (
                  <p className="news-side-empty">No topic keywords in the current items.</p>
                ) : null}
              </div>
            </section>

            <section className="news-side-block">
              <h3>Assets mentioned</h3>
              <p className="news-side-note">Ticker names matched in headline text only.</p>
              <div className="news-side-chips">
                {assetCounts.map((entry) => (
                  <button
                    key={entry.symbol}
                    className="news-tag is-asset"
                    onClick={() => setQuery(entry.symbol)}
                    title={`Show headlines mentioning ${entry.symbol}`}
                  >
                    {entry.symbol} <em>{entry.count}</em>
                  </button>
                ))}
                {assetCounts.length === 0 ? (
                  <p className="news-side-empty">No tracked tickers in the current headlines.</p>
                ) : null}
              </div>
            </section>

            <section className="news-side-block">
              <h3>Publisher mix</h3>
              <ul className="news-side-list">
                {sources.map((entry) => (
                  <li key={entry.id}>
                    <button onClick={() => setSource(source === entry.id ? "all" : entry.id)}>
                      <span>{entry.name}</span>
                      <b>{entry.count}</b>
                    </button>
                  </li>
                ))}
              </ul>
            </section>

            <section className="news-side-block">
              <h3>Regulatory mentions</h3>
              <p className="news-side-note">
                Real headlines whose text mentions a regulator or policy term.
              </p>
              {regulatoryItems.length > 0 ? (
                <ul className="news-side-headlines">
                  {regulatoryItems.map((item) => (
                    <li key={item.id}>
                      <a href={item.url} target="_blank" rel="noopener noreferrer">
                        {item.title}
                      </a>
                      <span>
                        {item.source} · {relativeAge(item.published_at)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="news-side-empty">No regulatory terms in the current headlines.</p>
              )}
            </section>

            <p className="news-side-disclaimer">
              No prices, sentiment scores or generated summaries are shown in this column. Every
              number is a count of the loaded publisher headlines.
            </p>
          </aside>
        </div>
      ) : null}

      {feeds.length > 0 ? (
        <footer className="news-ws-foot">
          <span className="news-foot-label">Feeds</span>
          {feeds.map((feed) => (
            <span
              key={feed.id}
              className={feed.status === "ok" ? "news-feed is-ok" : "news-feed is-error"}
              title={feed.detail ?? undefined}
            >
              {feed.name} · {feed.status === "ok" ? `${feed.items} items` : "unavailable"}
            </span>
          ))}
          <span className="news-ws-foot-note">
            {state.envelope?.meta.note ??
              "Headlines are the publishers' own public feeds; summaries are trimmed plain text."}
          </span>
        </footer>
      ) : null}
    </section>
  );
}
