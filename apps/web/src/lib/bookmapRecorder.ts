"use client";

import { useEffect, useState } from "react";

import { normalizeUsdBase } from "./browserBars";
import { CRYPTO_VENUES, HYPERLIQUID_COINS } from "./hooks";
import {
  BOOK_BUCKETS,
  BOOK_BUCKET_PCT,
  type BookBubble,
  type BookFrame,
} from "./viz/types";

/**
 * Forward recorder for Bookmap-style market-depth heatmaps.
 *
 * It keeps a full-depth L2 book from a public venue WebSocket, samples it once
 * per second into ±1% price buckets around mid (1bp steps), and aggregates
 * executed prints per bucket and venue-reported aggressor side. A bounded
 * session buffer is retained per symbol in memory; nothing is backfilled.
 *
 * Venue order:
 *   1. Coinbase Exchange WebSocket (`level2_batch` + `matches`) — full book and
 *      taker-side prints from one connection. Works without Binance access.
 *   2. Kraken WebSocket v2 (`book` depth 500 + `trade`) — used when Coinbase
 *      rejects the product or its feed is unreachable.
 *   3. REST depth polling: Kraken (500 levels) → Binance spot (500 levels, if
 *      reachable) → Hyperliquid L2 (20 levels). Frames carry no venue bubbles on
 *      this path; the live tape overlays bubbles instead.
 */

const SAMPLE_MS = 1000;
const MAX_FRAMES = 1800; // 30 minutes at one frame per second
const MAX_STORED_SYMBOLS = 4;
const WINDOW_DEPTH_PCT = BOOK_BUCKETS * BOOK_BUCKET_PCT;

export type BookRecorderStatus =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "unavailable";

export interface BookRecordingState {
  symbol: string;
  venue: string;
  transport: string;
  status: BookRecorderStatus;
  detail: string | null;
  frames: BookFrame[];
  startedAt: number | null;
}

interface RawLevel {
  price: number;
  size: number;
}

interface BufferedTrade {
  price: number;
  qty: number;
  side: "buy" | "sell" | null;
  at: number;
}

interface RecorderStore {
  symbol: string;
  state: BookRecordingState;
  listeners: Set<() => void>;
  keepAlive: number;
  running: boolean;
  cleanup: (() => void) | null;
  lastUsed: number;
}

const stores = new Map<string, RecorderStore>();

function emptyState(symbol: string): BookRecordingState {
  return {
    symbol,
    venue: "",
    transport: "",
    status: "idle",
    detail: null,
    frames: [],
    startedAt: null,
  };
}

function getStore(symbol: string): RecorderStore {
  const key = symbol.toUpperCase();
  const existing = stores.get(key);
  if (existing) return existing;
  if (stores.size >= MAX_STORED_SYMBOLS) {
    const idle = [...stores.values()]
      .filter((store) => !store.running && store.listeners.size === 0 && store.keepAlive === 0)
      .sort((left, right) => left.lastUsed - right.lastUsed);
    while (stores.size >= MAX_STORED_SYMBOLS && idle.length > 0) {
      const victim = idle.shift();
      if (victim) stores.delete(victim.symbol);
    }
  }
  const store: RecorderStore = {
    symbol: key,
    state: emptyState(key),
    listeners: new Set(),
    keepAlive: 0,
    running: false,
    cleanup: null,
    lastUsed: Date.now(),
  };
  stores.set(key, store);
  return store;
}

function publish(store: RecorderStore, patch: Partial<BookRecordingState>): void {
  store.state = { ...store.state, ...patch };
  store.lastUsed = Date.now();
  for (const listener of [...store.listeners]) listener();
}

function appendFrame(
  store: RecorderStore,
  frame: BookFrame,
  meta: { venue: string; transport: string },
): void {
  const frames = [...store.state.frames, frame];
  if (frames.length > MAX_FRAMES) frames.splice(0, frames.length - MAX_FRAMES);
  publish(store, {
    frames,
    startedAt: store.state.startedAt ?? frame.at,
    venue: meta.venue,
    transport: meta.transport,
    status: "live",
    detail: null,
  });
}

