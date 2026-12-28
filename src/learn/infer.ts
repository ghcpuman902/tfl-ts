import { hopKey } from '../meta/runTimesSchema';
import { createStationNameResolver, normalizeStationName, parseCurrentLocation } from './location';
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
const MAX_CACHED_LOCATIONS = 4096;
const MAX_PENDING_OBSERVATIONS = 1024;

type Location =
  | { phase: 'at' | 'departed' | 'approaching'; stationId: string }
  | { phase: 'between'; pairs: ReadonlyArray<readonly [string, string]> };

type LocationResult = { ok: true; loc: Location } | { ok: false; reason: RejectionReason };

/** A transition observed somewhere between two source timestamps (epoch ms). */
interface Bracket {
  start: number;
  end: number;
}

interface Route {
  direction: string | null;
  destinationId: string | null;
}

interface Observation<T> extends Route {
  t: number;
  read: number | null;
  key: string;
  value: T | null;
  reason?: RejectionReason;
  resetAfter?: boolean;
}

interface Vehicle<T> extends Route {
  lineId: string;
  vehicleId: string;
  topo: LineTopology;
  pending: Map<number, Observation<T>>;
  latest: number;
  prevTs: number | null;
  apply: (obs: Observation<T>, value: T, prev: number | null) => void;
  reset: () => void;
  active: () => boolean;
}

interface VehicleDriver {
  ingest: (rows: ArrivalRow[], fallback: number | null) => void;
  finish: () => void;
}

interface LocationState {
  lastAt: { stationId: string; t: number } | null;
  arrivedAt: Bracket | null;
  dep: { stationId: string; bracket: Bracket; dwellSec?: number; target?: string } | null;
  lastAway: { loc: Location; t: number } | null;
}

interface Stops {
  seen: Set<string>;
  etas: Map<string, number>;
}

interface ArrivalState {
  prevStops: Map<string, number>;
  lastArrival: { stationId: string; arrival: number; bracket: number } | null;
  maxArrival: number;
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

const parseMs = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const toMs = (sec: number): number => Number((sec * 1000).toPrecision(15));

const isInvalidVehicleId = (vehicleId: string): boolean =>
  vehicleId === '' || vehicleId === '000' || vehicleId === '0';

const normField = (value: string | null | undefined): string => (value ?? '').trim();

/** Seconds between the midpoints of two brackets, exact to half a millisecond. */
const midpointGapSec = (from: Bracket, to: Bracket): number =>
  (to.start - from.start + (to.end - from.end)) / 2000;

const midpointIso = (b: Bracket): string =>
  new Date(b.start + Math.floor((b.end - b.start) / 2)).toISOString();

const rowReadMs = (row: ArrivalRow): number | null => {
  const timingRead = parseMs(row.timing?.read);
  const flatRead = parseMs(row.read);
  if (timingRead !== null && flatRead !== null) {
    return timingRead === flatRead ? timingRead : null;
  }
  return timingRead ?? flatRead;
};

/**
 * TfL refreshes each station's board on its own schedule, so one poll can mix
 * current rows with cached ones. Keep the rows with the latest read time when
 * every row has one; otherwise keep them all so disagreement fails closed.
 */
const freshestRows = (rows: ArrivalRow[]): ArrivalRow[] => {
  if (rows.length < 2) return rows;
  const reads: number[] = [];
  let newest = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const read = rowReadMs(row);
    if (read === null) return rows;
    reads.push(read);
    if (read > newest) newest = read;
  }
  return rows.filter((_, i) => reads[i] === newest);
};

const latestMs = (rows: readonly ArrivalRow[], fallback: number | null): number | null => {
  let latest: number | null = null;
  for (const row of rows) {
    const t = parseMs(row.timestamp);
    if (t !== null && (latest === null || t > latest)) latest = t;
  }
  return latest ?? fallback;
};

