/**
 * Contract: TfL data drifting away from the bundled snapshot never throws,
 * crashes or changes a type for callers. Bundled metadata is a hint only.
 */
import TflClient, {
  isKnownStationId,
  resolveStationId,
  STATION_ID_ALIASES,
  type OpenLineId,
  type OpenModeName,
  type OpenStaticLineId,
  type TflLineId,
} from '../index';
import { LINE_STATION_SEQUENCES } from '../generated/meta/StationSequence';
import { STATION_HUBS } from '../generated/meta/StationHubs';
import type { LiveStopHit, StopRow } from '../stops/types';
import { normalizeArrival, type Prediction } from '../utils/arrivals';
import { getSharedTrackSegments, resolveSharedTrackIdentity } from '../utils/sharedTrackIdentity';
import { resolveArrivalsStopId } from '../utils/stopHierarchy';
import { mergeLiveResults } from '../utils/stopMerge';

const NEVER_SEEN = '9100ZZZNEW1';

describe('unknown ids', () => {
  test('resolveStationId passes unknown ids through and never throws', () => {
    expect(resolveStationId(NEVER_SEEN)).toBe(NEVER_SEEN);
    expect(resolveStationId('  910GNWCRELL ')).toBe('910GNWCRELL');
    expect(resolveStationId('')).toBe('');
    expect(isKnownStationId(NEVER_SEEN)).toBe(false);
  });

  test('a live-only station with an unknown id is kept, named by TfL and marked unknown', () => {
    const hit: LiveStopHit = { id: NEVER_SEEN, name: 'Brand New Station', modes: ['overground'] };
    const rows = mergeLiveResults([], [hit]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: NEVER_SEEN, name: 'Brand New Station', liveOnly: true, unknown: true });
  });

  test('a live-only station TfL already knows is not marked unknown', () => {
    const rows = mergeLiveResults([], [{ id: '910GNWCRELL', name: 'New Cross', modes: ['overground'] }]);
    expect(rows[0].unknown).toBeUndefined();
  });

  test('an arrival on an unknown line and mode normalises without throwing', () => {
    const prediction = { id: 'x', lineId: 'brand-new-line', modeName: 'hovercraft', naptanId: NEVER_SEEN, platformName: 'Platform 9' } as Prediction;
    expect(() => normalizeArrival(prediction)).not.toThrow();
    expect(normalizeArrival(prediction).lineId).toBe('brand-new-line');
  });
});

describe('swapped ids (New Cross on windrush)', () => {
  test('the access-area id TfL now serves resolves to the bundled station', () => {
    expect(STATION_ID_ALIASES['9100NWCRELL1']).toBe('910GNWCRELL');
    expect(resolveStationId('9100NWCRELL1')).toBe('910GNWCRELL');
    expect(isKnownStationId('9100NWCRELL1')).toBe(true);
    expect(STATION_HUBS['9100NWCRELL1']).toBe(STATION_HUBS['910GNWCRELL']);
  });

  test('arrivals lookups through the alias find the windrush platform', () => {
    const hub = STATION_HUBS[resolveStationId('9100NWCRELL1')];
    expect(hub && resolveArrivalsStopId(hub, 'windrush')).toBe('910GNWCRELL');
  });

  test('a live hit for the access area merges into the existing New Cross row', () => {
    const instant: StopRow[] = [{ id: '910GNWCRELL', name: 'New Cross', kind: 'station', lines: ['windrush'], modes: ['overground'] }];
    const rows = mergeLiveResults(instant, [{ id: '9100NWCRELL1', name: 'New Cross Station', modes: ['overground'] }]);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('New Cross');
  });

  test('a train seen at the access-area id still counts as exclusive-segment evidence', () => {
    const at = (naptanId: string): Prediction => ({ vehicleId: 'v1', lineId: 'windrush', naptanId } as Prediction);
    const identity = resolveSharedTrackIdentity([at('9100NWCRELL1')], ['windrush', 'mildmay']).get('v1');
    expect(identity?.canonicalLineId).toBe('windrush');
  });

  test('the bundled windrush sequence uses the canonical id, not the access area', () => {
    const ids = LINE_STATION_SEQUENCES.windrush.stations.map((station) => station.id as string);
    expect(ids).toContain('910GNWCRELL');
    expect(ids).not.toContain('9100NWCRELL1');
  });
});

describe('removed ids', () => {
  test('lookups for an id that is no longer bundled return nothing instead of throwing', () => {
    const gone = '940GZZLUGONE';
    expect(STATION_HUBS[gone]).toBeUndefined();
    expect(() => mergeLiveResults([], [{ id: gone, name: 'Gone' }])).not.toThrow();
    expect((LINE_STATION_SEQUENCES as Partial<Record<OpenStaticLineId, unknown>>)['retired-line']).toBeUndefined();
  });

  test('shared-track segments for a line missing from the snapshot are empty, not an error', () => {
    const segments = getSharedTrackSegments(['retired-line']);
    expect(segments.exclusive.get('retired-line')?.size ?? 0).toBe(0);
  });
});

describe('new lines and modes', () => {
  test('validateOptions reports unknown modes as warnings and stays valid', () => {
    const client = new TflClient({ appKey: 'test-key', maxRetries: 0 });
    const result = client.journey.validateOptions({ from: '940GZZLUOXC', to: '940GZZLUVIC', mode: ['tube', 'hovercraft'] });
    expect(result.isValid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings.join(' ')).toContain('hovercraft');
  });

  test('open aliases accept ids tfl-ts has never seen and still take known ones', () => {
    const known: TflLineId = 'victoria';
    const lines: OpenLineId[] = [known, 'brand-new-line'];
    const modes: OpenModeName[] = ['tube', 'hovercraft'];
    expect(lines).toHaveLength(2);
    expect(modes).toHaveLength(2);
  });
});

describe('extra and missing optional fields', () => {
  test('an arrival with unexpected extra fields keeps them and does not throw', () => {
    const prediction = { id: 'x', lineId: 'victoria', naptanId: '940GZZLUVIC', futureField: { nested: true } } as unknown as Prediction;
    expect(() => normalizeArrival(prediction)).not.toThrow();
    expect((normalizeArrival(prediction) as unknown as { futureField: unknown }).futureField).toEqual({ nested: true });
  });

  test('an arrival missing every optional field still normalises', () => {
    expect(() => normalizeArrival({} as Prediction)).not.toThrow();
  });

  test('a live hit missing name, modes and coordinates still produces a usable row', () => {
    const rows = mergeLiveResults([], [{ id: NEVER_SEEN } as LiveStopHit]);
    expect(rows[0]).toMatchObject({ id: NEVER_SEEN, name: NEVER_SEEN, lines: [], modes: [] });
    expect(rows[0].lat).toBeUndefined();
  });
});
