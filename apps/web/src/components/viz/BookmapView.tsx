"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type { BookFrame, VizPayload } from "@/lib/viz/types";

/**
 * Bookmap-style liquidity heatmap.
 *
 * Y axis is price, X axis is time. Colour is displayed resting size (the
 * forward-recorded book), bubbles are executed volume at trade price (shape
 * and colour encode the venue-reported aggressor side), the mid price is a
 * line, and the right strip is executed volume by price. Everything is drawn
 * from the session recording passed in the payload; no history is invented.
 */

type BookmapPayload = Extract<VizPayload, { kind: "bookmap" }>;

const WIDTH = 780;
const HEIGHT = 360;
const PAD = { top: 16, bottom: 26, left: 68, right: 14 };
const PROFILE = { gap: 10, width: 56 };
const PLAY_STEP_MS = 280;
const DEPTH_OPTIONS = [
  { value: 0.1, label: "±0.10%" },
  { value: 0.25, label: "±0.25%" },
  { value: 0.5, label: "±0.50%" },
  { value: 1, label: "±1.00%" },
];
const WINDOW_OPTIONS = [
  { value: 60_000, label: "1m" },
  { value: 180_000, label: "3m" },
  { value: 600_000, label: "10m" },
  { value: 0, label: "Full" },
];

const HEAT_STOPS: Array<[number, [number, number, number]]> = [
  [0, [15, 27, 45]],
  [0.22, [22, 53, 88]],
  [0.48, [37, 99, 154]],
  [0.7, [74, 153, 207]],
  [0.86, [154, 209, 228]],
  [0.95, [243, 221, 163]],
  [1, [255, 240, 196]],
];