/** The single direction and destination shared by `rows`, or `null` when they conflict. */
const sharedRoute = (rows: readonly ArrivalRow[]): Route | null => {
  let direction: string | null = null;
  let destinationId: string | null = null;
  for (const row of rows) {
    const dir = normField(row.direction);
    if (dir) {
      if (direction !== null && dir !== direction) return null;
      direction = dir;
    }
    const dest = normField(row.destinationNaptanId);
    if (dest) {
      if (destinationId !== null && dest !== destinationId) return null;
      destinationId = dest;
    }
  }
  return { direction, destinationId };
};

/** Line qualifiers that distinguish same-named stations, as in "Paddington (H&C Line)". */
const LINE_QUALIFIER_RE = /\s*\((?:[^)]*\bline\b|bakerloo|central|london)\)/gi;

/**
 * Stations on a line that share a name once line qualifiers are dropped, keyed
 * by station id. On Circle, plain "Paddington" resolves to 940GZZLUPAC, but the
 * train may be at 940GZZLUPAH.
 */
const sameNameCache = new WeakMap<LineTopology, ReadonlyMap<string, readonly string[]>>();
const sameNameStations = (topo: LineTopology): ReadonlyMap<string, readonly string[]> => {
  let cached = sameNameCache.get(topo);
  if (cached) return cached;
  const byName = new Map<string, string[]>();
  for (const [id, name] of topo.stations) {
    const key = normalizeStationName(
      name.replace(LINE_QUALIFIER_RE, '').replace(/[-\s]+underground$/i, '')
    );
    const ids = byName.get(key);
    if (ids) ids.push(id);
    else byName.set(key, [id]);
  }
  const result = new Map<string, readonly string[]>();
  for (const ids of byName.values()) {
    if (ids.length < 2) continue;
    for (const id of ids)
      result.set(
        id,
        ids.filter((other) => other !== id)
      );
  }
  cached = result;
  sameNameCache.set(topo, cached);
  return cached;
};

const resolveLocation = (text: string, resolver: StationNameResolver): LocationResult => {
  const parsed = parseCurrentLocation(text);
  if (!parsed) return { ok: false, reason: 'unparseable-location' };

  const phase = parsed.state === 'at' ? 'at' : parsed.phase;
  if (phase !== 'between') {
    const stationId = resolver.resolve(parsed.stationText);
    if (stationId === null) return { ok: false, reason: 'unresolved-station' };
    return { ok: true, loc: { phase, stationId } };
  }

  // Station names may contain "and" ("Elephant and Castle"), so try every split.
  const name = parsed.stationText;
  const pairs = new Map<string, readonly [string, string]>();
  for (const match of name.matchAll(/\s+and\s+/gi)) {
    const at = match.index ?? 0;
    const left = resolver.resolve(name.slice(0, at));
    const right = resolver.resolve(name.slice(at + match[0].length));
    if (left !== null && right !== null) {
      const pair: readonly [string, string] = left <= right ? [left, right] : [right, left];
      pairs.set(`${pair[0]}/${pair[1]}`, pair);
    }
  }
  if (pairs.size === 0) return { ok: false, reason: 'unresolved-station' };
  const sorted = [...pairs.keys()].sort().map((k) => pairs.get(k) as readonly [string, string]);
  return { ok: true, loc: { phase: 'between', pairs: sorted } };
};

const locationKey = (loc: Location): string =>
  loc.phase === 'between'
    ? `between:${loc.pairs.map(([a, b]) => `${a}/${b}`).join(',')}`
    : `${loc.phase}:${loc.stationId}`;

const adjacentEitherWay = (topo: LineTopology, a: string, b: string): boolean =>
  topo.adjacency.has(hopKey(a, b)) || topo.adjacency.has(hopKey(b, a));

const supportsArrivalAt = (away: Location, stationId: string, topo: LineTopology): boolean => {
  if (away.phase === 'between') {
    return away.pairs.some(
      ([a, b]) =>
        a !== b &&
        ((a === stationId && topo.adjacency.has(hopKey(b, a))) ||
          (b === stationId && topo.adjacency.has(hopKey(a, b))))
    );
  }
  if (away.phase === 'approaching') return away.stationId === stationId;
  return away.stationId !== stationId && topo.adjacency.has(hopKey(away.stationId, stationId));
};

