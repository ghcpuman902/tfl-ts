/**
 * `tfl-ts/meta/run-times`: static table of learned per-hop run and dwell times
 * for TfL rail lines, plus lookup helpers. No network, no key. Opt in by
 * importing this subpath; the main entry and `tfl-ts/meta` do not include it.
 *
 * Contains data from Transport for London. Powered by TfL Open Data.
 *
 * @example
 * import { RUN_TIMES, runTime } from 'tfl-ts/meta/run-times';
 *
 * const stat = runTime(RUN_TIMES, 'bakerloo', '940GZZLUOXC', '940GZZLUPCC');
 */

import { RUN_TIMES_DATA } from '../generated/runTimes';

/** Format version of {@link RunTimeTable}. */
export const RUN_TIMES_FORMAT = 1 as const;

/** Required TfL Open Data attribution string for derived run-time tables. */
export const RUN_TIMES_ATTRIBUTION =
  'Contains data from Transport for London. Powered by TfL Open Data.';

/** How a hop's duration was observed. */
export type RunTimeKind = 'run' | 'arrival-to-arrival';

/** Summary percentiles in seconds: 10th, 50th (median), and 90th. */
export type PercentileTriple = readonly [p10: number, p50: number, p90: number];

/** Learned duration statistics for one directed adjacent stop pair on a line. */
export interface HopStat {
  /** Number of accepted observations behind the percentiles. */
  n: number;
  /** Run time (or arrival-to-arrival time) percentiles in seconds: `[p10, p50, p90]`. */
  run: PercentileTriple;
  /** Optional dwell time percentiles at the origin stop in seconds: `[p10, p50, p90]`. */
  dwell?: PercentileTriple;
  /** `"run"` for location-string lines (depart X to arrive Y), `"arrival-to-arrival"` for ETA-only lines. */
  kind: RunTimeKind;
}

/** Recording window metadata for a {@link RunTimeTable}. */
export interface RunTimeWindow {
  /** ISO timestamp of the earliest poll included, or `""` when empty. */
  from: string;
  /** ISO timestamp of the latest poll included, or `""` when empty. */
  to: string;
  /** Total number of polls processed. */
  polls: number;
  /** Percentage of expected polls present across the window (0–100). */
  coveragePct: number;
}

/** Inference method parameters used to build a {@link RunTimeTable}. */
export interface RunTimeMethod {
  /** Polling resolution in seconds (default 30). */
  resolutionSec: number;
  /** Minimum accepted samples required for a hop to be emitted (default 20). */
  minSamples: number;
  /** Central tendency statistic represented by the middle element of each triple. */
  statistic: 'median';
}

/** Static table of learned per-hop run times, keyed by `lineId` and `"fromNaptan>toNaptan"`. */
export interface RunTimeTable {
  /** Schema version; always `1`. */
  format: typeof RUN_TIMES_FORMAT;
  /** ISO timestamp when the table was generated. */
  generatedAt: string;
  /** Source polling window summary. */
  window: RunTimeWindow;
  /** Inference and aggregation parameters. */
  method: RunTimeMethod;
  /** Required TfL Open Data attribution string. */
  attribution: string;
  /** Per-line map of `"fromNaptan>toNaptan"` to {@link HopStat}. */
  lines: Record<string, Record<string, HopStat>>;
}

/** Build the canonical hop key `"fromNaptan>toNaptan"` used inside {@link RunTimeTable.lines}. */
export const hopKey = (from: string, to: string): string => `${from}>${to}`;

/**
 * Look up the learned {@link HopStat} for a directed adjacent stop pair on a line.
 * Returns `undefined` when the line or hop is not present in `table`.
 */
export const runTime = (
  table: RunTimeTable,
  lineId: string,
  from: string,
  to: string,
): HopStat | undefined => table.lines[lineId]?.[hopKey(from, to)];

/** The bundled per-hop run-time table, generated from recorded TfL arrivals polls. */
export const RUN_TIMES: RunTimeTable = RUN_TIMES_DATA;