function aggregateBubbles(trades: BufferedTrade[], mid: number): BookBubble[] {
  if (trades.length === 0 || !Number.isFinite(mid) || mid <= 0) return [];
  const groups = new Map<
    string,
    { qty: number; notional: number; side: "buy" | "sell" | null }
  >();
  for (const trade of trades) {
    if (!Number.isFinite(trade.price) || !Number.isFinite(trade.qty) || trade.qty <= 0) {
      continue;
    }
    const offsetPct = ((trade.price - mid) / mid) * 100;
    if (Math.abs(offsetPct) > WINDOW_DEPTH_PCT) continue;
    const row = Math.floor(offsetPct / BOOK_BUCKET_PCT);
    const key = `${trade.side ?? "n"}:${row}`;
    const current = groups.get(key);
    if (current) {
      current.qty += trade.qty;
      current.notional += trade.price * trade.qty;
    } else {
      groups.set(key, {
        qty: trade.qty,
        notional: trade.price * trade.qty,
        side: trade.side,
      });
    }
  }
  return [...groups.values()].map((group) => ({
    price: group.notional / group.qty,
    qty: group.qty,
    side: group.side,
  }));
}

function frameFromMaps(
  at: number,
  rawBids: Map<string, number>,
  rawAsks: Map<string, number>,
  scale: number,
  trades: BufferedTrade[],
): BookFrame | null {
  if (rawBids.size === 0 || rawAsks.size === 0) return null;
  let bestBid = -Infinity;
  let bestAsk = Infinity;
  for (const priceText of rawBids.keys()) {
    const price = Number(priceText);
    if (Number.isFinite(price) && price > bestBid) bestBid = price;
  }
  for (const priceText of rawAsks.keys()) {
    const price = Number(priceText);
    if (Number.isFinite(price) && price < bestAsk) bestAsk = price;
  }
  if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk) || bestBid <= 0) return null;
  if (bestAsk <= bestBid) return null;
  const midRaw = (bestBid + bestAsk) / 2;
  if (!Number.isFinite(midRaw) || midRaw <= 0) return null;

  const bid = new Array<number>(BOOK_BUCKETS).fill(0);
  const ask = new Array<number>(BOOK_BUCKETS).fill(0);
  let bidLevels = 0;
  let askLevels = 0;
  for (const [priceText, size] of rawBids) {
    if (!Number.isFinite(size) || size <= 0) continue;
    const price = Number(priceText);
    if (!Number.isFinite(price)) continue;
    const offsetPct = ((midRaw - price) / midRaw) * 100;
    if (offsetPct < 0) continue;
    const bucket = Math.floor(offsetPct / BOOK_BUCKET_PCT + 1e-9);
    if (bucket < 0 || bucket >= BOOK_BUCKETS) continue;
    bid[bucket] += size / scale;
    bidLevels += 1;
  }
  for (const [priceText, size] of rawAsks) {
    if (!Number.isFinite(size) || size <= 0) continue;
    const price = Number(priceText);
    if (!Number.isFinite(price)) continue;
    const offsetPct = ((price - midRaw) / midRaw) * 100;
    if (offsetPct < 0) continue;
    const bucket = Math.floor(offsetPct / BOOK_BUCKET_PCT + 1e-9);
    if (bucket < 0 || bucket >= BOOK_BUCKETS) continue;
    ask[bucket] += size / scale;
    askLevels += 1;
  }
  if (bidLevels === 0 || askLevels === 0) return null;
  const mid = midRaw * scale;
  return {
    at,
    mid,
    bestBid: bestBid * scale,
    bestAsk: bestAsk * scale,
    bid,
    ask,
    bidLevels,
    askLevels,
    bubbles: aggregateBubbles(trades, mid),
  };
}

