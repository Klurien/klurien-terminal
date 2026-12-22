import { barEpoch } from "./chartConfig";
import { intervalSeconds } from "./liveCandles";
import type { Bar, BarTime } from "./types";

/**
 * A single position on the chart's time axis. Every position represents one
 * interval bucket in strictly increasing order. `bar` is null when the
 * provider returned no candle for that bucket — the chart renders that slot
 * as an empty column rather than compressing time around the missing data.
 */
export interface ChartSlot {
  /** Bucket start, UTC seconds. */
  epoch: number;
  /** The provider candle for this bucket, or null for a gap. */
  bar: Bar | null;
  /** Category value used for drawing anchors (epoch for intraday, date for daily+). */
  time: BarTime;
  /** Index into `ChartTimeline.realBars`, or null for a gap. */
  realIndex: number | null;
}

export interface ChartTimeline {
  /** Original, sorted provider bars (no synthetic rows). */
  realBars: Bar[];
  /** Contiguous time buckets from the first to the last real bar. */
  slots: ChartSlot[];
  gapCount: number;
  /** True when gap expansion was skipped because the span was implausibly large. */
  gapExpansionCapped: boolean;
  firstEpoch: number | null;
  lastEpoch: number | null;
  /** Slot index of the newest real bar, or -1 when there are no bars. */
  lastRealIndex: number;
  /** Original bar time string -> slot index (includes empty slots). */
  slotIndexByTime: Map<string, number>;
}

const MAX_SLOTS = 12000;

function bucketFor(epoch: number, seconds: number): number {
  // Intraday buckets align to the interval grid from the Unix epoch, which
  // is how Binance/Hyperliquid stamp candle open times. Daily and weekly bars
  // are already aligned to their venue session boundary (UTC midnight /
  // Monday open), so their own epoch is the bucket start.
  return seconds < 86_400 ? Math.floor(epoch / seconds) * seconds : epoch;
}

function timeForBucket(bucket: number, seconds: number): BarTime {
  return seconds >= 86_400 ? new Date(bucket * 1000).toISOString().slice(0, 10) : bucket;
}

/**
 * Build a contiguous, gap-aware timeline from provider bars.
 *
 * - Bars are sorted by timestamp and de-duplicated (last row wins).
 * - Missing buckets between the first and last bar become empty slots so the
 *   chart never implies continuous trading across missing data.
 * - Without a known interval, bars map 1:1 to slots (no gap synthesis).
 */
export function buildChartTimeline(bars: Bar[], interval: string): ChartTimeline {
  const seconds = intervalSeconds(interval);
  const realBars: Bar[] = [];
  const slotIndexByTime = new Map<string, number>();

  if (bars.length === 0) {
    return {
      realBars,
      slots: [],
      gapCount: 0,
      gapExpansionCapped: false,
      firstEpoch: null,
      lastEpoch: null,
      lastRealIndex: -1,
      slotIndexByTime,
    };
  }

  if (seconds == null) {
    const slots = bars.map((bar, index) => ({
      epoch: barEpoch(bar.time) ?? index,
      bar,
      time: bar.time,
      realIndex: index,
    }));
    slots.forEach((slot, index) => slotIndexByTime.set(String(slot.time), index));
    return {
      realBars: [...bars],
      slots,
      gapCount: 0,
      gapExpansionCapped: false,
      firstEpoch: slots[0]?.epoch ?? null,
      lastEpoch: slots[slots.length - 1]?.epoch ?? null,
      lastRealIndex: slots.length - 1,
      slotIndexByTime,
    };
  }

  // De-duplicate by bucket; a later row for the same bucket replaces the
  // earlier one rather than creating two candles at one time position.
  const canonical = new Map<number, Bar>();
  for (const bar of bars) {
    const epoch = barEpoch(bar.time);
    if (epoch == null || !Number.isFinite(epoch)) continue;
    canonical.set(bucketFor(epoch, seconds), bar);
  }
  const ordered = [...canonical.entries()].sort(([left], [right]) => left - right);

  const firstBucket = ordered[0][0];
  const lastBucket = ordered[ordered.length - 1][0];
  const spanSlots = Math.round((lastBucket - firstBucket) / seconds) + 1;
  const capped = spanSlots > MAX_SLOTS;
  const slots: ChartSlot[] = [];

  if (capped) {
    // Implausibly sparse series: keep real bars 1:1 rather than allocating a
    // huge empty array. The caller can surface that gaps were not expanded.
    for (const [bucket, bar] of ordered) {
      const realIndex = realBars.length;
      realBars.push(bar);
      const slot: ChartSlot = { epoch: bucket, bar, time: bar.time, realIndex };
      slotIndexByTime.set(String(slot.time), slots.length);
      slots.push(slot);
    }
  } else {
    let realCursor = 0;
    for (let bucket = firstBucket; bucket <= lastBucket; bucket += seconds) {
      const bar = ordered[realCursor]?.[0] === bucket ? ordered[realCursor][1] : null;
      let realIndex: number | null = null;
      if (bar) {
        realIndex = realBars.length;
        realBars.push(bar);
        realCursor += 1;
      }
      const time = bar ? bar.time : timeForBucket(bucket, seconds);
      const slot: ChartSlot = { epoch: bucket, bar, time, realIndex };
      slotIndexByTime.set(String(time), slots.length);
      slots.push(slot);
    }
  }

  let gapCount = 0;
  let lastRealIndex = -1;
  for (let index = 0; index < slots.length; index += 1) {
    if (slots[index].bar) lastRealIndex = index;
    else gapCount += 1;
  }

  return {
    realBars,
    slots,
    gapCount,
    gapExpansionCapped: capped,
    firstEpoch: slots[0]?.epoch ?? null,
    lastEpoch: slots[slots.length - 1]?.epoch ?? null,
    lastRealIndex,
    slotIndexByTime,
  };
}

/**
 * Convert an event timestamp (UTC seconds) into the slot whose bucket
 * contains it. Works for daily and weekly bars where bucket boundaries do
 * not sit on the Unix interval grid.
 */
export function slotIndexForEpoch(timeline: ChartTimeline, epochSeconds: number): number | null {
  const seconds = timeline.slots.length > 1
    ? timeline.slots[1].epoch - timeline.slots[0].epoch
    : null;
  if (!Number.isFinite(epochSeconds) || timeline.slots.length === 0) return null;
  const slots = timeline.slots;
  if (epochSeconds < slots[0].epoch) return null;
  if (seconds != null && seconds > 0) {
    const last = slots[slots.length - 1];
    if (epochSeconds >= last.epoch + seconds) return null;
  }
  let low = 0;
  let high = slots.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (slots[middle].epoch <= epochSeconds) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** Number of empty buckets inside a timeline (for UI badges/tests). */
export function timelineGapSummary(timeline: ChartTimeline): string {
  if (timeline.gapCount === 0) return timeline.gapExpansionCapped ? "gaps not expanded" : "";
  const noun = timeline.gapCount === 1 ? "gap" : "gaps";
  return `${timeline.gapCount} ${noun} shown empty`;
}
