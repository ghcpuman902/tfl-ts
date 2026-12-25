import { hopKey } from '../meta/runTimesSchema';
import { createStationNameResolver, parseCurrentLocation } from './location';
import type { StationNameResolver } from './location';
import { buildTopologyFromStationSequences } from './topology';
import type {
  ArrivalPoll,
  ArrivalRow,
  HopEvent,
  HopInferer,
  InferHopEventsOptions,
  InferHopEventsResult,
  LineTopology,
  RejectionCounts,
  RejectionReason,
} from './types';

/** Default maximum allowed gap in seconds between consecutive vehicle observations. */
export const DEFAULT_MAX_GAP_SEC = 90;

/** Default lag behind a vehicle's latest seen timestamp kept open for out-of-order reconciliation. */
export const DEFAULT_REORDER_WINDOW_SEC = DEFAULT_MAX_GAP_SEC;

/** Default set of lines inferred via disappearing `expectedArrival` rows instead of `currentLocation`. */
export const DEFAULT_ARRIVAL_ONLY_LINES: ReadonlySet<string> = new Set([
  'dlr',
  'tram',
  'elizabeth',
  'liberty',
  'lioness',
  'mildmay',
  'suffragette',
  'weaver',
  'windrush',
  'london-overground',
]);

const DEFAULT_MIN_RUN_SEC = 10;
const DEFAULT_MAX_RUN_SEC = 900;
const DEFAULT_MIN_DWELL_SEC = 0;
const DEFAULT_MAX_DWELL_SEC = 600;

/**
 * Fail-closed upper bound on distinct retained rows inside a single pending
 * timestamp group/cluster so adversarial or degenerate feeds cannot grow
 * per-vehicle memory without bound.
 */
const MAX_PENDING_ROWS_PER_GROUP = 1024;

type ResolvedLocationObs =
  | { state: 'at'; stationId: string }
  | { state: 'away'; phase: 'departed'; stationId: string }
  | { state: 'away'; phase: 'approaching'; stationId: string }
  | { state: 'away'; phase: 'between'; pairs: ReadonlyArray<readonly [string, string]> };

type AwayObservation = Extract<ResolvedLocationObs, { state: 'away' }> & { t: number };

interface LocationPrevObs {
  direction: string | null;
  destinationId: string | null;
  loc: ResolvedLocationObs;
}

interface LocationVehicleState {
  prevTs: number | null;
  prevObs: LocationPrevObs | null;
  direction: string | null;
  destinationId: string | null;
  lastAt: { stationId: string; t: number } | null;
  arrivedAt: { stationId: string; arrTime: number } | null;
  dep: {
    stationId: string;
    depTime: number;
    depBracket: number;
    dwellSec?: number;
    targetStationId?: string;
  } | null;
  lastAway: AwayObservation | null;
}

interface ArrivalOnlyVehicleState {
  prevTs: number | null;
  prevObsValid: boolean;
  prevDirection: string | null;
  prevDestinationId: string | null;
  direction: string | null;
  destinationId: string | null;
  prevStops: Map<string, number>;
  lastArrival: { stationId: string; arrivalSec: number; bracketSec: number } | null;
  /** Strictly monotonic watermark of the latest accepted inferred arrival time (never reset). */
  maxAcceptedArrivalSec: number | null;
}

const createEmptyRejections = (): RejectionCounts => ({
  'ambiguous-id': 0,
  'backwards-timestamp': 0,
  'gap-too-large': 0,
  'route-change': 0,
  'unresolved-station': 0,
  'non-adjacent-hop': 0,
  'unparseable-location': 0,
});

const parseIsoSec = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms / 1000 : null;
};

const isInvalidVehicleId = (vehicleId: string): boolean =>
  vehicleId === '' || vehicleId === '000' || vehicleId === '0';

const normField = (value: string | null | undefined): string => (value ?? '').trim();

const resetLocationTransition = (state: LocationVehicleState): void => {
  state.prevObs = null;
  state.lastAt = null;
  state.arrivedAt = null;
  state.dep = null;
  state.lastAway = null;
};

const resetArrivalOnlyTransition = (state: ArrivalOnlyVehicleState): void => {
  state.prevObsValid = false;
  state.prevDirection = null;
  state.prevDestinationId = null;
  state.prevStops = new Map();
  state.lastArrival = null;
};

const resolvedLocationKey = (obs: ResolvedLocationObs): string => {
  if (obs.state === 'at') return `at:${obs.stationId}`;
  if (obs.phase === 'departed') return `dep:${obs.stationId}`;
  if (obs.phase === 'approaching') return `app:${obs.stationId}`;
  return `bet:${obs.pairs.map(([a, b]) => `${a}/${b}`).join(',')}`;
};

/**
 * Unambiguous structured row signature consistent with inference semantics:
 * non-timestamp text fields are trimmed as in inference, while timestamp fields
 * are preserved verbatim so whitespace differences that alter `Date.parse`
 * never collapse distinct rows.
 */
const rowSignature = (row: ArrivalRow): string =>
  JSON.stringify([
    normField(row.naptanId),
    normField(row.currentLocation),
    normField(row.direction),
    normField(row.destinationNaptanId),
    row.expectedArrival ?? null,
    row.timestamp ?? null,
    row.timing?.read ?? null,
    row.read ?? null,
  ]);

interface TimedArrivalRow {
  row: ArrivalRow;
  effectiveTs: number | null;
}

/** Structured signature for arrival-only rows including their effective observation timestamp. */
const arrivalRowSignature = (row: ArrivalRow, effectiveTs: number | null): string =>
  JSON.stringify([
    normField(row.naptanId),
    normField(row.currentLocation),
    normField(row.direction),
    normField(row.destinationNaptanId),
    row.expectedArrival ?? null,
    row.timestamp ?? null,
    effectiveTs,
    row.timing?.read ?? null,
    row.read ?? null,
  ]);

const canAwaySupportArrivalAt = (
  away: AwayObservation,
  stationId: string,
  topo: LineTopology,
): boolean => {
  if (away.phase === 'approaching') {
    return away.stationId === stationId;
  }
  if (away.phase === 'departed') {
    return away.stationId !== stationId && topo.adjacency.has(hopKey(away.stationId, stationId));
  }
  return away.pairs.some(
    ([a, b]) =>
      a !== b &&
      ((a === stationId && topo.adjacency.has(hopKey(b, a))) ||
        (b === stationId && topo.adjacency.has(hopKey(a, b)))),
  );
};

const resolveLocationObs = (
  locationText: string | null,
  hasAtPlatformRow: boolean,
  atPlatformNaptanId: string | null,
  resolver: StationNameResolver,
): { ok: true; obs: ResolvedLocationObs } | { ok: false; reason: RejectionReason } => {
  const parsed =
    locationText === null && atPlatformNaptanId !== null
      ? ({ state: 'at', stationText: '' } as const)
      : parseCurrentLocation(locationText);
  if (!parsed) {
    return { ok: false, reason: 'unparseable-location' };
  }

  if (parsed.state === 'at') {
    const stationId =
      locationText === null && atPlatformNaptanId !== null
        ? atPlatformNaptanId
        : resolver.resolve(parsed.stationText);
    if (!stationId) {
      return { ok: false, reason: 'unresolved-station' };
    }
    if (atPlatformNaptanId !== null && atPlatformNaptanId !== stationId) {
      return { ok: false, reason: 'ambiguous-id' };
    }
    return { ok: true, obs: { state: 'at', stationId } };
  }

  if (hasAtPlatformRow) {
    return { ok: false, reason: 'ambiguous-id' };
  }

  if (parsed.phase === 'departed') {
    const depStationId = resolver.resolve(parsed.stationText);
    if (depStationId === null) {
      return { ok: false, reason: 'unresolved-station' };
    }
    return { ok: true, obs: { state: 'away', phase: 'departed', stationId: depStationId } };
  }

  if (parsed.phase === 'approaching') {
    const approachStationId = resolver.resolve(parsed.stationText);
    if (approachStationId === null) {
      return { ok: false, reason: 'unresolved-station' };
    }
    return { ok: true, obs: { state: 'away', phase: 'approaching', stationId: approachStationId } };
  }

  // Station names may themselves contain "and" ("Elephant and Castle"), so
  // try every " and " split and keep those whose two sides both resolve.
  const text = parsed.stationText;
  const pairMap = new Map<string, readonly [string, string]>();
  for (const match of text.matchAll(/\s+and\s+/gi)) {
    const left = resolver.resolve(text.slice(0, match.index));
    const right = resolver.resolve(text.slice(match.index + match[0].length));
    if (left !== null && right !== null) {
      const pair: readonly [string, string] = left <= right ? [left, right] : [right, left];
      pairMap.set(`${pair[0]}\0${pair[1]}`, pair);
    }
  }
  if (pairMap.size === 0) {
    return { ok: false, reason: 'unresolved-station' };
  }
  const pairs = [...pairMap.entries()]
    .sort(([kA], [kB]) => (kA < kB ? -1 : kA > kB ? 1 : 0))
    .map(([, pair]) => pair);
  return { ok: true, obs: { state: 'away', phase: 'between', pairs } };
};

/**
 * Extract the prediction's read timestamp in epoch seconds from either raw TfL
 * `timing.read` or flattened `read`. Fails closed (`null`) when both are
 * present and disagree so freshness selection never guesses.
 */
const rowReadSec = (row: ArrivalRow): number | null => {
  const timingRead = parseIsoSec(row.timing?.read);
  const flatRead = parseIsoSec(row.read);
  if (timingRead !== null && flatRead !== null) {
    return timingRead === flatRead ? timingRead : null;
  }
  return timingRead ?? flatRead;
};

/**
 * TfL refreshes each station's prediction board on its own schedule, so one poll
 * can mix a vehicle's current rows with cached rows read up to about a minute
 * earlier, whose `currentLocation` (and sometimes `direction`) is out of date.
 * When every row carries a parseable read time, keep only the rows with the
 * latest read time. Otherwise return the rows unchanged, so disagreement still
 * fails closed as ambiguous.
 */
const freshestRows = (rows: ArrivalRow[]): ArrivalRow[] => {
  if (rows.length < 2) return rows;
  let newest = Number.NEGATIVE_INFINITY;
  const reads: number[] = [];
  for (const row of rows) {
    const read = rowReadSec(row);
    if (read === null) return rows;
    reads.push(read);
    if (read > newest) newest = read;
  }
  const fresh = rows.filter((_, i) => reads[i] === newest);
  return fresh.length > 0 ? fresh : rows;
};

/**
 * Pure within-poll consistency check for location-mode rows (including mixed
 * timed and untimed rows in the same poll).
 */
const hasLocationConsistencyConflict = (
  rows: readonly ArrivalRow[],
  resolver: StationNameResolver,
): boolean => {
  let locationText: string | null = null;
  let resolvedNamed: ReturnType<typeof resolveLocationObs> | null = null;
  let resolvedNamedKey: string | null = null;
  let hasAtPlatformRow = false;
  let atPlatformNaptanId: string | null = null;
  let direction: string | null = null;
  let destinationId: string | null = null;

  for (const row of rows) {
    const loc = normField(row.currentLocation);
    if (/^At\s+Platform$/i.test(loc)) {
      hasAtPlatformRow = true;
      const stopId = normField(row.naptanId);
      if (stopId) {
        if (atPlatformNaptanId === null) {
          atPlatformNaptanId = stopId;
        } else if (atPlatformNaptanId !== stopId) {
          return true;
        }
      }
    } else {
      const rowResolved = resolveLocationObs(loc, false, null, resolver);
      const rowKey = rowResolved.ok ? resolvedLocationKey(rowResolved.obs) : null;
      if (resolvedNamed === null) {
        locationText = loc;
        resolvedNamed = rowResolved;
        resolvedNamedKey = rowKey;
      } else if (rowKey !== null && resolvedNamedKey !== null && rowKey === resolvedNamedKey) {
        // Equivalent resolved locations agree.
      } else if (rowKey === null && resolvedNamedKey === null && loc === locationText) {
        // Identical unparseable/unresolved strings agree.
      } else {
        return true;
      }
    }

    const dir = normField(row.direction);
    if (dir) {
      if (direction === null) {
        direction = dir;
      } else if (dir !== direction) {
        return true;
      }
    }

    const dest = normField(row.destinationNaptanId);
    if (dest) {
      if (destinationId === null) {
        destinationId = dest;
      } else if (dest !== destinationId) {
        return true;
      }
    }
  }

  if (hasAtPlatformRow && locationText !== null) {
    const platformConflict = parseCurrentLocation(locationText);
    if (platformConflict?.state === 'away') {
      return true;
    }
    if (platformConflict?.state === 'at' && atPlatformNaptanId !== null) {
      const namedStationId = resolver.resolve(platformConflict.stationText);
      if (namedStationId !== null && namedStationId !== atPlatformNaptanId) {
        return true;
      }
    }
  }

  return false;
};