function heatColor(ratio: number): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  let lower = HEAT_STOPS[0];
  let upper = HEAT_STOPS[HEAT_STOPS.length - 1];
  for (let index = 1; index < HEAT_STOPS.length; index += 1) {
    if (clamped <= HEAT_STOPS[index][0]) {
      lower = HEAT_STOPS[index - 1];
      upper = HEAT_STOPS[index];
      break;
    }
  }
  const span = upper[0] - lower[0] || 1;
  const t = (clamped - lower[0]) / span;
  const channel = (channelIndex: 0 | 1 | 2) =>
    Math.round(lower[1][channelIndex] + (upper[1][channelIndex] - lower[1][channelIndex]) * t);
  return `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
}

const HEAT_LUT = Array.from({ length: 128 }, (_, index) => heatColor(index / 127));

function fmtPrice(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  if (magnitude >= 1000) {
    return value.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  if (magnitude >= 1) return value.toFixed(3);
  if (magnitude >= 0.01) return value.toFixed(4);
  return value.toFixed(6);
}

function fmtQty(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  if (magnitude >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (magnitude >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  if (magnitude >= 100) return value.toFixed(1);
  if (magnitude >= 1) return value.toFixed(3);
  if (magnitude > 0) return value.toPrecision(3);
  return "0";
}

function clockTime(at: number): string {
  return new Date(at).toISOString().slice(11, 19);
}

interface ViewWindow {
  visible: BookFrame[];
  dt: number;
  domainStart: number;
  domainEnd: number;
  priceMin: number;
  priceMax: number;
}

function medianFrameSpacing(frames: BookFrame[]): number {
  const tail = frames.slice(-90);
  const diffs: number[] = [];
  for (let index = 1; index < tail.length; index += 1) {
    const diff = tail[index].at - tail[index - 1].at;
    if (diff >= 200 && diff <= 60_000) diffs.push(diff);
  }
  if (diffs.length === 0) return 1000;
  diffs.sort((left, right) => left - right);
  return diffs[Math.floor(diffs.length / 2)];
}

function computeView(
  frames: BookFrame[],
  cutoffIndex: number,
  windowMs: number,
  depthPct: number,
): ViewWindow | null {
  if (frames.length === 0) return null;
  const cutoff = Math.max(0, Math.min(frames.length - 1, cutoffIndex));
  const sessionStart = frames[0].at;
  const end = frames[cutoff];
  if (!end) return null;
  const dt = medianFrameSpacing(frames.slice(0, cutoff + 1));
  const half = dt / 2;
  const domainEnd = end.at + half;
  const rawStart = windowMs > 0 ? domainEnd - windowMs : sessionStart - half;
  const domainStart = Math.min(
    domainEnd - dt,
    Math.max(rawStart, sessionStart - half),
  );
  const visible = frames
    .slice(0, cutoff + 1)
    .filter((frame) => frame.at + half > domainStart && frame.at - half < domainEnd);
  if (visible.length === 0) return null;

  let priceMin = Infinity;
  let priceMax = -Infinity;
  const factor = depthPct / 100;
  for (const frame of visible) {
    const low = frame.mid * (1 - factor);
    const high = frame.mid * (1 + factor);
    if (Number.isFinite(low) && low < priceMin) priceMin = low;
    if (Number.isFinite(high) && high > priceMax) priceMax = high;
  }
  if (!Number.isFinite(priceMin) || !Number.isFinite(priceMax) || priceMax <= priceMin) {
    return null;
  }
  const pad = (priceMax - priceMin) * 0.03;
  return {
    visible,
    dt,
    domainStart,
    domainEnd,
    priceMin: priceMin - pad,
    priceMax: priceMax + pad,
  };
}

interface DrawnBubble {
  x: number;
  y: number;
  r: number;
  price: number;
  qty: number;
  side: "buy" | "sell" | null;
}

function drawBubble(ctx: CanvasRenderingContext2D, bubble: DrawnBubble): void {
  const { x, y, r, side } = bubble;
  ctx.beginPath();
  if (side === "buy") {
    ctx.moveTo(x, y - r * 1.2);
    ctx.lineTo(x + r, y + r * 0.8);
    ctx.lineTo(x - r, y + r * 0.8);
    ctx.closePath();
  } else if (side === "sell") {
    ctx.moveTo(x, y + r * 1.2);
    ctx.lineTo(x + r, y - r * 0.8);
    ctx.lineTo(x - r, y - r * 0.8);
    ctx.closePath();
  } else {
    ctx.moveTo(x, y - r);
    ctx.lineTo(x + r * 0.85, y);
    ctx.lineTo(x, y + r);
    ctx.lineTo(x - r * 0.85, y);
    ctx.closePath();
  }
  ctx.fillStyle =
    side === "buy"
      ? "rgba(63, 185, 104, 0.88)"
      : side === "sell"
        ? "rgba(240, 97, 109, 0.88)"
        : "rgba(165, 165, 165, 0.82)";
  ctx.fill();
  ctx.lineWidth = 1.1;
  ctx.strokeStyle = "rgba(12, 12, 12, 0.92)";
  ctx.stroke();
}

interface Scene {
  plotX: number;
  plotY: number;
  plotRight: number;
  plotBottom: number;
  plotW: number;
  plotH: number;
  domainStart: number;
  domainEnd: number;
  priceMin: number;
  priceMax: number;
  framePoints: Array<{ frame: BookFrame; x: number }>;
  bubbles: DrawnBubble[];
  depthBuckets: number;
  depthPct: number;
  bucketPct: number;
  dt: number;
}

interface HoverBucket {
  side: "bid" | "ask";
  lo: number;
  hi: number;
  size: number;
}

interface HoverInfo {
  x: number;
  y: number;
  leftPct: number;
  topPct: number;
  time: number;
  mid: number;
  bestBid: number;
  bestAsk: number;
  frameX: number;
  bucket: HoverBucket | null;
  bubble: DrawnBubble | null;
}

export default function BookmapView({ payload }: { payload: BookmapPayload }) {
  const baseRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const sceneRef = useRef<Scene | null>(null);

  const [depthPct, setDepthPct] = useState(payload.depthPct);
  const [windowMs, setWindowMs] = useState(payload.windowMs);
  const [bubblesOn, setBubblesOn] = useState(payload.bubblesEnabled);
  const [profileOn, setProfileOn] = useState(payload.profileEnabled);
  const [replayAt, setReplayAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 3000);
    return () => window.clearInterval(timer);
  }, []);

  const frames = payload.frames;
  const lastIndex = frames.length - 1;
  const replaying = replayAt != null;
  const cutoffIndex = useMemo(() => {
    if (replayAt == null) return lastIndex;
    const index = frames.findIndex((frame) => frame.at >= (replayAt as number));
    return index < 0 ? lastIndex : index;
  }, [frames, lastIndex, replayAt]);

  const view = useMemo(
    () => computeView(frames, cutoffIndex, windowMs, depthPct),
    [frames, cutoffIndex, windowMs, depthPct],
  );

  useEffect(() => {
    if (replayAt == null || !playing) return;
    const timer = window.setInterval(() => {
      const index = frames.findIndex((frame) => frame.at >= replayAt);
      if (index < 0 || index >= frames.length - 1) {
        setPlaying(false);
        return;
      }
      setReplayAt(frames[index + 1].at);
    }, PLAY_STEP_MS);
    return () => window.clearInterval(timer);
  }, [replayAt, playing, frames]);

  /* ------------------------------------------------------------ base canvas */
  useEffect(() => {
    const canvas = baseRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelWidth = Math.round(WIDTH * dpr);
    const pixelHeight = Math.round(HEIGHT * dpr);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = "#0e0e0e";
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    if (!view || view.visible.length === 0) {
      sceneRef.current = null;
      ctx.fillStyle = "#868686";
      ctx.font = "10px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Waiting for recorded full-depth book frames…", WIDTH / 2, HEIGHT / 2);
      return;
    }

    const left = PAD.left;
    const top = PAD.top;
    const bottom = HEIGHT - PAD.bottom;
    const rightEdge = WIDTH - PAD.right;
    const plotRight = profileOn ? rightEdge - PROFILE.width - PROFILE.gap : rightEdge;
    const plotW = plotRight - left;
    const plotH = bottom - top;
    const timeSpan = Math.max(1, view.domainEnd - view.domainStart);
    const priceSpan = Math.max(1e-12, view.priceMax - view.priceMin);
    const xAt = (at: number) => left + ((at - view.domainStart) / timeSpan) * plotW;
    const yAt = (price: number) =>
      top + (1 - (price - view.priceMin) / priceSpan) * plotH;
    const halfDt = view.dt / 2;
    const firstFrame = view.visible[0];
    const bucketCount = firstFrame.bid.length;
    const depthBuckets = Math.min(
      bucketCount,
      Math.max(1, Math.round(depthPct / payload.bucketPct)),
    );

    // Plot background.
    ctx.fillStyle = "#101010";
    ctx.fillRect(left, top, plotW, plotH);

    // Heatmap cells: one column per recorded frame, one rect per bucket.
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, plotW, plotH);
    ctx.clip();
    const colorCap = payload.colorCap > 0 ? payload.colorCap : 1;
    for (const frame of view.visible) {
      const xL = Math.max(left, xAt(frame.at - halfDt));
      const xR = Math.min(plotRight, xAt(frame.at + halfDt));
      if (xR <= xL + 0.02) continue;
      const columnWidth = xR - xL;
      for (let bucket = 0; bucket < depthBuckets; bucket += 1) {
        const bidSize = frame.bid[bucket] ?? 0;
        if (bidSize > 0) {
          const hi = frame.mid * (1 - (bucket * payload.bucketPct) / 100);
          const lo = frame.mid * (1 - ((bucket + 1) * payload.bucketPct) / 100);
          const yTop = Math.max(top, yAt(hi));
          const yBottom = Math.min(bottom, yAt(lo));
          if (yBottom > yTop) {
            const ratio = Math.min(1, bidSize / colorCap);
            ctx.fillStyle = HEAT_LUT[Math.min(127, Math.floor(ratio * 127))];
            ctx.fillRect(xL, yTop, columnWidth + 0.5, yBottom - yTop + 0.5);
          }
        }
        const askSize = frame.ask[bucket] ?? 0;
        if (askSize > 0) {
          const lo = frame.mid * (1 + (bucket * payload.bucketPct) / 100);
          const hi = frame.mid * (1 + ((bucket + 1) * payload.bucketPct) / 100);
          const yTop = Math.max(top, yAt(hi));
          const yBottom = Math.min(bottom, yAt(lo));
          if (yBottom > yTop) {
            const ratio = Math.min(1, askSize / colorCap);
            ctx.fillStyle = HEAT_LUT[Math.min(127, Math.floor(ratio * 127))];
            ctx.fillRect(xL, yTop, columnWidth + 0.5, yBottom - yTop + 0.5);
          }
        }
      }
    }
    ctx.restore();

    // Price and time grids.
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(225, 225, 225, 0.07)";
    const priceTicks = Array.from({ length: 5 }, (_, index) => {
      const price = view.priceMin + (priceSpan * index) / 4;
      return { price, y: yAt(price) };
    });
    for (const tick of priceTicks) {
      ctx.beginPath();
      ctx.moveTo(left, Math.round(tick.y) + 0.5);
      ctx.lineTo(plotRight, Math.round(tick.y) + 0.5);
      ctx.stroke();
    }
    const timeTicks = Array.from({ length: 5 }, (_, index) => {
      const at = view.domainStart + (timeSpan * index) / 4;
      return { at, x: xAt(at), fraction: index / 4 };
    });
    for (const tick of timeTicks) {
      ctx.beginPath();
      ctx.moveTo(Math.round(tick.x) + 0.5, top);
      ctx.lineTo(Math.round(tick.x) + 0.5, bottom);
      ctx.stroke();
    }

    // Bubbles: executed volume at trade price.
    const drawnBubbles: DrawnBubble[] = [];
    if (bubblesOn) {
      const qtyCap = payload.qtyCap > 0 ? payload.qtyCap : 1;
      const radiusFor = (qty: number) =>
        2.1 + 8.9 * Math.sqrt(Math.min(1, Math.max(0, qty) / qtyCap));
      if (!payload.bubblesFromTape) {
        for (const frame of view.visible) {
          const x = xAt(frame.at);
          if (x < left - 1 || x > plotRight + 1) continue;
          for (const bubble of frame.bubbles) {
            if (!Number.isFinite(bubble.price) || !Number.isFinite(bubble.qty)) continue;
            if (bubble.qty <= 0) continue;
            const y = yAt(bubble.price);
            if (y < top || y > bottom) continue;
            drawnBubbles.push({
              x,
              y,
              r: radiusFor(bubble.qty),
              price: bubble.price,
              qty: bubble.qty,
              side: bubble.side,
            });
          }
        }
      } else if (payload.tape.length > 0) {
        const frameTimes = view.visible.map((frame) => frame.at);
        const groups = new Map<
          string,
          { qty: number; notional: number; side: "buy" | "sell" | null; frameIndex: number }
        >();
        const visibleStart = frameTimes[0] - halfDt;
        const visibleEnd = frameTimes[frameTimes.length - 1] + halfDt;
        for (const trade of payload.tape) {
          if (!Number.isFinite(trade.price) || !Number.isFinite(trade.qty) || trade.qty <= 0) {
            continue;
          }
          if (trade.at < visibleStart || trade.at > visibleEnd) continue;
          // Nearest recorded frame to the trade time.
          let low = 0;
          let high = frameTimes.length - 1;
          while (low < high) {
            const mid = (low + high) >> 1;
            if (frameTimes[mid] < trade.at) low = mid + 1;
            else high = mid;
          }
          let frameIndex = low;
          if (low > 0) {
            const previous = low - 1;
            if (
              Math.abs(frameTimes[previous] - trade.at) < Math.abs(frameTimes[low] - trade.at)
            ) {
              frameIndex = previous;
            }
          }
          const frame = view.visible[frameIndex];
          const offsetPct = ((trade.price - frame.mid) / frame.mid) * 100;
          if (!Number.isFinite(offsetPct) || Math.abs(offsetPct) > depthPct + 1e-9) continue;
          const sideBucket = Math.min(
            depthBuckets - 1,
            Math.floor(Math.abs(offsetPct) / payload.bucketPct),
          );
          const bookSide = offsetPct >= 0 ? "ask" : "bid";
          const key = `${frameIndex}:${bookSide}:${sideBucket}:${trade.side ?? "n"}`;
          const current = groups.get(key);
          if (current) {
            current.qty += trade.qty;
            current.notional += trade.price * trade.qty;
          } else {
            groups.set(key, {
              qty: trade.qty,
              notional: trade.price * trade.qty,
              side: trade.side,
              frameIndex,
            });
          }
        }
        for (const group of groups.values()) {
          const frame = view.visible[group.frameIndex];
          const price = group.notional / group.qty;
          const x = xAt(frame.at);
          const y = yAt(price);
          if (y < top || y > bottom) continue;
          drawnBubbles.push({
            x,
            y,
            r: radiusFor(group.qty),
            price,
            qty: group.qty,
            side: group.side,
          });
        }
      }
      for (const bubble of drawnBubbles) drawBubble(ctx, bubble);
      if (drawnBubbles.length === 0) {
        ctx.fillStyle = "#868686";
        ctx.font = "9px ui-monospace, monospace";
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText(
          "No executed prints captured in this window yet",
          plotRight - 8,
          top + 8,
        );
      }
    }

    // Mid-price line.
    ctx.strokeStyle = "#f0f0f0";
    ctx.lineWidth = 1.4;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    view.visible.forEach((frame, index) => {
      const x = xAt(frame.at);
      const y = yAt(frame.mid);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    const lastFrame = view.visible[view.visible.length - 1];
    const lastX = xAt(lastFrame.at);
    const lastY = yAt(lastFrame.mid);
    ctx.beginPath();
    ctx.arc(lastX, lastY, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = "#f5f5f5";
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(14, 14, 14, 0.9)";
    ctx.stroke();

    // Plot border.
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#242424";
    ctx.strokeRect(left + 0.5, top + 0.5, plotW - 1, plotH - 1);

    // Traded-volume profile strip.
    if (profileOn) {
      const stripX = plotRight + PROFILE.gap;
      const stripW = WIDTH - PAD.right - stripX;
      ctx.fillStyle = "#111111";
      ctx.fillRect(stripX - 4, top, stripW + 4, plotH);
      ctx.strokeStyle = "#242424";
      ctx.beginPath();
      ctx.moveTo(stripX - 4.5, top);
      ctx.lineTo(stripX - 4.5, bottom);
      ctx.stroke();

      const bins = 64;
      const volumes = new Array<number>(bins).fill(0);
      const addVolume = (price: number, qty: number) => {
        if (!Number.isFinite(price) || !Number.isFinite(qty) || qty <= 0) return;
        if (price < view.priceMin || price > view.priceMax) return;
        const bin = Math.max(
          0,
          Math.min(bins - 1, Math.floor(((view.priceMax - price) / priceSpan) * bins)),
        );
        volumes[bin] += qty;
      };
      if (!payload.bubblesFromTape) {
        for (const frame of view.visible) {
          for (const bubble of frame.bubbles) addVolume(bubble.price, bubble.qty);
        }
      } else {
        const frameTimes = view.visible.map((frame) => frame.at);
        const visibleStart = frameTimes[0] - halfDt;
        const visibleEnd = frameTimes[frameTimes.length - 1] + halfDt;
        for (const trade of payload.tape) {
          if (trade.at < visibleStart || trade.at > visibleEnd) continue;
          addVolume(trade.price, trade.qty);
        }
      }
      const maxVolume = Math.max(0, ...volumes);
      if (maxVolume > 0) {
        const binHeight = plotH / bins;
        ctx.fillStyle = "rgba(255, 255, 255, 0.384)";
        for (let bin = 0; bin < bins; bin += 1) {
          const volume = volumes[bin];
          if (volume <= 0) continue;
          const barWidth = (volume / maxVolume) * stripW;
          ctx.fillRect(
            stripX,
            top + bin * binHeight,
            Math.max(1, barWidth),
            Math.max(1.1, binHeight - 0.5),
          );
        }
        ctx.fillStyle = "#949494";
        ctx.font = "8px ui-monospace, monospace";
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText(fmtQty(maxVolume), stripX + stripW, top + 3);
      } else {
        ctx.fillStyle = "#6a6a6a";
        ctx.font = "8px ui-monospace, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("no trades", stripX + stripW / 2, top + plotH / 2);
      }
      ctx.fillStyle = "#7b7b7b";
      ctx.font = "8px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText("executed vol", stripX + stripW / 2, bottom + 8);
    }

    // Axes labels.
    ctx.fillStyle = "#949494";
    ctx.font = "9px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const tick of priceTicks) {
      ctx.fillText(fmtPrice(tick.price), left - 7, tick.y);
    }
    ctx.textBaseline = "top";
    for (const tick of timeTicks) {
      ctx.textAlign = tick.fraction === 0 ? "left" : tick.fraction === 1 ? "right" : "center";
      ctx.fillText(clockTime(tick.at), tick.x, bottom + 8);
    }

    sceneRef.current = {
      plotX: left,
      plotY: top,
      plotRight,
      plotBottom: bottom,
      plotW,
      plotH,
      domainStart: view.domainStart,
      domainEnd: view.domainEnd,
      priceMin: view.priceMin,
      priceMax: view.priceMax,
      framePoints: view.visible.map((frame) => ({ frame, x: xAt(frame.at) })),
      bubbles: drawnBubbles,
      depthBuckets,
      depthPct,
      bucketPct: payload.bucketPct,
      dt: view.dt,
    };
  }, [payload, view, depthPct, bubblesOn, profileOn]);

  /* --------------------------------------------------------- overlay canvas */
  useEffect(() => {
    const canvas = overlayRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelWidth = Math.round(WIDTH * dpr);
    const pixelHeight = Math.round(HEIGHT * dpr);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    const scene = sceneRef.current;
    if (!scene || !hover) return;
    if (
      hover.x < scene.plotX ||
      hover.x > scene.plotRight ||
      hover.y < scene.plotY ||
      hover.y > scene.plotBottom
    ) {
      return;
    }
    const timeSpan = Math.max(1, scene.domainEnd - scene.domainStart);
    const priceSpan = Math.max(1e-12, scene.priceMax - scene.priceMin);
    const yFor = (price: number) =>
      scene.plotY + (1 - (price - scene.priceMin) / priceSpan) * scene.plotH;

    ctx.save();
    ctx.beginPath();
    ctx.rect(scene.plotX, scene.plotY, scene.plotW, scene.plotH);
    ctx.clip();

    if (hover.bucket) {
      const halfPx = ((scene.dt / 2) / timeSpan) * scene.plotW;
      const xLeft = Math.max(scene.plotX, hover.frameX - halfPx);
      const xRight = Math.min(scene.plotRight, hover.frameX + halfPx);
      const yTop = Math.max(scene.plotY, yFor(hover.bucket.hi));
      const yBottom = Math.min(scene.plotBottom, yFor(hover.bucket.lo));
      if (xRight > xLeft && yBottom > yTop) {
        ctx.fillStyle = "rgba(239, 239, 239, 0.09)";
        ctx.fillRect(xLeft, yTop, xRight - xLeft, yBottom - yTop);
        ctx.strokeStyle = "rgba(228, 228, 228, 0.62)";
        ctx.lineWidth = 1;
        ctx.strokeRect(
          Math.round(xLeft) + 0.5,
          Math.round(yTop) + 0.5,
          Math.max(1, Math.round(xRight - xLeft) - 1),
          Math.max(1, Math.round(yBottom - yTop) - 1),
        );
      }
    }

    ctx.strokeStyle = "rgba(228, 228, 228, 0.3)";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(hover.x) + 0.5, scene.plotY);
    ctx.lineTo(Math.round(hover.x) + 0.5, scene.plotBottom);
    ctx.moveTo(scene.plotX, Math.round(hover.y) + 0.5);
    ctx.lineTo(scene.plotRight, Math.round(hover.y) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);

    if (hover.bubble) {
      ctx.beginPath();
      ctx.arc(hover.bubble.x, hover.bubble.y, Math.max(hover.bubble.r + 2.5, 6), 0, Math.PI * 2);
      ctx.strokeStyle = "#f5f5f5";
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    ctx.restore();
  }, [hover, payload, view, depthPct, bubblesOn, profileOn]);

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = overlayRef.current;
    const scene = sceneRef.current;
    if (!canvas || !scene) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = ((event.clientX - rect.left) / rect.width) * WIDTH;
    const y = ((event.clientY - rect.top) / rect.height) * HEIGHT;
    if (
      x < scene.plotX ||
      x > scene.plotRight ||
      y < scene.plotY ||
      y > scene.plotBottom
    ) {
      setHover(null);
      return;
    }
    let nearest: DrawnBubble | null = null;
    let bestDistance = Infinity;
    for (const bubble of scene.bubbles) {
      const distance = Math.hypot(bubble.x - x, bubble.y - y);
      if (distance <= Math.max(8, bubble.r + 3) && distance < bestDistance) {
        bestDistance = distance;
        nearest = bubble;
      }
    }
    let framePoint = scene.framePoints[0];
    let bestDx = Infinity;
    for (const point of scene.framePoints) {
      const dx = Math.abs(point.x - x);
      if (dx < bestDx) {
        bestDx = dx;
        framePoint = point;
      }
    }
    if (!framePoint) {
      setHover(null);
      return;
    }
    const frame = framePoint.frame;
    const price =
      scene.priceMin +
      ((scene.plotBottom - y) / scene.plotH) * (scene.priceMax - scene.priceMin);
    const offsetPct = ((price - frame.mid) / frame.mid) * 100;
    let bucket: HoverBucket | null = null;
    if (Number.isFinite(offsetPct) && Math.abs(offsetPct) <= scene.depthPct + 1e-9) {
      const side: "bid" | "ask" = offsetPct >= 0 ? "ask" : "bid";
      const index = Math.min(
        scene.depthBuckets - 1,
        Math.max(0, Math.floor(Math.abs(offsetPct) / scene.bucketPct)),
      );
      const size = Math.max(0, frame[side][index] ?? 0);
      const step = (index * scene.bucketPct) / 100;
      const next = ((index + 1) * scene.bucketPct) / 100;
      if (side === "ask") {
        bucket = { side, lo: frame.mid * (1 + step), hi: frame.mid * (1 + next), size };
      } else {
        bucket = { side, lo: frame.mid * (1 - next), hi: frame.mid * (1 - step), size };
      }
    }
    setHover({
      x,
      y,
      leftPct: Math.max(24, Math.min(76, (x / WIDTH) * 100)),
      topPct: Math.max(4, Math.min(100, (y / HEIGHT) * 100)),
      time: frame.at,
      mid: frame.mid,
      bestBid: frame.bestBid,
      bestAsk: frame.bestAsk,
      frameX: framePoint.x,
      bucket,
      bubble: nearest,
    });
  };

  const endFrame = frames[cutoffIndex] ?? frames[lastIndex] ?? null;
  const lastTimestamp = frames.length > 0 ? frames[frames.length - 1].at : 0;
  let badge = "LIVE";
  if (replaying) badge = "REPLAY";
  else if (payload.status === "unavailable") badge = "UNAVAILABLE";
  else if (payload.status && payload.status !== "live") badge = "STALE";
  else if (lastTimestamp > 0 && now - lastTimestamp > 10_000) badge = "STALE";
  const showDetail =
    payload.detail && (badge === "STALE" || badge === "UNAVAILABLE") ? payload.detail : null;

  const startReplay = () => {
    if (frames.length < 2) return;
    setReplayAt(frames[0].at);
    setPlaying(true);
    setHover(null);
  };

  const exitReplay = () => {
    setReplayAt(null);
    setPlaying(false);
    setHover(null);
  };

  return (
    <div className="bookmap">
      <div className="bookmap-toolbar">
        <div className="bookmap-toolbar-group">
          <span className={`bookmap-badge is-${badge.toLowerCase()}`}>{badge}</span>
          <span className="bookmap-venue" title={payload.venue}>
            {payload.venue}
          </span>
          <span className="bookmap-meta">
            {frames.length} recorded · {view?.visible.length ?? 0} in view ·{" "}
            {replaying ? `replay ${clockTime(endFrame?.at ?? 0)} UTC` : "times UTC"}
            {endFrame ? ` · mid ${fmtPrice(endFrame.mid)}` : ""}
          </span>
          {showDetail ? <span className="bookmap-detail">{showDetail}</span> : null}
        </div>
        <div className="bookmap-toolbar-group">
          <label className="bookmap-control">
            <span>Depth</span>
            <select
              value={String(depthPct)}
              onChange={(event) => {
                setDepthPct(Number(event.target.value));
                setHover(null);
              }}
              aria-label="Visible depth each side"
            >
              {DEPTH_OPTIONS.map((option) => (
                <option key={option.value} value={String(option.value)}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="bookmap-control">
            <span>Window</span>
            <select
              value={String(windowMs)}
              onChange={(event) => {
                setWindowMs(Number(event.target.value));
                setHover(null);
              }}
              aria-label="Visible time window"
            >
              {WINDOW_OPTIONS.map((option) => (
                <option key={option.value} value={String(option.value)}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="bookmap-toggle">
            <input
              type="checkbox"
              checked={bubblesOn}
              onChange={(event) => {
                setBubblesOn(event.target.checked);
                setHover(null);
              }}
            />
            <span>Bubbles</span>
          </label>
          <label className="bookmap-toggle">
            <input
              type="checkbox"
              checked={profileOn}
              onChange={(event) => {
                setProfileOn(event.target.checked);
                setHover(null);
              }}
            />
            <span>Volume profile</span>
          </label>
        </div>
      </div>

      <div className="bookmap-canvas-wrap">
        <canvas
          ref={baseRef}
          className="bookmap-canvas"
          width={WIDTH}
          height={HEIGHT}
          role="img"
          aria-label={`${payload.title}. ${payload.note ?? ""}`}
        />
        <canvas
          ref={overlayRef}
          className="bookmap-canvas bookmap-overlay"
          width={WIDTH}
          height={HEIGHT}
          aria-hidden="true"
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHover(null)}
        />
        {hover ? (
          <div
            className={`bookmap-tooltip ${hover.topPct < 38 ? "is-below" : ""}`}
            style={{ left: `${hover.leftPct}%`, top: `${hover.topPct}%` }}
            role="status"
          >
            <b>
              {clockTime(hover.time)} UTC · mid {fmtPrice(hover.mid)}
            </b>
            <span>
              Best bid {fmtPrice(hover.bestBid)} · ask {fmtPrice(hover.bestAsk)}
            </span>
            {hover.bucket ? (
              <span>
                <i className={`bookmap-mark is-${hover.bucket.side}`} aria-hidden="true" />
                {hover.bucket.side === "bid" ? "Bid" : "Ask"} bucket{" "}
                {fmtPrice(hover.bucket.lo)}–{fmtPrice(hover.bucket.hi)} · resting{" "}
                {fmtQty(hover.bucket.size)} {payload.unit}
              </span>
            ) : null}
            {hover.bubble ? (
              <span>
                <i
                  className={`bookmap-mark is-${hover.bubble.side ?? "unknown"}`}
                  aria-hidden="true"
                >
                  {hover.bubble.side === "buy" ? "▲" : hover.bubble.side === "sell" ? "▼" : "◆"}
                </i>
                Executed {hover.bubble.side ?? "unsided"} {fmtQty(hover.bubble.qty)}{" "}
                {payload.unit} @ {fmtPrice(hover.bubble.price)}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="bookmap-replay">
        {replaying ? (
          <>
            <button
              type="button"
              className="bookmap-button"
              onClick={() => setPlaying((value) => !value)}
            >
              {playing ? "Pause" : "Play"}
            </button>
            <input
              type="range"
              min={0}
              max={Math.max(0, frames.length - 1)}
              value={cutoffIndex}
              step={1}
              onChange={(event) => {
                const frame = frames[Number(event.target.value)];
                if (!frame) return;
                setReplayAt(frame.at);
                setPlaying(false);
                setHover(null);
              }}
              aria-label="Replay position"
            />
            <span className="bookmap-replay-label">
              {cutoffIndex + 1}/{frames.length} · ≈4× replay
            </span>
            <button type="button" className="bookmap-button" onClick={exitReplay}>
              Live
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="bookmap-button"
              onClick={startReplay}
              disabled={frames.length < 2}
            >
              Replay session from start
            </button>
            <span className="bookmap-replay-label">
              Forward recording · one frame per second while this pair is active · no
              historical backfill
            </span>
          </>
        )}
      </div>

      <div className="bookmap-legend">
        <span className="bookmap-legend-scale">
          <span>Resting size low</span>
          <i aria-hidden="true" />
          <span>high · cap {fmtQty(payload.colorCap)} {payload.unit}</span>
        </span>
        <span>
          <i className="bookmap-swatch is-buy" aria-hidden="true">
            ▲
          </i>
          Buy aggressor
        </span>
        <span>
          <i className="bookmap-swatch is-sell" aria-hidden="true">
            ▼
          </i>
          Sell aggressor
        </span>
        <span>
          <i className="bookmap-swatch is-unknown" aria-hidden="true">
            ◆
          </i>
          Unsided
        </span>
        <span className="bookmap-legend-note">
          Bubble size = executed quantity · line = mid · right strip = executed volume by price
          {payload.bubblesFromTape ? " · bubbles overlay the separate live tape" : ""}
        </span>
      </div>
    </div>
  );
}