function frameFromLevels(
  at: number,
  bids: RawLevel[],
  asks: RawLevel[],
  bubbles: BookBubble[],
): BookFrame | null {
  let bestBid = -Infinity;
  let bestAsk = Infinity;
  for (const level of bids) {
    if (
      Number.isFinite(level.price) &&
      Number.isFinite(level.size) &&
      level.size > 0 &&
      level.price > bestBid
    ) {
      bestBid = level.price;
    }
  }
  for (const level of asks) {
    if (
      Number.isFinite(level.price) &&
      Number.isFinite(level.size) &&
      level.size > 0 &&
      level.price < bestAsk
    ) {
      bestAsk = level.price;
    }
  }
  if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk) || bestBid <= 0) return null;
  if (bestAsk <= bestBid) return null;
  const mid = (bestBid + bestAsk) / 2;
  const bid = new Array<number>(BOOK_BUCKETS).fill(0);
  const ask = new Array<number>(BOOK_BUCKETS).fill(0);
  let bidLevels = 0;
  let askLevels = 0;
  for (const level of bids) {
    if (!Number.isFinite(level.price) || !Number.isFinite(level.size) || level.size <= 0) {
      continue;
    }
    const offsetPct = ((mid - level.price) / mid) * 100;
    if (offsetPct < 0) continue;
    const bucket = Math.floor(offsetPct / BOOK_BUCKET_PCT + 1e-9);
    if (bucket < 0 || bucket >= BOOK_BUCKETS) continue;
    bid[bucket] += level.size;
    bidLevels += 1;
  }
  for (const level of asks) {
    if (!Number.isFinite(level.price) || !Number.isFinite(level.size) || level.size <= 0) {
      continue;
    }
    const offsetPct = ((level.price - mid) / mid) * 100;
    if (offsetPct < 0) continue;
    const bucket = Math.floor(offsetPct / BOOK_BUCKET_PCT + 1e-9);
    if (bucket < 0 || bucket >= BOOK_BUCKETS) continue;
    ask[bucket] += level.size;
    askLevels += 1;
  }
  if (bidLevels === 0 || askLevels === 0) return null;
  return {
    at,
    mid,
    bestBid,
    bestAsk,
    bid,
    ask,
    bidLevels,
    askLevels,
    bubbles: bubbles.filter((bubble) => {
      const offsetPct = ((bubble.price - mid) / mid) * 100;
      return Number.isFinite(offsetPct) && Math.abs(offsetPct) <= WINDOW_DEPTH_PCT;
    }),
  };
}

function trimSeen(seen: Set<string>): void {
  if (seen.size <= 6000) return;
  const keep = [...seen].slice(-3000);
  seen.clear();
  for (const value of keep) seen.add(value);
}

/* ------------------------------------------------------- Coinbase WS driver */

