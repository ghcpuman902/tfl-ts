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

/** Content key (excluding read/timestamp) used to retain at most two distinct stale witnesses. */
const rowContentKey = (row: ArrivalRow): string =>
  JSON.stringify([
    normField(row.naptanId),
    normField(row.currentLocation),
    normField(row.direction),
    normField(row.destinationNaptanId),
    row.expectedArrival ?? null,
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
 * Bounded incremental row accumulator that mirrors `freshestRows` semantics in
 * O(1) memory when read timestamps advance monotonically, while retaining up to
 * two distinct stale witnesses so a later unreadable row still detects conflicts
 * identically regardless of arrival order.
 */
interface FreshRowBucket {
  allReadable: boolean;
  maxRead: number;
  rows: ArrivalRow[];
  seen: Set<string>;
  witnesses: ArrivalRow[];
  witnessContentKeys: Set<string>;
  overflowed: boolean;
}

const createFreshRowBucket = (): FreshRowBucket => ({
  allReadable: true,
  maxRead: Number.NEGATIVE_INFINITY,
  rows: [],
  seen: new Set(),
  witnesses: [],
  witnessContentKeys: new Set(),
  overflowed: false,
});

const recordStaleWitness = (bucket: FreshRowBucket, row: ArrivalRow): void => {
  if (bucket.witnesses.length >= 2) return;
  const ck = rowContentKey(row);
  if (bucket.witnessContentKeys.has(ck)) return;
  bucket.witnessContentKeys.add(ck);
  bucket.witnesses.push(row);
};

const addRowToFreshBucket = (bucket: FreshRowBucket, row: ArrivalRow): void => {
  if (bucket.overflowed) return;
  const sig = rowSignature(row);
  if (bucket.seen.has(sig)) return;

  const read = rowReadSec(row);
  if (read === null) {
    if (bucket.allReadable) {
      bucket.allReadable = false;
      for (const w of bucket.witnesses) {
        const wSig = rowSignature(w);
        if (!bucket.seen.has(wSig)) {
          bucket.seen.add(wSig);
          bucket.rows.push(w);
        }
      }
      bucket.witnesses = [];
      bucket.witnessContentKeys.clear();
    }
    bucket.seen.add(sig);
    bucket.rows.push(row);
  } else if (bucket.allReadable) {
    if (bucket.rows.length === 0) {
      bucket.maxRead = read;
      bucket.seen.add(sig);
      bucket.rows.push(row);
    } else if (read < bucket.maxRead) {
      recordStaleWitness(bucket, row);
      return;
    } else if (read > bucket.maxRead) {
      for (const prev of bucket.rows) {
        recordStaleWitness(bucket, prev);
      }
      bucket.rows = [row];
      bucket.seen = new Set([sig]);
      bucket.maxRead = read;
    } else {
      bucket.seen.add(sig);
      bucket.rows.push(row);
    }
  } else {
    bucket.seen.add(sig);
    bucket.rows.push(row);
  }

  if (bucket.rows.length > MAX_PENDING_ROWS_PER_GROUP) {
    bucket.overflowed = true;
    bucket.rows = [];
    bucket.seen.clear();
    bucket.witnesses = [];
    bucket.witnessContentKeys.clear();
  }
};

const mergeFreshBuckets = (target: FreshRowBucket, source: FreshRowBucket): void => {
  if (target.overflowed) return;
  if (source.overflowed) {
    target.overflowed = true;
    target.rows = [];
    target.seen.clear();
    target.witnesses = [];
    target.witnessContentKeys.clear();
    return;
  }
  for (const w of source.witnesses) {
    addRowToFreshBucket(target, w);
  }
  for (const r of source.rows) {
    addRowToFreshBucket(target, r);
  }
};

/**
 * Create a streaming hop-event inferer that processes TfL arrivals polls
 * incrementally with bounded memory per active vehicle.
 */
export const createHopInferer = (options: InferHopEventsOptions = {}): HopInferer => {
  const topologyMap: ReadonlyMap<string, LineTopology> =
    options.topology ?? buildTopologyFromStationSequences();
  const maxGapSec = options.maxGapSec ?? DEFAULT_MAX_GAP_SEC;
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
    bucket: FreshRowBucket;
    poisoned: boolean;
    resetAfter: boolean;
  }

  interface LocationPendingBuffer {
    groups: Map<number, PendingLocationGroup>;
    maxSeenTs: number | null;
    committedTs: number | null;
    lastBackwardsTs: number | null;
  }

  interface ArrivalOnlyCluster {
    minTs: number;
    maxTs: number;
    lineId: string;
    vehicleId: string;
    stopBuckets: Map<string, FreshRowBucket>;
    unresolvedRows: ArrivalRow[];
    unresolvedSeen: Set<string>;
    overflowed: boolean;
    resetAfter: boolean;
  }

  interface ArrivalOnlyPendingBuffer {
    clusters: ArrivalOnlyCluster[];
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
        maxSeenTs: null,
        committedTs: null,
        lastBackwardsTs: null,
      };
      pendingLocation.set(key, buf);
    }
    return buf;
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
        maxSeenTs: null,
        committedTs: null,
        lastBackwardsTs: null,
      };
      pendingArrivalOnly.set(key, buf);
    }
    return buf;
  };

  const latestLocationGroup = (buf: LocationPendingBuffer): PendingLocationGroup | null => {
    let best: PendingLocationGroup | null = null;
    for (const g of buf.groups.values()) {
      if (best === null || g.t > best.t) best = g;
    }
    return best;
  };

  const addRowsToArrivalCluster = (
    cluster: ArrivalOnlyCluster,
    rows: readonly ArrivalRow[],
    topo: LineTopology,
  ): void => {
    if (cluster.overflowed) return;
    let totalRows = cluster.unresolvedRows.length;
    for (const b of cluster.stopBuckets.values()) {
      totalRows += b.rows.length;
    }

    for (const row of rows) {
      const stopId = normField(row.naptanId);
      if (!stopId || !topo.stations.has(stopId)) {
        const sig = rowSignature(row);
        if (cluster.unresolvedSeen.has(sig)) continue;
        cluster.unresolvedSeen.add(sig);
        cluster.unresolvedRows.push(row);
        totalRows += 1;
      } else {
        let bucket = cluster.stopBuckets.get(stopId);
        if (!bucket) {
          bucket = createFreshRowBucket();
          cluster.stopBuckets.set(stopId, bucket);
        }
        const before = bucket.rows.length;
        addRowToFreshBucket(bucket, row);
        if (bucket.overflowed) {
          cluster.overflowed = true;
          cluster.stopBuckets.clear();
          cluster.unresolvedRows = [];
          cluster.unresolvedSeen.clear();
          return;
        }
        totalRows += bucket.rows.length - before;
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
    target.resetAfter = target.resetAfter || source.resetAfter;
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
        dstBucket = createFreshRowBucket();
        target.stopBuckets.set(stopId, dstBucket);
      }
      mergeFreshBuckets(dstBucket, srcBucket);
      if (dstBucket.overflowed) {
        target.overflowed = true;
        target.stopBuckets.clear();
        target.unresolvedRows = [];
        target.unresolvedSeen.clear();
        return;
      }
    }
    for (const row of source.unresolvedRows) {
      const sig = rowSignature(row);
      if (target.unresolvedSeen.has(sig)) continue;
      target.unresolvedSeen.add(sig);
      target.unresolvedRows.push(row);
    }
    let totalRows = target.unresolvedRows.length;
    for (const b of target.stopBuckets.values()) totalRows += b.rows.length;
    if (totalRows > MAX_PENDING_ROWS_PER_GROUP) {
      target.overflowed = true;
      target.stopBuckets.clear();
      target.unresolvedRows = [];
      target.unresolvedSeen.clear();
    }
  };

  const collectArrivalClusterRows = (cluster: ArrivalOnlyCluster): ArrivalRow[] => {
    const out: ArrivalRow[] = [];
    for (const bucket of cluster.stopBuckets.values()) {
      for (const r of bucket.rows) out.push(r);
    }
    for (const r of cluster.unresolvedRows) out.push(r);
    return out;
  };

  const processLocationVehicle = (
    key: string,
    lineId: string,
    vehicleId: string,
    rows: ArrivalRow[],
    pollFallbackTs: number | null,
  ): void => {
    const topo = topologyMap.get(lineId);
    const resolver = getResolver(lineId);
    if (!topo || !resolver) return;

    const state = getOrCreateLocationState(key);

    rows = freshestRows(rows);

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
      if (t - state.prevTs > maxGapSec) {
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
    rows: ArrivalRow[],
    pollFallbackTs: number | null,
  ): void => {
    const topo = topologyMap.get(lineId);
    if (!topo) return;

    const state = getOrCreateArrivalOnlyState(key);

    const seenStops = new Set<string>();
    const rowsByStop = new Map<string, ArrivalRow[]>();
    const unresolvedRows: ArrivalRow[] = [];

    for (const row of rows) {
      const stopId = normField(row.naptanId);
      if (!stopId || !topo.stations.has(stopId)) {
        rejections['unresolved-station'] += 1;
        unresolvedRows.push(row);
        continue;
      }

      seenStops.add(stopId);
      let stopRows = rowsByStop.get(stopId);
      if (!stopRows) {
        stopRows = [];
        rowsByStop.set(stopId, stopRows);
      }
      stopRows.push(row);
    }

    let direction: string | null = null;
    let destinationId: string | null = null;
    let sourceTs: number | null = null;
    const currentStops = new Map<string, number>();

    for (const [stopId, stopRows] of rowsByStop.entries()) {
      const freshStopRows = freshestRows(stopRows);
      let resolvedExp: number | null | undefined = undefined;
      for (const row of freshStopRows) {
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

        const rowTs = parseIsoSec(row.timestamp);
        if (rowTs !== null && (sourceTs === null || rowTs > sourceTs)) {
          sourceTs = rowTs;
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

    // An unresolved station is still a prediction for this vehicle. When it is
    // not strictly older than the newest readable row, its direction and
    // destination take part in the route consistency checks. Stale unresolved
    // duplicates are ignored, as stale resolved duplicates are.
    if (unresolvedRows.length > 0) {
      let newestRead = Number.NEGATIVE_INFINITY;
      let allReadable = true;
      for (const row of rows) {
        const read = rowReadSec(row);
        if (read === null) {
          allReadable = false;
          break;
        }
        if (read > newestRead) newestRead = read;
      }
      for (const row of unresolvedRows) {
        if (allReadable) {
          const read = rowReadSec(row);
          if (read !== null && read < newestRead) continue;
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

    const t = sourceTs ?? pollFallbackTs;
    if (t === null) return;
    const prevTs = state.prevTs;
    if (prevTs !== null) {
      if (t < prevTs) {
        rejections['backwards-timestamp'] += 1;
        resetArrivalOnlyTransition(state);
        // Never roll state.prevTs backwards.
        return;
      }
      if (t - prevTs > maxGapSec) {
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

    if (prevTs !== null && t - prevTs <= maxGapSec && seenStops.size > 0 && state.prevStops.size > 0) {
      const disappeared: Array<{ stopId: string; arrivalSec: number }> = [];
      for (const [stopId, expSec] of state.prevStops.entries()) {
        // Require the stop to have actually left the vehicle's rows (not merely
        // lost its ETA) and its last expectedArrival to lie within the plausible
        // observation bracket (never in the future past the current poll time).
        if (!seenStops.has(stopId) && expSec <= t && expSec >= prevTs - maxGapSec) {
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
        }
      }
    }

    state.prevTs = t;
    state.prevObsValid = true;
    state.prevDirection = direction;
    state.prevDestinationId = destinationId;
    state.prevStops = currentStops;
  };

  const flushLocationGroup = (
    key: string,
    buf: LocationPendingBuffer,
    group: PendingLocationGroup,
    state: LocationVehicleState,
  ): void => {
    if (group.poisoned || group.bucket.overflowed) {
      if (group.bucket.overflowed && !group.poisoned) {
        rejections['ambiguous-id'] += 1;
      }
      resetLocationTransition(state);
      state.prevTs = state.prevTs === null ? group.t : Math.max(state.prevTs, group.t);
    } else {
      processLocationVehicle(key, group.lineId, group.vehicleId, group.bucket.rows, group.t);
    }
    buf.committedTs = buf.committedTs === null ? group.t : Math.max(buf.committedTs, group.t);
    if (group.resetAfter) {
      resetLocationTransition(state);
    }
  };

  const evictLocationBuffer = (
    key: string,
    buf: LocationPendingBuffer,
    state: LocationVehicleState,
    flushAll: boolean,
  ): void => {
    const sorted = [...buf.groups.keys()].sort((a, b) => a - b);
    for (const t of sorted) {
      if (!flushAll && buf.maxSeenTs !== null && buf.maxSeenTs - t <= maxGapSec) {
        break;
      }
      const group = buf.groups.get(t)!;
      buf.groups.delete(t);
      flushLocationGroup(key, buf, group, state);
    }
  };

  const flushArrivalCluster = (
    key: string,
    buf: ArrivalOnlyPendingBuffer,
    cluster: ArrivalOnlyCluster,
    state: ArrivalOnlyVehicleState,
  ): void => {
    if (cluster.overflowed) {
      rejections['ambiguous-id'] += 1;
      resetArrivalOnlyTransition(state);
      state.prevTs = state.prevTs === null ? cluster.maxTs : Math.max(state.prevTs, cluster.maxTs);
    } else {
      processArrivalOnlyVehicle(
        key,
        cluster.lineId,
        cluster.vehicleId,
        collectArrivalClusterRows(cluster),
        cluster.maxTs,
      );
    }
    buf.committedTs =
      buf.committedTs === null ? cluster.maxTs : Math.max(buf.committedTs, cluster.maxTs);
    if (cluster.resetAfter) {
      resetArrivalOnlyTransition(state);
    }
  };

  const evictArrivalOnlyBuffer = (
    key: string,
    buf: ArrivalOnlyPendingBuffer,
    state: ArrivalOnlyVehicleState,
    flushAll: boolean,
  ): void => {
    while (buf.clusters.length > 0) {
      const first = buf.clusters[0];
      if (!flushAll && buf.maxSeenTs !== null && buf.maxSeenTs - first.maxTs <= maxGapSec) {
        break;
      }
      buf.clusters.shift();
      flushArrivalCluster(key, buf, first, state);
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

    const retained = freshestRows(rows);
    const untimedRows: ArrivalRow[] = [];
    const byTs = new Map<number, ArrivalRow[]>();

    for (const row of retained) {
      const rowTs = parseIsoSec(row.timestamp) ?? pollFallbackTs;
      if (rowTs === null) {
        untimedRows.push(row);
      } else {
        let bucket = byTs.get(rowTs);
        if (!bucket) {
          bucket = [];
          byTs.set(rowTs, bucket);
        }
        bucket.push(row);
      }
    }

    if (untimedRows.length > 0) {
      // Check consistency across ALL retained rows in this poll (timed + untimed)
      // so untimed contradictions can never bypass timed rows, while purely
      // untimed polls never advance or commit open pending groups.
      if (hasLocationConsistencyConflict(retained, resolver)) {
        rejections['ambiguous-id'] += 1;
        for (const t of byTs.keys()) {
          const existing = buf.groups.get(t);
          if (existing) existing.poisoned = true;
        }
        const latest = latestLocationGroup(buf);
        if (latest) {
          latest.resetAfter = true;
        } else {
          resetLocationTransition(state);
        }
        return;
      }
      if (byTs.size === 0) return;
    }

    const sortedTs = [...byTs.keys()].sort((a, b) => a - b);
    for (const t of sortedTs) {
      const tsRows = byTs.get(t)!;
      if (pollFallbackTs === null) recordTimestamp(t);

      // Strictly monotonic finalized watermark: never roll prevTs/committedTs backwards.
      if (buf.committedTs !== null && t <= buf.committedTs) {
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

      const existing = buf.groups.get(t);
      if (existing) {
        for (const r of tsRows) addRowToFreshBucket(existing.bucket, r);
        if (buf.maxSeenTs !== null && t < buf.maxSeenTs) {
          const latest = latestLocationGroup(buf);
          if (latest) latest.resetAfter = true;
        }
        continue;
      }

      if (buf.maxSeenTs !== null && t < buf.maxSeenTs) {
        // Backwards timestamp relative to maxSeenTs: keep open pending groups
        // intact so completed transitions and later same-timestamp conflicts
        // still reconcile cleanly, while resetting transitions after the latest
        // open group so no new hop can span the backwards anomaly.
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

      buf.maxSeenTs = t;
      buf.lastBackwardsTs = null;
      const group: PendingLocationGroup = {
        t,
        lineId,
        vehicleId,
        bucket: createFreshRowBucket(),
        poisoned: false,
        resetAfter: false,
      };
      for (const r of tsRows) addRowToFreshBucket(group.bucket, r);
      buf.groups.set(t, group);
      evictLocationBuffer(key, buf, state, false);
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

    // Retain per-stop freshest rows so stale duplicates never influence batch
    // timestamps or poison reconciliation, while keeping unresolved rows for
    // route consistency checks.
    const rowsByStop = new Map<string, ArrivalRow[]>();
    const unresolvedRows: ArrivalRow[] = [];
    for (const row of rows) {
      const stopId = normField(row.naptanId);
      if (!stopId || !topo.stations.has(stopId)) {
        unresolvedRows.push(row);
        continue;
      }
      let stopRows = rowsByStop.get(stopId);
      if (!stopRows) {
        stopRows = [];
        rowsByStop.set(stopId, stopRows);
      }
      stopRows.push(row);
    }

    const retainedResolved: ArrivalRow[] = [];
    for (const stopRows of rowsByStop.values()) {
      for (const row of freshestRows(stopRows)) {
        retainedResolved.push(row);
      }
    }

    const retainedAll = [...retainedResolved, ...unresolvedRows];

    // Compute the poll's source-timestamp interval across ALL retained rows
    // (both resolved and unresolved) so timed unresolved evidence is never lost
    // when resolved rows lack timestamps.
    let pollMinTs: number | null = null;
    let pollMaxTs: number | null = null;
    for (const row of retainedAll) {
      const rowTs = parseIsoSec(row.timestamp) ?? pollFallbackTs;
      if (rowTs !== null) {
        if (pollMinTs === null || rowTs < pollMinTs) pollMinTs = rowTs;
        if (pollMaxTs === null || rowTs > pollMaxTs) pollMaxTs = rowTs;
      }
    }

    if (pollMinTs === null || pollMaxTs === null) {
      // Purely untimed poll: check within-poll conflicts without committing open clusters.
      const beforeAmbig = rejections['ambiguous-id'];
      processArrivalOnlyVehicle(key, lineId, vehicleId, rows, null);
      if (rejections['ambiguous-id'] > beforeAmbig) {
        const latest = buf.clusters[buf.clusters.length - 1];
        if (latest) {
          latest.resetAfter = true;
        } else {
          resetArrivalOnlyTransition(state);
        }
      }
      return;
    }

    if (pollFallbackTs === null) {
      recordTimestamp(pollMinTs);
      recordTimestamp(pollMaxTs);
    }

    // Strictly monotonic finalized watermark: never roll prevTs/committedTs backwards.
    if (buf.committedTs !== null && pollMinTs <= buf.committedTs) {
      if (pollMaxTs !== buf.lastBackwardsTs) {
        rejections['backwards-timestamp'] += 1;
        buf.lastBackwardsTs = pollMaxTs;
      }
      const latest = buf.clusters[buf.clusters.length - 1];
      if (latest) {
        latest.resetAfter = true;
      } else {
        resetArrivalOnlyTransition(state);
      }
      return;
    }

    // Merge overlapping timestamp intervals across polls so split mixed-timestamp
    // observations reconcile stop presence and route metadata identically in any order.
    let firstOverlap = -1;
    let lastOverlap = -1;
    for (let i = 0; i < buf.clusters.length; i += 1) {
      const c = buf.clusters[i];
      if (pollMinTs <= c.maxTs && pollMaxTs >= c.minTs) {
        if (firstOverlap === -1) firstOverlap = i;
        lastOverlap = i;
      }
    }

    if (firstOverlap !== -1) {
      const merged = buf.clusters[firstOverlap];
      merged.minTs = Math.min(merged.minTs, pollMinTs);
      merged.maxTs = Math.max(merged.maxTs, pollMaxTs);
      for (let i = firstOverlap + 1; i <= lastOverlap; i += 1) {
        mergeArrivalClusters(merged, buf.clusters[i]);
      }
      if (lastOverlap > firstOverlap) {
        buf.clusters.splice(firstOverlap + 1, lastOverlap - firstOverlap);
      }
      addRowsToArrivalCluster(merged, retainedAll, topo);

      if (buf.maxSeenTs === null || merged.maxTs > buf.maxSeenTs) {
        buf.maxSeenTs = merged.maxTs;
        buf.lastBackwardsTs = null;
        evictArrivalOnlyBuffer(key, buf, state, false);
      } else if (firstOverlap < buf.clusters.length - 1) {
        // Overlapped an older cluster behind maxSeenTs: keep the newer cluster
        // intact while resetting transitions after it.
        buf.clusters[buf.clusters.length - 1].resetAfter = true;
      }
      return;
    }

    if (buf.maxSeenTs !== null && pollMaxTs < buf.maxSeenTs) {
      // Disjoint backwards poll: keep open clusters intact so completed hops and
      // later same-timestamp conflicts still reconcile, while resetting after
      // the latest open cluster.
      if (pollMaxTs !== buf.lastBackwardsTs) {
        rejections['backwards-timestamp'] += 1;
        buf.lastBackwardsTs = pollMaxTs;
      }
      const latest = buf.clusters[buf.clusters.length - 1];
      if (latest) {
        latest.resetAfter = true;
      } else {
        resetArrivalOnlyTransition(state);
      }
      return;
    }

    buf.maxSeenTs = pollMaxTs;
    buf.lastBackwardsTs = null;
    const cluster: ArrivalOnlyCluster = {
      minTs: pollMinTs,
      maxTs: pollMaxTs,
      lineId,
      vehicleId,
      stopBuckets: new Map(),
      unresolvedRows: [],
      unresolvedSeen: new Set(),
      overflowed: false,
      resetAfter: false,
    };
    addRowsToArrivalCluster(cluster, retainedAll, topo);
    buf.clusters.push(cluster);
    evictArrivalOnlyBuffer(key, buf, state, false);
  };

  return {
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