/**
 * Exact O(1) semantic summary across every location-mode row ever seen in a
 * timestamp group (stale, fresh, and unreadable). When an unreadable row
 * disables freshness selection, these summary fields are authoritative so no
 * stale location, platform, direction, or destination evidence is ever lost
 * regardless of arrival order or row count.
 */
interface LocationFreshBucket {
  allReadable: boolean;
  maxRead: number;
  rows: ArrivalRow[];
  seen: Set<string>;
  overflowed: boolean;
  /** True iff at least one currently retained row in `rows` carries a real timestamp. */
  hasRetainedTimedRow: boolean;
  /** True iff any row ever added to this bucket carried a real timestamp. */
  hasAnyTimedRow: boolean;
  allConflict: boolean;
  hasNamed: boolean;
  namedLoc: string | null;
  namedResolvedKey: string | null;
  namedState: 'at' | 'away' | null;
  namedAtStationId: string | null;
  hasAtPlatform: boolean;
  atPlatformNaptanId: string | null;
  direction: string | null;
  destinationId: string | null;
}

const createLocationFreshBucket = (): LocationFreshBucket => ({
  allReadable: true,
  maxRead: Number.NEGATIVE_INFINITY,
  rows: [],
  seen: new Set(),
  overflowed: false,
  hasRetainedTimedRow: false,
  hasAnyTimedRow: false,
  allConflict: false,
  hasNamed: false,
  namedLoc: null,
  namedResolvedKey: null,
  namedState: null,
  namedAtStationId: null,
  hasAtPlatform: false,
  atPlatformNaptanId: null,
  direction: null,
  destinationId: null,
});

const updateLocationSummary = (
  bucket: LocationFreshBucket,
  row: ArrivalRow,
  resolver: StationNameResolver,
): void => {
  if (bucket.allConflict) return;

  const loc = normField(row.currentLocation);
  if (/^At\s+Platform$/i.test(loc)) {
    bucket.hasAtPlatform = true;
    const stopId = normField(row.naptanId);
    if (stopId) {
      if (bucket.atPlatformNaptanId === null) {
        bucket.atPlatformNaptanId = stopId;
      } else if (bucket.atPlatformNaptanId !== stopId) {
        bucket.allConflict = true;
        return;
      }
    }
  } else {
    const rowResolved = resolveLocationObs(loc, false, null, resolver);
    const rowKey = rowResolved.ok ? resolvedLocationKey(rowResolved.obs) : null;
    if (!bucket.hasNamed) {
      bucket.hasNamed = true;
      bucket.namedLoc = loc;
      bucket.namedResolvedKey = rowKey;
      const parsed = parseCurrentLocation(loc);
      bucket.namedState = parsed?.state ?? null;
      bucket.namedAtStationId =
        parsed?.state === 'at' ? resolver.resolve(parsed.stationText) : null;
    } else if (rowKey !== null && bucket.namedResolvedKey !== null && rowKey === bucket.namedResolvedKey) {
      // Equivalent resolved locations agree.
    } else if (rowKey === null && bucket.namedResolvedKey === null && loc === bucket.namedLoc) {
      // Identical unparseable/unresolved strings agree.
    } else {
      bucket.allConflict = true;
      return;
    }
  }

  if (bucket.hasAtPlatform && bucket.hasNamed) {
    if (bucket.namedState === 'away') {
      bucket.allConflict = true;
      return;
    }
    if (
      bucket.namedState === 'at' &&
      bucket.atPlatformNaptanId !== null &&
      bucket.namedAtStationId !== null &&
      bucket.namedAtStationId !== bucket.atPlatformNaptanId
    ) {
      bucket.allConflict = true;
      return;
    }
  }

  const dir = normField(row.direction);
  if (dir) {
    if (bucket.direction === null) {
      bucket.direction = dir;
    } else if (dir !== bucket.direction) {
      bucket.allConflict = true;
      return;
    }
  }

  const dest = normField(row.destinationNaptanId);
  if (dest) {
    if (bucket.destinationId === null) {
      bucket.destinationId = dest;
    } else if (dest !== bucket.destinationId) {
      bucket.allConflict = true;
      return;
    }
  }
};

const addRowToLocationBucket = (
  bucket: LocationFreshBucket,
  row: ArrivalRow,
  resolver: StationNameResolver,
  isTimed: boolean,
): void => {
  if (bucket.overflowed) return;
  const sig = rowSignature(row);
  if (bucket.seen.has(sig)) {
    if (isTimed) {
      bucket.hasAnyTimedRow = true;
      bucket.hasRetainedTimedRow = true;
    }
    return;
  }

  if (isTimed) {
    bucket.hasAnyTimedRow = true;
  }

  const read = rowReadSec(row);
  if (read === null) {
    updateLocationSummary(bucket, row, resolver);
    bucket.allReadable = false;
    if (isTimed) bucket.hasRetainedTimedRow = true;
    bucket.seen.add(sig);
    bucket.rows.push(row);
  } else if (bucket.allReadable) {
    if (bucket.rows.length === 0) {
      updateLocationSummary(bucket, row, resolver);
      bucket.maxRead = read;
      bucket.hasRetainedTimedRow = isTimed;
      bucket.seen.add(sig);
      bucket.rows.push(row);
    } else if (read < bucket.maxRead) {
      updateLocationSummary(bucket, row, resolver);
      return;
    } else if (read > bucket.maxRead) {
      updateLocationSummary(bucket, row, resolver);
      bucket.rows = [row];
      bucket.seen = new Set([sig]);
      bucket.maxRead = read;
      bucket.hasRetainedTimedRow = isTimed;
    } else {
      updateLocationSummary(bucket, row, resolver);
      if (isTimed) bucket.hasRetainedTimedRow = true;
      bucket.seen.add(sig);
      bucket.rows.push(row);
    }
  } else {
    updateLocationSummary(bucket, row, resolver);
    if (isTimed) bucket.hasRetainedTimedRow = true;
    bucket.seen.add(sig);
    bucket.rows.push(row);
  }

  if (bucket.rows.length > MAX_PENDING_ROWS_PER_GROUP) {
    bucket.overflowed = true;
    bucket.rows = [];
    bucket.seen.clear();
  }
};

/**
 * Exact O(1) semantic summary across every arrival-only row ever seen for a
 * single stop inside a cluster (stale, fresh, and unreadable). When an
 * unreadable row disables freshness selection, these fields are authoritative
 * for route, ETA, and effective timestamp range reconciliation.
 */
interface ArrivalStopFreshBucket {
  allReadable: boolean;
  maxRead: number;
  items: TimedArrivalRow[];
  seen: Set<string>;
  overflowed: boolean;
  allConflict: boolean;
  direction: string | null;
  destinationId: string | null;
  hasExp: boolean;
  expSec: number | null;
  minEffectiveTs: number | null;
  maxEffectiveTs: number | null;
}

const createArrivalStopFreshBucket = (): ArrivalStopFreshBucket => ({
  allReadable: true,
  maxRead: Number.NEGATIVE_INFINITY,
  items: [],
  seen: new Set(),
  overflowed: false,
  allConflict: false,
  direction: null,
  destinationId: null,
  hasExp: false,
  expSec: null,
  minEffectiveTs: null,
  maxEffectiveTs: null,
});

const updateArrivalStopSummary = (
  bucket: ArrivalStopFreshBucket,
  item: TimedArrivalRow,
): void => {
  if (item.effectiveTs !== null) {
    if (bucket.minEffectiveTs === null || item.effectiveTs < bucket.minEffectiveTs) {
      bucket.minEffectiveTs = item.effectiveTs;
    }
    if (bucket.maxEffectiveTs === null || item.effectiveTs > bucket.maxEffectiveTs) {
      bucket.maxEffectiveTs = item.effectiveTs;
    }
  }
  if (bucket.allConflict) return;

  const dir = normField(item.row.direction);
  if (dir) {
    if (bucket.direction === null) {
      bucket.direction = dir;
    } else if (dir !== bucket.direction) {
      bucket.allConflict = true;
      return;
    }
  }

  const dest = normField(item.row.destinationNaptanId);
  if (dest) {
    if (bucket.destinationId === null) {
      bucket.destinationId = dest;
    } else if (dest !== bucket.destinationId) {
      bucket.allConflict = true;
      return;
    }
  }

  const expSec = parseIsoSec(item.row.expectedArrival);
  if (!bucket.hasExp) {
    bucket.hasExp = true;
    bucket.expSec = expSec;
  } else if (bucket.expSec !== expSec) {
    bucket.allConflict = true;
    return;
  }
};

const addRowToArrivalStopBucket = (
  bucket: ArrivalStopFreshBucket,
  item: TimedArrivalRow,
): void => {
  if (bucket.overflowed) return;
  const sig = arrivalRowSignature(item.row, item.effectiveTs);
  if (bucket.seen.has(sig)) return;

  const read = rowReadSec(item.row);
  if (read === null) {
    updateArrivalStopSummary(bucket, item);
    bucket.allReadable = false;
    bucket.seen.add(sig);
    bucket.items.push(item);
  } else if (bucket.allReadable) {
    if (bucket.items.length === 0) {
      updateArrivalStopSummary(bucket, item);
      bucket.maxRead = read;
      bucket.seen.add(sig);
      bucket.items.push(item);
    } else if (read < bucket.maxRead) {
      updateArrivalStopSummary(bucket, item);
      return;
    } else if (read > bucket.maxRead) {
      updateArrivalStopSummary(bucket, item);
      bucket.items = [item];
      bucket.seen = new Set([sig]);
      bucket.maxRead = read;
    } else {
      updateArrivalStopSummary(bucket, item);
      bucket.seen.add(sig);
      bucket.items.push(item);
    }
  } else {
    updateArrivalStopSummary(bucket, item);
    bucket.seen.add(sig);
    bucket.items.push(item);
  }

  if (bucket.items.length > MAX_PENDING_ROWS_PER_GROUP) {
    bucket.overflowed = true;
    bucket.items = [];
    bucket.seen.clear();
  }
};

const mergeArrivalStopBuckets = (
  target: ArrivalStopFreshBucket,
  source: ArrivalStopFreshBucket,
): void => {
  if (target.overflowed) return;
  if (source.overflowed) {
    target.overflowed = true;
    target.items = [];
    target.seen.clear();
    return;
  }

  if (source.minEffectiveTs !== null) {
    if (target.minEffectiveTs === null || source.minEffectiveTs < target.minEffectiveTs) {
      target.minEffectiveTs = source.minEffectiveTs;
    }
  }
  if (source.maxEffectiveTs !== null) {
    if (target.maxEffectiveTs === null || source.maxEffectiveTs > target.maxEffectiveTs) {
      target.maxEffectiveTs = source.maxEffectiveTs;
    }
  }

  if (source.allConflict) {
    target.allConflict = true;
  } else if (!target.allConflict) {
    if (source.direction !== null) {
      if (target.direction === null) target.direction = source.direction;
      else if (target.direction !== source.direction) target.allConflict = true;
    }
    if (source.destinationId !== null) {
      if (target.destinationId === null) target.destinationId = source.destinationId;
      else if (target.destinationId !== source.destinationId) target.allConflict = true;
    }
    if (source.hasExp) {
      if (!target.hasExp) {
        target.hasExp = true;
        target.expSec = source.expSec;
      } else if (target.expSec !== source.expSec) {
        target.allConflict = true;
      }
    }
  }

  if (target.allReadable && source.allReadable) {
    if (source.items.length === 0) {
      // Nothing to copy.
    } else if (target.items.length === 0 || source.maxRead > target.maxRead) {
      target.items = [...source.items];
      target.seen = new Set(source.seen);
      target.maxRead = source.maxRead;
    } else if (source.maxRead === target.maxRead) {
      for (const item of source.items) {
        const sig = arrivalRowSignature(item.row, item.effectiveTs);
        if (!target.seen.has(sig)) {
          target.seen.add(sig);
          target.items.push(item);
        }
      }
    }
  } else {
    target.allReadable = false;
    for (const item of source.items) {
      const sig = arrivalRowSignature(item.row, item.effectiveTs);
      if (!target.seen.has(sig)) {
        target.seen.add(sig);
        target.items.push(item);
      }
    }
  }

  if (target.items.length > MAX_PENDING_ROWS_PER_GROUP) {
    target.overflowed = true;
    target.items = [];
    target.seen.clear();
  }
};

