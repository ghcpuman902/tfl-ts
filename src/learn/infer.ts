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

interface LocationVehicleState {
  prevTs: number | null;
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
  lastAway: number | null;
}

interface ArrivalOnlyVehicleState {
  prevTs: number | null;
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
  state.lastAt = null;
  state.arrivedAt = null;
  state.dep = null;
  state.lastAway = null;
};

const resetArrivalOnlyTransition = (state: ArrivalOnlyVehicleState): void => {
  state.prevStops = new Map();
  state.lastArrival = null;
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

    let state = locStates.get(key);
    if (!state) {
      state = {
        prevTs: null,
        direction: null,
        destinationId: null,
        lastAt: null,
        arrivedAt: null,
        dep: null,
        lastAway: null,
      };
      locStates.set(key, state);
    }

    rows = freshestRows(rows);

    // Check within-poll consistency across rows for this (lineId, vehicleId).
    // TfL emits "At Platform" on the current station's own prediction row while
    // downstream rows carry "At <Station> Platform <N>", so allow bare "At Platform"
    // alongside matching "At <Station>" rows, but reject any mix of "At Platform"
    // with an "away" location or a different station.
    let locationText: string | null = null;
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
        if (stopId && topo.stations.has(stopId)) {
          if (atPlatformNaptanId === null) {
            atPlatformNaptanId = stopId;
          } else if (atPlatformNaptanId !== stopId) {
            rejections['ambiguous-id'] += 1;
            resetLocationTransition(state);
            return;
          }
        }
      } else if (locationText === null) {
        locationText = loc;
      } else if (loc !== locationText) {
        rejections['ambiguous-id'] += 1;
        resetLocationTransition(state);
        return;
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
    if (pollFallbackTs === null) {
      recordTimestamp(t);
    }

    if (state.prevTs !== null) {
      if (t < state.prevTs) {
        rejections['backwards-timestamp'] += 1;
        resetLocationTransition(state);
        state.prevTs = t;
        return;
      }
      if (t === state.prevTs) {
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

    const parsed =
      locationText === null && atPlatformNaptanId !== null
        ? ({ state: 'at', stationText: '' } as const)
        : parseCurrentLocation(locationText);
    if (!parsed) {
      rejections['unparseable-location'] += 1;
      resetLocationTransition(state);
      return;
    }

    if (parsed.state === 'at') {
      const stationId =
        locationText === null && atPlatformNaptanId !== null
          ? atPlatformNaptanId
          : resolver.resolve(parsed.stationText);
      if (!stationId) {
        rejections['unresolved-station'] += 1;
        resetLocationTransition(state);
        return;
      }
      if (atPlatformNaptanId !== null && atPlatformNaptanId !== stationId) {
        rejections['ambiguous-id'] += 1;
        resetLocationTransition(state);
        return;
      }

      if (state.dep !== null && state.dep.stationId === stationId) {
        // Vehicle returned to its departure station; discard the obsolete departure
        // without fabricating a fresh dwell arrival time.
        state.dep = null;
        state.arrivedAt = null;
        state.lastAt = { stationId, t };
        state.lastAway = null;
        return;
      }

      if (state.dep !== null && state.dep.stationId !== stationId && state.lastAway !== null) {
        if (state.dep.targetStationId !== undefined && state.dep.targetStationId !== stationId) {
          rejections['ambiguous-id'] += 1;
          resetLocationTransition(state);
          return;
        }
        const arrTime = (state.lastAway + t) / 2;
        const arrBracket = t - state.lastAway;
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
          state.lastAway !== null
            ? { stationId, arrTime: (state.lastAway + t) / 2 }
            : null;
      }
      state.lastAt = { stationId, t };
      state.lastAway = null;
      return;
    }

    // parsed.state === 'away'
    if (hasAtPlatformRow) {
      rejections['ambiguous-id'] += 1;
      resetLocationTransition(state);
      return;
    }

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

    if (parsed.phase === 'departed') {
      if (originId !== null) {
        const depStationId = resolver.resolve(parsed.stationText);
        if (depStationId === null) {
          rejectAway('unresolved-station');
          return;
        }
        if (depStationId !== originId) {
          rejectAway('ambiguous-id');
          return;
        }
      }
    } else if (parsed.phase === 'approaching') {
      // "Approaching S" means the vehicle is heading into S, so S must be a
      // resolved neighbour of the active origin (either travel direction).
      const approachStationId = resolver.resolve(parsed.stationText);
      if (approachStationId === null) {
        rejectAway('unresolved-station');
        return;
      }
      if (originId !== null) {
        if (approachStationId === originId) {
          rejectAway('ambiguous-id');
          return;
        }
        if (!isAdjacentToOrigin(approachStationId)) {
          rejectAway('non-adjacent-hop');
          return;
        }
        indicatedTarget = approachStationId;
      }
    } else if (parsed.phase === 'between') {
      // Station names may themselves contain "and" ("Elephant and Castle"), so
      // try every " and " split and keep those whose two sides both resolve.
      const text = parsed.stationText;
      const candidates: Array<readonly [string, string]> = [];
      for (const match of text.matchAll(/\s+and\s+/gi)) {
        const left = resolver.resolve(text.slice(0, match.index));
        const right = resolver.resolve(text.slice(match.index + match[0].length));
        if (left !== null && right !== null) candidates.push([left, right]);
      }
      const pair =
        candidates.find(([a, b]) => originId !== null && (a === originId || b === originId)) ??
        candidates[0];
      if (pair === undefined) {
        rejectAway('unresolved-station');
        return;
      }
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
    state.lastAway = t;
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

    let state = arrStates.get(key);
    if (!state) {
      state = {
        prevTs: null,
        direction: null,
        destinationId: null,
        prevStops: new Map(),
        lastArrival: null,
      };
      arrStates.set(key, state);
    }

    let direction: string | null = null;
    let destinationId: string | null = null;
    let sourceTs: number | null = null;
    const seenStops = new Set<string>();
    const rowsByStop = new Map<string, ArrivalRow[]>();
    const currentStops = new Map<string, number>();

    for (const row of rows) {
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

      const stopId = normField(row.naptanId);
      if (!stopId || !topo.stations.has(stopId)) {
        rejections['unresolved-station'] += 1;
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

    for (const [stopId, stopRows] of rowsByStop.entries()) {
      const freshStopRows = freshestRows(stopRows);
      let resolvedExp: number | null | undefined = undefined;
      for (const row of freshStopRows) {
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

    const t = sourceTs ?? pollFallbackTs;
    if (t === null) return;
    if (pollFallbackTs === null) {
      recordTimestamp(t);
    }

    const prevTs = state.prevTs;
    if (prevTs !== null) {
      if (t < prevTs) {
        rejections['backwards-timestamp'] += 1;
        resetArrivalOnlyTransition(state);
        state.prevTs = t;
        return;
      }
      if (t === prevTs) {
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

    state.prevTs = t;
    state.prevStops = currentStops;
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
          processArrivalOnlyVehicle(key, bucket.lineId, bucket.vehicleId, bucket.rows, pollFallbackTs);
        } else {
          processLocationVehicle(key, bucket.lineId, bucket.vehicleId, bucket.rows, pollFallbackTs);
        }
      }
    },

    finish(): InferHopEventsResult {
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
