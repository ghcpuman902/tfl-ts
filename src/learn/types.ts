import type { RunTimeKind } from '../meta/runTimesSchema';

/** Minimal TfL arrival row fields consumed by run-time inference. */
export interface ArrivalRow {
  lineId: string;
  vehicleId?: string | null;
  naptanId?: string | null;
  stationName?: string | null;
  currentLocation?: string | null;
  expectedArrival?: string | null;
  timestamp?: string | null;
  direction?: string | null;
  destinationNaptanId?: string | null;
  destinationName?: string | null;
  towards?: string | null;
  timeToStation?: number | null;
  /** TfL operation type (`1` = add/update, `2` = delete). Deleted predictions are ignored. */
  operationType?: number | null;
  /** ISO time TfL last refreshed this prediction; used to drop stale cached rows within a poll. */
  read?: string | null;
  /** Raw TfL prediction timing block; `timing.read` is used alongside or instead of top-level `read`. */
  timing?: {
    read?: string | null;
  } | null;
}

/** One recorded arrivals poll (compatible with raw NDJSON recorder lines). */
export interface ArrivalPoll {
  /** Optional poll receive time in epoch milliseconds. */
  receivedAt?: number;
  /** Optional ISO poll timestamp fallback when rows lack a poll-level timestamp. */
  timestamp?: string;
  /** Raw arrival prediction rows in this poll. */
  rows: readonly ArrivalRow[];
}

/** Static station and directed-adjacency topology for a single line. */
export interface LineTopology {
  lineId: string;
  /** Map of NaPTAN station id to human-readable station name. */
  stations: ReadonlyMap<string, string>;
  /** Directed adjacent stop pairs encoded as `"fromNaptan>toNaptan"`. */
  adjacency: ReadonlySet<string>;
}

/** One inferred hop observation between two adjacent stops on a line. */
export interface HopEvent {
  lineId: string;
  vehicleId: string;
  /** Origin station NaPTAN id. */
  from: string;
  /** Destination station NaPTAN id. */
  to: string;
  /** Inferred run time (or arrival-to-arrival time) in seconds. */
  runSec: number;
  /** Inferred dwell time at `from` in seconds, when arrival and departure at `from` were both observed. */
  dwellSec?: number;
  /** Whether the event came from `currentLocation` transitions or disappearing `expectedArrival` rows. */
  kind: RunTimeKind;
  /** Sum of observation bracket widths in seconds (lower is sharper). */
  bracketWidthSec: number;
  /** ISO timestamp of the arrival at `to`. */
  observedAt: string;
}

/** Every explicit reason an observation or candidate hop can be rejected. */
export type RejectionReason =
  | 'ambiguous-id'
  | 'backwards-timestamp'
  | 'gap-too-large'
  | 'route-change'
  | 'unresolved-station'
  | 'non-adjacent-hop'
  | 'unparseable-location';

/** Per-reason rejection counters returned alongside inferred {@link HopEvent}s. */
export type RejectionCounts = Record<RejectionReason, number>;

/** Options for {@link inferHopEvents} and {@link createHopInferer}. */
export interface InferHopEventsOptions {
  /** Per-line topology used to resolve station names and verify adjacent hops. Defaults to bundled `LINE_STATION_SEQUENCES`. */
  topology?: ReadonlyMap<string, LineTopology>;
  /** Maximum allowed gap in seconds between consecutive source timestamps for a vehicle (default 90). */
  maxGapSec?: number;
  /**
   * Maximum lag in seconds behind a vehicle's latest seen timestamp kept open for
   * out-of-order and overlapping poll reconciliation (defaults to `Math.max(maxGapSec, 90)`).
   * Must be a finite non-negative number; `0` keeps only same-timestamp reconciliation open.
   */
  reorderWindowSec?: number;
  /** Lines that lack reliable `currentLocation` strings and use arrival-to-arrival inference instead. */
  arrivalOnlyLines?: ReadonlySet<string>;
  /** Minimum accepted run duration in seconds (default 10). */
  minRunSec?: number;
  /** Maximum accepted run duration in seconds (default 900). */
  maxRunSec?: number;
  /** Minimum accepted dwell duration in seconds (default 0). */
  minDwellSec?: number;
  /** Maximum accepted dwell duration in seconds (default 600). */
  maxDwellSec?: number;
}

/** Output of {@link inferHopEvents} or {@link HopInferer.finish}. */
export interface InferHopEventsResult {
  events: HopEvent[];
  rejections: RejectionCounts;
  vehiclesObserved: number;
  pollsProcessed: number;
  /** Earliest source timestamp seen (ISO), or `""` if none. */
  windowFrom: string;
  /** Latest source timestamp seen (ISO), or `""` if none. */
  windowTo: string;
}

/** Streaming stateful inferer for processing large NDJSON recordings poll-by-poll. */
export interface HopInferer {
  pushPoll(poll: ArrivalPoll): void;
  finish(): InferHopEventsResult;
}

/** Options for {@link aggregateHopEvents}. */
export interface AggregateHopEventsOptions {
  /** Minimum number of samples required to emit a hop (default 20). */
  minSamples?: number;
  /** Polling resolution in seconds recorded in `method.resolutionSec` (default 30). */
  resolutionSec?: number;
  /** ISO generation timestamp (defaults to `new Date().toISOString()`). */
  generatedAt?: string;
  /** Window metadata; defaults to deriving `from`/`to` from events when omitted. */
  window?: {
    from: string;
    to: string;
    polls: number;
    coveragePct?: number;
  };
}