/**
 * Create a streaming hop-event inferer that processes TfL arrivals polls
 * incrementally with bounded memory per active vehicle.
 */
const retainedBackwardsCounters = new WeakMap<HopInferer, () => number>();

/**
 * Test-only diagnostic: number of backwards-anomaly identifiers currently
 * retained in open location spans and arrival-only clusters of an inferer.
 */
export const countRetainedBackwardsIds = (inferer: HopInferer): number =>
  retainedBackwardsCounters.get(inferer)?.() ?? 0;

export const createHopInferer = (options: InferHopEventsOptions = {}): HopInferer => {
  const topologyMap: ReadonlyMap<string, LineTopology> =
    options.topology ?? buildTopologyFromStationSequences();
  const maxGapSec = options.maxGapSec ?? DEFAULT_MAX_GAP_SEC;
  if (!Number.isFinite(maxGapSec) || maxGapSec < 0) {
    throw new RangeError(
      `maxGapSec must be a finite non-negative number (got ${String(options.maxGapSec)})`,
    );
  }
  if (
    options.reorderWindowSec !== undefined &&
    (!Number.isFinite(options.reorderWindowSec) || options.reorderWindowSec < 0)
  ) {
    throw new RangeError(
      `reorderWindowSec must be a finite non-negative number (got ${String(options.reorderWindowSec)})`,
    );
  }
  const reorderWindowSec =
    options.reorderWindowSec ?? Math.max(maxGapSec, DEFAULT_REORDER_WINDOW_SEC);
  const reorderWindowMs = Number((reorderWindowSec * 1000).toPrecision(15));
  const isBeyondReorderWindow = (maxSeenSec: number, tsSec: number): boolean =>
    Math.round(maxSeenSec * 1000) - Math.round(tsSec * 1000) > reorderWindowMs;
  const maxGapMs = Number((maxGapSec * 1000).toPrecision(15));
  const isBeyondMaxGap = (laterSec: number, earlierSec: number): boolean =>
    Math.round(laterSec * 1000) - Math.round(earlierSec * 1000) > maxGapMs;
  const arrivalOnlyLines = options.arrivalOnlyLines ?? DEFAULT_ARRIVAL_ONLY_LINES;
  const minRunSec = options.minRunSec ?? DEFAULT_MIN_RUN_SEC;
  const maxRunSec = options.maxRunSec ?? DEFAULT_MAX_RUN_SEC;
  const minDwellSec = options.minDwellSec ?? DEFAULT_MIN_DWELL_SEC;
  const maxDwellSec = options.maxDwellSec ?? DEFAULT_MAX_DWELL_SEC;

  const resolvers = new Map<string, StationNameResolver>();
  const getResolver = (lineId: string): StationNameResolver | null => {
    const existing = resolvers.get(lineId);
    if (existing) return existing;
    const topo = topologyMap.get(lineId);
    if (!topo) return null;
    const created = createStationNameResolver(topo);
    resolvers.set(lineId, created);
    return created;
  };

  const locStates = new Map<string, LocationVehicleState>();
  const arrStates = new Map<string, ArrivalOnlyVehicleState>();
  const observedVehicles = new Set<string>();
  const events: HopEvent[] = [];
  const rejections = createEmptyRejections();

  let pollsProcessed = 0;
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;

  const recordTimestamp = (t: number): void => {
    if (t < minTs) minTs = t;
    if (t > maxTs) maxTs = t;
  };

  interface PendingLocationGroup {
    t: number;
    lineId: string;
    vehicleId: string;
    bucket: LocationFreshBucket;
    poisoned: boolean;
    resetAfter: boolean;
  }

  interface LocationPollSpan {
    minTs: number;
    maxTs: number;
    backwardsSourceIds: Set<number>;
    /** Unresolved backwards anomaly id -> original reset boundary timestamp. */
    pendingBackwards: Map<number, number>;
    /** Smallest reset boundary in pendingBackwards (Infinity when empty); may be stale-low after removals. */
    minPendingResetAt: number;
  }

  interface LocationPendingBuffer {
    groups: Map<number, PendingLocationGroup>;
    orderedTs: number[];
    head: number;
    spans: LocationPollSpan[];
    spanHead: number;
    maxSeenTs: number | null;
    committedTs: number | null;
    lastBackwardsTs: number | null;
  }

  interface ArrivalOnlyCluster {
    minTs: number;
    maxTs: number;
    lineId: string;
    vehicleId: string;
    stopBuckets: Map<string, ArrivalStopFreshBucket>;
    unresolvedRows: TimedArrivalRow[];
    unresolvedSeen: Set<string>;
    overflowed: boolean;
    permanentResetAfter: boolean;
    backwardsSourceIds: Set<number>;
    pendingBackwardsIds: Set<number>;
  }

  let nextBackwardsId = 1;

  interface ArrivalOnlyPendingBuffer {
    clusters: ArrivalOnlyCluster[];
    head: number;
    /** Suppressed readable-stop intervals keyed by stop id, then by owning cluster. */
    suppressedIntervalsByStop: Map<string, Map<ArrivalOnlyCluster, Array<{ minTs: number; maxTs: number }>>>;
    suppressedIndexedStops: Map<ArrivalOnlyCluster, string[]>;
    /**
     * Timed rows from polls whose freshness-selected rows were all untimed.
     * They never advance inference but stay reconcilable until their own
     * reorder window closes.
     */
    suppressedOnlyRows: TimedArrivalRow[];
    maxSeenTs: number | null;
    committedTs: number | null;
    lastBackwardsTs: number | null;
  }

  const pendingLocation = new Map<string, LocationPendingBuffer>();
  const pendingArrivalOnly = new Map<string, ArrivalOnlyPendingBuffer>();

  const getOrCreateLocationState = (key: string): LocationVehicleState => {
    let state = locStates.get(key);
    if (!state) {
      state = {
        prevTs: null,
        prevObs: null,
        direction: null,
        destinationId: null,
        lastAt: null,
        arrivedAt: null,
        dep: null,
        lastAway: null,
      };
      locStates.set(key, state);
    }
    return state;
  };

  const getOrCreateLocationBuffer = (key: string): LocationPendingBuffer => {
    let buf = pendingLocation.get(key);
    if (!buf) {
      buf = {
        groups: new Map(),
        orderedTs: [],
        head: 0,
        spans: [],
        spanHead: 0,
        maxSeenTs: null,
        committedTs: null,
        lastBackwardsTs: null,
      };
      pendingLocation.set(key, buf);
    }
    return buf;
  };

  const insertLocationTs = (buf: LocationPendingBuffer, t: number): void => {
    const len = buf.orderedTs.length;
    if (buf.head === len || t > buf.orderedTs[len - 1]) {
      buf.orderedTs.push(t);
      return;
    }
    let lo = buf.head;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (buf.orderedTs[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    buf.orderedTs.splice(lo, 0, t);
  };

  const getOrCreateArrivalOnlyState = (key: string): ArrivalOnlyVehicleState => {
    let state = arrStates.get(key);
    if (!state) {
      state = {
        prevTs: null,
        prevObsValid: false,
        prevDirection: null,
        prevDestinationId: null,
        direction: null,
        destinationId: null,
        prevStops: new Map(),
        lastArrival: null,
        maxAcceptedArrivalSec: null,
      };
      arrStates.set(key, state);
    }
    return state;
  };

  const getOrCreateArrivalOnlyBuffer = (key: string): ArrivalOnlyPendingBuffer => {
    let buf = pendingArrivalOnly.get(key);
    if (!buf) {
      buf = {
        clusters: [],
        head: 0,
        suppressedIntervalsByStop: new Map(),
        suppressedIndexedStops: new Map(),
        suppressedOnlyRows: [],
        maxSeenTs: null,
        committedTs: null,
        lastBackwardsTs: null,
      };
      pendingArrivalOnly.set(key, buf);
    }
    return buf;
  };

  const latestLocationGroup = (buf: LocationPendingBuffer): PendingLocationGroup | null => {
    if (buf.head >= buf.orderedTs.length) return null;
    return buf.groups.get(buf.orderedTs[buf.orderedTs.length - 1]) ?? null;
  };

  const latestArrivalCluster = (buf: ArrivalOnlyPendingBuffer): ArrivalOnlyCluster | null => {
    if (buf.head >= buf.clusters.length) return null;
    return buf.clusters[buf.clusters.length - 1];
  };

  const addRowsToArrivalCluster = (
    cluster: ArrivalOnlyCluster,
    items: readonly TimedArrivalRow[],
    topo: LineTopology,
  ): void => {
    if (cluster.overflowed) return;
    let totalRows = cluster.unresolvedRows.length;
    for (const b of cluster.stopBuckets.values()) {
      totalRows += b.items.length;
    }

    for (const item of items) {
      const stopId = normField(item.row.naptanId);
      if (!stopId || !topo.stations.has(stopId)) {
        const sig = arrivalRowSignature(item.row, item.effectiveTs);
        if (cluster.unresolvedSeen.has(sig)) continue;
        cluster.unresolvedSeen.add(sig);
        cluster.unresolvedRows.push(item);
        totalRows += 1;
      } else {
        let bucket = cluster.stopBuckets.get(stopId);
        if (!bucket) {
          bucket = createArrivalStopFreshBucket();
          cluster.stopBuckets.set(stopId, bucket);
        }
        const before = bucket.items.length;
        addRowToArrivalStopBucket(bucket, item);
        if (bucket.overflowed) {
          cluster.overflowed = true;
          cluster.stopBuckets.clear();
          cluster.unresolvedRows = [];
          cluster.unresolvedSeen.clear();
          return;
        }
        totalRows += bucket.items.length - before;
      }

      if (totalRows > MAX_PENDING_ROWS_PER_GROUP) {
        cluster.overflowed = true;
        cluster.stopBuckets.clear();
        cluster.unresolvedRows = [];
        cluster.unresolvedSeen.clear();
        return;
      }
    }
  };

  const mergeArrivalClusters = (
    target: ArrivalOnlyCluster,
    source: ArrivalOnlyCluster,
  ): void => {
    target.minTs = Math.min(target.minTs, source.minTs);
    target.maxTs = Math.max(target.maxTs, source.maxTs);
    target.permanentResetAfter = target.permanentResetAfter || source.permanentResetAfter;
    if (source.backwardsSourceIds.size > 0) {
      for (const id of source.backwardsSourceIds) target.backwardsSourceIds.add(id);
    }
    if (source.pendingBackwardsIds.size > 0) {
      for (const id of source.pendingBackwardsIds) target.pendingBackwardsIds.add(id);
    }
    if (target.backwardsSourceIds.size > 0 && target.pendingBackwardsIds.size > 0) {
      if (target.backwardsSourceIds.size <= target.pendingBackwardsIds.size) {
        for (const id of target.backwardsSourceIds) {
          if (target.pendingBackwardsIds.delete(id)) {
            target.backwardsSourceIds.delete(id);
          }
        }
      } else {
        for (const id of target.pendingBackwardsIds) {
          if (target.backwardsSourceIds.delete(id)) {
            target.pendingBackwardsIds.delete(id);
          }
        }
      }
    }
    if (target.overflowed) return;
    if (source.overflowed) {
      target.overflowed = true;
      target.stopBuckets.clear();
      target.unresolvedRows = [];
      target.unresolvedSeen.clear();
      return;
    }
    for (const [stopId, srcBucket] of source.stopBuckets.entries()) {
      let dstBucket = target.stopBuckets.get(stopId);
      if (!dstBucket) {
        dstBucket = createArrivalStopFreshBucket();
        target.stopBuckets.set(stopId, dstBucket);
      }
      mergeArrivalStopBuckets(dstBucket, srcBucket);
      if (dstBucket.overflowed) {
        target.overflowed = true;
        target.stopBuckets.clear();
        target.unresolvedRows = [];
        target.unresolvedSeen.clear();
        return;
      }
    }
    for (const item of source.unresolvedRows) {
      const sig = arrivalRowSignature(item.row, item.effectiveTs);
      if (target.unresolvedSeen.has(sig)) continue;
      target.unresolvedSeen.add(sig);
      target.unresolvedRows.push(item);
    }
    let totalRows = target.unresolvedRows.length;
    for (const b of target.stopBuckets.values()) totalRows += b.items.length;
    if (totalRows > MAX_PENDING_ROWS_PER_GROUP) {
      target.overflowed = true;
      target.stopBuckets.clear();
      target.unresolvedRows = [];
      target.unresolvedSeen.clear();
    }
  };

  const processLocationVehicle = (
    key: string,
    lineId: string,
    vehicleId: string,
    rows: ArrivalRow[],
    pollFallbackTs: number | null,
    summaryOverride?: LocationFreshBucket,
  ): void => {
    const topo = topologyMap.get(lineId);
    const resolver = getResolver(lineId);
    if (!topo || !resolver) return;

    const state = getOrCreateLocationState(key);

    rows = summaryOverride ? [] : freshestRows(rows);

    // Check within-poll consistency across rows for this (lineId, vehicleId).
    // TfL emits "At Platform" on the current station's own prediction row while
    // downstream rows carry "At <Station> Platform <N>", so allow bare "At Platform"
    // alongside matching "At <Station>" rows, but reject any mix of "At Platform"
    // with an "away" location or a different station.
    let locationText: string | null = null;
    let resolvedNamed: ReturnType<typeof resolveLocationObs> | null = null;
    let resolvedNamedKey: string | null = null;
    let hasAtPlatformRow = false;
    let atPlatformNaptanId: string | null = null;
    let direction: string | null = null;
    let destinationId: string | null = null;
    let sourceTs: number | null = null;

    for (const row of rows) {
      const loc = normField(row.currentLocation);
      if (/^At\s+Platform$/i.test(loc)) {
        hasAtPlatformRow = true;
        const stopId = normField(row.naptanId);
        if (stopId) {
          if (atPlatformNaptanId === null) {
            atPlatformNaptanId = stopId;
          } else if (atPlatformNaptanId !== stopId) {
            rejections['ambiguous-id'] += 1;
            resetLocationTransition(state);
            return;
          }
        }
      } else {
        const rowResolved = resolveLocationObs(loc, false, null, resolver);
        const rowKey = rowResolved.ok ? resolvedLocationKey(rowResolved.obs) : null;
        if (resolvedNamed === null) {
          locationText = loc;
          resolvedNamed = rowResolved;
          resolvedNamedKey = rowKey;
        } else if (
          rowKey !== null &&
          resolvedNamedKey !== null &&
          rowKey === resolvedNamedKey
        ) {
          // Equivalent resolved locations (e.g. "At X" vs "At X Platform 1",
          // or "Between A and B" vs "Between B and A") agree.
        } else if (
          rowKey === null &&
          resolvedNamedKey === null &&
          loc === locationText
        ) {
          // Identical unparseable/unresolved strings agree.
        } else {
          rejections['ambiguous-id'] += 1;
          resetLocationTransition(state);
          return;
        }
      }

      const dir = normField(row.direction);
      if (dir) {
        if (direction === null) {
          direction = dir;
        } else if (dir !== direction) {
          rejections['ambiguous-id'] += 1;
          resetLocationTransition(state);
          return;
        }
      }

      const dest = normField(row.destinationNaptanId);
      if (dest) {
        if (destinationId === null) {
          destinationId = dest;
        } else if (dest !== destinationId) {
          rejections['ambiguous-id'] += 1;
          resetLocationTransition(state);
          return;
        }
      }

      const rowTs = parseIsoSec(row.timestamp);
      if (rowTs !== null && (sourceTs === null || rowTs > sourceTs)) {
        sourceTs = rowTs;
      }
    }

    if (summaryOverride) {
      locationText = summaryOverride.hasNamed ? summaryOverride.namedLoc : null;
      hasAtPlatformRow = summaryOverride.hasAtPlatform;
      atPlatformNaptanId = summaryOverride.atPlatformNaptanId;
      direction = summaryOverride.direction;
      destinationId = summaryOverride.destinationId;
      sourceTs = pollFallbackTs;
    }

    if (hasAtPlatformRow && locationText !== null) {
      const platformConflict = parseCurrentLocation(locationText);
      if (platformConflict?.state === 'away') {
        rejections['ambiguous-id'] += 1;
        resetLocationTransition(state);
        return;
      }
      if (platformConflict?.state === 'at' && atPlatformNaptanId !== null) {
        const namedStationId = resolver.resolve(platformConflict.stationText);
        if (namedStationId !== null && namedStationId !== atPlatformNaptanId) {
          rejections['ambiguous-id'] += 1;
          resetLocationTransition(state);
          return;
        }
      }
    }

    const t = sourceTs ?? pollFallbackTs;
    if (t === null) return;
    if (state.prevTs !== null) {
      if (t < state.prevTs) {
        rejections['backwards-timestamp'] += 1;
        resetLocationTransition(state);
        // Never roll state.prevTs backwards.
        return;
      }
      if (isBeyondMaxGap(t, state.prevTs)) {
        rejections['gap-too-large'] += 1;
        resetLocationTransition(state);
      }
    }
    state.prevTs = t;

    const dirChanged =
      direction !== null && state.direction !== null && direction !== state.direction;
    const destChanged =
      destinationId !== null &&
      state.destinationId !== null &&
      destinationId !== state.destinationId;

    if (dirChanged || destChanged) {
      if (state.lastAt !== null || state.dep !== null) {
        rejections['route-change'] += 1;
      }
      resetLocationTransition(state);
    }
    if (direction !== null) state.direction = direction;
    if (destinationId !== null) state.destinationId = destinationId;

    const resolved =
      locationText === null && atPlatformNaptanId !== null && !topo.stations.has(atPlatformNaptanId)
        ? ({ ok: false, reason: 'unresolved-station' } as const)
        : resolveLocationObs(locationText, hasAtPlatformRow, atPlatformNaptanId, resolver);
    if (!resolved.ok) {
      rejections[resolved.reason] += 1;
      resetLocationTransition(state);
      return;
    }

    const obs = resolved.obs;

    if (obs.state === 'at') {
      const stationId = obs.stationId;

      if (state.dep !== null && state.dep.stationId === stationId) {
        // Vehicle returned to its departure station; discard the obsolete departure
        // without fabricating a fresh dwell arrival time.
        state.dep = null;
        state.arrivedAt = null;
        state.lastAt = { stationId, t };
        state.lastAway = null;
        state.prevObs = { direction, destinationId, loc: obs };
        return;
      }

      if (state.dep !== null && state.dep.stationId !== stationId && state.lastAway !== null) {
        if (state.dep.targetStationId !== undefined && state.dep.targetStationId !== stationId) {
          rejections['ambiguous-id'] += 1;
          resetLocationTransition(state);
          return;
        }
        const arrTime = (state.lastAway.t + t) / 2;
        const arrBracket = t - state.lastAway.t;
        const runSec = arrTime - state.dep.depTime;
        const bracketWidthSec = state.dep.depBracket + arrBracket;

        if (!topo.adjacency.has(hopKey(state.dep.stationId, stationId))) {
          rejections['non-adjacent-hop'] += 1;
        } else if (runSec >= minRunSec && runSec <= maxRunSec) {
          const event: HopEvent = {
            lineId,
            vehicleId,
            from: state.dep.stationId,
            to: stationId,
            runSec,
            kind: 'run',
            bracketWidthSec,
            observedAt: new Date(arrTime * 1000).toISOString(),
          };
          if (state.dep.dwellSec !== undefined) {
            event.dwellSec = state.dep.dwellSec;
          }
          events.push(event);
        }
        state.dep = null;
      } else if (state.dep !== null) {
        state.dep = null;
      }

      if (state.lastAt === null || state.lastAt.stationId !== stationId) {
        state.arrivedAt =
          state.lastAway !== null && canAwaySupportArrivalAt(state.lastAway, stationId, topo)
            ? { stationId, arrTime: (state.lastAway.t + t) / 2 }
            : null;
      }
      state.lastAt = { stationId, t };
      state.lastAway = null;
      state.prevObs = { direction, destinationId, loc: obs };
      return;
    }

    // obs.state === 'away'
    const originId = state.dep?.stationId ?? state.lastAt?.stationId ?? null;
    const isAdjacentToOrigin = (stationId: string): boolean =>
      originId !== null &&
      (topo.adjacency.has(hopKey(originId, stationId)) ||
        topo.adjacency.has(hopKey(stationId, originId)));
    const rejectAway = (reason: RejectionReason): void => {
      rejections[reason] += 1;
      resetLocationTransition(state);
    };

    let indicatedTarget: string | undefined;

    if (obs.phase === 'departed') {
      if (originId !== null && obs.stationId !== originId) {
        rejectAway('ambiguous-id');
        return;
      }
    } else if (obs.phase === 'approaching') {
      // "Approaching S" means the vehicle is heading into S, so S must be a
      // resolved neighbour of the active origin (either travel direction).
      if (originId !== null) {
        if (obs.stationId === originId) {
          rejectAway('ambiguous-id');
          return;
        }
        if (!isAdjacentToOrigin(obs.stationId)) {
          rejectAway('non-adjacent-hop');
          return;
        }
        indicatedTarget = obs.stationId;
      }
    } else if (obs.phase === 'between') {
      const pair =
        obs.pairs.find(([a, b]) => originId !== null && (a === originId || b === originId)) ??
        obs.pairs[0];
      if (originId !== null) {
        const [a, b] = pair;
        if (a !== originId && b !== originId) {
          rejectAway('ambiguous-id');
          return;
        }
        const other = a === originId ? b : a;
        const adjacentPair =
          topo.adjacency.has(hopKey(a, b)) || topo.adjacency.has(hopKey(b, a));
        if (other === originId || !adjacentPair || !isAdjacentToOrigin(other)) {
          rejectAway('non-adjacent-hop');
          return;
        }
        indicatedTarget = other;
      }
    }

    if (
      indicatedTarget !== undefined &&
      state.dep !== null &&
      state.dep.targetStationId !== undefined &&
      state.dep.targetStationId !== indicatedTarget
    ) {
      rejectAway('ambiguous-id');
      return;
    }

    if (state.lastAt !== null && state.dep === null) {
      const depTime = (state.lastAt.t + t) / 2;
      const depBracket = t - state.lastAt.t;
      let dwellSec: number | undefined;
      if (state.arrivedAt !== null && state.arrivedAt.stationId === state.lastAt.stationId) {
        const rawDwell = depTime - state.arrivedAt.arrTime;
        if (rawDwell >= minDwellSec && rawDwell <= maxDwellSec) {
          dwellSec = rawDwell;
        }
      }
      state.dep = {
        stationId: state.lastAt.stationId,
        depTime,
        depBracket,
        dwellSec,
        targetStationId: indicatedTarget,
      };
      state.lastAt = null;
      state.arrivedAt = null;
    } else if (
      state.dep !== null &&
      state.dep.targetStationId === undefined &&
      indicatedTarget !== undefined
    ) {
      state.dep.targetStationId = indicatedTarget;
    }
    state.lastAway = { ...obs, t };
    state.prevObs = { direction, destinationId, loc: obs };
  };

  const processArrivalOnlyVehicle = (
    key: string,
    lineId: string,
    vehicleId: string,
    items: TimedArrivalRow[],
    clusterOverride?: ArrivalOnlyCluster,
  ): void => {
    const topo = topologyMap.get(lineId);
    if (!topo) return;

    const state = getOrCreateArrivalOnlyState(key);

    const seenStops = new Set<string>();
    const unresolvedItems: TimedArrivalRow[] = [];

    let direction: string | null = null;
    let destinationId: string | null = null;
    let sourceTs: number | null = null;
    const currentStops = new Map<string, number>();

    let globalNewestRead = Number.NEGATIVE_INFINITY;
    let globalAllReadable = true;

    if (clusterOverride) {
      for (const item of clusterOverride.unresolvedRows) {
        rejections['unresolved-station'] += 1;
        unresolvedItems.push(item);
        const read = rowReadSec(item.row);
        if (read === null) globalAllReadable = false;
        else if (read > globalNewestRead) globalNewestRead = read;
      }

      for (const [stopId, bucket] of clusterOverride.stopBuckets.entries()) {
        seenStops.add(stopId);
        if (!bucket.allReadable) {
          globalAllReadable = false;
          if (bucket.allConflict) {
            rejections['ambiguous-id'] += 1;
            resetArrivalOnlyTransition(state);
            return;
          }
          if (bucket.direction !== null) {
            if (direction === null) direction = bucket.direction;
            else if (bucket.direction !== direction) {
              rejections['ambiguous-id'] += 1;
              resetArrivalOnlyTransition(state);
              return;
            }
          }
          if (bucket.destinationId !== null) {
            if (destinationId === null) destinationId = bucket.destinationId;
            else if (bucket.destinationId !== destinationId) {
              rejections['ambiguous-id'] += 1;
              resetArrivalOnlyTransition(state);
              return;
            }
          }
          if (
            bucket.maxEffectiveTs !== null &&
            (sourceTs === null || bucket.maxEffectiveTs > sourceTs)
          ) {
            sourceTs = bucket.maxEffectiveTs;
          }
          if (bucket.hasExp && bucket.expSec !== null) {
            currentStops.set(stopId, bucket.expSec);
          }
        } else {
          if (bucket.items.length > 0 && bucket.maxRead > globalNewestRead) {
            globalNewestRead = bucket.maxRead;
          }
          let resolvedExp: number | null | undefined = undefined;
          for (const item of bucket.items) {
            const { row, effectiveTs } = item;
            const dir = normField(row.direction);
            if (dir) {
              if (direction === null) direction = dir;
              else if (dir !== direction) {
                rejections['ambiguous-id'] += 1;
                resetArrivalOnlyTransition(state);
                return;
              }
            }
            const dest = normField(row.destinationNaptanId);
            if (dest) {
              if (destinationId === null) destinationId = dest;
              else if (dest !== destinationId) {
                rejections['ambiguous-id'] += 1;
                resetArrivalOnlyTransition(state);
                return;
              }
            }
            if (effectiveTs !== null && (sourceTs === null || effectiveTs > sourceTs)) {
              sourceTs = effectiveTs;
            }
            const expSec = parseIsoSec(row.expectedArrival);
            if (resolvedExp === undefined) {
              resolvedExp = expSec;
            } else if (resolvedExp !== expSec) {
              rejections['ambiguous-id'] += 1;
              resetArrivalOnlyTransition(state);
              return;
            }
          }
          if (resolvedExp !== undefined && resolvedExp !== null) {
            currentStops.set(stopId, resolvedExp);
          }
        }
      }
    } else {
      const itemsByStop = new Map<string, TimedArrivalRow[]>();

      for (const item of items) {
        const read = rowReadSec(item.row);
        if (read === null) globalAllReadable = false;
        else if (read > globalNewestRead) globalNewestRead = read;

        const stopId = normField(item.row.naptanId);
        if (!stopId || !topo.stations.has(stopId)) {
          rejections['unresolved-station'] += 1;
          unresolvedItems.push(item);
          continue;
        }

        seenStops.add(stopId);
        let stopItems = itemsByStop.get(stopId);
        if (!stopItems) {
          stopItems = [];
          itemsByStop.set(stopId, stopItems);
        }
        stopItems.push(item);
      }

      for (const [stopId, stopItems] of itemsByStop.entries()) {
        // Freshness filter preserving each item's effectiveTs.
        let freshStopItems = stopItems;
        if (stopItems.length >= 2) {
          let newest = Number.NEGATIVE_INFINITY;
          let allReadable = true;
          const reads: number[] = [];
          for (const item of stopItems) {
            const read = rowReadSec(item.row);
            if (read === null) {
              allReadable = false;
              break;
            }
            reads.push(read);
            if (read > newest) newest = read;
          }
          if (allReadable) {
            const filtered = stopItems.filter((_, i) => reads[i] === newest);
            if (filtered.length > 0) freshStopItems = filtered;
          }
        }

        let resolvedExp: number | null | undefined = undefined;
        for (const item of freshStopItems) {
          const { row, effectiveTs } = item;
          const dir = normField(row.direction);
          if (dir) {
            if (direction === null) {
              direction = dir;
            } else if (dir !== direction) {
              rejections['ambiguous-id'] += 1;
              resetArrivalOnlyTransition(state);
              return;
            }
          }

          const dest = normField(row.destinationNaptanId);
          if (dest) {
            if (destinationId === null) {
              destinationId = dest;
            } else if (dest !== destinationId) {
              rejections['ambiguous-id'] += 1;
              resetArrivalOnlyTransition(state);
              return;
            }
          }

          if (effectiveTs !== null && (sourceTs === null || effectiveTs > sourceTs)) {
            sourceTs = effectiveTs;
          }

          const expSec = parseIsoSec(row.expectedArrival);
          if (resolvedExp === undefined) {
            resolvedExp = expSec;
          } else if (resolvedExp !== expSec) {
            rejections['ambiguous-id'] += 1;
            resetArrivalOnlyTransition(state);
            return;
          }
        }
        if (resolvedExp !== undefined && resolvedExp !== null) {
          currentStops.set(stopId, resolvedExp);
        }
      }
    }

    // An unresolved station is still a prediction for this vehicle. When it is
    // not strictly older than the newest readable row, its direction and
    // destination take part in the route consistency checks. Stale unresolved
    // duplicates are ignored, as stale resolved duplicates are.
    if (unresolvedItems.length > 0) {
      for (const item of unresolvedItems) {
        const { row } = item;
        if (globalAllReadable) {
          const read = rowReadSec(row);
          if (read !== null && read < globalNewestRead) continue;
        }
        const dir = normField(row.direction);
        if (dir) {
          if (direction === null) {
            direction = dir;
          } else if (dir !== direction) {
            rejections['ambiguous-id'] += 1;
            resetArrivalOnlyTransition(state);
            return;
          }
        }
        const dest = normField(row.destinationNaptanId);
        if (dest) {
          if (destinationId === null) {
            destinationId = dest;
          } else if (dest !== destinationId) {
            rejections['ambiguous-id'] += 1;
            resetArrivalOnlyTransition(state);
            return;
          }
        }
      }
    }

    // Only resolved rows with an effective observation timestamp may advance
    // disappearance inference (never let an unresolved row's timestamp fabricate
    // an observation time for untimed resolved predictions).
    const t = sourceTs;
    if (t === null) return;
    const prevTs = state.prevTs;
    if (prevTs !== null) {
      if (t < prevTs) {
        rejections['backwards-timestamp'] += 1;
        resetArrivalOnlyTransition(state);
        // Never roll state.prevTs backwards.
        return;
      }
      if (isBeyondMaxGap(t, prevTs)) {
        rejections['gap-too-large'] += 1;
        resetArrivalOnlyTransition(state);
      }
    }

    const dirChanged =
      direction !== null && state.direction !== null && direction !== state.direction;
    const destChanged =
      destinationId !== null &&
      state.destinationId !== null &&
      destinationId !== state.destinationId;

    if (dirChanged || destChanged) {
      if (state.prevStops.size > 0 || state.lastArrival !== null) {
        rejections['route-change'] += 1;
      }
      resetArrivalOnlyTransition(state);
    }
    if (direction !== null) state.direction = direction;
    if (destinationId !== null) state.destinationId = destinationId;

    if (prevTs !== null && !isBeyondMaxGap(t, prevTs) && seenStops.size > 0 && state.prevStops.size > 0) {
      const disappeared: Array<{ stopId: string; arrivalSec: number }> = [];
      for (const [stopId, expSec] of state.prevStops.entries()) {
        // Require the stop to have actually left the vehicle's rows (not merely
        // lost its ETA) and its last expectedArrival to lie within the plausible
        // observation bracket (never in the future past the current poll time).
        if (!seenStops.has(stopId) && expSec <= t && !isBeyondMaxGap(prevTs, expSec)) {
          disappeared.push({ stopId, arrivalSec: expSec });
        }
      }
      disappeared.sort((a, b) => a.arrivalSec - b.arrivalSec);

      let hasSimultaneousDisappearance = false;
      for (let i = 1; i < disappeared.length; i += 1) {
        if (disappeared[i].arrivalSec === disappeared[i - 1].arrivalSec) {
          hasSimultaneousDisappearance = true;
          break;
        }
      }

      if (hasSimultaneousDisappearance) {
        rejections['ambiguous-id'] += 1;
        resetArrivalOnlyTransition(state);
      } else {
        const pollBracket = t - prevTs;
        for (const item of disappeared) {
          // Enforce strictly monotonic accepted arrival times so replayed old ETAs
          // (even with strictly increasing source timestamps or after a transition
          // reset) can never roll state.lastArrival backwards or duplicate a hop.
          if (
            state.maxAcceptedArrivalSec !== null &&
            item.arrivalSec <= state.maxAcceptedArrivalSec
          ) {
            continue;
          }
          if (state.lastArrival !== null && state.lastArrival.stationId !== item.stopId) {
            if (!topo.adjacency.has(hopKey(state.lastArrival.stationId, item.stopId))) {
              rejections['non-adjacent-hop'] += 1;
            } else {
              const runSec = item.arrivalSec - state.lastArrival.arrivalSec;
              const bracketWidthSec = state.lastArrival.bracketSec + pollBracket;
              if (runSec >= minRunSec && runSec <= maxRunSec) {
                events.push({
                  lineId,
                  vehicleId,
                  from: state.lastArrival.stationId,
                  to: item.stopId,
                  runSec,
                  kind: 'arrival-to-arrival',
                  bracketWidthSec,
                  observedAt: new Date(item.arrivalSec * 1000).toISOString(),
                });
              }
            }
          }
          state.lastArrival = {
            stationId: item.stopId,
            arrivalSec: item.arrivalSec,
            bracketSec: pollBracket,
          };
          state.maxAcceptedArrivalSec = item.arrivalSec;
        }
      }
    }

    state.prevTs = t;
    state.prevObsValid = true;
    state.prevDirection = direction;
    state.prevDestinationId = destinationId;
    state.prevStops = currentStops;
  };

  const recordLocationPollSpan = (
    buf: LocationPendingBuffer,
    pollMinTs: number,
    pollMaxTs: number,
  ): void => {
    const len = buf.spans.length;
    if (buf.spanHead === len || pollMinTs > buf.spans[len - 1].maxTs) {
      buf.spans.push({
        minTs: pollMinTs,
        maxTs: pollMaxTs,
        backwardsSourceIds: new Set(),
        pendingBackwards: new Map(),
        minPendingResetAt: Number.POSITIVE_INFINITY,
      });
      return;
    }

    // Binary search for the first span with span.maxTs >= pollMinTs.
    let lo = buf.spanHead;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (buf.spans[mid].maxTs < pollMinTs) lo = mid + 1;
      else hi = mid;
    }

    if (lo < len && buf.spans[lo].minTs <= pollMaxTs) {
      // Overlapping or bridging poll inside the reorder window: merge spans and
      // clear only the provisional backwards anomalies reconciled by the merge.
      let lastOverlap = lo;
      while (lastOverlap + 1 < len && buf.spans[lastOverlap + 1].minTs <= pollMaxTs) {
        lastOverlap += 1;
      }
      const merged = buf.spans[lo];
      merged.minTs = Math.min(merged.minTs, pollMinTs);
      merged.maxTs = Math.max(merged.maxTs, pollMaxTs);
      for (let i = lo + 1; i <= lastOverlap; i += 1) {
        const other = buf.spans[i];
        merged.minTs = Math.min(merged.minTs, other.minTs);
        merged.maxTs = Math.max(merged.maxTs, other.maxTs);
        if (other.backwardsSourceIds.size > 0) {
          for (const id of other.backwardsSourceIds) merged.backwardsSourceIds.add(id);
        }
        if (other.pendingBackwards.size > 0) {
          for (const [id, resetAtTs] of other.pendingBackwards.entries()) {
            merged.pendingBackwards.set(id, resetAtTs);
          }
        }
      }
      if (merged.backwardsSourceIds.size > 0 && merged.pendingBackwards.size > 0) {
        if (merged.backwardsSourceIds.size <= merged.pendingBackwards.size) {
          for (const id of merged.backwardsSourceIds) {
            if (merged.pendingBackwards.delete(id)) {
              merged.backwardsSourceIds.delete(id);
            }
          }
        } else {
          for (const id of merged.pendingBackwards.keys()) {
            if (merged.backwardsSourceIds.delete(id)) {
              merged.pendingBackwards.delete(id);
            }
          }
        }
      }
      if (merged.pendingBackwards.size === 0) {
        merged.minPendingResetAt = Number.POSITIVE_INFINITY;
      } else {
        let minReset = Number.POSITIVE_INFINITY;
        for (const resetAtTs of merged.pendingBackwards.values()) {
          if (resetAtTs < minReset) minReset = resetAtTs;
        }
        merged.minPendingResetAt = minReset;
      }
      if (lastOverlap > lo) {
        buf.spans.splice(lo + 1, lastOverlap - lo);
      }
      return;
    }

    // Disjoint earlier poll inside the reorder window: insert in sorted order
    // and provisionally flag the anomaly on the latest open span with its
    // original reset boundary so later span extensions cannot defer the reset.
    const backwardsId = nextBackwardsId++;
    const span: LocationPollSpan = {
      minTs: pollMinTs,
      maxTs: pollMaxTs,
      backwardsSourceIds: new Set([backwardsId]),
      pendingBackwards: new Map(),
      minPendingResetAt: Number.POSITIVE_INFINITY,
    };
    buf.spans.splice(lo, 0, span);
    const latestSpan = buf.spans[buf.spans.length - 1];
    if (latestSpan && latestSpan !== span) {
      latestSpan.pendingBackwards.set(backwardsId, latestSpan.maxTs);
      if (latestSpan.maxTs < latestSpan.minPendingResetAt) {
        latestSpan.minPendingResetAt = latestSpan.maxTs;
      }
    }
  };

  const flushLocationGroup = (
    key: string,
    buf: LocationPendingBuffer,
    group: PendingLocationGroup,
    state: LocationVehicleState,
  ): void => {
    const hasLatchedConflict = !group.bucket.allReadable && group.bucket.allConflict;
    if (group.poisoned || group.bucket.overflowed || hasLatchedConflict) {
      if ((group.bucket.overflowed || hasLatchedConflict) && !group.poisoned) {
        rejections['ambiguous-id'] += 1;
      }
      resetLocationTransition(state);
      state.prevTs = state.prevTs === null ? group.t : Math.max(state.prevTs, group.t);
    } else if (!group.bucket.allReadable) {
      if (group.bucket.hasAnyTimedRow) {
        processLocationVehicle(key, group.lineId, group.vehicleId, [], group.t, group.bucket);
      }
    } else if (!group.bucket.hasRetainedTimedRow) {
      // Every timed row at this timestamp was superseded by a fresher untimed
      // row: never let an untimed location inherit a stale observation timestamp.
      resetLocationTransition(state);
      state.prevTs = state.prevTs === null ? group.t : Math.max(state.prevTs, group.t);
    } else {
      processLocationVehicle(key, group.lineId, group.vehicleId, group.bucket.rows, group.t);
    }
    buf.committedTs = buf.committedTs === null ? group.t : Math.max(buf.committedTs, group.t);

    let spanResetAfter = false;
    while (buf.spanHead < buf.spans.length && buf.spans[buf.spanHead].maxTs <= group.t) {
      const span = buf.spans[buf.spanHead];
      buf.spanHead += 1;
      if (span.pendingBackwards.size > 0) {
        rejections['backwards-timestamp'] += span.pendingBackwards.size;
        spanResetAfter = true;
      }
    }
    if (buf.spanHead < buf.spans.length) {
      const activeSpan = buf.spans[buf.spanHead];
      if (
        activeSpan.minTs <= group.t &&
        activeSpan.pendingBackwards.size > 0 &&
        activeSpan.minPendingResetAt <= group.t
      ) {
        let minReset = Number.POSITIVE_INFINITY;
        for (const [id, resetAtTs] of activeSpan.pendingBackwards.entries()) {
          if (resetAtTs <= group.t) {
            activeSpan.pendingBackwards.delete(id);
            rejections['backwards-timestamp'] += 1;
            spanResetAfter = true;
          } else if (resetAtTs < minReset) {
            minReset = resetAtTs;
          }
        }
        activeSpan.minPendingResetAt = minReset;
      }
    }
    if (buf.spanHead > 64 && buf.spanHead * 2 >= buf.spans.length) {
      buf.spans = buf.spans.slice(buf.spanHead);
      buf.spanHead = 0;
    }

    if (group.resetAfter || spanResetAfter) {
      resetLocationTransition(state);
    }
  };

  const evictLocationBuffer = (
    key: string,
    buf: LocationPendingBuffer,
    state: LocationVehicleState,
    flushAll: boolean,
  ): void => {
    while (buf.head < buf.orderedTs.length) {
      const t = buf.orderedTs[buf.head];
      if (!flushAll && buf.maxSeenTs !== null && !isBeyondReorderWindow(buf.maxSeenTs, t)) {
        break;
      }
      buf.head += 1;
      const group = buf.groups.get(t)!;
      buf.groups.delete(t);
      flushLocationGroup(key, buf, group, state);
    }
    if (buf.head > 64 && buf.head * 2 >= buf.orderedTs.length) {
      buf.orderedTs = buf.orderedTs.slice(buf.head);
      buf.head = 0;
    }
  };

  const flushArrivalCluster = (
    key: string,
    buf: ArrivalOnlyPendingBuffer,
    cluster: ArrivalOnlyCluster,
    state: ArrivalOnlyVehicleState,
  ): void => {
    let hasLatchedConflict = false;
    for (const bucket of cluster.stopBuckets.values()) {
      if (!bucket.allReadable && bucket.allConflict) {
        hasLatchedConflict = true;
        break;
      }
    }
    if (cluster.overflowed || hasLatchedConflict) {
      rejections['ambiguous-id'] += 1;
      resetArrivalOnlyTransition(state);
      state.prevTs = state.prevTs === null ? cluster.maxTs : Math.max(state.prevTs, cluster.maxTs);
    } else {
      processArrivalOnlyVehicle(key, cluster.lineId, cluster.vehicleId, [], cluster);
    }
    buf.committedTs =
      buf.committedTs === null ? cluster.maxTs : Math.max(buf.committedTs, cluster.maxTs);
    if (cluster.pendingBackwardsIds.size > 0) {
      rejections['backwards-timestamp'] += cluster.pendingBackwardsIds.size;
      resetArrivalOnlyTransition(state);
    } else if (cluster.permanentResetAfter) {
      resetArrivalOnlyTransition(state);
    }
  };

  const pruneSuppressedOnlyRows = (buf: ArrivalOnlyPendingBuffer): void => {
    if (buf.suppressedOnlyRows.length === 0 || buf.maxSeenTs === null) return;
    const maxSeen = buf.maxSeenTs;
    buf.suppressedOnlyRows = buf.suppressedOnlyRows.filter(
      (item) => item.effectiveTs === null || !isBeyondReorderWindow(maxSeen, item.effectiveTs),
    );
  };

  /**
   * Merge retained suppressed-only timed rows into a cluster that holds an
   * unreadable row for the same stop at an overlapping timestamp, so the
   * reactivated evidence is reconciled before the cluster is flushed.
   */
  const absorbSuppressedOnlyRows = (
    buf: ArrivalOnlyPendingBuffer,
    cluster: ArrivalOnlyCluster,
    topo: LineTopology,
  ): boolean => {
    if (buf.suppressedOnlyRows.length === 0) return false;
    pruneSuppressedOnlyRows(buf);
    const absorbed: TimedArrivalRow[] = [];
    for (const item of buf.suppressedOnlyRows) {
      const ts = item.effectiveTs;
      if (ts === null) continue;
      const stopId = normField(item.row.naptanId);
      const bucket = cluster.stopBuckets.get(stopId);
      if (!bucket || bucket.allReadable) continue;
      if (ts < cluster.minTs || ts > cluster.maxTs) continue;
      absorbed.push(item);
    }
    if (absorbed.length === 0) return false;
    addRowsToArrivalCluster(cluster, absorbed, topo);
    return true;
  };

  /**
   * Latest timestamp still reconcilable for a cluster: its visible end or any
   * timestamp kept in a readable stop summary but suppressed by freshness.
   * Used only for eviction, never as an observation timestamp.
   */
  const arrivalReconciliationMaxTs = (cluster: ArrivalOnlyCluster): number => {
    let deadline = cluster.maxTs;
    for (const bucket of cluster.stopBuckets.values()) {
      if (bucket.maxEffectiveTs !== null && bucket.maxEffectiveTs > deadline) {
        deadline = bucket.maxEffectiveTs;
      }
    }
    return deadline;
  };

  const evictArrivalOnlyBuffer = (
    key: string,
    buf: ArrivalOnlyPendingBuffer,
    state: ArrivalOnlyVehicleState,
    flushAll: boolean,
  ): void => {
    while (buf.head < buf.clusters.length) {
      const first = buf.clusters[buf.head];
      if (
        !flushAll &&
        buf.maxSeenTs !== null &&
        !isBeyondReorderWindow(buf.maxSeenTs, arrivalReconciliationMaxTs(first))
      ) {
        break;
      }
      buf.head += 1;
      removeSuppressedIndex(buf, first);
      const topo = topologyMap.get(first.lineId);
      if (topo) absorbSuppressedOnlyRows(buf, first, topo);
      flushArrivalCluster(key, buf, first, state);
    }
    if (buf.head > 64 && buf.head * 2 >= buf.clusters.length) {
      buf.clusters = buf.clusters.slice(buf.head);
      buf.head = 0;
    }
  };

  const ingestLocationVehicle = (
    key: string,
    lineId: string,
    vehicleId: string,
    rows: ArrivalRow[],
    pollFallbackTs: number | null,
  ): void => {
    const resolver = getResolver(lineId);
    if (!topologyMap.get(lineId) || !resolver) return;

    const state = getOrCreateLocationState(key);
    const buf = getOrCreateLocationBuffer(key);

    // Group ALL rows by effective timestamp BEFORE freshness pruning so stale
    // rows at the same timestamp still feed each group's exact O(1) summary.
    const rawUntimedRows: ArrivalRow[] = [];
    const byTs = new Map<number, ArrivalRow[]>();

    for (const row of rows) {
      const rowTs = parseIsoSec(row.timestamp) ?? pollFallbackTs;
      if (rowTs === null) {
        rawUntimedRows.push(row);
      } else {
        let bucket = byTs.get(rowTs);
        if (!bucket) {
          bucket = [];
          byTs.set(rowTs, bucket);
        }
        bucket.push(row);
      }
    }

    // Deduplicate untimed rows once per poll to avoid quadratic copying when a
    // poll combines many distinct timed rows with repeated untimed rows.
    let untimedRows: ArrivalRow[] = rawUntimedRows;
    if (rawUntimedRows.length > 1) {
      const seenUntimed = new Set<string>();
      const deduped: ArrivalRow[] = [];
      for (const row of rawUntimedRows) {
        const sig = rowSignature(row);
        if (!seenUntimed.has(sig)) {
          seenUntimed.add(sig);
          deduped.push(row);
        }
      }
      untimedRows = deduped;
    }

    const isOutsideLocationAdmission = (t: number): boolean =>
      (buf.committedTs !== null && t <= buf.committedTs) ||
      (buf.maxSeenTs !== null && isBeyondReorderWindow(buf.maxSeenTs, t));

    if (untimedRows.length > 0) {
      // Check consistency across ALL freshest rows in this poll (timed + untimed)
      // so untimed contradictions can never bypass timed rows, while purely
      // untimed polls never advance or commit open pending groups.
      // Inadmissible timed rows are rejected by admission below, so they must not
      // take part in the mixed timed/untimed consistency check.
      const admissibleRows = rows.filter((row) => {
        const rowTs = parseIsoSec(row.timestamp) ?? pollFallbackTs;
        return rowTs === null || !isOutsideLocationAdmission(rowTs);
      });
      if (hasLocationConsistencyConflict(freshestRows(admissibleRows), resolver)) {
        rejections['ambiguous-id'] += 1;
        if (byTs.size === 0) {
          const latest = latestLocationGroup(buf);
          if (latest) {
            latest.resetAfter = true;
          } else {
            resetLocationTransition(state);
          }
          return;
        }
        const conflictTs = [...byTs.keys()].sort((a, b) => a - b);
        const openConflictTs: number[] = [];
        for (const t of conflictTs) {
          if (pollFallbackTs === null) recordTimestamp(t);
          if (isOutsideLocationAdmission(t)) {
            if (t !== buf.lastBackwardsTs) {
              rejections['backwards-timestamp'] += 1;
              buf.lastBackwardsTs = t;
            }
            const latest = latestLocationGroup(buf);
            if (latest) {
              latest.resetAfter = true;
            } else {
              resetLocationTransition(state);
            }
            continue;
          }
          openConflictTs.push(t);
          let group = buf.groups.get(t);
          if (!group) {
            group = {
              t,
              lineId,
              vehicleId,
              bucket: createLocationFreshBucket(),
              poisoned: true,
              resetAfter: false,
            };
            buf.groups.set(t, group);
            insertLocationTs(buf, t);
          } else {
            group.poisoned = true;
          }
          if (buf.maxSeenTs === null || t > buf.maxSeenTs) {
            buf.maxSeenTs = t;
            buf.lastBackwardsTs = null;
          }
        }
        if (openConflictTs.length > 0) {
          recordLocationPollSpan(buf, openConflictTs[0], openConflictTs[openConflictTs.length - 1]);
        }
        evictLocationBuffer(key, buf, state, false);
        return;
      }
      if (byTs.size === 0) return;
    }

    const sortedTs = [...byTs.keys()].sort((a, b) => a - b);
    const openTs: number[] = [];
    let advancedMaxSeen = false;

    for (const t of sortedTs) {
      if (pollFallbackTs === null) recordTimestamp(t);
      const tsRows = byTs.get(t)!;

      // Enforce both the finalized watermark and the configured reorder window
      // so unseen timestamps outside the window are never admitted.
      if (isOutsideLocationAdmission(t)) {
        if (t !== buf.lastBackwardsTs) {
          rejections['backwards-timestamp'] += 1;
          buf.lastBackwardsTs = t;
        }
        const latest = latestLocationGroup(buf);
        if (latest) {
          latest.resetAfter = true;
        } else {
          resetLocationTransition(state);
        }
        continue;
      }

      openTs.push(t);

      const existing = buf.groups.get(t);
      if (existing) {
        for (const r of tsRows) addRowToLocationBucket(existing.bucket, r, resolver, true);
        for (const u of untimedRows) addRowToLocationBucket(existing.bucket, u, resolver, false);
        continue;
      }

      const group: PendingLocationGroup = {
        t,
        lineId,
        vehicleId,
        bucket: createLocationFreshBucket(),
        poisoned: false,
        resetAfter: false,
      };
      for (const r of tsRows) addRowToLocationBucket(group.bucket, r, resolver, true);
      for (const u of untimedRows) addRowToLocationBucket(group.bucket, u, resolver, false);
      buf.groups.set(t, group);
      insertLocationTs(buf, t);

      if (buf.maxSeenTs === null || t > buf.maxSeenTs) {
        buf.maxSeenTs = t;
        buf.lastBackwardsTs = null;
        advancedMaxSeen = true;
      }
    }

    if (openTs.length > 0) {
      recordLocationPollSpan(buf, openTs[0], openTs[openTs.length - 1]);
    }
    if (advancedMaxSeen) {
      evictLocationBuffer(key, buf, state, false);
    }
  };

  const computeArrivalPollBounds = (
    items: readonly TimedArrivalRow[],
    topo: LineTopology,
  ): { pollMinTs: number | null; pollMaxTs: number | null } => {
    const byStop = new Map<string, TimedArrivalRow[]>();
    const unresolved: TimedArrivalRow[] = [];
    for (const item of items) {
      const stopId = normField(item.row.naptanId);
      if (!stopId || !topo.stations.has(stopId)) {
        unresolved.push(item);
        continue;
      }
      let list = byStop.get(stopId);
      if (!list) {
        list = [];
        byStop.set(stopId, list);
      }
      list.push(item);
    }

    let pollMinTs: number | null = null;
    let pollMaxTs: number | null = null;
    const consider = (ts: number | null): void => {
      if (ts === null) return;
      if (pollMinTs === null || ts < pollMinTs) pollMinTs = ts;
      if (pollMaxTs === null || ts > pollMaxTs) pollMaxTs = ts;
    };

    for (const stopItems of byStop.values()) {
      let freshest = stopItems;
      if (stopItems.length >= 2) {
        let newest = Number.NEGATIVE_INFINITY;
        let allReadable = true;
        const reads: number[] = [];
        for (const item of stopItems) {
          const read = rowReadSec(item.row);
          if (read === null) {
            allReadable = false;
            break;
          }
          reads.push(read);
          if (read > newest) newest = read;
        }
        if (allReadable) {
          const filtered = stopItems.filter((_, i) => reads[i] === newest);
          if (filtered.length > 0) freshest = filtered;
        }
      }
      for (const item of freshest) consider(item.effectiveTs);
    }
    for (const item of unresolved) consider(item.effectiveTs);

    return { pollMinTs, pollMaxTs };
  };

  const computeArrivalClusterBounds = (
    cluster: ArrivalOnlyCluster,
  ): { minTs: number; maxTs: number } => {
    let minTs = cluster.minTs;
    let maxTs = cluster.maxTs;
    const consider = (ts: number | null): void => {
      if (ts === null) return;
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
    };
    for (const bucket of cluster.stopBuckets.values()) {
      if (bucket.allReadable) {
        for (const item of bucket.items) consider(item.effectiveTs);
      } else {
        consider(bucket.minEffectiveTs);
        consider(bucket.maxEffectiveTs);
      }
    }
    for (const item of cluster.unresolvedRows) {
      consider(item.effectiveTs);
    }
    return { minTs, maxTs };
  };

  /**
   * Recompute a cluster's effective timestamp bounds after freshness state
   * changes (e.g. an unreadable row reactivating a stale timestamp) and merge
   * any newly overlapping neighbor clusters until fixed point.
   */
  const hasExtendedSuppressedBounds = (cluster: ArrivalOnlyCluster): boolean => {
    for (const bucket of cluster.stopBuckets.values()) {
      if (!bucket.allReadable) continue;
      if (
        (bucket.minEffectiveTs !== null && bucket.minEffectiveTs < cluster.minTs) ||
        (bucket.maxEffectiveTs !== null && bucket.maxEffectiveTs > cluster.maxTs)
      ) {
        return true;
      }
    }
    return false;
  };

  const removeSuppressedIndex = (
    buf: ArrivalOnlyPendingBuffer,
    cluster: ArrivalOnlyCluster,
  ): void => {
    const stops = buf.suppressedIndexedStops.get(cluster);
    if (!stops) return;
    for (const stopId of stops) {
      const byCluster = buf.suppressedIntervalsByStop.get(stopId);
      if (!byCluster) continue;
      byCluster.delete(cluster);
      if (byCluster.size === 0) buf.suppressedIntervalsByStop.delete(stopId);
    }
    buf.suppressedIndexedStops.delete(cluster);
  };

  const syncExtendedSuppressedIndex = (
    buf: ArrivalOnlyPendingBuffer,
    cluster: ArrivalOnlyCluster,
  ): void => {
    removeSuppressedIndex(buf, cluster);
    if (!hasExtendedSuppressedBounds(cluster)) return;
    const stops: string[] = [];
    for (const [stopId, bucket] of cluster.stopBuckets.entries()) {
      if (!bucket.allReadable) continue;
      if (bucket.minEffectiveTs === null || bucket.maxEffectiveTs === null) continue;
      if (bucket.minEffectiveTs >= cluster.minTs && bucket.maxEffectiveTs <= cluster.maxTs) continue;
      let byCluster = buf.suppressedIntervalsByStop.get(stopId);
      if (!byCluster) {
        byCluster = new Map();
        buf.suppressedIntervalsByStop.set(stopId, byCluster);
      }
      const intervals = byCluster.get(cluster) ?? [];
      intervals.push({ minTs: bucket.minEffectiveTs, maxTs: bucket.maxEffectiveTs });
      byCluster.set(cluster, intervals);
      stops.push(stopId);
    }
    if (stops.length > 0) buf.suppressedIndexedStops.set(cluster, stops);
  };

  const findClusterIndex = (buf: ArrivalOnlyPendingBuffer, candidate: ArrivalOnlyCluster): number => {
    let lo = buf.head;
    let hi = buf.clusters.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (buf.clusters[mid].minTs < candidate.minTs) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < buf.clusters.length && buf.clusters[i].minTs === candidate.minTs; i += 1) {
      if (buf.clusters[i] === candidate) return i;
    }
    for (let i = lo - 1; i >= buf.head && buf.clusters[i].minTs === candidate.minTs; i -= 1) {
      if (buf.clusters[i] === candidate) return i;
    }
    return -1;
  };

  const clustersShareSuppressedUnreadableStop = (
    suppressedCluster: ArrivalOnlyCluster,
    unreadableCluster: ArrivalOnlyCluster,
  ): boolean => {
    for (const [stopId, supBucket] of suppressedCluster.stopBuckets.entries()) {
      if (!supBucket.allReadable) continue;
      if (supBucket.minEffectiveTs === null || supBucket.maxEffectiveTs === null) continue;
      if (
        supBucket.minEffectiveTs >= suppressedCluster.minTs &&
        supBucket.maxEffectiveTs <= suppressedCluster.maxTs
      ) {
        continue;
      }
      const otherBucket = unreadableCluster.stopBuckets.get(stopId);
      if (!otherBucket || otherBucket.allReadable) continue;
      if (
        supBucket.minEffectiveTs <= unreadableCluster.maxTs &&
        supBucket.maxEffectiveTs >= unreadableCluster.minTs
      ) {
        return true;
      }
    }
    return false;
  };

  const reconcileArrivalClusterBounds = (
    buf: ArrivalOnlyPendingBuffer,
    startIdx: number,
  ): ArrivalOnlyCluster => {
    let idx = startIdx;
    while (true) {
      const cluster = buf.clusters[idx];
      const { minTs, maxTs } = computeArrivalClusterBounds(cluster);
      cluster.minTs = Math.min(cluster.minTs, minTs);
      cluster.maxTs = Math.max(cluster.maxTs, maxTs);

      let firstOverlap = idx;
      while (firstOverlap > buf.head && buf.clusters[firstOverlap - 1].maxTs >= cluster.minTs) {
        firstOverlap -= 1;
      }
      let lastOverlap = idx;
      while (
        lastOverlap + 1 < buf.clusters.length &&
        buf.clusters[lastOverlap + 1].minTs <= cluster.maxTs
      ) {
        lastOverlap += 1;
      }

      if (firstOverlap === idx && lastOverlap === idx) {
        // Also discover cross-cluster overlaps where one cluster has an unreadable
        // stop at a timestamp suppressed by freshness in another open cluster.
        let hasUnreadable = false;
        let supMin = Number.POSITIVE_INFINITY;
        let supMax = Number.NEGATIVE_INFINITY;
        for (const bucket of cluster.stopBuckets.values()) {
          if (!bucket.allReadable) {
            hasUnreadable = true;
          } else if (bucket.minEffectiveTs !== null && bucket.maxEffectiveTs !== null) {
            if (bucket.minEffectiveTs < cluster.minTs || bucket.maxEffectiveTs > cluster.maxTs) {
              if (bucket.minEffectiveTs < supMin) supMin = bucket.minEffectiveTs;
              if (bucket.maxEffectiveTs > supMax) supMax = bucket.maxEffectiveTs;
            }
          }
        }

        if (hasUnreadable && buf.suppressedIntervalsByStop.size > 0) {
          for (const [stopId, bucket] of cluster.stopBuckets.entries()) {
            if (bucket.allReadable) continue;
            const byCluster = buf.suppressedIntervalsByStop.get(stopId);
            if (!byCluster) continue;
            for (const [candidate, intervals] of byCluster.entries()) {
              if (candidate === cluster) continue;
              const overlaps = intervals.some(
                (interval) => interval.minTs <= cluster.maxTs && interval.maxTs >= cluster.minTs,
              );
              if (!overlaps) continue;
              if (!clustersShareSuppressedUnreadableStop(candidate, cluster)) continue;
              const cIdx = findClusterIndex(buf, candidate);
              if (cIdx >= buf.head) {
                if (cIdx < firstOverlap) firstOverlap = cIdx;
                if (cIdx > lastOverlap) lastOverlap = cIdx;
              }
            }
          }
        }

        if (supMin <= supMax) {
          let lo = buf.head;
          let hi = buf.clusters.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (buf.clusters[mid].maxTs < supMin) lo = mid + 1;
            else hi = mid;
          }
          for (let j = lo; j < buf.clusters.length && buf.clusters[j].minTs <= supMax; j += 1) {
            if (j === idx) continue;
            if (clustersShareSuppressedUnreadableStop(cluster, buf.clusters[j])) {
              if (j < firstOverlap) firstOverlap = j;
              if (j > lastOverlap) lastOverlap = j;
            }
          }
        }
      }

      if (firstOverlap === idx && lastOverlap === idx) {
        syncExtendedSuppressedIndex(buf, cluster);
        return cluster;
      }

      const target = buf.clusters[firstOverlap];
      for (let i = firstOverlap + 1; i <= lastOverlap; i += 1) {
        const absorbed = buf.clusters[i];
        removeSuppressedIndex(buf, absorbed);
        mergeArrivalClusters(target, absorbed);
      }
      buf.clusters.splice(firstOverlap + 1, lastOverlap - firstOverlap);
      syncExtendedSuppressedIndex(buf, target);
      idx = firstOverlap;
    }
  };

  const ingestArrivalOnlyVehicle = (
    key: string,
    lineId: string,
    vehicleId: string,
    rows: ArrivalRow[],
    pollFallbackTs: number | null,
  ): void => {
    const topo = topologyMap.get(lineId);
    if (!topo) return;

    const state = getOrCreateArrivalOnlyState(key);
    const buf = getOrCreateArrivalOnlyBuffer(key);

    let timedRows: TimedArrivalRow[] = rows.map((row) => ({
      row,
      effectiveTs: parseIsoSec(row.timestamp) ?? pollFallbackTs,
    }));

    // Enforce both the finalized watermark and the configured reorder window on
    // raw effective timestamps BEFORE freshness pruning so stale rows cannot
    // bypass admission, while preserving any open rows from straddling polls.
    const isRowOutsideAdmission = (ts: number | null): boolean =>
      ts !== null &&
      ((buf.committedTs !== null && ts <= buf.committedTs) ||
        (buf.maxSeenTs !== null && isBeyondReorderWindow(buf.maxSeenTs, ts)));

    let rawMinTs: number | null = null;
    let rawMaxTs: number | null = null;
    let hasOutsideRow = false;
    for (const item of timedRows) {
      const ts = item.effectiveTs;
      if (ts === null) continue;
      if (rawMinTs === null || ts < rawMinTs) rawMinTs = ts;
      if (rawMaxTs === null || ts > rawMaxTs) rawMaxTs = ts;
      if (isRowOutsideAdmission(ts)) hasOutsideRow = true;
    }

    if (rawMinTs === null || rawMaxTs === null) {
      // Purely untimed poll: check within-poll conflicts without committing open clusters.
      const beforeAmbig = rejections['ambiguous-id'];
      processArrivalOnlyVehicle(key, lineId, vehicleId, timedRows);
      if (rejections['ambiguous-id'] > beforeAmbig) {
        const latest = latestArrivalCluster(buf);
        if (latest) {
          latest.permanentResetAfter = true;
        } else {
          resetArrivalOnlyTransition(state);
        }
      }
      return;
    }

    if (pollFallbackTs === null) {
      recordTimestamp(rawMinTs);
      recordTimestamp(rawMaxTs);
    }

    if (hasOutsideRow) {
      if (rawMaxTs !== buf.lastBackwardsTs) {
        rejections['backwards-timestamp'] += 1;
        buf.lastBackwardsTs = rawMaxTs;
      }
      const latest = latestArrivalCluster(buf);
      if (latest) {
        latest.permanentResetAfter = true;
      } else {
        resetArrivalOnlyTransition(state);
      }
      timedRows = timedRows.filter((item) => !isRowOutsideAdmission(item.effectiveTs));
    }

    const { pollMinTs, pollMaxTs } = computeArrivalPollBounds(timedRows, topo);
    if (pollMinTs === null || pollMaxTs === null) {
      // Freshness selected only untimed rows, but admissible timed rows were
      // suppressed. Keep them as non-advancing evidence for later reactivation.
      for (const item of timedRows) {
        if (item.effectiveTs !== null) buf.suppressedOnlyRows.push(item);
      }
      if (buf.suppressedOnlyRows.length > MAX_PENDING_ROWS_PER_GROUP) {
        buf.suppressedOnlyRows = buf.suppressedOnlyRows.slice(-MAX_PENDING_ROWS_PER_GROUP);
      }
      pruneSuppressedOnlyRows(buf);
      return;
    }

    // Fast path for in-order strictly newer polls (O(1)).
    const last = latestArrivalCluster(buf);
    if (last === null || pollMinTs > last.maxTs) {
      const cluster: ArrivalOnlyCluster = {
        minTs: pollMinTs,
        maxTs: pollMaxTs,
        lineId,
        vehicleId,
        stopBuckets: new Map(),
        unresolvedRows: [],
        unresolvedSeen: new Set(),
        overflowed: false,
        permanentResetAfter: false,
        backwardsSourceIds: new Set(),
        pendingBackwardsIds: new Set(),
      };
      addRowsToArrivalCluster(cluster, timedRows, topo);
      buf.clusters.push(cluster);
      const finalCluster = reconcileArrivalClusterBounds(buf, buf.clusters.length - 1);
      if (buf.maxSeenTs === null || finalCluster.maxTs > buf.maxSeenTs) {
        buf.maxSeenTs = finalCluster.maxTs;
        buf.lastBackwardsTs = null;
        evictArrivalOnlyBuffer(key, buf, state, false);
      }
      return;
    }

    // Binary search for the first cluster with c.maxTs >= pollMinTs.
    let lo = buf.head;
    let hi = buf.clusters.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (buf.clusters[mid].maxTs < pollMinTs) lo = mid + 1;
      else hi = mid;
    }

    if (lo < buf.clusters.length && buf.clusters[lo].minTs <= pollMaxTs) {
      // Overlap with one or more open clusters: merge them cleanly and clear
      // any provisional backwards anomalies resolved by the merge.
      let lastOverlap = lo;
      while (
        lastOverlap + 1 < buf.clusters.length &&
        buf.clusters[lastOverlap + 1].minTs <= pollMaxTs
      ) {
        lastOverlap += 1;
      }
      const merged = buf.clusters[lo];
      merged.minTs = Math.min(merged.minTs, pollMinTs);
      merged.maxTs = Math.max(merged.maxTs, pollMaxTs);
      for (let i = lo + 1; i <= lastOverlap; i += 1) {
        const absorbed = buf.clusters[i];
        removeSuppressedIndex(buf, absorbed);
        mergeArrivalClusters(merged, absorbed);
      }
      if (lastOverlap > lo) {
        buf.clusters.splice(lo + 1, lastOverlap - lo);
      }
      addRowsToArrivalCluster(merged, timedRows, topo);
      const finalCluster = reconcileArrivalClusterBounds(buf, lo);

      if (buf.maxSeenTs === null || finalCluster.maxTs > buf.maxSeenTs) {
        buf.maxSeenTs = finalCluster.maxTs;
        buf.lastBackwardsTs = null;
        evictArrivalOnlyBuffer(key, buf, state, false);
      }
      return;
    }

    // Disjoint earlier cluster inside the active reorder window: insert in
    // sorted order so a later bridging poll can connect it, while provisionally
    // flagging the backwards anomaly on the latest open cluster.
    const backwardsId = nextBackwardsId++;
    const cluster: ArrivalOnlyCluster = {
      minTs: pollMinTs,
      maxTs: pollMaxTs,
      lineId,
      vehicleId,
      stopBuckets: new Map(),
      unresolvedRows: [],
      unresolvedSeen: new Set(),
      overflowed: false,
      permanentResetAfter: false,
      backwardsSourceIds: new Set([backwardsId]),
      pendingBackwardsIds: new Set(),
    };
    addRowsToArrivalCluster(cluster, timedRows, topo);
    buf.clusters.splice(lo, 0, cluster);
    const finalCluster = reconcileArrivalClusterBounds(buf, lo);

    const latest = latestArrivalCluster(buf);
    if (latest && latest !== finalCluster && !latest.backwardsSourceIds.has(backwardsId)) {
      latest.pendingBackwardsIds.add(backwardsId);
    } else {
      finalCluster.backwardsSourceIds.delete(backwardsId);
    }
    if (buf.maxSeenTs === null || finalCluster.maxTs > buf.maxSeenTs) {
      buf.maxSeenTs = finalCluster.maxTs;
      buf.lastBackwardsTs = null;
      evictArrivalOnlyBuffer(key, buf, state, false);
    }
  };

  const inferer: HopInferer = {
    pushPoll(poll: ArrivalPoll): void {
      pollsProcessed += 1;
      const pollFallbackTs =
        parseIsoSec(poll.timestamp) ??
        (typeof poll.receivedAt === 'number' && Number.isFinite(poll.receivedAt)
          ? poll.receivedAt / 1000
          : null);
      if (pollFallbackTs !== null) {
        recordTimestamp(pollFallbackTs);
      }

      const grouped = new Map<string, { lineId: string; vehicleId: string; rows: ArrivalRow[] }>();

      for (const row of poll.rows) {
        if (row.operationType === 2) continue;
        const lineId = normField(row.lineId);
        const vehicleId = normField(row.vehicleId);
        if (!lineId) continue;
        if (isInvalidVehicleId(vehicleId)) {
          rejections['ambiguous-id'] += 1;
          continue;
        }
        const key = `${lineId}\0${vehicleId}`;
        let bucket = grouped.get(key);
        if (!bucket) {
          bucket = { lineId, vehicleId, rows: [] };
          grouped.set(key, bucket);
        }
        bucket.rows.push(row);
      }

      for (const [key, bucket] of grouped.entries()) {
        observedVehicles.add(key);
        if (arrivalOnlyLines.has(bucket.lineId)) {
          ingestArrivalOnlyVehicle(key, bucket.lineId, bucket.vehicleId, bucket.rows, pollFallbackTs);
        } else {
          ingestLocationVehicle(key, bucket.lineId, bucket.vehicleId, bucket.rows, pollFallbackTs);
        }
      }
    },

    finish(): InferHopEventsResult {
      for (const [key, buf] of pendingLocation.entries()) {
        const state = getOrCreateLocationState(key);
        evictLocationBuffer(key, buf, state, true);
      }
      pendingLocation.clear();
      for (const [key, buf] of pendingArrivalOnly.entries()) {
        const state = getOrCreateArrivalOnlyState(key);
        evictArrivalOnlyBuffer(key, buf, state, true);
      }
      pendingArrivalOnly.clear();
      return {
        events,
        rejections,
        vehiclesObserved: observedVehicles.size,
        pollsProcessed,
        windowFrom: Number.isFinite(minTs) ? new Date(minTs * 1000).toISOString() : '',
        windowTo: Number.isFinite(maxTs) ? new Date(maxTs * 1000).toISOString() : '',
      };
    },
  };
  retainedBackwardsCounters.set(inferer, () => {
    let count = 0;
    for (const buf of pendingLocation.values()) {
      for (let i = buf.spanHead; i < buf.spans.length; i += 1) {
        count += buf.spans[i].backwardsSourceIds.size + buf.spans[i].pendingBackwards.size;
      }
    }
    for (const buf of pendingArrivalOnly.values()) {
      for (let i = buf.head; i < buf.clusters.length; i += 1) {
        count += buf.clusters[i].backwardsSourceIds.size + buf.clusters[i].pendingBackwardsIds.size;
      }
    }
    return count;
  });
  return inferer;
};

/**
 * Pure inference of per-hop run and dwell events from a sequence of TfL
 * arrivals polls.
 *
 * Keyed by `(lineId, vehicleId)` using TfL's own `timestamp`. Tube lines use
 * strict fail-closed `currentLocation` parsing; arrival-only lines use
 * disappearing `expectedArrival` rows.
 */
export const inferHopEvents = (
  polls: Iterable<ArrivalPoll>,
  options: InferHopEventsOptions = {},
): InferHopEventsResult => {
  const inferer = createHopInferer(options);
  for (const poll of polls) {
    inferer.pushPoll(poll);
  }
  return inferer.finish();
};
