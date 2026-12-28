import {
  RUN_TIMES_ATTRIBUTION,
  RUN_TIMES_FORMAT,
  hopKey,
} from '../meta/runTimesSchema';
import type { HopStat, PercentileTriple, RunTimeKind, RunTimeTable } from '../meta/runTimesSchema';
import type { AggregateHopEventsOptions, HopEvent } from './types';

/** Default minimum sample count required before a hop is emitted into a {@link RunTimeTable}. */
export const DEFAULT_MIN_SAMPLES = 20;

/** Default polling resolution in seconds recorded in {@link RunTimeTable.method}. */
export const DEFAULT_RESOLUTION_SEC = 30;

const HALF_MS_PER_SEC = 2000;
const Q_SCALE = 1000;

/**
 * Compute a linear-interpolated percentile over a non-empty sorted ascending
 * numeric array, rounded to the nearest integer second.
 */
export const percentile = (sorted: readonly number[], q: number): number => {
  if (sorted.length === 0) return 0;
  // Integer arithmetic keeps exact half-second results from rounding down.
  const pos = (sorted.length - 1) * Math.round(q * Q_SCALE);
  const lo = Math.floor(pos / Q_SCALE);
  const frac = pos - lo * Q_SCALE;
  const a = Math.round(sorted[lo] * HALF_MS_PER_SEC);
  const b = frac === 0 ? a : Math.round(sorted[lo + 1] * HALF_MS_PER_SEC);
  const weighted = a * (Q_SCALE - frac) + b * frac;
  const perSec = HALF_MS_PER_SEC * Q_SCALE;
  return Math.floor((2 * weighted + perSec) / (2 * perSec));
};

const summarize = (values: number[]): PercentileTriple => {
  const sorted = [...values].sort((a, b) => a - b);
  return [percentile(sorted, 0.1), percentile(sorted, 0.5), percentile(sorted, 0.9)];
};

const computeCoveragePct = (fromIso: string, toIso: string, polls: number, resolutionSec: number): number => {
  if (polls <= 0 || !fromIso || !toIso || resolutionSec <= 0) return 0;
  const spanSec = (Date.parse(toIso) - Date.parse(fromIso)) / 1000;
  if (!Number.isFinite(spanSec) || spanSec <= 0) return 100;
  const expected = Math.floor(spanSec / resolutionSec) + 1;
  const pct = Math.min(100, (polls / expected) * 100);
  return Math.round(pct * 10) / 10;
};

/**
 * Aggregate raw {@link HopEvent}s into a flat per-hop {@link RunTimeTable},
 * emitting `[p10, p50, p90]` in seconds for each hop meeting `minSamples`.
 */
export const aggregateHopEvents = (
  events: readonly HopEvent[],
  options: AggregateHopEventsOptions = {},
): RunTimeTable => {
  const minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES;
  const resolutionSec = options.resolutionSec ?? DEFAULT_RESOLUTION_SEC;
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  interface Bucket {
    runs: number[];
    dwells: number[];
    runKindCount: number;
    arrivalOnlyKindCount: number;
  }

  const byLine = new Map<string, Map<string, Bucket>>();
  let minObserved = Number.POSITIVE_INFINITY;
  let maxObserved = Number.NEGATIVE_INFINITY;

  for (const event of events) {
    let lineMap = byLine.get(event.lineId);
    if (!lineMap) {
      lineMap = new Map();
      byLine.set(event.lineId, lineMap);
    }
    const key = hopKey(event.from, event.to);
    let bucket = lineMap.get(key);
    if (!bucket) {
      bucket = { runs: [], dwells: [], runKindCount: 0, arrivalOnlyKindCount: 0 };
      lineMap.set(key, bucket);
    }
    bucket.runs.push(event.runSec);
    if (event.dwellSec !== undefined) {
      bucket.dwells.push(event.dwellSec);
    }
    if (event.kind === 'run') {
      bucket.runKindCount += 1;
    } else {
      bucket.arrivalOnlyKindCount += 1;
    }

    const obsMs = Date.parse(event.observedAt);
    if (Number.isFinite(obsMs)) {
      if (obsMs < minObserved) minObserved = obsMs;
      if (obsMs > maxObserved) maxObserved = obsMs;
    }
  }

  const lines: Record<string, Record<string, HopStat>> = {};
  const sortedLineIds = [...byLine.keys()].sort();

  for (const lineId of sortedLineIds) {
    const lineMap = byLine.get(lineId);
    if (!lineMap) continue;
    const hopRecord: Record<string, HopStat> = {};
    const sortedHops = [...lineMap.keys()].sort();

    for (const key of sortedHops) {
      const bucket = lineMap.get(key);
      if (!bucket || bucket.runs.length < minSamples) continue;

      const kind: RunTimeKind =
        bucket.runKindCount >= bucket.arrivalOnlyKindCount ? 'run' : 'arrival-to-arrival';

      const stat: HopStat = {
        n: bucket.runs.length,
        run: summarize(bucket.runs),
        kind,
      };
      if (bucket.dwells.length >= minSamples) {
        stat.dwell = summarize(bucket.dwells);
      }
      hopRecord[key] = stat;
    }

    if (Object.keys(hopRecord).length > 0) {
      lines[lineId] = hopRecord;
    }
  }

  const from =
    options.window?.from ??
    (Number.isFinite(minObserved) ? new Date(minObserved).toISOString() : '');
  const to =
    options.window?.to ??
    (Number.isFinite(maxObserved) ? new Date(maxObserved).toISOString() : '');
  const polls = options.window?.polls ?? 0;
  const coveragePct =
    options.window?.coveragePct ?? computeCoveragePct(from, to, polls, resolutionSec);

  return {
    format: RUN_TIMES_FORMAT,
    generatedAt,
    window: { from, to, polls, coveragePct },
    method: {
      resolutionSec,
      minSamples,
      statistic: 'median',
    },
    attribution: RUN_TIMES_ATTRIBUTION,
    lines,
  };
};