const newestRead = (rows: readonly ArrivalRow[]): number | null => {
  let newest: number | null = null;
  for (const row of rows) {
    const read = rowReadMs(row);
    if (read === null) return null;
    if (newest === null || read > newest) newest = read;
  }
  return newest;
};

const invalid = <T>(t: number, read: number | null, reason: RejectionReason): Observation<T> => ({
  t,
  read,
  key: reason,
  value: null,
  reason,
  direction: null,
  destinationId: null,
});

const observeLocation = (
  topo: LineTopology,
  lookup: (text: string) => LocationResult,
  rows: ArrivalRow[],
  fallback: number | null
): Observation<Location> | null => {
  const fresh = freshestRows(rows);
  const t = latestMs(fresh, fallback);
  if (t === null) return null;
  const read = newestRead(fresh);
  const route = sharedRoute(fresh);
  if (!route) return invalid(t, read, 'ambiguous-id');

  // TfL emits "At Platform" on the current station's own row while the other
  // rows name that station.
  let platformStop: string | null = null;
  let named: LocationResult | null = null;
  let namedKey = '';
  for (const row of fresh) {
    const text = normField(row.currentLocation);
    if (/^At\s+Platform$/i.test(text)) {
      const stopId = normField(row.naptanId);
      if (platformStop !== null && platformStop !== stopId) return invalid(t, read, 'ambiguous-id');
      platformStop = stopId;
      continue;
    }
    const result = lookup(text);
    const key = result.ok ? locationKey(result.loc) : `raw:${text}`;
    if (named !== null && key !== namedKey) return invalid(t, read, 'ambiguous-id');
    named = result;
    namedKey = key;
  }

  let result: LocationResult;
  if (named === null) {
    result =
      platformStop && topo.stations.has(platformStop)
        ? { ok: true, loc: { phase: 'at', stationId: platformStop } }
        : { ok: false, reason: 'unresolved-station' };
  } else if (
    platformStop !== null &&
    named.ok &&
    !(named.loc.phase === 'at' && named.loc.stationId === platformStop)
  ) {
    result = { ok: false, reason: 'ambiguous-id' };
  } else {
    result = named;
  }
  if (!result.ok) return invalid(t, read, result.reason);
  return {
    t,
    read,
    ...route,
    key: `${locationKey(result.loc)}|${route.direction ?? ''}|${route.destinationId ?? ''}`,
    value: result.loc,
  };
};

/**
 * Create a streaming hop-event inferer. Each poll yields at most one
 * observation per vehicle. Observations are held for up to `maxGapSec` behind
 * the vehicle's latest timestamp, deduplicated, and then applied in timestamp
 * order. Conflicting observations reset the vehicle's transition.
 */