function runCoinbase(
  store: RecorderStore,
  product: string,
  scale: number,
  onFail: (reason: string) => void,
): () => void {
  let disposed = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let snapshotTimer: number | null = null;
  let attempt = 0;
  let everReady = false;
  let ready = false;
  const bids = new Map<string, number>();
  const asks = new Map<string, number>();
  const seen = new Set<string>();
  let trades: BufferedTrade[] = [];

  const venue = "Coinbase Exchange";
  const transport = `WebSocket · full L2 book (level2_batch) + matches · ${product}`;

  const teardown = () => {
    if (reconnectTimer != null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (snapshotTimer != null) {
      window.clearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
    if (socket) {
      const old = socket;
      socket = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      try {
        old.close();
      } catch {
        // Already closed.
      }
    }
  };

  const fail = (reason: string) => {
    if (disposed) return;
    disposed = true;
    teardown();
    onFail(reason);
  };

  const connect = () => {
    if (disposed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket("wss://ws-feed.exchange.coinbase.com");
    } catch {
      fail("browser could not open the Coinbase feed");
      return;
    }
    socket = ws;
    ws.onopen = () => {
      if (disposed || socket !== ws) return;
      ws.send(
        JSON.stringify({
          type: "subscribe",
          product_ids: [product],
          channels: ["level2_batch", "matches"],
        }),
      );
    };
    ws.onmessage = (event) => {
      if (disposed || socket !== ws) return;
      try {
        const payload = JSON.parse(String(event.data)) as {
          type?: string;
          product_id?: string;
          message?: string;
          reason?: string;
          bids?: Array<[string, string]>;
          asks?: Array<[string, string]>;
          changes?: Array<[string, string, string]>;
          trade_id?: number;
          price?: string;
          size?: string;
          side?: string;
          time?: string;
        };
        if (payload.type === "error") {
          fail(payload.message ?? payload.reason ?? "Coinbase subscription rejected");
          return;
        }
        if (payload.type === "snapshot") {
          if (payload.product_id !== product) return;
          bids.clear();
          asks.clear();
          for (const [price, size] of payload.bids ?? []) {
            const qty = Number(size);
            if (Number.isFinite(qty) && qty > 0) bids.set(price, qty);
          }
          for (const [price, size] of payload.asks ?? []) {
            const qty = Number(size);
            if (Number.isFinite(qty) && qty > 0) asks.set(price, qty);
          }
          if (bids.size === 0 || asks.size === 0) return;
          ready = true;
          everReady = true;
          attempt = 0;
          trades = [];
          if (snapshotTimer != null) {
            window.clearTimeout(snapshotTimer);
            snapshotTimer = null;
          }
          publish(store, { venue, transport, status: "live", detail: null });
          return;
        }
        if (payload.type === "l2update") {
          if (payload.product_id !== product || !ready) return;
          for (const change of payload.changes ?? []) {
            if (!Array.isArray(change) || change.length < 3) continue;
            const [side, price, size] = change;
            const qty = Number(size);
            if (!Number.isFinite(qty) || !price) continue;
            const target = side === "buy" ? bids : side === "sell" ? asks : null;
            if (!target) continue;
            if (qty > 0) target.set(price, qty);
            else target.delete(price);
          }
          return;
        }
        if (payload.type === "match" || payload.type === "last_match") {
          if (payload.product_id !== product || !ready) return;
          const id = payload.trade_id != null ? `coinbase-${payload.trade_id}` : "";
          if (!id || seen.has(id)) return;
          seen.add(id);
          trimSeen(seen);
          const price = Number(payload.price) * scale;
          const qty = Number(payload.size) / scale;
          const at = payload.time ? Date.parse(payload.time) : Date.now();
          if (!Number.isFinite(price) || !Number.isFinite(qty) || !Number.isFinite(at)) return;
          // Coinbase reports the maker side; the taker (aggressor) is opposite.
          const makerSide = payload.side === "buy" || payload.side === "sell" ? payload.side : null;
          const side = makerSide === "buy" ? "sell" : makerSide === "sell" ? "buy" : null;
          if (trades.length < 6000) trades.push({ price, qty, side, at });
        }
      } catch {
        // Malformed frame; the next valid frame replaces it.
      }
    };
    ws.onerror = () => {
      // The close handler decides whether to retry or fall back.
    };
    ws.onclose = () => {
      if (disposed || socket !== ws) return;
      socket = null;
      ready = false;
      if (!everReady) {
        if (attempt >= 1) {
          fail("Coinbase Exchange feed unavailable");
          return;
        }
        attempt += 1;
        publish(store, {
          venue,
          transport,
          status: "reconnecting",
          detail: "Coinbase Exchange feed retrying…",
        });
        reconnectTimer = window.setTimeout(connect, 1200);
        return;
      }
      attempt += 1;
      publish(store, {
        status: "reconnecting",
        detail: "Coinbase Exchange feed disconnected; resubscribing…",
      });
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
      reconnectTimer = window.setTimeout(connect, delay);
    };
  };

  publish(store, {
    status: "connecting",
    detail: `Waiting for a full-depth ${product} snapshot from Coinbase Exchange…`,
  });
  snapshotTimer = window.setTimeout(() => {
    if (!disposed && !ready) fail("Coinbase snapshot timed out");
  }, 25_000);
  const sampleTimer = window.setInterval(() => {
    if (disposed || !ready) return;
    const frame = frameFromMaps(Date.now(), bids, asks, scale, trades);
    trades = [];
    if (!frame) return;
    appendFrame(store, frame, { venue, transport });
  }, SAMPLE_MS);
  connect();

  return () => {
    disposed = true;
    window.clearInterval(sampleTimer);
    teardown();
  };
}

/* --------------------------------------------------------- Kraken WS driver */

function runKraken(
  store: RecorderStore,
  krakenSymbol: string,
  scale: number,
  onFail: (reason: string) => void,
): () => void {
  let disposed = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let snapshotTimer: number | null = null;
  let attempt = 0;
  let everReady = false;
  let ready = false;
  const bids = new Map<string, number>();
  const asks = new Map<string, number>();
  const seen = new Set<string>();
  let trades: BufferedTrade[] = [];

  const venue = "Kraken";
  const transport = `WebSocket v2 · book depth 500 + trade · ${krakenSymbol}`;

  const teardown = () => {
    if (reconnectTimer != null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (snapshotTimer != null) {
      window.clearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
    if (socket) {
      const old = socket;
      socket = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      try {
        old.close();
      } catch {
        // Already closed.
      }
    }
  };

  const fail = (reason: string) => {
    if (disposed) return;
    disposed = true;
    teardown();
    onFail(reason);
  };

  const connect = () => {
    if (disposed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket("wss://ws.kraken.com/v2");
    } catch {
      fail("browser could not open the Kraken feed");
      return;
    }
    socket = ws;
    ws.onopen = () => {
      if (disposed || socket !== ws) return;
      ws.send(
        JSON.stringify({
          method: "subscribe",
          params: { channel: "book", symbol: [krakenSymbol], depth: 500, snapshot: true },
        }),
      );
      ws.send(
        JSON.stringify({
          method: "subscribe",
          params: { channel: "trade", symbol: [krakenSymbol], snapshot: false },
        }),
      );
    };
    ws.onmessage = (event) => {
      if (disposed || socket !== ws) return;
      try {
        const payload = JSON.parse(String(event.data)) as {
          channel?: string;
          type?: string;
          method?: string;
          success?: boolean;
          error?: string;
          data?: Array<{
            symbol?: string;
            bids?: Array<{ price: number | string; qty: number | string }>;
            asks?: Array<{ price: number | string; qty: number | string }>;
            side?: string;
            price?: number | string;
            qty?: number | string;
            trade_id?: number;
            timestamp?: string;
          }>;
        };
        if (payload.success === false || payload.error) {
          fail(payload.error ?? "Kraken subscription rejected");
          return;
        }
        if (payload.channel === "book") {
          const entries = payload.data ?? [];
          if (payload.type === "snapshot") {
            bids.clear();
            asks.clear();
            for (const entry of entries) {
              if (entry.symbol && entry.symbol !== krakenSymbol) continue;
              for (const level of entry.bids ?? []) {
                const price = String(level.price);
                const qty = Number(level.qty);
                if (Number.isFinite(qty) && qty > 0) bids.set(price, qty);
              }
              for (const level of entry.asks ?? []) {
                const price = String(level.price);
                const qty = Number(level.qty);
                if (Number.isFinite(qty) && qty > 0) asks.set(price, qty);
              }
            }
            if (bids.size === 0 || asks.size === 0) return;
            ready = true;
            everReady = true;
            attempt = 0;
            trades = [];
            if (snapshotTimer != null) {
              window.clearTimeout(snapshotTimer);
              snapshotTimer = null;
            }
            publish(store, { venue, transport, status: "live", detail: null });
            return;
          }
          if (!ready) return;
          for (const entry of entries) {
            if (entry.symbol && entry.symbol !== krakenSymbol) continue;
            for (const level of entry.bids ?? []) {
              const price = String(level.price);
              const qty = Number(level.qty);
              if (!Number.isFinite(qty)) continue;
              if (qty > 0) bids.set(price, qty);
              else bids.delete(price);
            }
            for (const level of entry.asks ?? []) {
              const price = String(level.price);
              const qty = Number(level.qty);
              if (!Number.isFinite(qty)) continue;
              if (qty > 0) asks.set(price, qty);
              else asks.delete(price);
            }
          }
          return;
        }
        if (payload.channel === "trade") {
          if (!ready) return;
          for (const entry of payload.data ?? []) {
            const id = entry.trade_id != null ? `kraken-${entry.trade_id}` : "";
            if (!id || seen.has(id)) continue;
            seen.add(id);
            trimSeen(seen);
            const price = Number(entry.price) * scale;
            const qty = Number(entry.qty) / scale;
            const at = entry.timestamp ? Date.parse(entry.timestamp) : Date.now();
            if (!Number.isFinite(price) || !Number.isFinite(qty) || !Number.isFinite(at)) {
              continue;
            }
            // Kraken v2 trade `side` is the side of the taker (aggressor).
            const side = entry.side === "buy" || entry.side === "sell" ? entry.side : null;
            if (trades.length < 6000) trades.push({ price, qty, side, at });
          }
        }
      } catch {
        // Malformed frame; ignored.
      }
    };
    ws.onerror = () => {
      // The close handler decides whether to retry or fall back.
    };
    ws.onclose = () => {
      if (disposed || socket !== ws) return;
      socket = null;
      ready = false;
      if (!everReady) {
        if (attempt >= 1) {
          fail("Kraken feed unavailable");
          return;
        }
        attempt += 1;
        publish(store, {
          venue,
          transport,
          status: "reconnecting",
          detail: "Kraken feed retrying…",
        });
        reconnectTimer = window.setTimeout(connect, 1200);
        return;
      }
      attempt += 1;
      publish(store, {
        status: "reconnecting",
        detail: "Kraken feed disconnected; resubscribing…",
      });
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
      reconnectTimer = window.setTimeout(connect, delay);
    };
  };

  publish(store, {
    status: "connecting",
    detail: `Opening the ${krakenSymbol} depth-500 book on Kraken…`,
  });
  snapshotTimer = window.setTimeout(() => {
    if (!disposed && !ready) fail("Kraken snapshot timed out");
  }, 20_000);
  const sampleTimer = window.setInterval(() => {
    if (disposed || !ready) return;
    const frame = frameFromMaps(Date.now(), bids, asks, scale, trades);
    trades = [];
    if (!frame) return;
    appendFrame(store, frame, { venue, transport });
  }, SAMPLE_MS);
  connect();

  return () => {
    disposed = true;
    window.clearInterval(sampleTimer);
    teardown();
  };
}

/* --------------------------------------------------------------- REST driver */

interface RestEndpoint {
  id: string;
  venue: string;
  transport: string;
  load: (signal: AbortSignal) => Promise<{ bids: RawLevel[]; asks: RawLevel[] }>;
}

function scaledLevels(
  levels: Array<{ price: number; size: number }>,
  scale: number,
): RawLevel[] {
  const output: RawLevel[] = [];
  for (const level of levels) {
    if (!Number.isFinite(level.price) || !Number.isFinite(level.size) || level.size <= 0) {
      continue;
    }
    output.push({ price: level.price * scale, size: level.size / scale });
  }
  return output;
}

function restEndpoints(symbol: string, parsed: { base: string; scale: number }): RestEndpoint[] {
  const known = CRYPTO_VENUES[symbol] ?? {};
  const endpoints: RestEndpoint[] = [];

  const krakenPair = known.kraken ? known.kraken.replace("/", "") : `${parsed.base}USD`;
  endpoints.push({
    id: "kraken",
    venue: "Kraken",
    transport: `REST depth count 500 · ${krakenPair}`,
    load: async (signal) => {
      const response = await fetch(
        `https://api.kraken.com/0/public/Depth?pair=${encodeURIComponent(krakenPair)}&count=500`,
        { signal },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = (await response.json()) as {
        error?: string[];
        result?: Record<
          string,
          {
            bids?: Array<[string, string, string]>;
            asks?: Array<[string, string, string]>;
          }
        >;
      };
      if (payload.error && payload.error.length > 0) {
        throw new Error(payload.error.join(", "));
      }
      const result = payload.result ?? {};
      const key = Object.keys(result)[0];
      const book = key ? result[key] : undefined;
      if (!book || !book.bids?.length || !book.asks?.length) {
        throw new Error("no book");
      }
      return {
        bids: scaledLevels(
          book.bids.map(([price, size]) => ({ price: Number(price), size: Number(size) })),
          parsed.scale,
        ),
        asks: scaledLevels(
          book.asks.map(([price, size]) => ({ price: Number(price), size: Number(size) })),
          parsed.scale,
        ),
      };
    },
  });

  const binancePair = known.binance ?? `${parsed.base}USDT`;
  const binanceScale = known.binance ? 1 : parsed.scale;
  endpoints.push({
    id: "binance",
    venue: `Binance spot (${binancePair})`,
    transport: "REST depth limit 500 · USDT-quoted",
    load: async (signal) => {
      const response = await fetch(
        `https://api.binance.com/api/v3/depth?symbol=${encodeURIComponent(binancePair)}&limit=500`,
        { signal },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = (await response.json()) as {
        bids?: Array<[string, string]>;
        asks?: Array<[string, string]>;
      };
      if (!payload.bids?.length || !payload.asks?.length) throw new Error("no book");
      return {
        bids: scaledLevels(
          payload.bids.map(([price, size]) => ({ price: Number(price), size: Number(size) })),
          binanceScale,
        ),
        asks: scaledLevels(
          payload.asks.map(([price, size]) => ({ price: Number(price), size: Number(size) })),
          binanceScale,
        ),
      };
    },
  });

  const hyperCoin = HYPERLIQUID_COINS[symbol] ?? parsed.base;
  endpoints.push({
    id: "hyperliquid",
    venue: "Hyperliquid perp",
    transport: `REST l2Book · top 20 levels only · ${hyperCoin}`,
    load: async (signal) => {
      const response = await fetch("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "l2Book", coin: hyperCoin }),
        signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = (await response.json()) as {
        levels?: [
          Array<{ px: string; sz: string }>,
          Array<{ px: string; sz: string }>,
        ];
      };
      const bids = payload.levels?.[0] ?? [];
      const asks = payload.levels?.[1] ?? [];
      if (bids.length === 0 || asks.length === 0) throw new Error("no book");
      return {
        bids: scaledLevels(
          bids.map((level) => ({ price: Number(level.px), size: Number(level.sz) })),
          parsed.scale,
        ),
        asks: scaledLevels(
          asks.map((level) => ({ price: Number(level.px), size: Number(level.sz) })),
          parsed.scale,
        ),
      };
    },
  });

  return endpoints;
}

function runRest(
  store: RecorderStore,
  parsed: { base: string; scale: number },
  reason: string,
): () => void {
  let disposed = false;
  let timer: number | null = null;
  let controller: AbortController | null = null;
  let index = 0;
  let failures = 0;
  const endpoints = restEndpoints(store.symbol, parsed);

  publish(store, {
    status: "connecting",
    detail: `${reason ? `${reason} · ` : ""}trying REST depth…`,
  });

  const schedule = (delay: number) => {
    if (disposed) return;
    timer = window.setTimeout(() => {
      void poll();
    }, delay);
  };

  const poll = async () => {
    if (disposed) return;
    const errors: string[] = [];
    for (let step = 0; step < endpoints.length; step += 1) {
      if (disposed) return;
      const endpointIndex = (index + step) % endpoints.length;
      const endpoint = endpoints[endpointIndex];
      const abort = new AbortController();
      controller = abort;
      const timeout = window.setTimeout(() => abort.abort(), 9000);
      try {
        const book = await endpoint.load(abort.signal);
        window.clearTimeout(timeout);
        controller = null;
        if (disposed) return;
        const frame = frameFromLevels(Date.now(), book.bids, book.asks, []);
        if (!frame) throw new Error("book outside grid");
        index = endpointIndex;
        failures = 0;
        appendFrame(store, frame, { venue: endpoint.venue, transport: endpoint.transport });
        schedule(2000);
        return;
      } catch (error) {
        window.clearTimeout(timeout);
        controller = null;
        errors.push(`${endpoint.id}: ${error instanceof Error ? error.message : "failed"}`);
      }
    }
    if (disposed) return;
    failures += 1;
    publish(store, {
      status: "unavailable",
      detail: `REST depth unavailable (${errors.join(" · ")})`,
    });
    schedule(Math.min(15_000, 2000 * Math.min(failures + 1, 5)));
  };

  void poll();
  return () => {
    disposed = true;
    if (timer != null) window.clearTimeout(timer);
    controller?.abort();
  };
}

/* ------------------------------------------------------------- orchestration */

function startStore(store: RecorderStore): void {
  if (store.running) return;
  const parsed = normalizeUsdBase(store.symbol);
  if (!parsed) {
    publish(store, {
      status: "unavailable",
      detail: `No USD market mapping exists for ${store.symbol}.`,
    });
    return;
  }
  store.running = true;
  store.lastUsed = Date.now();
  let disposed = false;
  let currentCleanup: (() => void) | null = null;

  const install = (driver: () => (() => void) | null) => {
    if (disposed) return;
    currentCleanup?.();
    currentCleanup = driver();
  };

  const fallback = (reason: string) => {
    if (disposed) return;
    install(() => runRest(store, parsed, reason));
  };

  const known = CRYPTO_VENUES[store.symbol] ?? {};
  const hasKnownMap = Object.keys(known).length > 0;

  const tryKraken = (reason: string) => {
    if (disposed) return;
    if (hasKnownMap && !known.kraken) {
      fallback(
        `${reason ? `${reason} · ` : ""}${store.symbol} is not listed on Coinbase or Kraken; REST depth`,
      );
      return;
    }
    const krakenSymbol = known.kraken ?? `${parsed.base}/USD`;
    install(() =>
      runKraken(store, krakenSymbol, parsed.scale, (krakenReason) => {
        fallback(`${reason ? `${reason} · ` : ""}${krakenReason}`);
      }),
    );
  };

  if (hasKnownMap && !known.coinbase) {
    tryKraken("");
  } else {
    const product = `${parsed.base}-USD`;
    install(() =>
      runCoinbase(store, product, parsed.scale, (reason) => {
        tryKraken(reason);
      }),
    );
  }

  store.cleanup = () => {
    disposed = true;
    currentCleanup?.();
    currentCleanup = null;
    store.running = false;
  };
}

function maybeStop(store: RecorderStore): void {
  if (store.keepAlive > 0 || store.listeners.size > 0) return;
  if (!store.running) return;
  store.cleanup?.();
  store.cleanup = null;
  store.running = false;
  if (store.state.status !== "unavailable") {
    publish(store, {
      status: "idle",
      detail: "Recording paused while this pair is not selected.",
    });
  }
}

/**
 * Keeps recording for the active pair even when the Visuals panel is closed.
 * Call once from the terminal shell; it has no state and causes no re-renders.
 */
export function useEnsureBookRecording(symbol: string): void {
  useEffect(() => {
    const key = symbol.trim().toUpperCase();
    if (!key) return;
    const store = getStore(key);
    store.keepAlive += 1;
    if (!store.running) startStore(store);
    return () => {
      store.keepAlive = Math.max(0, store.keepAlive - 1);
      maybeStop(store);
    };
  }, [symbol]);
}

/**
 * Subscribes to the forward-recorded full-depth book for `symbol`. Frames
 * update once per second and survive tab switches in this browser session.
 */
export function useBookRecording(symbol: string): BookRecordingState {
  const key = symbol.trim().toUpperCase();
  const [snapshot, setSnapshot] = useState<{
    key: string;
    state: BookRecordingState | null;
  }>({ key: "", state: null });

  useEffect(() => {
    if (!key) return;
    const store = getStore(key);
    const listener = () => setSnapshot({ key, state: store.state });
    store.listeners.add(listener);
    listener();
    if (!store.running) startStore(store);
    return () => {
      store.listeners.delete(listener);
      maybeStop(store);
    };
  }, [key]);

  if (snapshot.key === key && snapshot.state) return snapshot.state;
  return emptyState(key);
}