export const createHopInferer = (options: InferHopEventsOptions = {}): HopInferer => {
  const topologyMap: ReadonlyMap<string, LineTopology> =
    options.topology ?? buildTopologyFromStationSequences();
  const maxGapSec = options.maxGapSec ?? DEFAULT_MAX_GAP_SEC;
  if (!Number.isFinite(maxGapSec) || maxGapSec < 0) {
    throw new RangeError(
      `maxGapSec must be a finite non-negative number (got ${String(options.maxGapSec)})`
    );
  }
  const maxGapMs = toMs(maxGapSec);
  const arrivalOnlyLines = options.arrivalOnlyLines ?? DEFAULT_ARRIVAL_ONLY_LINES;
  const minRunSec = options.minRunSec ?? DEFAULT_MIN_RUN_SEC;
  const maxRunSec = options.maxRunSec ?? DEFAULT_MAX_RUN_SEC;
  const minDwellSec = options.minDwellSec ?? DEFAULT_MIN_DWELL_SEC;
  const maxDwellSec = options.maxDwellSec ?? DEFAULT_MAX_DWELL_SEC;

  const lookups = new Map<LineTopology, (text: string) => LocationResult>();
  const locationLookup = (topo: LineTopology): ((text: string) => LocationResult) => {
    let lookup = lookups.get(topo);
    if (!lookup) {
      const resolver = createStationNameResolver(topo);
      const cache = new Map<string, LocationResult>();
      lookup = (text: string): LocationResult => {
        let result = cache.get(text);
        if (!result) {
          result = resolveLocation(text, resolver);
          if (cache.size < MAX_CACHED_LOCATIONS) cache.set(text, result);
        }
        return result;
      };
      lookups.set(topo, lookup);
    }
    return lookup;
  };

  const vehicles = new Map<string, VehicleDriver>();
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

  const acceptRun = (runSec: number): boolean => runSec >= minRunSec && runSec <= maxRunSec;

  /**
   * When a location resolves to one of several same-named stations but the
   * train's known station is only consistent with another of them, use that
   * other station. When the context fits the resolved station, or fits none or
   * several candidates, the location is left as resolved.
   */
  const disambiguate = (topo: LineTopology, state: LocationState, loc: Location): Location => {
    const sameName = sameNameStations(topo);
    if (sameName.size === 0) return loc;
    const candidates = (id: string): readonly string[] => [id, ...(sameName.get(id) ?? [])];

    if (loc.phase === 'at') {
      const from = state.dep?.stationId;
      if (from === undefined || candidates(loc.stationId).length === 1) return loc;
      const fits = (id: string): boolean => id === from || topo.adjacency.has(hopKey(from, id));
      if (fits(loc.stationId)) return loc;
      const fitting = candidates(loc.stationId).filter(fits);
      return fitting.length === 1 ? { phase: 'at', stationId: fitting[0] } : loc;
    }

    const origin = state.dep?.stationId ?? state.lastAt?.stationId ?? null;
    if (origin === null) return loc;
    if (loc.phase === 'between') {
      const fits = ([a, b]: readonly [string, string]): boolean => {
        if (a !== origin && b !== origin) return false;
        const other = a === origin ? b : a;
        return other !== origin && adjacentEitherWay(topo, origin, other);
      };
      if (loc.pairs.some(fits)) return loc;
      const fitting = new Map<string, readonly [string, string]>();
      for (const [a, b] of loc.pairs) {
        for (const ca of candidates(a)) {
          for (const cb of candidates(b)) {
            const pair: readonly [string, string] = ca <= cb ? [ca, cb] : [cb, ca];
            if (fits(pair)) fitting.set(pair.join('/'), pair);
          }
        }
      }
      return fitting.size === 1 ? { phase: 'between', pairs: [...fitting.values()] } : loc;
    }
    if (candidates(loc.stationId).length === 1) return loc;
    const fits =
      loc.phase === 'departed'
        ? (id: string): boolean => id === origin
        : (id: string): boolean => id !== origin && adjacentEitherWay(topo, origin, id);
    if (fits(loc.stationId)) return loc;
    const fitting = candidates(loc.stationId).filter(fits);
    return fitting.length === 1 ? { phase: loc.phase, stationId: fitting[0] } : loc;
  };

  const applyLocation = (
    v: Vehicle<Location>,
    state: LocationState,
    t: number,
    loc: Location
  ): void => {
    const { topo, reset } = v;
    const fail = (reason: RejectionReason): void => {
      rejections[reason] += 1;
      reset();
    };

    loc = disambiguate(topo, state, loc);

    if (loc.phase === 'at') {
      const stationId = loc.stationId;
      const dep = state.dep;
      if (dep !== null && dep.stationId === stationId) {
        reset();
        state.lastAt = { stationId, t };
        return;
      }

      const away = state.lastAway;
      const arrival: Bracket | null = away !== null ? { start: away.t, end: t } : null;
      if (dep !== null && arrival !== null) {
        if (dep.target !== undefined && dep.target !== stationId) return fail('ambiguous-id');
        if (!topo.adjacency.has(hopKey(dep.stationId, stationId))) {
          rejections['non-adjacent-hop'] += 1;
        } else {
          const runSec = midpointGapSec(dep.bracket, arrival);
          if (acceptRun(runSec)) {
            const event: HopEvent = {
              lineId: v.lineId,
              vehicleId: v.vehicleId,
              from: dep.stationId,
              to: stationId,
              runSec,
              kind: 'run',
              bracketWidthSec:
                (dep.bracket.end - dep.bracket.start + (arrival.end - arrival.start)) / 1000,
              observedAt: midpointIso(arrival),
            };
            if (dep.dwellSec !== undefined) event.dwellSec = dep.dwellSec;
            events.push(event);
          }
        }
      }
      state.dep = null;

      if (state.lastAt === null || state.lastAt.stationId !== stationId) {
        state.arrivedAt =
          away !== null && arrival !== null && supportsArrivalAt(away.loc, stationId, topo)
            ? arrival
            : null;
      }
      state.lastAt = { stationId, t };
      state.lastAway = null;
      return;
    }

    const origin = state.dep?.stationId ?? state.lastAt?.stationId ?? null;
    let target: string | undefined;
    if (origin !== null) {
      if (loc.phase === 'departed') {
        if (loc.stationId !== origin) return fail('ambiguous-id');
      } else if (loc.phase === 'approaching') {
        if (loc.stationId === origin) return fail('ambiguous-id');
        if (!adjacentEitherWay(topo, origin, loc.stationId)) return fail('non-adjacent-hop');
        target = loc.stationId;
      } else if (loc.phase === 'between') {
        const pair = loc.pairs.find(([a, b]) => a === origin || b === origin);
        if (!pair) return fail('ambiguous-id');
        const other = pair[0] === origin ? pair[1] : pair[0];
        if (other === origin || !adjacentEitherWay(topo, origin, other)) {
          return fail('non-adjacent-hop');
        }
        target = other;
      }
    }

    if (state.dep !== null) {
      if (target !== undefined) {
        if (state.dep.target !== undefined && state.dep.target !== target) {
          return fail('ambiguous-id');
        }
        state.dep.target = target;
      }
    } else if (state.lastAt !== null) {
      const bracket: Bracket = { start: state.lastAt.t, end: t };
      let dwellSec: number | undefined;
      if (state.arrivedAt !== null) {
        const dwell = midpointGapSec(state.arrivedAt, bracket);
        if (dwell >= minDwellSec && dwell <= maxDwellSec) dwellSec = dwell;
      }
      state.dep = { stationId: state.lastAt.stationId, bracket, dwellSec, target };
      state.lastAt = null;
      state.arrivedAt = null;
    }
    state.lastAway = { loc, t };
  };

  const observeStops = (
    topo: LineTopology,
    rows: ArrivalRow[],
    fallback: number | null
  ): Observation<Stops> | null => {
    const byStop = new Map<string, ArrivalRow[]>();
    for (const row of rows) {
      const stopId = normField(row.naptanId);
      if (!stopId || !topo.stations.has(stopId)) {
        rejections['unresolved-station'] += 1;
        continue;
      }
      const list = byStop.get(stopId);
      if (list) list.push(row);
      else byStop.set(stopId, [row]);
    }
    if (byStop.size === 0) return null;

    const kept: ArrivalRow[] = [];
    const etas = new Map<string, number>();
    let conflict = false;
    for (const [stopId, list] of byStop) {
      const fresh = freshestRows(list);
      const eta = parseMs(fresh[0].expectedArrival);
      for (const row of fresh) {
        if (parseMs(row.expectedArrival) !== eta) conflict = true;
        kept.push(row);
      }
      if (eta !== null) etas.set(stopId, eta);
    }

    const t = latestMs(kept, fallback);
    if (t === null) return null;
    const read = newestRead(kept);
    const route = sharedRoute(kept);
    if (conflict || !route) return invalid(t, read, 'ambiguous-id');

    const key = [...byStop.keys()]
      .sort()
      .map((id) => `${id}@${etas.get(id) ?? ''}`)
      .join(',');
    return {
      t,
      read,
      ...route,
      key: `${key}|${route.direction ?? ''}|${route.destinationId ?? ''}`,
      value: { seen: new Set(byStop.keys()), etas },
    };
  };

  const applyStops = (
    v: Vehicle<Stops>,
    state: ArrivalState,
    t: number,
    stops: Stops,
    prev: number | null
  ): void => {
    if (prev !== null && state.prevStops.size > 0) {
      const disappeared: Array<{ stopId: string; arrival: number }> = [];
      for (const [stopId, arrival] of state.prevStops) {
        // The stop must have left the vehicle's rows, with its last ETA inside
        // the observation window.
        if (!stops.seen.has(stopId) && arrival <= t && prev - arrival <= maxGapMs) {
          disappeared.push({ stopId, arrival });
        }
      }
      disappeared.sort((a, b) => a.arrival - b.arrival);

      if (disappeared.some((d, i) => i > 0 && d.arrival === disappeared[i - 1].arrival)) {
        rejections['ambiguous-id'] += 1;
        v.reset();
      } else {
        const bracket = t - prev;
        for (const { stopId, arrival } of disappeared) {
          if (arrival <= state.maxArrival) continue;
          const last = state.lastArrival;
          if (last !== null && last.stationId !== stopId) {
            if (!v.topo.adjacency.has(hopKey(last.stationId, stopId))) {
              rejections['non-adjacent-hop'] += 1;
            } else {
              const runSec = (arrival - last.arrival) / 1000;
              if (acceptRun(runSec)) {
                events.push({
                  lineId: v.lineId,
                  vehicleId: v.vehicleId,
                  from: last.stationId,
                  to: stopId,
                  runSec,
                  kind: 'arrival-to-arrival',
                  bracketWidthSec: (last.bracket + bracket) / 1000,
                  observedAt: new Date(arrival).toISOString(),
                });
              }
            }
          }
          state.lastArrival = { stationId: stopId, arrival, bracket };
          state.maxArrival = arrival;
        }
      }
    }
    state.prevStops = stops.etas;
  };

  const createVehicle = (lineId: string, vehicleId: string, topo: LineTopology): VehicleDriver => {
    const base = {
      lineId,
      vehicleId,
      topo,
      latest: Number.NEGATIVE_INFINITY,
      prevTs: null,
      direction: null,
      destinationId: null,
    };
    if (arrivalOnlyLines.has(lineId)) {
      const state: ArrivalState = {
        prevStops: new Map(),
        lastArrival: null,
        maxArrival: Number.NEGATIVE_INFINITY,
      };
      const v: Vehicle<Stops> = {
        ...base,
        pending: new Map(),
        apply: (obs, value, prev) => applyStops(v, state, obs.t, value, prev),
        reset: () => {
          state.prevStops = new Map();
          state.lastArrival = null;
        },
        active: () => state.prevStops.size > 0 || state.lastArrival !== null,
      };
      return driver(v, (rows, fallback) => observeStops(topo, rows, fallback));
    }
    const state: LocationState = { lastAt: null, arrivedAt: null, dep: null, lastAway: null };
    const v: Vehicle<Location> = {
      ...base,
      pending: new Map(),
      apply: (obs, value) => applyLocation(v, state, obs.t, value),
      reset: () => {
        state.lastAt = null;
        state.arrivedAt = null;
        state.dep = null;
        state.lastAway = null;
      },
      active: () => state.lastAt !== null || state.dep !== null,
    };
    const lookup = locationLookup(topo);
    return driver(v, (rows, fallback) => observeLocation(topo, lookup, rows, fallback));
  };

  const driver = <T>(
    v: Vehicle<T>,
    observe: (rows: ArrivalRow[], fallback: number | null) => Observation<T> | null
  ): VehicleDriver => ({
    ingest: (rows: ArrivalRow[], fallback: number | null): void => {
      const obs = observe(rows, fallback);
      if (!obs) return;
      if (fallback === null) recordTimestamp(obs.t);
      buffer(v, obs);
    },
    finish: (): void => flush(v, Number.POSITIVE_INFINITY),
  });

  const commit = <T>(v: Vehicle<T>, obs: Observation<T>): void => {
    const prev = v.prevTs;
    v.prevTs = obs.t;
    if (prev !== null && obs.t - prev > maxGapMs) {
      rejections['gap-too-large'] += 1;
      v.reset();
    }
    if (obs.value === null) {
      rejections[obs.reason ?? 'ambiguous-id'] += 1;
      v.reset();
    } else {
      const changed =
        (obs.direction !== null && v.direction !== null && obs.direction !== v.direction) ||
        (obs.destinationId !== null &&
          v.destinationId !== null &&
          obs.destinationId !== v.destinationId);
      if (changed) {
        if (v.active()) rejections['route-change'] += 1;
        v.reset();
      }
      if (obs.direction !== null) v.direction = obs.direction;
      if (obs.destinationId !== null) v.destinationId = obs.destinationId;
      v.apply(obs, obs.value, prev);
    }
    if (obs.resetAfter) v.reset();
  };

  const flush = <T>(v: Vehicle<T>, upTo: number): void => {
    const due = [...v.pending.keys()].filter((t) => t < upTo).sort((a, b) => a - b);
    for (const t of due) {
      const obs = v.pending.get(t) as Observation<T>;
      v.pending.delete(t);
      commit(v, obs);
    }
  };

  const buffer = <T>(v: Vehicle<T>, obs: Observation<T>): void => {
    if ((v.prevTs !== null && obs.t <= v.prevTs) || v.latest - obs.t > maxGapMs) {
      rejections['backwards-timestamp'] += 1;
      v.reset();
      return;
    }
    const existing = v.pending.get(obs.t);
    if (existing) {
      if (existing.read !== null && obs.read !== null && existing.read !== obs.read) {
        if (obs.read > existing.read) {
          obs.resetAfter = existing.resetAfter;
          v.pending.set(obs.t, obs);
        }
      } else if (existing.key !== obs.key) {
        const merged = invalid<T>(obs.t, null, 'ambiguous-id');
        merged.resetAfter = existing.resetAfter;
        v.pending.set(obs.t, merged);
      }
      return;
    }
    if (v.pending.size >= MAX_PENDING_OBSERVATIONS) {
      const oldest = Math.min(...v.pending.keys());
      flush(v, oldest + 1);
      if (v.prevTs !== null && obs.t <= v.prevTs) {
        rejections['backwards-timestamp'] += 1;
        v.reset();
        return;
      }
    }
    if (obs.t < v.latest) {
      const newest = v.pending.get(v.latest);
      if (newest && !newest.resetAfter) {
        rejections['backwards-timestamp'] += 1;
        newest.resetAfter = true;
      }
    } else {
      v.latest = obs.t;
    }
    v.pending.set(obs.t, obs);
    flush(v, v.latest - maxGapMs);
  };

  return {
    pushPoll(poll: ArrivalPoll): void {
      pollsProcessed += 1;
      const fallback =
        parseMs(poll.timestamp) ??
        (typeof poll.receivedAt === 'number' && Number.isFinite(poll.receivedAt)
          ? Math.round(poll.receivedAt)
          : null);
      if (fallback !== null) recordTimestamp(fallback);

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
        const bucket = grouped.get(key);
        if (bucket) bucket.rows.push(row);
        else grouped.set(key, { lineId, vehicleId, rows: [row] });
      }

      for (const [key, { lineId, vehicleId, rows }] of grouped) {
        observedVehicles.add(key);
        const topo = topologyMap.get(lineId);
        if (!topo) continue;
        let v = vehicles.get(key);
        if (!v) {
          v = createVehicle(lineId, vehicleId, topo);
          vehicles.set(key, v);
        }
        v.ingest(rows, fallback);
      }
    },

    finish(): InferHopEventsResult {
      for (const v of vehicles.values()) v.finish();
      return {
        events,
        rejections,
        vehiclesObserved: observedVehicles.size,
        pollsProcessed,
        windowFrom: Number.isFinite(minTs) ? new Date(minTs).toISOString() : '',
        windowTo: Number.isFinite(maxTs) ? new Date(maxTs).toISOString() : '',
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
  options: InferHopEventsOptions = {}
): InferHopEventsResult => {
  const inferer = createHopInferer(options);
  for (const poll of polls) {
    inferer.pushPoll(poll);
  }
  return inferer.finish();
};
