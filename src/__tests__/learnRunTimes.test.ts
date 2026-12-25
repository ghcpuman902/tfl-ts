import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  DEFAULT_MAX_GAP_SEC,
  DEFAULT_MIN_SAMPLES,
  aggregateHopEvents,
  inferHopEvents,
  buildTopologyFromStationSequences,
  parseCurrentLocation,
  createHopInferer,
  createStationNameResolver,
} from '../learn';
import { countRetainedBackwardsIds } from '../learn/infer';
import type {
  ArrivalPoll,
  HopEvent,
  InferHopEventsResult,
  LineTopology,
  StationNameResolver,
} from '../learn';
import {
  RUN_TIMES,
  RUN_TIMES_ATTRIBUTION,
  RUN_TIMES_FORMAT,
  hopKey,
  runTime,
} from '../meta/runTimes';

const iso = (sec: number): string => new Date(sec * 1000).toISOString();

const makeTestTopology = (): Map<string, LineTopology> => {
  const tubeStations = new Map<string, string>([
    ['940GZZLUOXC', 'Oxford Circus Underground Station'],
    ['940GZZLUPCC', 'Piccadilly Circus Underground Station'],
    ['940GZZLUCHX', 'Charing Cross Underground Station'],
    ['940GZZLUEMB', 'Embankment Underground Station'],
  ]);
  const tubeAdjacency = new Set<string>([
    hopKey('940GZZLUOXC', '940GZZLUPCC'),
    hopKey('940GZZLUPCC', '940GZZLUCHX'),
    hopKey('940GZZLUCHX', '940GZZLUEMB'),
    hopKey('940GZZLUEMB', '940GZZLUCHX'),
    hopKey('940GZZLUCHX', '940GZZLUPCC'),
    hopKey('940GZZLUPCC', '940GZZLUOXC'),
  ]);

  const dlrStations = new Map<string, string>([
    ['940GZZDLBNK', 'Bank DLR Station'],
    ['940GZZDLSHA', 'Shadwell DLR Station'],
    ['940GZZDLLIM', 'Limehouse DLR Station'],
  ]);
  const dlrAdjacency = new Set<string>([
    hopKey('940GZZDLBNK', '940GZZDLSHA'),
    hopKey('940GZZDLSHA', '940GZZDLLIM'),
  ]);

  return new Map<string, LineTopology>([
    ['bakerloo', { lineId: 'bakerloo', stations: tubeStations, adjacency: tubeAdjacency }],
    ['dlr', { lineId: 'dlr', stations: dlrStations, adjacency: dlrAdjacency }],
  ]);
};

const T0 = 1_795_444_000;

describe('parseCurrentLocation (fail-closed)', () => {
  test('parses known Tube location prefixes', () => {
    expect(parseCurrentLocation('At Oxford Circus Platform 3')).toEqual({
      state: 'at',
      stationText: 'Oxford Circus Platform 3',
    });
    expect(parseCurrentLocation('Left Oxford Circus')).toEqual({
      state: 'away',
      phase: 'departed',
      stationText: 'Oxford Circus',
    });
    expect(parseCurrentLocation('Departing Stockwell')).toEqual({
      state: 'away',
      phase: 'departed',
      stationText: 'Stockwell',
    });
    expect(parseCurrentLocation('Between Oxford Circus and Piccadilly Circus')).toEqual({
      state: 'away',
      phase: 'between',
      stationText: 'Oxford Circus and Piccadilly Circus',
    });
    expect(parseCurrentLocation('Approaching Piccadilly Circus')).toEqual({
      state: 'away',
      phase: 'approaching',
      stationText: 'Piccadilly Circus',
    });
  });

  test('fails closed on sidings, typos, blanks, and unknown formats', () => {
    expect(parseCurrentLocation('')).toBeNull();
    expect(parseCurrentLocation('   ')).toBeNull();
    expect(parseCurrentLocation("Queen's Park North Sidings")).toBeNull();
    expect(parseCurrentLocation('Kennington Loop')).toBeNull();
    expect(parseCurrentLocation('In the vicinity of Hammersmith Platform 3')).toBeNull();
    expect(parseCurrentLocation('Approachihng Belsize Park')).toBeNull();
    expect(parseCurrentLocation('0')).toBeNull();
    expect(parseCurrentLocation('At   ')).toBeNull();
  });
});

describe('inferHopEvents — Tube runs, dwells, and bracket widths', () => {
  test('infers normal run and dwell with exact midpoint timing and bracket width', () => {
    const topology = makeTestTopology();
    // Sequence:
    // t=0:   Approaching Oxford Circus (away)
    // t=30:  At Oxford Circus (arrived at OXC midpoint = 15, bracket = 30)
    // t=60:  Left Oxford Circus (departed OXC midpoint = 45, depBracket = 30, dwell = 45 - 15 = 30)
    // t=90:  Between Oxford Circus and Piccadilly Circus (away)
    // t=120: Approaching Piccadilly Circus (lastAway = 120)
    // t=150: At Piccadilly Circus (arrived at PCC midpoint = 135, arrBracket = 30)
    // runSec = 135 - 45 = 90, bracketWidthSec = 30 + 30 = 60
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '241',
            currentLocation: 'Approaching Oxford Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '241',
            currentLocation: 'At Oxford Circus Platform 2',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '241',
            currentLocation: 'Left Oxford Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0 + 60),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '241',
            currentLocation: 'Between Oxford Circus and Piccadilly Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0 + 90),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '241',
            currentLocation: 'Approaching Piccadilly Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0 + 120),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '241',
            currentLocation: 'At Piccadilly Circus Platform 2',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0 + 150),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toEqual({
      lineId: 'bakerloo',
      vehicleId: '241',
      from: '940GZZLUOXC',
      to: '940GZZLUPCC',
      runSec: 90,
      dwellSec: 30,
      kind: 'run',
      bracketWidthSec: 60,
      observedAt: iso(T0 + 135),
    });
    expect(Object.values(res.rejections).every((n) => n === 0)).toBe(true);
  });

  test('omits dwellSec when arrival at origin was not observed', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '242',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '242',
            currentLocation: 'Departed Oxford Circus',
            timestamp: iso(T0 + 20),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '242',
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 110),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(1);
    expect(res.events[0].dwellSec).toBeUndefined();
    // depTime = 10 (bracket 20), arrTime = 65 (bracket 90) -> runSec = 55, bracketWidthSec = 110
    expect(res.events[0].runSec).toBe(55);
    expect(res.events[0].bracketWidthSec).toBe(110);
  });

  test('treats station-local "At Platform" as agreeing with "At <Station>" in the same poll', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '244',
            naptanId: '940GZZLUOXC',
            currentLocation: 'At Platform',
            timestamp: iso(T0),
          },
          {
            lineId: 'bakerloo',
            vehicleId: '244',
            naptanId: '940GZZLUPCC',
            currentLocation: 'At Oxford Circus Platform 2',
            timestamp: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '244',
            naptanId: '940GZZLUPCC',
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '244',
            naptanId: '940GZZLUPCC',
            currentLocation: 'At Platform',
            timestamp: iso(T0 + 90),
          },
          {
            lineId: 'bakerloo',
            vehicleId: '244',
            naptanId: '940GZZLUCHX',
            currentLocation: 'At Piccadilly Circus Platform 2',
            timestamp: iso(T0 + 90),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(1);
    expect(res.events[0].from).toBe('940GZZLUOXC');
    expect(res.events[0].to).toBe('940GZZLUPCC');
    expect(res.rejections['ambiguous-id']).toBe(0);
  });

  test('fails closed on unsure currentLocation without bridging across it', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '243',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '243',
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '243',
            currentLocation: 'In the vicinity of Piccadilly Circus',
            timestamp: iso(T0 + 60),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '243',
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 90),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['unparseable-location']).toBe(1);
  });
});

describe('inferHopEvents — stale cached rows within a poll', () => {
  const row = (
    currentLocation: string,
    readOffset: number,
    extra: Record<string, string> = {},
  ): Record<string, string> => ({
    lineId: 'bakerloo',
    vehicleId: '245',
    currentLocation,
    direction: 'inbound',
    destinationNaptanId: '940GZZLUEMB',
    read: iso(T0 + readOffset),
    ...extra,
  });

  test('uses only the rows with the latest read time when cached rows disagree', () => {
    const topology = makeTestTopology();
    // Each poll mixes a stale row (read 40 s earlier, still showing the previous
    // location) with the fresh rows, as TfL's per-station caches do.
    const polls: ArrivalPoll[] = [
      { rows: [row('At Oxford Circus', 0)] as never },
      { rows: [row('At Oxford Circus', 0), row('Left Oxford Circus', 30)] as never },
      {
        rows: [
          row('Left Oxford Circus', 30),
          row('At Piccadilly Circus', 90),
          row('At Platform', 90, { naptanId: '940GZZLUPCC' }),
        ] as never,
      },
    ];
    polls[0].rows = polls[0].rows.map((r) => ({ ...r, timestamp: iso(T0) }));
    polls[1].rows = polls[1].rows.map((r) => ({ ...r, timestamp: iso(T0 + 30) }));
    polls[2].rows = polls[2].rows.map((r) => ({ ...r, timestamp: iso(T0 + 90) }));

    const res = inferHopEvents(polls, { topology });
    expect(res.rejections['ambiguous-id']).toBe(0);
    expect(res.events).toHaveLength(1);
    expect(res.events[0].from).toBe('940GZZLUOXC');
    expect(res.events[0].to).toBe('940GZZLUPCC');
  });

  test('ignores a stale direction label carried by an older cached row', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      { rows: [{ ...row('At Oxford Circus', 0), timestamp: iso(T0) }] as never },
      {
        rows: [
          { ...row('At Oxford Circus', 0, { direction: 'outbound' }), timestamp: iso(T0 + 30) },
          { ...row('Left Oxford Circus', 30), timestamp: iso(T0 + 30) },
        ] as never,
      },
      { rows: [{ ...row('At Piccadilly Circus', 90), timestamp: iso(T0 + 90) }] as never },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.rejections['ambiguous-id']).toBe(0);
    expect(res.rejections['route-change']).toBe(0);
    expect(res.events).toHaveLength(1);
  });

  test('still fails closed when the freshest rows themselves disagree', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          { ...row('At Oxford Circus', 0), timestamp: iso(T0) },
          { ...row('At Piccadilly Circus', 30), timestamp: iso(T0) },
          { ...row('At Oxford Circus', 30), timestamp: iso(T0) },
        ] as never,
      },
    ];
    const res = inferHopEvents(polls, { topology });
    expect(res.rejections['ambiguous-id']).toBe(1);
  });

  test('still fails closed on disagreement when any row lacks a read time', () => {
    const topology = makeTestTopology();
    const stale = row('At Piccadilly Circus', 0);
    delete stale.read;
    const polls: ArrivalPoll[] = [
      {
        rows: [
          { ...row('At Oxford Circus', 30), timestamp: iso(T0) },
          { ...stale, timestamp: iso(T0) },
        ] as never,
      },
    ];
    const res = inferHopEvents(polls, { topology });
    expect(res.rejections['ambiguous-id']).toBe(1);
  });
});

describe('inferHopEvents — arrival-only lines (arrival-to-arrival)', () => {
  test('infers arrival-to-arrival using last expectedArrival when a stop row disappears', () => {
    const topology = makeTestTopology();
    // DLR train calling at Bank -> Shadwell -> Limehouse
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'dlr',
            vehicleId: '101',
            naptanId: '940GZZDLBNK',
            expectedArrival: iso(T0 + 10),
            timestamp: iso(T0),
          },
          {
            lineId: 'dlr',
            vehicleId: '101',
            naptanId: '940GZZDLSHA',
            expectedArrival: iso(T0 + 140),
            timestamp: iso(T0),
          },
          {
            lineId: 'dlr',
            vehicleId: '101',
            naptanId: '940GZZDLLIM',
            expectedArrival: iso(T0 + 260),
            timestamp: iso(T0),
          },
        ],
      },
      // Poll 2 (t=30): Bank disappeared -> arrived Bank at last expectedArrival (T0+10), bracket = 30
      {
        rows: [
          {
            lineId: 'dlr',
            vehicleId: '101',
            naptanId: '940GZZDLSHA',
            expectedArrival: iso(T0 + 135),
            timestamp: iso(T0 + 30),
          },
          {
            lineId: 'dlr',
            vehicleId: '101',
            naptanId: '940GZZDLLIM',
            expectedArrival: iso(T0 + 255),
            timestamp: iso(T0 + 30),
          },
        ],
      },
      // Poll 3 (t=100): still approaching Shadwell
      {
        rows: [
          {
            lineId: 'dlr',
            vehicleId: '101',
            naptanId: '940GZZDLSHA',
            expectedArrival: iso(T0 + 130),
            timestamp: iso(T0 + 100),
          },
          {
            lineId: 'dlr',
            vehicleId: '101',
            naptanId: '940GZZDLLIM',
            expectedArrival: iso(T0 + 250),
            timestamp: iso(T0 + 100),
          },
        ],
      },
      // Poll 4 (t=140): Shadwell disappeared -> arrived Shadwell at T0+130, bracket = 40
      // runSec = 130 - 10 = 120, bracketWidthSec = 30 + 40 = 70
      {
        rows: [
          {
            lineId: 'dlr',
            vehicleId: '101',
            naptanId: '940GZZDLLIM',
            expectedArrival: iso(T0 + 250),
            timestamp: iso(T0 + 140),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toEqual({
      lineId: 'dlr',
      vehicleId: '101',
      from: '940GZZDLBNK',
      to: '940GZZDLSHA',
      runSec: 120,
      kind: 'arrival-to-arrival',
      bracketWidthSec: 70,
      observedAt: iso(T0 + 130),
    });
  });
});

describe('inferHopEvents — rejection rules', () => {
  test('rejects ambiguous vehicle IDs (blank, 000, and conflicting currentLocation in same poll)', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          { lineId: 'bakerloo', vehicleId: '', currentLocation: 'At Oxford Circus', timestamp: iso(T0) },
          { lineId: 'bakerloo', vehicleId: '000', currentLocation: 'At Oxford Circus', timestamp: iso(T0) },
          {
            lineId: 'bakerloo',
            vehicleId: '250',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
          },
          {
            lineId: 'bakerloo',
            vehicleId: '250',
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['ambiguous-id']).toBe(3);
  });

  test('rejects backwards timestamp and resets active transition', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [{ lineId: 'bakerloo', vehicleId: '251', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 30) }],
      },
      {
        rows: [{ lineId: 'bakerloo', vehicleId: '251', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 60) }],
      },
      {
        rows: [{ lineId: 'bakerloo', vehicleId: '251', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 45) }],
      },
      {
        rows: [{ lineId: 'bakerloo', vehicleId: '251', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 90) }],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['backwards-timestamp']).toBe(1);
  });

  test('rejects gap > 90s and resets active transition', () => {
    const topology = makeTestTopology();
    expect(DEFAULT_MAX_GAP_SEC).toBe(90);
    const polls: ArrivalPoll[] = [
      {
        rows: [{ lineId: 'bakerloo', vehicleId: '252', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }],
      },
      {
        rows: [{ lineId: 'bakerloo', vehicleId: '252', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }],
      },
      {
        // Gap of 91s from T0+30 to T0+121
        rows: [{ lineId: 'bakerloo', vehicleId: '252', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 121) }],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['gap-too-large']).toBe(1);
  });

  test('rejects direction flip mid-run independently of destination', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '253',
            currentLocation: 'At Oxford Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '253',
            currentLocation: 'Left Oxford Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '253',
            currentLocation: 'At Piccadilly Circus',
            direction: 'outbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0 + 90),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['route-change']).toBe(1);
  });

  test('rejects destination change mid-run independently of direction', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '253b',
            currentLocation: 'At Oxford Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '253b',
            currentLocation: 'Left Oxford Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUEMB',
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '253b',
            currentLocation: 'At Piccadilly Circus',
            direction: 'inbound',
            destinationNaptanId: '940GZZLUCHX',
            timestamp: iso(T0 + 90),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['route-change']).toBe(1);
  });

  test('rejects unresolved station on both Tube and arrival-only lines', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '254',
            currentLocation: 'At Mystery Station',
            timestamp: iso(T0),
          },
          {
            lineId: 'dlr',
            vehicleId: '102',
            naptanId: '940GZZUNKNOWN',
            expectedArrival: iso(T0 + 60),
            timestamp: iso(T0),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['unresolved-station']).toBe(2);
  });

  test('rejects non-adjacent hop on both Tube and arrival-only lines', () => {
    const topology = makeTestTopology();
    // Oxford Circus -> Charing Cross skips Piccadilly Circus
    const polls: ArrivalPoll[] = [
      {
        rows: [
          { lineId: 'bakerloo', vehicleId: '255', currentLocation: 'At Oxford Circus', timestamp: iso(T0) },
          { lineId: 'dlr', vehicleId: '103', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 10), timestamp: iso(T0) },
          { lineId: 'dlr', vehicleId: '103', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 80), timestamp: iso(T0) },
        ],
      },
      {
        rows: [
          { lineId: 'bakerloo', vehicleId: '255', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) },
          // Bank disappeared -> lastArrival = Bank
          { lineId: 'dlr', vehicleId: '103', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 80), timestamp: iso(T0 + 30) },
          { lineId: 'dlr', vehicleId: '103', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 250), timestamp: iso(T0 + 30) },
        ],
      },
      {
        rows: [
          { lineId: 'bakerloo', vehicleId: '255', currentLocation: 'At Charing Cross', timestamp: iso(T0 + 90) },
          // Limehouse disappeared right after Bank -> Bank -> Limehouse is non-adjacent
          { lineId: 'dlr', vehicleId: '103', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 250), timestamp: iso(T0 + 90) },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['non-adjacent-hop']).toBe(2);
  });
});

describe('aggregateHopEvents and tfl-ts/meta/run-times', () => {
  test('computes flat per-hop p10/p50/p90 and gates on minSamples = 20', () => {
    expect(DEFAULT_MIN_SAMPLES).toBe(20);
    const events: HopEvent[] = [];

    // 20 samples for OXC -> PCC (runSec 81..100, dwellSec 21..40) -> included
    for (let i = 1; i <= 20; i += 1) {
      events.push({
        lineId: 'bakerloo',
        vehicleId: String(i),
        from: '940GZZLUOXC',
        to: '940GZZLUPCC',
        runSec: 80 + i,
        dwellSec: 20 + i,
        kind: 'run',
        bracketWidthSec: 60,
        observedAt: iso(T0 + i * 30),
      });
    }

    // 19 samples for PCC -> CHX -> excluded by minSamples: 20
    for (let i = 1; i <= 19; i += 1) {
      events.push({
        lineId: 'bakerloo',
        vehicleId: String(100 + i),
        from: '940GZZLUPCC',
        to: '940GZZLUCHX',
        runSec: 70 + i,
        kind: 'run',
        bracketWidthSec: 60,
        observedAt: iso(T0 + i * 30),
      });
    }

    const table = aggregateHopEvents(events, {
      generatedAt: '2026-12-23T00:00:00.000Z',
      window: { from: iso(T0), to: iso(T0 + 600), polls: 21 },
    });

    expect(table.format).toBe(RUN_TIMES_FORMAT);
    expect(table.attribution).toBe(RUN_TIMES_ATTRIBUTION);
    expect(table.method).toEqual({ resolutionSec: 30, minSamples: 20, statistic: 'median' });

    const hit = runTime(table, 'bakerloo', '940GZZLUOXC', '940GZZLUPCC');
    expect(hit).toEqual({
      n: 20,
      run: [83, 91, 98],
      dwell: [23, 31, 38],
      kind: 'run',
    });

    expect(runTime(table, 'bakerloo', '940GZZLUPCC', '940GZZLUCHX')).toBeUndefined();
    expect(runTime(table, 'unknown-line', '940GZZLUOXC', '940GZZLUPCC')).toBeUndefined();
  });

  test('bundled RUN_TIMES conforms to RunTimeTable metadata and statistical contract', () => {
    expect(RUN_TIMES.format).toBe(1);
    expect(RUN_TIMES.attribution).toBe(
      'Contains data from Transport for London. Powered by TfL Open Data.',
    );
    expect(RUN_TIMES.method.statistic).toBe('median');
    expect(RUN_TIMES.method.minSamples).toBe(DEFAULT_MIN_SAMPLES);

    // Known published hop must be present with plausible bounds.
    const oxcToPcc = runTime(RUN_TIMES, 'bakerloo', '940GZZLUOXC', '940GZZLUPCC');
    expect(oxcToPcc).toBeDefined();
    expect(oxcToPcc!.n).toBeGreaterThanOrEqual(RUN_TIMES.method.minSamples);
    expect(oxcToPcc!.kind).toBe('run');

    let hopCount = 0;
    for (const hops of Object.values(RUN_TIMES.lines)) {
      for (const stat of Object.values(hops)) {
        hopCount += 1;
        expect(stat.n).toBeGreaterThanOrEqual(RUN_TIMES.method.minSamples);
        expect(stat.run[0]).toBeLessThanOrEqual(stat.run[1]);
        expect(stat.run[1]).toBeLessThanOrEqual(stat.run[2]);
        if (stat.dwell) {
          expect(stat.dwell[0]).toBeLessThanOrEqual(stat.dwell[1]);
          expect(stat.dwell[1]).toBeLessThanOrEqual(stat.dwell[2]);
        }
      }
    }
    expect(hopCount).toBeGreaterThan(0);
  });
});

describe('script/buildRunTimes end-to-end on .ndjson and .ndjson.gz fixtures', () => {
  test('reads uncompressed and gzipped NDJSON polls and writes generated TS module', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'tfl-ts-runtimes-'));
    try {
      const mkLines = (vehicleId: string, baseSec: number): string[] =>
        [
          {
            receivedAt: baseSec * 1000,
            rows: [
              {
                lineId: 'bakerloo',
                vehicleId,
                currentLocation: 'At Oxford Circus',
                direction: 'inbound',
                destinationNaptanId: '940GZZLUEAC',
                timestamp: iso(baseSec),
              },
            ],
          },
          {
            receivedAt: (baseSec + 30) * 1000,
            rows: [
              {
                lineId: 'bakerloo',
                vehicleId,
                currentLocation: 'Left Oxford Circus',
                direction: 'inbound',
                destinationNaptanId: '940GZZLUEAC',
                timestamp: iso(baseSec + 30),
              },
            ],
          },
          {
            receivedAt: (baseSec + 90) * 1000,
            rows: [
              {
                lineId: 'bakerloo',
                vehicleId,
                currentLocation: 'At Piccadilly Circus',
                direction: 'inbound',
                destinationNaptanId: '940GZZLUEAC',
                timestamp: iso(baseSec + 90),
              },
            ],
          },
        ].map((obj) => JSON.stringify(obj));

      const plainFile = path.join(tmpDir, '01.ndjson');
      const gzFile = path.join(tmpDir, '02.ndjson.gz');
      const outFile = path.join(tmpDir, 'generated', 'runTimes.ts');

      writeFileSync(plainFile, mkLines('301', T0).join('\n') + '\n', 'utf8');
      writeFileSync(gzFile, gzipSync(mkLines('302', T0 + 300).join('\n') + '\n'));

      const repoRoot = path.resolve(__dirname, '../..');
      const tsNodeBin = path.join(repoRoot, 'node_modules', '.bin', 'ts-node');
      const scriptPath = path.join(repoRoot, 'script', 'buildRunTimes.ts');

      const stdout = execFileSync(
        tsNodeBin,
        [
          scriptPath,
          '--in',
          tmpDir,
          '--out',
          outFile,
          '--min-samples',
          '2',
          '--generated-at',
          '2026-12-23T00:00:00.000Z',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );

      expect(stdout).toContain('files=2');
      expect(stdout).toContain('lines=1');
      expect(stdout).toContain('hops=1');

      const generated = readFileSync(outFile, 'utf8');
      expect(generated).toContain(RUN_TIMES_ATTRIBUTION);
      expect(generated).toContain('export const RUN_TIMES_DATA: RunTimeTable =');
      expect(generated).toContain('"940GZZLUOXC>940GZZLUPCC"');
      expect(generated).toContain('"n": 2');
      expect(generated).toContain('"kind": "run"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('inferHopEvents — regression tests for review findings', () => {
  test('uses raw TfL timing.read for freshness selection and fails closed when timing.read and read disagree', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '401',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
            timing: { read: iso(T0 + 5) },
          },
        ],
      },
      {
        // Stale cached row says "At Oxford Circus" at timing.read = T0+10,
        // fresher row says "Left Oxford Circus" at timing.read = T0+35.
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '401',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0 + 30),
            timing: { read: iso(T0 + 10) },
          },
          {
            lineId: 'bakerloo',
            vehicleId: '401',
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 30),
            timing: { read: iso(T0 + 35) },
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '401',
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 90),
            timing: { read: iso(T0 + 95) },
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toMatchObject({
      from: '940GZZLUOXC',
      to: '940GZZLUPCC',
      runSec: 45,
    });

    // Conflicting timing.read vs flat read fails closed (does not drop the stale row).
    const conflictingRes = inferHopEvents(
      [
        polls[0],
        {
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '401',
              currentLocation: 'At Oxford Circus',
              timestamp: iso(T0 + 30),
              read: iso(T0 + 10),
              timing: { read: iso(T0 + 25) },
            },
            {
              lineId: 'bakerloo',
              vehicleId: '401',
              currentLocation: 'Left Oxford Circus',
              timestamp: iso(T0 + 30),
              read: iso(T0 + 35),
            },
          ],
        },
        polls[2],
      ],
      { topology },
    );
    expect(conflictingRes.events).toHaveLength(0);
    expect(conflictingRes.rejections['ambiguous-id']).toBeGreaterThanOrEqual(1);
  });

  test('rejects freshest-row group mixing "At Platform" and an away location', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '402',
            naptanId: '940GZZLUOXC',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
            read: iso(T0),
          },
        ],
      },
      {
        // Same read timestamp mixes "At Platform" (at Oxford Circus) and "Left Oxford Circus".
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '402',
            naptanId: '940GZZLUOXC',
            currentLocation: 'At Platform',
            timestamp: iso(T0 + 30),
            read: iso(T0 + 30),
          },
          {
            lineId: 'bakerloo',
            vehicleId: '402',
            naptanId: '940GZZLUPCC',
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 30),
            read: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '402',
            naptanId: '940GZZLUPCC',
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 60),
            read: iso(T0 + 60),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['ambiguous-id']).toBe(1);
  });

  test('clears obsolete departure when vehicle returns to its departure station', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '403', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '403', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '403', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 60) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '403', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 90) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '403', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 120) }] },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(1);
    expect(res.events[0].runSec).toBe(30);
    expect(res.events[0].dwellSec).toBeUndefined();
  });

  test('rejects away location whose departure station contradicts observed origin', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '404', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '404', currentLocation: 'Left Charing Cross', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '404', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['ambiguous-id']).toBe(1);

    // Also reject a "Between" string naming two stations unrelated to the observed origin.
    const betweenMismatch = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '404b', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '404b', currentLocation: 'Between Charing Cross and Embankment', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '404b', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(betweenMismatch.events).toHaveLength(0);
    expect(betweenMismatch.rejections['ambiguous-id']).toBe(1);
  });

  test('does not emit future arrivals when DLR predictions disappear early, and distinguishes missing ETA', () => {
    // Bundled DLR topology: Bank (940GZZDLBNK) -> Shadwell (940GZZDLSHA) -> Limehouse (940GZZDLLIM).
    // Two predictions due 300s and 450s in the future vanish after 30s -> must emit 0 events.
    const futureDisappearancePolls: ArrivalPoll[] = [
      {
        receivedAt: T0 * 1000,
        rows: [
          { lineId: 'dlr', vehicleId: '405', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 300), timestamp: iso(T0) },
          { lineId: 'dlr', vehicleId: '405', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 450), timestamp: iso(T0) },
          { lineId: 'dlr', vehicleId: '405', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 600), timestamp: iso(T0) },
        ],
      },
      {
        receivedAt: (T0 + 30) * 1000,
        rows: [
          { lineId: 'dlr', vehicleId: '405', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 600), timestamp: iso(T0 + 30) },
        ],
      },
    ];

    const res = inferHopEvents(futureDisappearancePolls);
    expect(res.events).toHaveLength(0);

    // Missing expectedArrival on a still-present stop must not be treated as a disappearance,
    // even when its previous ETA lies within the current poll's plausible disappearance window.
    const topology = makeTestTopology();
    const missingEtaPolls: ArrivalPoll[] = [
      {
        rows: [
          { lineId: 'dlr', vehicleId: '406', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 10), timestamp: iso(T0) },
          { lineId: 'dlr', vehicleId: '406', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 25), timestamp: iso(T0) },
          { lineId: 'dlr', vehicleId: '406', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 120), timestamp: iso(T0) },
        ],
      },
      {
        // Bank disappeared within bracket [T0, T0+30]; Shadwell is still present with null ETA
        // while Limehouse remains downstream.
        rows: [
          { lineId: 'dlr', vehicleId: '406', naptanId: '940GZZDLSHA', expectedArrival: null, timestamp: iso(T0 + 30) },
          { lineId: 'dlr', vehicleId: '406', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 120), timestamp: iso(T0 + 30) },
        ],
      },
    ];
    const missingEtaRes = inferHopEvents(missingEtaPolls, { topology });
    expect(missingEtaRes.events).toHaveLength(0);
  });

  test('excludes deleted predictions (operationType: 2) before grouping and freshness selection', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '407',
            operationType: 1,
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
          },
        ],
      },
      {
        // Deleted-only departure row must be ignored completely.
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '407',
            operationType: 2,
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '407',
            operationType: 1,
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 60),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);

    // A newer deleted row must be excluded before freshness selection so it cannot
    // shadow a valid older observation in the same poll.
    const mixedPolls: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '407b',
            operationType: 1,
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
            read: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '407b',
            operationType: 1,
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 30),
            read: iso(T0 + 25),
          },
          {
            lineId: 'bakerloo',
            vehicleId: '407b',
            operationType: 2,
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0 + 30),
            read: iso(T0 + 35),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '407b',
            operationType: 1,
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 60),
            read: iso(T0 + 60),
          },
        ],
      },
    ];

    const mixedRes = inferHopEvents(mixedPolls, { topology });
    expect(mixedRes.events).toHaveLength(1);
    expect(mixedRes.events[0]).toMatchObject({
      from: '940GZZLUOXC',
      to: '940GZZLUPCC',
      runSec: 30,
    });
    expect(Object.values(mixedRes.rejections).every((n) => n === 0)).toBe(true);
  });

  test('computes recording window and coverage from poll-level timestamps including empty boundary polls', () => {
    const topology = makeTestTopology();
    // 5 polls spanning 300s (expected = floor(300/30) + 1 = 11 -> 5/11 = 45.5%),
    // with empty first and last polls.
    const polls: ArrivalPoll[] = [
      { receivedAt: T0 * 1000, rows: [] },
      {
        receivedAt: (T0 + 120) * 1000,
        rows: [{ lineId: 'bakerloo', vehicleId: '408', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 120) }],
      },
      {
        receivedAt: (T0 + 150) * 1000,
        rows: [{ lineId: 'bakerloo', vehicleId: '408', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 150) }],
      },
      {
        receivedAt: (T0 + 180) * 1000,
        rows: [{ lineId: 'bakerloo', vehicleId: '408', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 180) }],
      },
      { receivedAt: (T0 + 300) * 1000, rows: [] },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.pollsProcessed).toBe(5);
    expect(res.windowFrom).toBe(iso(T0));
    expect(res.windowTo).toBe(iso(T0 + 300));

    const table = aggregateHopEvents(res.events, {
      minSamples: 1,
      resolutionSec: 30,
      generatedAt: '2026-12-23T00:00:00.000Z',
      window: { from: res.windowFrom, to: res.windowTo, polls: res.pollsProcessed },
    });
    expect(table.window.coveragePct).toBe(45.5);
  });

  test('checks platform/away conflicts before ignoring a repeated timestamp', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '409', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      {
        // Same timestamp as the previous poll, mixing bare "At Platform" with an away location.
        rows: [
          { lineId: 'bakerloo', vehicleId: '409', naptanId: '940GZZLUOXC', currentLocation: 'At Platform', timestamp: iso(T0) },
          { lineId: 'bakerloo', vehicleId: '409', naptanId: '940GZZLUPCC', currentLocation: 'Left Oxford Circus', timestamp: iso(T0) },
        ],
      },
      { rows: [{ lineId: 'bakerloo', vehicleId: '409', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '409', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['ambiguous-id']).toBe(1);
  });

  test('rejects approaching a station that is not adjacent to the active origin', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '410', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '410', currentLocation: 'Approaching Charing Cross', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '410', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['non-adjacent-hop']).toBe(1);

    const unresolved = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '410b', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '410b', currentLocation: 'Approaching Nowhere Halt', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '410b', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(unresolved.events).toHaveLength(0);
    expect(unresolved.rejections['unresolved-station']).toBe(1);
  });

  test('rejects a between location whose stations cannot both be resolved', () => {
    const topology = makeTestTopology();
    const polls: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '411', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '411', currentLocation: 'Between Oxford Circus and Nowhere Halt', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '411', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['unresolved-station']).toBe(1);
  });

  test('keeps adjacent approaching and between locations, including names containing "and"', () => {
    const bakerloo = buildTopologyFromStationSequences().get('bakerloo');
    expect(bakerloo).toBeDefined();
    if (!bakerloo) return;
    const topology = new Map<string, LineTopology>([['bakerloo', bakerloo]]);
    const polls: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '412', currentLocation: 'At Elephant & Castle', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '412', currentLocation: 'Between Lambeth North and Elephant and Castle', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '412', currentLocation: 'Approaching Lambeth North', timestamp: iso(T0 + 60) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '412', currentLocation: 'At Lambeth North', timestamp: iso(T0 + 90) }] },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(1);
    expect(res.events[0].from).toBe('940GZZLUEAC');
    expect(res.events[0].to).toBe('940GZZLULBN');
    expect(Object.values(res.rejections).every((n) => n === 0)).toBe(true);
  });

  test('rejects contradictory adjacent destinations from approaching and between observations', () => {
    const bakerloo = buildTopologyFromStationSequences().get('bakerloo');
    expect(bakerloo).toBeDefined();
    if (!bakerloo) return;
    const topology = new Map<string, LineTopology>([['bakerloo', bakerloo]]);

    const approachingConflict = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '413a', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '413a', currentLocation: "Approaching Regent's Park", timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '413a', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(approachingConflict.events).toHaveLength(0);
    expect(approachingConflict.rejections['ambiguous-id']).toBe(1);

    const betweenConflict = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '413b', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '413b', currentLocation: "Between Oxford Circus and Regent's Park", timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '413b', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(betweenConflict.events).toHaveLength(0);
    expect(betweenConflict.rejections['ambiguous-id']).toBe(1);

    const midFlightConflict = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '413c', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '413c', currentLocation: "Between Oxford Circus and Regent's Park", timestamp: iso(T0 + 20) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '413c', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 40) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '413c', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(midFlightConflict.events).toHaveLength(0);
    expect(midFlightConflict.rejections['ambiguous-id']).toBe(1);
  });

  test('checks platform/station and platform/away conflicts on repeated and missing timestamps', () => {
    const topology = makeTestTopology();

    const repeatedNamedConflict = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '414a', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        {
          rows: [
            { lineId: 'bakerloo', vehicleId: '414a', naptanId: '940GZZLUOXC', currentLocation: 'At Platform', timestamp: iso(T0) },
            { lineId: 'bakerloo', vehicleId: '414a', naptanId: '940GZZLUPCC', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0) },
          ],
        },
        { rows: [{ lineId: 'bakerloo', vehicleId: '414a', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '414a', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(repeatedNamedConflict.events).toHaveLength(0);
    expect(repeatedNamedConflict.rejections['ambiguous-id']).toBe(1);

    const missingTsAwayConflict = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '414b', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        {
          rows: [
            { lineId: 'bakerloo', vehicleId: '414b', naptanId: '940GZZLUOXC', currentLocation: 'At Platform' },
            { lineId: 'bakerloo', vehicleId: '414b', naptanId: '940GZZLUPCC', currentLocation: 'Left Oxford Circus' },
          ],
        },
        { rows: [{ lineId: 'bakerloo', vehicleId: '414b', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '414b', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(missingTsAwayConflict.events).toHaveLength(0);
    expect(missingTsAwayConflict.rejections['ambiguous-id']).toBe(1);

    const missingTsNamedConflict = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '414c', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        {
          rows: [
            { lineId: 'bakerloo', vehicleId: '414c', naptanId: '940GZZLUOXC', currentLocation: 'At Platform' },
            { lineId: 'bakerloo', vehicleId: '414c', naptanId: '940GZZLUPCC', currentLocation: 'At Piccadilly Circus' },
          ],
        },
        { rows: [{ lineId: 'bakerloo', vehicleId: '414c', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '414c', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(missingTsNamedConflict.events).toHaveLength(0);
    expect(missingTsNamedConflict.rejections['ambiguous-id']).toBe(1);
  });

  test('resolves duplicate arrival-only stop predictions order-independently by freshness or fails closed', () => {
    const topology = makeTestTopology();
    const staleBank = {
      lineId: 'dlr',
      vehicleId: '415',
      naptanId: '940GZZDLBNK',
      expectedArrival: iso(T0 + 5),
      timestamp: iso(T0),
      read: iso(T0 - 10),
    };
    const freshBank = {
      lineId: 'dlr',
      vehicleId: '415',
      naptanId: '940GZZDLBNK',
      expectedArrival: iso(T0 + 20),
      timestamp: iso(T0),
      read: iso(T0),
    };
    const tailPolls: ArrivalPoll[] = [
      {
        rows: [
          { lineId: 'dlr', vehicleId: '415', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) },
          { lineId: 'dlr', vehicleId: '415', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 220), timestamp: iso(T0 + 30) },
        ],
      },
      {
        rows: [
          { lineId: 'dlr', vehicleId: '415', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 220), timestamp: iso(T0 + 110) },
        ],
      },
    ];

    const forward = inferHopEvents([{ rows: [staleBank, freshBank, { lineId: 'dlr', vehicleId: '415', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0) }] }, ...tailPolls], { topology });
    const reversed = inferHopEvents([{ rows: [freshBank, staleBank, { lineId: 'dlr', vehicleId: '415', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0) }] }, ...tailPolls], { topology });

    expect(forward.events).toHaveLength(1);
    expect(reversed.events).toHaveLength(1);
    expect(forward.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 80 });
    expect(reversed.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 80 });
    expect(Object.values(forward.rejections).every((n) => n === 0)).toBe(true);
    expect(Object.values(reversed.rejections).every((n) => n === 0)).toBe(true);

    // Without reliable read timestamps, conflicting duplicate ETAs fail closed in both row orders.
    const bankA = { lineId: 'dlr', vehicleId: '415b', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 5), timestamp: iso(T0) };
    const bankB = { lineId: 'dlr', vehicleId: '415b', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 20), timestamp: iso(T0) };
    const conflictForward = inferHopEvents(
      [{ rows: [bankA, bankB, { lineId: 'dlr', vehicleId: '415b', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0) }] }, ...tailPolls.map((p) => ({ rows: p.rows.map((r) => ({ ...r, vehicleId: '415b' })) }))],
      { topology },
    );
    const conflictReversed = inferHopEvents(
      [{ rows: [bankB, bankA, { lineId: 'dlr', vehicleId: '415b', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0) }] }, ...tailPolls.map((p) => ({ rows: p.rows.map((r) => ({ ...r, vehicleId: '415b' })) }))],
      { topology },
    );
    expect(conflictForward.events).toHaveLength(0);
    expect(conflictReversed.events).toHaveLength(0);
    expect(conflictForward.rejections['ambiguous-id']).toBe(1);
    expect(conflictReversed.rejections['ambiguous-id']).toBe(1);
  });

  test('rejects contradictory observations across separate polls with the same timestamp in either order', () => {
    const topology = buildTopologyFromStationSequences();
    const runConflict = (firstAt30: string, secondAt30: string, vehicleId: string): InferHopEventsResult =>
      inferHopEvents(
        [
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: firstAt30, timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: secondAt30, timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
        ],
        { topology },
      );

    const pccFirst = runConflict('Approaching Piccadilly Circus', "Approaching Regent's Park", '416a');
    const rgpFirst = runConflict("Approaching Regent's Park", 'Approaching Piccadilly Circus', '416b');

    expect(pccFirst.events).toHaveLength(0);
    expect(rgpFirst.events).toHaveLength(0);
    expect(pccFirst.rejections['ambiguous-id']).toBe(1);
    expect(rgpFirst.rejections['ambiguous-id']).toBe(1);

    // An agreeing duplicate at the same timestamp still produces the valid hop.
    const dupAgree = runConflict('Approaching Piccadilly Circus', 'Approaching Piccadilly Circus', '416c');
    expect(dupAgree.events).toHaveLength(1);
    expect(dupAgree.events[0]).toMatchObject({
      from: '940GZZLUOXC',
      to: '940GZZLUPCC',
      runSec: 30,
    });
    expect(Object.values(dupAgree.rejections).every((n) => n === 0)).toBe(true);
  });

  test('does not fabricate dwell from unrelated away observations while keeping the subsequent run', () => {
    const topology = buildTopologyFromStationSequences();
    const runWithInitialAway = (initialLocation: string, vehicleId: string): InferHopEventsResult =>
      inferHopEvents(
        [
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: initialLocation, timestamp: iso(T0) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 60) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 90) }] },
        ],
        { topology },
      );

    for (const [initial, vid] of [
      ['Approaching Elephant & Castle', '417a'],
      ['Between Charing Cross and Embankment', '417b'],
      ['Left Oxford Circus', '417c'],
    ] as const) {
      const res = runWithInitialAway(initial, vid);
      expect(res.events).toHaveLength(1);
      expect(res.events[0]).toMatchObject({
        from: '940GZZLUOXC',
        to: '940GZZLUPCC',
        runSec: 30,
      });
      expect(res.events[0].dwellSec).toBeUndefined();
      expect(Object.values(res.rejections).every((n) => n === 0)).toBe(true);
    }

    // Matching approach into Oxford Circus still produces the verified 30s dwell.
    const supported = runWithInitialAway('Approaching Oxford Circus', '417d');
    expect(supported.events).toHaveLength(1);
    expect(supported.events[0]).toMatchObject({
      from: '940GZZLUOXC',
      to: '940GZZLUPCC',
      runSec: 30,
      dwellSec: 30,
    });
  });

  test('fails closed order-independently when two arrival-only stops disappear with equal ETA', () => {
    const topology = buildTopologyFromStationSequences();
    const bankRow = {
      lineId: 'dlr',
      vehicleId: '418',
      naptanId: '940GZZDLBNK',
      expectedArrival: iso(T0 + 15),
      timestamp: iso(T0),
    };
    const shadwellRow = {
      lineId: 'dlr',
      vehicleId: '418',
      naptanId: '940GZZDLSHA',
      expectedArrival: iso(T0 + 15),
      timestamp: iso(T0),
    };
    const tail: ArrivalPoll[] = [
      {
        rows: [
          {
            lineId: 'dlr',
            vehicleId: '418',
            naptanId: '940GZZDLLIM',
            expectedArrival: iso(T0 + 95),
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'dlr',
            vehicleId: '418',
            naptanId: '940GZZDLWFE',
            expectedArrival: iso(T0 + 210),
            timestamp: iso(T0 + 100),
          },
        ],
      },
    ];

    const bankFirst = inferHopEvents([{ rows: [bankRow, shadwellRow] }, ...tail], { topology });
    const shadwellFirst = inferHopEvents([{ rows: [shadwellRow, bankRow] }, ...tail], { topology });

    expect(bankFirst.events).toHaveLength(0);
    expect(shadwellFirst.events).toHaveLength(0);
    expect(bankFirst.rejections['ambiguous-id']).toBe(1);
    expect(shadwellFirst.rejections['ambiguous-id']).toBe(1);
    expect(bankFirst.rejections['non-adjacent-hop']).toBe(0);
    expect(shadwellFirst.rejections['non-adjacent-hop']).toBe(0);
  });

  test('derives arrival-only source timestamp and route metadata from retained freshest rows only', () => {
    const topology = makeTestTopology();

    // Stale Shadwell row carries a newer source timestamp (T0+40) than the fresh row (T0+30).
    // Because the stale row is discarded before reading metadata, sourceTs stays T0+30 so
    // Bank's ETA at T0+35 has not elapsed yet.
    const freshShadwell = {
      lineId: 'dlr',
      vehicleId: '419a',
      naptanId: '940GZZDLSHA',
      expectedArrival: iso(T0 + 100),
      timestamp: iso(T0 + 30),
      read: iso(T0 + 44),
    };
    const staleShadwell = {
      lineId: 'dlr',
      vehicleId: '419a',
      naptanId: '940GZZDLSHA',
      expectedArrival: iso(T0 + 100),
      timestamp: iso(T0 + 40),
      read: iso(T0 + 41),
    };
    const runStaleTs = (poll2Rows: typeof freshShadwell[]): InferHopEventsResult =>
      inferHopEvents(
        [
          {
            rows: [
              {
                lineId: 'dlr',
                vehicleId: '419a',
                naptanId: '940GZZDLBNK',
                expectedArrival: iso(T0 + 35),
                timestamp: iso(T0),
              },
            ],
          },
          { rows: poll2Rows },
          {
            rows: [
              {
                lineId: 'dlr',
                vehicleId: '419a',
                naptanId: '940GZZDLLIM',
                expectedArrival: iso(T0 + 200),
                timestamp: iso(T0 + 110),
              },
            ],
          },
        ],
        { topology },
      );

    expect(runStaleTs([freshShadwell, staleShadwell]).events).toHaveLength(0);
    expect(runStaleTs([staleShadwell, freshShadwell]).events).toHaveLength(0);

    // Stale duplicate with a conflicting direction must not reject an otherwise valid hop.
    const resDir = inferHopEvents(
      [
        {
          rows: [
            {
              lineId: 'dlr',
              vehicleId: '419b',
              naptanId: '940GZZDLBNK',
              direction: 'outbound',
              expectedArrival: iso(T0 + 20),
              timestamp: iso(T0),
            },
            {
              lineId: 'dlr',
              vehicleId: '419b',
              naptanId: '940GZZDLSHA',
              direction: 'outbound',
              expectedArrival: iso(T0 + 100),
              timestamp: iso(T0),
            },
          ],
        },
        {
          rows: [
            {
              lineId: 'dlr',
              vehicleId: '419b',
              naptanId: '940GZZDLSHA',
              direction: 'inbound',
              expectedArrival: iso(T0 + 100),
              timestamp: iso(T0 + 30),
              read: iso(T0 + 20),
            },
            {
              lineId: 'dlr',
              vehicleId: '419b',
              naptanId: '940GZZDLSHA',
              direction: 'outbound',
              expectedArrival: iso(T0 + 100),
              timestamp: iso(T0 + 30),
              read: iso(T0 + 30),
            },
            {
              lineId: 'dlr',
              vehicleId: '419b',
              naptanId: '940GZZDLLIM',
              direction: 'outbound',
              expectedArrival: iso(T0 + 220),
              timestamp: iso(T0 + 30),
              read: iso(T0 + 30),
            },
          ],
        },
        {
          rows: [
            {
              lineId: 'dlr',
              vehicleId: '419b',
              naptanId: '940GZZDLLIM',
              direction: 'outbound',
              expectedArrival: iso(T0 + 220),
              timestamp: iso(T0 + 110),
            },
          ],
        },
      ],
      { topology },
    );

    expect(resDir.events).toHaveLength(1);
    expect(resDir.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 80 });
    expect(Object.values(resDir.rejections).every((n) => n === 0)).toBe(true);
  });

  test('enforces target learned after departure when arriving at the opposite neighbour', () => {
    const topology = buildTopologyFromStationSequences();
    const res = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '420', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '420', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '420', currentLocation: "Approaching Regent's Park", timestamp: iso(T0 + 60) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '420', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 90) }] },
      ],
      { topology },
    );

    expect(res.events).toHaveLength(0);
    expect(res.rejections['ambiguous-id']).toBe(1);
  });

  test('ignores arrival-only disappearances whose ETA predates prevTs - maxGapSec', () => {
    const topology = makeTestTopology();
    const res = inferHopEvents(
      [
        {
          rows: [
            {
              lineId: 'dlr',
              vehicleId: '421',
              naptanId: '940GZZDLBNK',
              expectedArrival: iso(T0 - DEFAULT_MAX_GAP_SEC - 1),
              timestamp: iso(T0),
            },
            {
              lineId: 'dlr',
              vehicleId: '421',
              naptanId: '940GZZDLSHA',
              expectedArrival: iso(T0 + 60),
              timestamp: iso(T0),
            },
          ],
        },
        {
          rows: [
            {
              lineId: 'dlr',
              vehicleId: '421',
              naptanId: '940GZZDLSHA',
              expectedArrival: iso(T0 + 60),
              timestamp: iso(T0 + 30),
            },
            {
              lineId: 'dlr',
              vehicleId: '421',
              naptanId: '940GZZDLLIM',
              expectedArrival: iso(T0 + 150),
              timestamp: iso(T0 + 30),
            },
          ],
        },
        {
          rows: [
            {
              lineId: 'dlr',
              vehicleId: '421',
              naptanId: '940GZZDLLIM',
              expectedArrival: iso(T0 + 150),
              timestamp: iso(T0 + 90),
            },
          ],
        },
      ],
      { topology },
    );

    expect(res.events).toHaveLength(0);
  });

  test('rejects conflicting arrival-only ETAs across separate polls with the same timestamp', () => {
    const topology = makeTestTopology();
    const run = (firstEta: number, secondEta: number, vehicleId: string): InferHopEventsResult =>
      inferHopEvents(
        [
          {
            rows: [
              { lineId: 'dlr', vehicleId, naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + firstEta), timestamp: iso(T0) },
              { lineId: 'dlr', vehicleId, naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0) },
            ],
          },
          {
            rows: [
              { lineId: 'dlr', vehicleId, naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + secondEta), timestamp: iso(T0) },
              { lineId: 'dlr', vehicleId, naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0) },
            ],
          },
          {
            rows: [
              { lineId: 'dlr', vehicleId, naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) },
              { lineId: 'dlr', vehicleId, naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 220), timestamp: iso(T0 + 30) },
            ],
          },
          {
            rows: [
              { lineId: 'dlr', vehicleId, naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 220), timestamp: iso(T0 + 110) },
            ],
          },
        ],
        { topology },
      );

    const a = run(10, 25, '422a');
    const b = run(25, 10, '422b');
    expect(a.events).toHaveLength(0);
    expect(b.events).toHaveLength(0);
    expect(a.rejections['ambiguous-id']).toBe(1);
    expect(b.rejections['ambiguous-id']).toBe(1);
  });

  test('emits no hop when the arrival timestamp itself carries contradictory locations, in either poll order', () => {
    const topology = buildTopologyFromStationSequences();
    const run = (approach: string, first: string, second: string, vehicleId: string): InferHopEventsResult =>
      inferHopEvents(
        [
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: approach, timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: first, timestamp: iso(T0 + 60) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: second, timestamp: iso(T0 + 60) }] },
        ],
        { topology },
      );

    for (const approach of ['Approaching Piccadilly Circus', 'Left Oxford Circus']) {
      const results = [
        run(approach, 'At Piccadilly Circus', "At Regent's Park", '423a'),
        run(approach, "At Regent's Park", 'At Piccadilly Circus', '423b'),
        inferHopEvents(
          [
            { rows: [{ lineId: 'bakerloo', vehicleId: '423c', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
            { rows: [{ lineId: 'bakerloo', vehicleId: '423c', currentLocation: approach, timestamp: iso(T0 + 30) }] },
            {
              rows: [
                { lineId: 'bakerloo', vehicleId: '423c', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) },
                { lineId: 'bakerloo', vehicleId: '423c', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60) },
              ],
            },
          ],
          { topology },
        ),
      ];
      for (const res of results) {
        expect(res.events).toHaveLength(0);
        expect(res.rejections['ambiguous-id']).toBe(1);
      }
    }

    // Conflicting route evidence at the arrival timestamp is rejected the same way.
    for (const [first, second] of [
      ['outbound', 'inbound'],
      ['inbound', 'outbound'],
    ] as const) {
      const res = inferHopEvents(
        [
          { rows: [{ lineId: 'bakerloo', vehicleId: '423d', currentLocation: 'At Oxford Circus', direction: 'outbound', timestamp: iso(T0) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId: '423d', currentLocation: 'Approaching Piccadilly Circus', direction: 'outbound', timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId: '423d', currentLocation: 'At Piccadilly Circus', direction: first, timestamp: iso(T0 + 60) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId: '423d', currentLocation: 'At Piccadilly Circus', direction: second, timestamp: iso(T0 + 60) }] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
    }

    // Twenty such vehicles publish nothing.
    const fleet = Array.from({ length: 20 }, (_, i) => `423v${i}`);
    const fleetPoll = (location: string, t: number): ArrivalPoll => ({
      rows: fleet.map((vehicleId) => ({ lineId: 'bakerloo', vehicleId, currentLocation: location, timestamp: iso(T0 + t) })),
    });
    const fleetRes = inferHopEvents(
      [
        fleetPoll('At Oxford Circus', 0),
        fleetPoll('Approaching Piccadilly Circus', 30),
        fleetPoll('At Piccadilly Circus', 60),
        fleetPoll("At Regent's Park", 60),
      ],
      { topology },
    );
    expect(fleetRes.events).toHaveLength(0);
    expect(fleetRes.rejections['ambiguous-id']).toBe(20);
    expect(aggregateHopEvents(fleetRes.events, { minSamples: 20 }).lines).toEqual({});
  });

  test('reconciles arrival-only stop sets across polls with the same timestamp before judging disappearances', () => {
    const topology = buildTopologyFromStationSequences();
    const dlr = (
      vehicleId: string,
      naptanId: string,
      eta: number | null,
      t: number,
    ): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId,
      naptanId,
      expectedArrival: eta === null ? null : iso(T0 + eta),
      timestamp: iso(T0 + t),
    });
    const signature = (res: InferHopEventsResult): string =>
      JSON.stringify({ events: res.events.map((e) => ({ ...e, vehicleId: '' })), rejections: res.rejections });

    const splitAt110 = (vehicleId: string, order: 'limehouse-first' | 'both-first' | 'single'): InferHopEventsResult => {
      const limehouse = { rows: [dlr(vehicleId, '940GZZDLLIM', 210, 110)] };
      const both = { rows: [dlr(vehicleId, '940GZZDLLIM', 210, 110), dlr(vehicleId, '940GZZDLSHA', 100, 110)] };
      const middle: ArrivalPoll[] =
        order === 'single'
          ? [{ rows: [...limehouse.rows, ...both.rows] }]
          : order === 'limehouse-first'
            ? [limehouse, both]
            : [both, limehouse];
      return inferHopEvents(
        [
          { rows: [dlr(vehicleId, '940GZZDLBNK', 15, 0)] },
          { rows: [dlr(vehicleId, '940GZZDLSHA', 100, 30)] },
          ...middle,
          { rows: [dlr(vehicleId, '940GZZDLLIM', 210, 140), dlr(vehicleId, '940GZZDLSHA', 150, 140)] },
        ],
        { topology },
      );
    };
    const splitResults = [
      splitAt110('424a', 'limehouse-first'),
      splitAt110('424b', 'both-first'),
      splitAt110('424c', 'single'),
    ];
    for (const res of splitResults) {
      expect(res.events).toHaveLength(0);
      expect(signature(res)).toBe(signature(splitResults[0]));
    }

    const equalEtaSplit = (vehicleId: string, order: 'bank-first' | 'shadwell-first' | 'single'): InferHopEventsResult => {
      const bank = { rows: [dlr(vehicleId, '940GZZDLBNK', 15, 0)] };
      const shadwell = { rows: [dlr(vehicleId, '940GZZDLSHA', 15, 0)] };
      const start: ArrivalPoll[] =
        order === 'single'
          ? [{ rows: [...bank.rows, ...shadwell.rows] }]
          : order === 'bank-first'
            ? [bank, shadwell]
            : [shadwell, bank];
      return inferHopEvents(
        [
          ...start,
          { rows: [dlr(vehicleId, '940GZZDLLIM', 95, 30)] },
          { rows: [dlr(vehicleId, '940GZZDLWFE', 210, 100)] },
        ],
        { topology },
      );
    };
    const equalResults = [
      equalEtaSplit('425a', 'bank-first'),
      equalEtaSplit('425b', 'shadwell-first'),
      equalEtaSplit('425c', 'single'),
    ];
    for (const res of equalResults) {
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
      expect(signature(res)).toBe(signature(equalResults[0]));
    }

    const nullEtaRepeat = (vehicleId: string, order: 'eta-first' | 'null-first' | 'single'): InferHopEventsResult => {
      const withEta = { rows: [dlr(vehicleId, '940GZZDLBNK', 15, 0), dlr(vehicleId, '940GZZDLSHA', 100, 0)] };
      const withNull = { rows: [dlr(vehicleId, '940GZZDLBNK', null, 0)] };
      const start: ArrivalPoll[] =
        order === 'single'
          ? [{ rows: [...withEta.rows, ...withNull.rows] }]
          : order === 'eta-first'
            ? [withEta, withNull]
            : [withNull, withEta];
      return inferHopEvents(
        [
          ...start,
          { rows: [dlr(vehicleId, '940GZZDLSHA', 100, 30)] },
          { rows: [dlr(vehicleId, '940GZZDLLIM', 210, 110)] },
        ],
        { topology },
      );
    };
    const nullResults = [
      nullEtaRepeat('426a', 'eta-first'),
      nullEtaRepeat('426b', 'null-first'),
      nullEtaRepeat('426c', 'single'),
    ];
    for (const res of nullResults) {
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
      expect(signature(res)).toBe(signature(nullResults[0]));
    }
  });

  test('keeps route evidence from equally fresh unresolved arrival-only predictions', () => {
    const topology = makeTestTopology();
    const row = (
      vehicleId: string,
      naptanId: string,
      eta: number,
      t: number,
      extra: Record<string, string> = {},
    ): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId,
      naptanId,
      expectedArrival: iso(T0 + eta),
      timestamp: iso(T0 + t),
      ...extra,
    });

    const run = (
      vehicleId: string,
      route: Record<string, string>,
      conflicting: Record<string, string>,
      reverse: boolean,
      split: boolean,
      unknownRead: number,
    ): InferHopEventsResult => {
      const shadwell = row(vehicleId, '940GZZDLSHA', 75, 30, { ...route, read: iso(T0 + 30) });
      const unknown = row(vehicleId, '940GZZUNKNOWN', 150, 30, { ...conflicting, read: iso(T0 + unknownRead) });
      const middle: ArrivalPoll[] = split
        ? reverse
          ? [{ rows: [unknown] }, { rows: [shadwell] }]
          : [{ rows: [shadwell] }, { rows: [unknown] }]
        : [{ rows: reverse ? [unknown, shadwell] : [shadwell, unknown] }];
      return inferHopEvents(
        [
          { rows: [row(vehicleId, '940GZZDLBNK', 15, 0, route)] },
          ...middle,
          { rows: [row(vehicleId, '940GZZDLLIM', 210, 90, route)] },
        ],
        { topology },
      );
    };

    for (const [route, conflicting] of [
      [{ direction: 'outbound' }, { direction: 'inbound' }],
      [{ destinationNaptanId: '940GZZDLLIM' }, { destinationNaptanId: '940GZZDLBNK' }],
    ] as const) {
      for (const split of [false, true]) {
        for (const reverse of [false, true]) {
          const res = run('427', route, conflicting, reverse, split, 30);
          expect(res.events).toHaveLength(0);
          expect(res.rejections['ambiguous-id']).toBe(1);
          expect(res.rejections['unresolved-station']).toBe(1);
        }
      }
    }

    // A strictly older unresolved duplicate is stale and must not poison the hop.
    for (const reverse of [false, true]) {
      const res = run('428', { direction: 'outbound' }, { direction: 'inbound' }, reverse, false, 10);
      expect(res.events).toHaveLength(1);
      expect(res.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 60 });
      expect(res.rejections['ambiguous-id']).toBe(0);
    }
  });

  test('does not resolve a full name of another station through prefix matching', () => {
    const topology = buildTopologyFromStationSequences();
    const resolverFor = (lineId: string): StationNameResolver => {
      const line = topology.get(lineId);
      expect(line).toBeDefined();
      return createStationNameResolver(line!);
    };

    const circle = resolverFor('circle');
    expect(circle.resolve('Aldgate')).toBe('940GZZLUALD');
    expect(circle.resolve('Aldgate East')).toBeNull();
    expect(circle.resolve('Euston Square')).toBe('940GZZLUESQ');
    expect(circle.resolve('Euston')).toBeNull();
    expect(circle.resolve('Edgware Road')).toBe('940GZZLUERC');
    expect(circle.resolve('Edgware')).toBeNull();

    const district = resolverFor('district');
    expect(district.resolve('Aldgate East')).toBe('940GZZLUADE');
    expect(district.resolve('Aldgate')).toBeNull();
    expect(district.resolve('Barking')).toBe('940GZZLUBKG');
    expect(district.resolve('Barkingside')).toBeNull();

    const central = resolverFor('central');
    expect(central.resolve('Barkingside')).toBe('940GZZLUBKE');
    expect(central.resolve('Barking')).toBeNull();

    const northern = resolverFor('northern');
    expect(northern.resolve('Euston')).toBe('940GZZLUEUS');
    expect(northern.resolve('Euston Square')).toBeNull();
    expect(northern.resolve('Edgware')).toBe('940GZZLUEGW');
    expect(northern.resolve('Edgware Road')).toBeNull();

    // Legitimate abbreviations that are not another station's full name still resolve.
    const bakerloo = resolverFor('bakerloo');
    expect(bakerloo.resolve('Oxford')).toBe('940GZZLUOXC');
    expect(bakerloo.resolve('Piccadilly')).toBe('940GZZLUPCC');
    expect(bakerloo.resolve("Regent's")).toBe('940GZZLURGP');
    expect(bakerloo.resolve('Edgware Road')).toBe('940GZZLUERB');

    const runCircle = (vehicleId: string, locations: readonly string[]): InferHopEventsResult =>
      inferHopEvents(
        locations.map((currentLocation, i) => ({
          rows: [{ lineId: 'circle', vehicleId, currentLocation, timestamp: iso(T0 + 30 * i) }],
        })),
        { topology },
      );

    const fabricatedRun = runCircle('429a', ['At Liverpool Street', 'Approaching Aldgate East', 'At Aldgate East']);
    expect(fabricatedRun.events).toHaveLength(0);
    expect(fabricatedRun.rejections['unresolved-station']).toBeGreaterThan(0);

    const fabricatedDwell = runCircle('429b', [
      'Approaching Aldgate East',
      'At Aldgate',
      'Left Aldgate',
      'At Tower Hill',
    ]);
    // The genuine Aldgate -> Tower Hill run remains, but the unresolved approach
    // to Aldgate East no longer supplies arrival evidence for a dwell at Aldgate.
    expect(fabricatedDwell.events).toHaveLength(1);
    expect(fabricatedDwell.events[0]).toMatchObject({
      from: '940GZZLUALD',
      to: '940GZZLUTWH',
      runSec: 30,
    });
    expect(fabricatedDwell.events[0].dwellSec).toBeUndefined();
    expect(fabricatedDwell.rejections['unresolved-station']).toBe(1);
  });

  test('checks repeated-timestamp direction and destination conflicts independently', () => {
    const topology = buildTopologyFromStationSequences();
    const bakerloo = (
      vehicleId: string,
      currentLocation: string,
      t: number,
      extra: Record<string, string> = {},
    ): ArrivalPoll['rows'][number] => ({
      lineId: 'bakerloo',
      vehicleId,
      currentLocation,
      timestamp: iso(T0 + t),
      ...extra,
    });

    for (const field of ['direction', 'destinationNaptanId'] as const) {
      const [a, b] = field === 'direction' ? ['outbound', 'inbound'] : ['940GZZLUEAC', '940GZZLUHAW'];
      for (const reverse of [false, true]) {
        const first = bakerloo('430', 'Left Oxford Circus', 30, { [field]: reverse ? b : a });
        const second = bakerloo('430', 'Left Oxford Circus', 30, { [field]: reverse ? a : b });
        const res = inferHopEvents(
          [
            { rows: [bakerloo('430', 'At Oxford Circus', 0, { [field]: a })] },
            { rows: [first] },
            { rows: [second] },
            { rows: [bakerloo('430', 'At Piccadilly Circus', 60, { [field]: a })] },
          ],
          { topology },
        );
        expect(res.events).toHaveLength(0);
        expect(res.rejections['ambiguous-id']).toBe(1);
      }

      // Route metadata missing from the first poll and supplied, conflicting, by the second.
      for (const reverse of [false, true]) {
        const bare = bakerloo('431', 'Left Oxford Circus', 30);
        const supplied = bakerloo('431', 'Left Oxford Circus', 30, { [field]: b });
        const res = inferHopEvents(
          [
            { rows: [bakerloo('431', 'At Oxford Circus', 0, { [field]: a })] },
            { rows: [reverse ? supplied : bare] },
            { rows: [reverse ? bare : supplied] },
            { rows: [bakerloo('431', 'At Piccadilly Circus', 60, { [field]: a })] },
          ],
          { topology },
        );
        expect(res.events).toHaveLength(0);
        expect(res.rejections['ambiguous-id'] + res.rejections['route-change']).toBeGreaterThan(0);
      }
    }

    const dlr = (
      vehicleId: string,
      naptanId: string,
      eta: number,
      t: number,
      extra: Record<string, string> = {},
    ): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId,
      naptanId,
      expectedArrival: iso(T0 + eta),
      timestamp: iso(T0 + t),
      ...extra,
    });
    for (const field of ['direction', 'destinationNaptanId'] as const) {
      const [a, b] = field === 'direction' ? ['outbound', 'inbound'] : ['940GZZDLWFE', '940GZZDLBNK'];
      for (const reverse of [false, true]) {
        const bare = dlr('432', '940GZZDLBNK', 15, 0);
        const supplied = dlr('432', '940GZZDLBNK', 15, 0, { [field]: b });
        const conflicting = dlr('432', '940GZZDLSHA', 100, 0, { [field]: a });
        const res = inferHopEvents(
          [
            ...(reverse
              ? [{ rows: [supplied] }, { rows: [bare, conflicting] }]
              : [{ rows: [bare, conflicting] }, { rows: [supplied] }]),
            { rows: [dlr('432', '940GZZDLSHA', 100, 30, { [field]: a })] },
            { rows: [dlr('432', '940GZZDLLIM', 210, 110, { [field]: a })] },
          ],
          { topology },
        );
        expect(res.events).toHaveLength(0);
        expect(res.rejections['ambiguous-id']).toBe(1);
      }
    }
  });

  test('supports dwell from valid departure and between evidence but not from a non-adjacent departure', () => {
    const topology = buildTopologyFromStationSequences();
    const run = (initialLocation: string, vehicleId: string): InferHopEventsResult =>
      inferHopEvents(
        [
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: initialLocation, timestamp: iso(T0) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 60) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId, currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 90) }] },
        ],
        { topology },
      );

    for (const [initial, vehicleId] of [
      ["Left Regent's Park", '433a'],
      ["Between Regent's Park and Oxford Circus", '433b'],
    ] as const) {
      const res = run(initial, vehicleId);
      expect(res.events).toHaveLength(1);
      expect(res.events[0]).toMatchObject({
        from: '940GZZLUOXC',
        to: '940GZZLUPCC',
        runSec: 30,
        dwellSec: 30,
      });
    }

    const nonAdjacent = run('Left Charing Cross', '433c');
    expect(nonAdjacent.events).toHaveLength(1);
    expect(nonAdjacent.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 30 });
    expect(nonAdjacent.events[0].dwellSec).toBeUndefined();
  });

  test('reconciles mixed source timestamps within a poll for location, arrival-only, and unresolved-route paths (B1)', () => {
    const topology = buildTopologyFromStationSequences();

    // Location mode: Poll 3 has t=60 At Piccadilly Circus, Poll 4 mixes t=60 and t=61 At Regent's Park (same read=62).
    const locPoll3: ArrivalPoll = {
      rows: [
        {
          lineId: 'bakerloo',
          vehicleId: '440',
          currentLocation: 'At Piccadilly Circus',
          timestamp: iso(T0 + 60),
          read: iso(T0 + 62),
        },
      ],
    };
    const locPoll4: ArrivalPoll = {
      rows: [
        {
          lineId: 'bakerloo',
          vehicleId: '440',
          currentLocation: "At Regent's Park",
          timestamp: iso(T0 + 60),
          read: iso(T0 + 62),
        },
        {
          lineId: 'bakerloo',
          vehicleId: '440',
          currentLocation: "At Regent's Park",
          timestamp: iso(T0 + 61),
          read: iso(T0 + 62),
        },
      ],
    };
    const locBase: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '440', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '440', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
    ];
    for (const tail of [
      [locPoll3, locPoll4],
      [locPoll4, locPoll3],
      [{ rows: [...locPoll3.rows, ...locPoll4.rows] }],
    ]) {
      const res = inferHopEvents([...locBase, ...tail], { topology });
      expect(res.events).toHaveLength(0);
    }

    // Arrival-only mode: Poll A has Limehouse at 110, Poll B mixes Shadwell at 110 and Limehouse at 111 (same read=112).
    const dlrRow = (
      vehicleId: string,
      naptanId: string,
      eta: number,
      t: number,
      extra: Record<string, string> = {},
    ): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId,
      naptanId,
      expectedArrival: iso(T0 + eta),
      timestamp: iso(T0 + t),
      ...extra,
    });
    const arrPollA: ArrivalPoll = {
      rows: [dlrRow('441', '940GZZDLLIM', 210, 110, { read: iso(T0 + 112) })],
    };
    const arrPollB: ArrivalPoll = {
      rows: [
        dlrRow('441', '940GZZDLSHA', 100, 110, { read: iso(T0 + 112) }),
        dlrRow('441', '940GZZDLLIM', 210, 111, { read: iso(T0 + 112) }),
      ],
    };
    const arrHead: ArrivalPoll[] = [
      { rows: [dlrRow('441', '940GZZDLBNK', 15, 0)] },
      { rows: [dlrRow('441', '940GZZDLSHA', 100, 30)] },
    ];
    const arrTail: ArrivalPoll = {
      rows: [dlrRow('441', '940GZZDLLIM', 210, 140), dlrRow('441', '940GZZDLSHA', 150, 140)],
    };
    for (const mid of [
      [arrPollA, arrPollB],
      [arrPollB, arrPollA],
      [{ rows: [...arrPollA.rows, ...arrPollB.rows] }],
    ]) {
      const res = inferHopEvents([...arrHead, ...mid, arrTail], { topology });
      expect(res.events).toHaveLength(0);
    }

    // Unresolved route evidence embedded at t=110 inside a mixed (110 + 111) poll.
    for (const field of ['direction', 'destinationNaptanId'] as const) {
      const [good, bad] = field === 'direction' ? ['outbound', 'inbound'] : ['940GZZDLWFE', '940GZZDLBNK'];
      const uPollA: ArrivalPoll = {
        rows: [dlrRow('442', '940GZZDLLIM', 210, 110, { [field]: good, read: iso(T0 + 112) })],
      };
      const uPollB: ArrivalPoll = {
        rows: [
          dlrRow('442', '940GZZUNKNOWN', 150, 110, { [field]: bad, read: iso(T0 + 112) }),
          dlrRow('442', '940GZZDLLIM', 210, 111, { [field]: good, read: iso(T0 + 112) }),
        ],
      };
      const uHead: ArrivalPoll[] = [
        { rows: [dlrRow('442', '940GZZDLBNK', 15, 0, { [field]: good })] },
        { rows: [dlrRow('442', '940GZZDLSHA', 100, 30, { [field]: good })] },
      ];
      for (const mid of [
        [uPollA, uPollB],
        [uPollB, uPollA],
        [{ rows: [...uPollA.rows, ...uPollB.rows] }],
      ]) {
        const res = inferHopEvents([...uHead, ...mid], { topology });
        expect(res.events).toHaveLength(0);
      }
    }
  });

  test('does not commit a pending timestamp group on intervening untimed or backwards observations (B2)', () => {
    const topology = buildTopologyFromStationSequences();

    // Location mode: intervening untimed or backwards observation between conflicting t=60 rows.
    for (const awayLoc of ['Approaching Piccadilly Circus', 'Left Oxford Circus']) {
      for (const intervening of [
        { rows: [{ lineId: 'bakerloo', vehicleId: '443', currentLocation: awayLoc }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '443', currentLocation: awayLoc, timestamp: iso(T0 + 45) }] },
      ]) {
        const pcc: ArrivalPoll = {
          rows: [{ lineId: 'bakerloo', vehicleId: '443', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }],
        };
        const rgp: ArrivalPoll = {
          rows: [{ lineId: 'bakerloo', vehicleId: '443', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60) }],
        };
        for (const [first60, second60] of [
          [pcc, rgp],
          [rgp, pcc],
        ]) {
          const res = inferHopEvents(
            [
              { rows: [{ lineId: 'bakerloo', vehicleId: '443', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
              { rows: [{ lineId: 'bakerloo', vehicleId: '443', currentLocation: awayLoc, timestamp: iso(T0 + 30) }] },
              first60,
              intervening,
              second60,
            ],
            { topology },
          );
          expect(res.events).toHaveLength(0);
        }
      }
    }

    // Arrival-only mode: intervening backwards poll in the t=110 split-stop scenario.
    const dlr = (
      vehicleId: string,
      naptanId: string,
      eta: number,
      t?: number,
    ): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId,
      naptanId,
      expectedArrival: iso(T0 + eta),
      ...(t !== undefined ? { timestamp: iso(T0 + t) } : {}),
    });
    const lim110: ArrivalPoll = { rows: [dlr('444', '940GZZDLLIM', 210, 110)] };
    const both110: ArrivalPoll = { rows: [dlr('444', '940GZZDLLIM', 210, 110), dlr('444', '940GZZDLSHA', 100, 110)] };
    for (const [first, second] of [
      [lim110, both110],
      [both110, lim110],
    ]) {
      const res = inferHopEvents(
        [
          { rows: [dlr('444', '940GZZDLBNK', 15, 0)] },
          { rows: [dlr('444', '940GZZDLSHA', 100, 30)] },
          first,
          { rows: [dlr('444', '940GZZDLSHA', 100, 90)] },
          second,
          { rows: [dlr('444', '940GZZDLLIM', 210, 140), dlr('444', '940GZZDLSHA', 150, 140)] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
      expect(res.rejections['backwards-timestamp']).toBe(1);
    }

    // Arrival-only mode: intervening untimed poll between competing Shadwell ETAs at t=30.
    const sha90: ArrivalPoll = { rows: [dlr('445', '940GZZDLSHA', 90, 30)] };
    const sha100: ArrivalPoll = { rows: [dlr('445', '940GZZDLSHA', 100, 30)] };
    const untimedMid: ArrivalPoll = { rows: [dlr('445', '940GZZDLLIM', 210)] };
    for (const [first, second] of [
      [sha90, sha100],
      [sha100, sha90],
    ]) {
      const res = inferHopEvents(
        [
          { rows: [dlr('445', '940GZZDLBNK', 15, 0)] },
          first,
          untimedMid,
          second,
          { rows: [dlr('445', '940GZZDLLIM', 210, 110)] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
    }
  });

  test('rejects incompatible station qualifiers and cross-station suffix variants (B3)', () => {
    const topology = buildTopologyFromStationSequences();
    const bakerloo = createStationNameResolver(topology.get('bakerloo')!);
    const circle = createStationNameResolver(topology.get('circle')!);
    const district = createStationNameResolver(topology.get('district')!);
    const hc = createStationNameResolver(topology.get('hammersmith-city')!);
    const central = createStationNameResolver(topology.get('central')!);
    const jubilee = createStationNameResolver(topology.get('jubilee')!);
    const piccadilly = createStationNameResolver(topology.get('piccadilly')!);

    // Contradictory qualifiers must fail closed.
    expect(bakerloo.resolve('Edgware Road (Circle)')).toBeNull();
    expect(circle.resolve('Edgware Road (Bakerloo Line)')).toBeNull();
    expect(circle.resolve('Hammersmith (District and Piccadilly)')).toBeNull();
    expect(circle.resolve('Aldgate East Underground')).toBeNull();
    expect(circle.resolve('Aldgate East (District Line)')).toBeNull();
    expect(district.resolve('West Hampstead Thameslink Rail Station')).toBeNull();
    expect(hc.resolve('West Hampstead Thameslink Rail Station')).toBeNull();

    // Legitimate spellings remain accepted.
    expect(bakerloo.resolve('Edgware Road')).toBe('940GZZLUERB');
    expect(bakerloo.resolve('Edgware Road (Bakerloo Line)')).toBe('940GZZLUERB');
    expect(circle.resolve('Edgware Road (Circle)')).toBe('940GZZLUERC');
    expect(hc.resolve('Paddington (Suburban)')).toBe('940GZZLUPAH');
    expect(central.resolve("Shepherd's Bush")).toBe('940GZZLUSBC');
    expect(jubilee.resolve('St. John Wood')).toBe('940GZZLUSJW');
    expect(piccadilly.resolve('Heathrow Terminal 1,2,3')).toBe('940GZZLUHRC');

    // End-to-end Bakerloo false run & dwell with Edgware Road (Circle) must produce zero runs/dwell.
    const falseRun = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '446a', currentLocation: 'At Marylebone', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '446a', currentLocation: 'Approaching Edgware Road (Circle)', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '446a', currentLocation: 'At Edgware Road (Circle)', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(falseRun.events).toHaveLength(0);
    expect(falseRun.rejections['unresolved-station']).toBe(2);

    const falseDwell = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '446b', currentLocation: 'Approaching Edgware Road (Circle)', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '446b', currentLocation: 'At Edgware Road', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '446b', currentLocation: 'Left Edgware Road', timestamp: iso(T0 + 60) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '446b', currentLocation: 'At Marylebone', timestamp: iso(T0 + 90) }] },
      ],
      { topology },
    );
    expect(falseDwell.events).toHaveLength(1);
    expect(falseDwell.events[0]).toMatchObject({ from: '940GZZLUERB', to: '940GZZLUMYB', runSec: 30 });
    expect(falseDwell.events[0].dwellSec).toBeUndefined();
  });

  test('rejects contradictory off-line At Platform station IDs on shared tracks while preserving matching ones (B4)', () => {
    const topology = buildTopologyFromStationSequences();

    const checkConflict = (
      lineId: string,
      namedLoc: string,
      approachLoc: string,
      conflictingPlatformId: string,
    ): void => {
      const namedRow = {
        lineId,
        vehicleId: '447',
        currentLocation: namedLoc,
        timestamp: iso(T0 + 60),
      };
      const platformRow = {
        lineId,
        vehicleId: '447',
        naptanId: conflictingPlatformId,
        currentLocation: 'At Platform',
        timestamp: iso(T0 + 60),
      };
      const head: ArrivalPoll[] = [
        { rows: [{ lineId, vehicleId: '447', currentLocation: 'At Liverpool Street', timestamp: iso(T0) }] },
        { rows: [{ lineId, vehicleId: '447', currentLocation: approachLoc, timestamp: iso(T0 + 30) }] },
      ];
      for (const tail of [
        [{ rows: [namedRow] }, { rows: [platformRow] }],
        [{ rows: [platformRow] }, { rows: [namedRow] }],
        [{ rows: [namedRow, platformRow] }],
        [{ rows: [platformRow, namedRow] }],
      ]) {
        const res = inferHopEvents([...head, ...tail], { topology });
        expect(res.events).toHaveLength(0);
        expect(res.rejections['ambiguous-id']).toBe(1);
      }
    };

    // H&C named Aldgate East + off-line Aldgate platform ID
    checkConflict('hammersmith-city', 'At Aldgate East', 'Approaching Aldgate East', '940GZZLUALD');
    // Circle named Aldgate + off-line Aldgate East platform ID
    checkConflict('circle', 'At Aldgate', 'Approaching Aldgate', '940GZZLUADE');

    // Positive control: matching platform ID still produces the hop.
    const matching = inferHopEvents(
      [
        { rows: [{ lineId: 'hammersmith-city', vehicleId: '448', currentLocation: 'At Liverpool Street', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'hammersmith-city', vehicleId: '448', currentLocation: 'Approaching Aldgate East', timestamp: iso(T0 + 30) }] },
        {
          rows: [
            { lineId: 'hammersmith-city', vehicleId: '448', currentLocation: 'At Aldgate East', timestamp: iso(T0 + 60) },
            { lineId: 'hammersmith-city', vehicleId: '448', naptanId: '940GZZLUADE', currentLocation: 'At Platform', timestamp: iso(T0 + 60) },
          ],
        },
      ],
      { topology },
    );
    expect(matching.events).toHaveLength(1);
    expect(matching.events[0]).toMatchObject({ from: '940GZZLULVT', to: '940GZZLUADE', runSec: 30 });
  });

  test('accepts equivalent resolved location spellings across repeated timestamps and ignores replayed discarded backwards timestamps (N1, N3)', () => {
    const topology = buildTopologyFromStationSequences();

    // Equivalent "At X" / "At X Platform 1" and reversed "Between A and B" / "Between B and A" across polls.
    const equiv = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '449', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '449', currentLocation: 'Between Oxford Circus and Piccadilly Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '449', currentLocation: 'Between Piccadilly Circus and Oxford Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '449', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '449', currentLocation: 'At Piccadilly Circus Platform 1', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(equiv.events).toHaveLength(1);
    expect(equiv.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 30 });

    // Replaying a discarded backwards timestamp must stay ignored (location mode).
    const locReplay = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '450', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '450', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 15) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '450', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 15) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '450', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 45) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '450', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 75) }] },
      ],
      { topology },
    );
    expect(locReplay.events).toHaveLength(0);
    expect(locReplay.rejections['backwards-timestamp']).toBe(1);

    // Replaying a discarded backwards timestamp must stay ignored (arrival-only mode).
    const arrReplay = inferHopEvents(
      [
        { rows: [{ lineId: 'dlr', vehicleId: '451', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 45), timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '451', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 25), timestamp: iso(T0 + 15) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '451', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 25), timestamp: iso(T0 + 15) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '451', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 95), timestamp: iso(T0 + 45) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '451', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
      ],
      { topology },
    );
    expect(arrReplay.events).toHaveLength(0);
    expect(arrReplay.rejections['backwards-timestamp']).toBe(1);
  });

  test('reconciles overlapping mixed-timestamp polls identically in every order (location and arrival-only)', () => {
    const topology = buildTopologyFromStationSequences();

    // Location mode: Poll A (t=60,61 PCC) and Poll B (t=60,62 RGP), all read=62.
    const headLoc: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '460', currentLocation: 'At Oxford Circus', timestamp: iso(T0), read: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '460', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30), read: iso(T0 + 30) }] },
    ];
    const pcc60 = { lineId: 'bakerloo', vehicleId: '460', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 62) };
    const pcc61 = { lineId: 'bakerloo', vehicleId: '460', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 61), read: iso(T0 + 62) };
    const rgp60 = { lineId: 'bakerloo', vehicleId: '460', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60), read: iso(T0 + 62) };
    const rgp62 = { lineId: 'bakerloo', vehicleId: '460', currentLocation: "At Regent's Park", timestamp: iso(T0 + 62), read: iso(T0 + 62) };
    const app59 = { lineId: 'bakerloo', vehicleId: '460', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 59), read: iso(T0 + 62) };

    const locArrangements: ArrivalPoll[][] = [
      [{ rows: [pcc60, pcc61] }, { rows: [rgp60, rgp62] }],
      [{ rows: [pcc61, pcc60] }, { rows: [rgp62, rgp60] }],
      [{ rows: [rgp60, rgp62] }, { rows: [pcc60, pcc61] }],
      [{ rows: [rgp62, rgp60] }, { rows: [pcc61, pcc60] }],
      [{ rows: [pcc60, pcc61, rgp60, rgp62] }],
      [{ rows: [rgp62, pcc61, rgp60, pcc60] }],
      // With older t=59 approach in Poll B
      [{ rows: [pcc60, pcc61] }, { rows: [app59, rgp60, rgp62] }],
      [{ rows: [app59, rgp60, rgp62] }, { rows: [pcc60, pcc61] }],
      [{ rows: [app59, pcc60, pcc61, rgp60, rgp62] }],
    ];
    for (const tail of locArrangements) {
      const res = inferHopEvents([...headLoc, ...tail], { topology });
      expect(res.events).toHaveLength(0);
    }

    // Reverse order with "Left Oxford Circus" approach must also emit zero events.
    const leftHead: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '461', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '461', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
    ];
    const lpcc60 = { lineId: 'bakerloo', vehicleId: '461', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 62) };
    const lpcc61 = { lineId: 'bakerloo', vehicleId: '461', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 61), read: iso(T0 + 62) };
    const lrgp60 = { lineId: 'bakerloo', vehicleId: '461', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60), read: iso(T0 + 62) };
    const lrgp62 = { lineId: 'bakerloo', vehicleId: '461', currentLocation: "At Regent's Park", timestamp: iso(T0 + 62), read: iso(T0 + 62) };
    for (const tail of [
      [{ rows: [lpcc60, lpcc61] }, { rows: [lrgp60, lrgp62] }],
      [{ rows: [lrgp60, lrgp62] }, { rows: [lpcc60, lpcc61] }],
      [{ rows: [lrgp60, lpcc61, lpcc60, lrgp62] }],
    ]) {
      const res = inferHopEvents([...leftHead, ...tail], { topology });
      expect(res.events).toHaveLength(0);
    }

    // Arrival-only mode: overlapping mixed-timestamp polls A ([110,111]) and B ([110,112]).
    const dlr = (
      vehicleId: string,
      naptanId: string,
      eta: number,
      t?: number,
      extra?: Partial<ArrivalPoll['rows'][number]>,
    ): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId,
      naptanId,
      expectedArrival: iso(T0 + eta),
      ...(t !== undefined ? { timestamp: iso(T0 + t) } : {}),
      ...extra,
    });
    const dlrHead: ArrivalPoll[] = [
      { rows: [dlr('462', '940GZZDLBNK', 15, 0)] },
      { rows: [dlr('462', '940GZZDLSHA', 100, 30)] },
    ];
    const dlrTail: ArrivalPoll = {
      rows: [dlr('462', '940GZZDLLIM', 210, 140), dlr('462', '940GZZDLSHA', 150, 140)],
    };
    const wfe110 = dlr('462', '940GZZDLWFE', 300, 110, { read: iso(T0 + 112) });
    const lim111 = dlr('462', '940GZZDLLIM', 210, 111, { read: iso(T0 + 112) });
    const sha110 = dlr('462', '940GZZDLSHA', 100, 110, { read: iso(T0 + 112) });
    const lim112 = dlr('462', '940GZZDLLIM', 210, 112, { read: iso(T0 + 112) });
    const can109 = dlr('462', '940GZZDLCAN', 400, 109, { read: iso(T0 + 112) });

    for (const mid of [
      [{ rows: [wfe110, lim111] }, { rows: [sha110, lim112] }],
      [{ rows: [sha110, lim112] }, { rows: [wfe110, lim111] }],
      [{ rows: [wfe110, lim111, sha110, lim112] }],
      [{ rows: [wfe110, lim111] }, { rows: [can109, sha110, lim112] }],
      [{ rows: [can109, sha110, lim112] }, { rows: [wfe110, lim111] }],
      [{ rows: [can109, wfe110, lim111, sha110, lim112] }],
    ]) {
      const res = inferHopEvents([...dlrHead, ...mid, dlrTail], { topology });
      expect(res.events).toHaveLength(0);
    }

    // Arrival-only unresolved-route variant (conflicting unknown stop at t=110 in Poll B).
    const unkConflict = dlr('463', '940GZZUNKNOWN', 100, 110, { direction: 'inbound', read: iso(T0 + 112) });
    const wfe110b = dlr('463', '940GZZDLWFE', 300, 110, { direction: 'outbound', read: iso(T0 + 112) });
    const lim111b = dlr('463', '940GZZDLLIM', 210, 111, { direction: 'outbound', read: iso(T0 + 112) });
    const lim112b = dlr('463', '940GZZDLLIM', 210, 112, { direction: 'outbound', read: iso(T0 + 112) });
    for (const mid of [
      [{ rows: [wfe110b, lim111b] }, { rows: [unkConflict, lim112b] }],
      [{ rows: [unkConflict, lim112b] }, { rows: [wfe110b, lim111b] }],
    ]) {
      const res = inferHopEvents(
        [
          { rows: [dlr('463', '940GZZDLBNK', 15, 0, { direction: 'outbound' })] },
          { rows: [dlr('463', '940GZZDLSHA', 100, 30, { direction: 'outbound' })] },
          ...mid,
          { rows: [dlr('463', '940GZZDLLIM', 210, 140, { direction: 'outbound' })] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
    }

    // Arrival-only poll-fallback variant: Westferry fallback t=110 with explicit t=109 Limehouse, then t=110 Shadwell.
    for (const fallbackPoll of [
      { timestamp: iso(T0 + 110), rows: [dlr('464', '940GZZDLWFE', 300), dlr('464', '940GZZDLLIM', 210, 109)] },
      { receivedAt: (T0 + 110) * 1000, rows: [dlr('464', '940GZZDLWFE', 300), dlr('464', '940GZZDLLIM', 210, 109)] },
    ]) {
      const res = inferHopEvents(
        [
          { rows: [dlr('464', '940GZZDLBNK', 15, 0)] },
          { rows: [dlr('464', '940GZZDLSHA', 100, 30)] },
          fallbackPoll,
          { rows: [dlr('464', '940GZZDLSHA', 100, 110)] },
          { rows: [dlr('464', '940GZZDLLIM', 210, 140), dlr('464', '940GZZDLSHA', 150, 140)] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
    }
  });

  test('preserves monotonic timestamp watermark on backwards rows while keeping valid completed transitions', () => {
    const topology = buildTopologyFromStationSequences();

    // Repeated pending timestamp across backwards t=45 must remain ambiguous in both orders.
    const pcc60: ArrivalPoll = { rows: [{ lineId: 'bakerloo', vehicleId: '470', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] };
    const rgp60: ArrivalPoll = { rows: [{ lineId: 'bakerloo', vehicleId: '470', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60) }] };
    for (const [first60, second60] of [
      [pcc60, rgp60],
      [rgp60, pcc60],
    ]) {
      const res = inferHopEvents(
        [
          first60,
          { rows: [{ lineId: 'bakerloo', vehicleId: '470', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 45) }] },
          second60,
          { rows: [{ lineId: 'bakerloo', vehicleId: '470', currentLocation: 'Approaching Oxford Circus', timestamp: iso(T0 + 90) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId: '470', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 120) }] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
    }

    // DLR competing Bank ETAs at t=0 separated by backwards t=-5 must reject in both orders.
    const bnk15: ArrivalPoll = { rows: [{ lineId: 'dlr', vehicleId: '471', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] };
    const bnk25: ArrivalPoll = { rows: [{ lineId: 'dlr', vehicleId: '471', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 25), timestamp: iso(T0) }] };
    for (const [first0, second0] of [
      [bnk15, bnk25],
      [bnk25, bnk15],
    ]) {
      const res = inferHopEvents(
        [
          first0,
          { rows: [{ lineId: 'dlr', vehicleId: '471', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0 - 5) }] },
          second0,
          { rows: [{ lineId: 'dlr', vehicleId: '471', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'dlr', vehicleId: '471', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
    }

    // Contradictory destination replay (both within-window and after watermark commits) must never emit both OXC->PCC and OXC->RGP.
    const withinWindowReplay = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '472', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '472', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '472', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '472', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 61) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '472', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '472', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 1) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '472', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '472', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(withinWindowReplay.events).toHaveLength(0);

    const postCommitReplay = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '473', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '473', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '473', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '473', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 200) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '473', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '473', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 1) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '473', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '473', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(postCommitReplay.events).toHaveLength(1);
    expect(postCommitReplay.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 30 });

    // Four valid cases that must NOT be over-discarded after a completed 0/30/60 transition:
    const validBase: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '474', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '474', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '474', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
    ];
    // 1. Duplicate t=30 approach
    const validDup30 = inferHopEvents(
      [...validBase, { rows: [{ lineId: 'bakerloo', vehicleId: '474', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] }],
      { topology },
    );
    expect(validDup30.events).toHaveLength(1);
    expect(validDup30.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 30 });

    // 2. Backwards t=45 approach followed by repeated t=60 arrival:
    //    reconciling t=45 inside the reorder window sharpens the arrival bracket to [45, 60] (runSec 37.5).
    const validBack45 = inferHopEvents(
      [
        ...validBase,
        { rows: [{ lineId: 'bakerloo', vehicleId: '474', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 45) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '474', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(validBack45.events).toHaveLength(1);
    expect(validBack45.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 37.5 });

    // 3. Mixed t=30,60,61 poll with consistent arrival evidence
    const validMixed = inferHopEvents(
      [
        ...validBase,
        {
          rows: [
            { lineId: 'bakerloo', vehicleId: '474', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) },
            { lineId: 'bakerloo', vehicleId: '474', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) },
            { lineId: 'bakerloo', vehicleId: '474', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 61) },
          ],
        },
      ],
      { topology },
    );
    expect(validMixed.events).toHaveLength(1);
    expect(validMixed.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 30 });

    // 4. DLR backwards repeat of an earlier Shadwell observation
    const validDlrRepeat = inferHopEvents(
      [
        { rows: [{ lineId: 'dlr', vehicleId: '475', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '475', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '475', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '475', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
      ],
      { topology },
    );
    expect(validDlrRepeat.events).toHaveLength(1);
    expect(validDlrRepeat.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 85 });
  });

  test('detects conflicts between timed and untimed rows in the same poll (location, At Platform, and arrival-only)', () => {
    const topology = buildTopologyFromStationSequences();

    // Location mode: timed At Piccadilly Circus + untimed At Regent's Park
    const timedPcc = { lineId: 'bakerloo', vehicleId: '480', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 62) };
    const untimedRgp = { lineId: 'bakerloo', vehicleId: '480', currentLocation: "At Regent's Park", read: iso(T0 + 62) };
    for (const pair of [
      [timedPcc, untimedRgp],
      [untimedRgp, timedPcc],
    ]) {
      const res = inferHopEvents(
        [
          { rows: [{ lineId: 'bakerloo', vehicleId: '480', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId: '480', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
          { rows: pair },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
    }

    // H&C and Circle: timed named arrival + untimed off-line At Platform row
    for (const [lineId, named, approach, badStop] of [
      ['hammersmith-city', 'At Aldgate East', 'Approaching Aldgate East', '940GZZLUALD'],
      ['circle', 'At Aldgate', 'Approaching Aldgate', '940GZZLUADE'],
    ] as const) {
      const res = inferHopEvents(
        [
          { rows: [{ lineId, vehicleId: '481', currentLocation: 'At Liverpool Street', timestamp: iso(T0) }] },
          { rows: [{ lineId, vehicleId: '481', currentLocation: approach, timestamp: iso(T0 + 30) }] },
          {
            rows: [
              { lineId, vehicleId: '481', currentLocation: named, timestamp: iso(T0 + 60) },
              { lineId, vehicleId: '481', naptanId: badStop, currentLocation: 'At Platform' },
            ],
          },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
    }

    // Arrival-only mode: pending t=110 Limehouse followed by conflicting t=110 unknown + untimed Westferry
    const resArr = inferHopEvents(
      [
        { rows: [{ lineId: 'dlr', vehicleId: '482', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0), direction: 'outbound' }] },
        { rows: [{ lineId: 'dlr', vehicleId: '482', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30), direction: 'outbound' }] },
        { rows: [{ lineId: 'dlr', vehicleId: '482', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110), direction: 'outbound' }] },
        {
          rows: [
            { lineId: 'dlr', vehicleId: '482', naptanId: '940GZZUNKNOWN', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 110), direction: 'inbound' },
            { lineId: 'dlr', vehicleId: '482', naptanId: '940GZZDLWFE', expectedArrival: iso(T0 + 300) },
          ],
        },
      ],
      { topology },
    );
    expect(resArr.events).toHaveLength(0);
    expect(resArr.rejections['ambiguous-id']).toBe(1);
  });

  test('rejects abbreviated cross-station names, dashed/rail-mode qualifiers, and post-platform qualifiers while accepting legitimate qualifiers', () => {
    const topology = buildTopologyFromStationSequences();
    const northern = createStationNameResolver(topology.get('northern')!);
    const circle = createStationNameResolver(topology.get('circle')!);
    const district = createStationNameResolver(topology.get('district')!);
    const bakerloo = createStationNameResolver(topology.get('bakerloo')!);
    const central = createStationNameResolver(topology.get('central')!);
    const hc = createStationNameResolver(topology.get('hammersmith-city')!);
    const jubilee = createStationNameResolver(topology.get('jubilee')!);

    // Six false-positive spellings must all return null.
    expect(northern.resolve('Edgware Rd')).toBeNull();
    expect(northern.resolve('Euston Sq')).toBeNull();
    expect(circle.resolve('Aldgate E.')).toBeNull();
    expect(district.resolve('Paddington (H and C)')).toBeNull();
    expect(bakerloo.resolve('Paddington - H&C')).toBeNull();
    expect(central.resolve('Shepherds Bush Rail Station')).toBeNull();
    expect(central.resolve('Bank North Hall')).toBeNull();

    // Post-platform qualifier bypass must fail closed on both Circle and H&C.
    expect(circle.resolve('Paddington (Suburban) Platform 2 (Bakerloo)')).toBeNull();
    expect(hc.resolve('Paddington (Suburban) Platform 2 (Bakerloo)')).toBeNull();
    expect(circle.resolve('Paddington (Suburban) Platform 2 (District Line)')).toBeNull();
    expect(hc.resolve('Paddington (Suburban) Platform 2 (District Line)')).toBeNull();

    // Paddington (Suburban) positive on H&C & Circle, negative on District & Bakerloo.
    expect(hc.resolve('Paddington (Suburban)')).toBe('940GZZLUPAH');
    expect(circle.resolve('Paddington (Suburban)')).toBe('940GZZLUPAH');
    expect(hc.resolve('Paddington (Suburban) Platform 2')).toBe('940GZZLUPAH');
    expect(district.resolve('Paddington (Suburban)')).toBeNull();
    expect(bakerloo.resolve('Paddington (Suburban)')).toBeNull();

    // Legitimate same-line qualifiers, Underground mode suffix, and track codes must resolve.
    expect(bakerloo.resolve('Oxford Circus (Bakerloo)')).toBe('940GZZLUOXC');
    expect(circle.resolve('Aldgate (Circle)')).toBe('940GZZLUALD');
    expect(district.resolve('Aldgate East (District Line)')).toBe('940GZZLUADE');
    expect(jubilee.resolve('Baker Street (Jubilee Line)')).toBe('940GZZLUBST');
    expect(central.resolve("Shepherd's Bush Underground")).toBe('940GZZLUSBC');
    expect(bakerloo.resolve('Edgware Road (20B-20A)')).toBe('940GZZLUERB');
    expect(hc.resolve('Paddington (Suburban) (20B-20A)')).toBe('940GZZLUPAH');

    // End-to-end false-run guard for Shepherds Bush Rail Station on Central.
    const railRun = inferHopEvents(
      [
        { rows: [{ lineId: 'central', vehicleId: '490', currentLocation: 'At Holland Park', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'central', vehicleId: '490', currentLocation: 'Approaching Shepherds Bush Rail Station', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'central', vehicleId: '490', currentLocation: 'At Shepherds Bush Rail Station', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(railRun.events).toHaveLength(0);
    expect(railRun.rejections['unresolved-station']).toBe(2);
  });

  test('does not collapse rows with whitespace-altered unparseable timestamps in row signatures', () => {
    const topology = buildTopologyFromStationSequences();

    // Arrival-only Bank ETA whitespace variant (both orders, split and combined).
    const validEta = { lineId: 'dlr', vehicleId: '491', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) };
    const spacedEta = { lineId: 'dlr', vehicleId: '491', naptanId: '940GZZDLBNK', expectedArrival: ` ${iso(T0 + 15)}`, timestamp: iso(T0) };
    for (const head of [
      [{ rows: [validEta] }, { rows: [spacedEta] }],
      [{ rows: [spacedEta] }, { rows: [validEta] }],
      [{ rows: [validEta, spacedEta] }],
      [{ rows: [spacedEta, validEta] }],
    ]) {
      const res = inferHopEvents(
        [
          ...head,
          { rows: [{ lineId: 'dlr', vehicleId: '491', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'dlr', vehicleId: '491', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
    }

    // Location mode read-timestamp whitespace variant (both orders).
    const stalePcc = { lineId: 'bakerloo', vehicleId: '492', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 55) };
    const freshRgp = { lineId: 'bakerloo', vehicleId: '492', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60), read: iso(T0 + 62) };
    const spacedRgp = { lineId: 'bakerloo', vehicleId: '492', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60), read: ` ${iso(T0 + 62)}` };
    for (const tail of [
      [{ rows: [stalePcc] }, { rows: [freshRgp] }, { rows: [spacedRgp] }],
      [{ rows: [stalePcc] }, { rows: [spacedRgp] }, { rows: [freshRgp] }],
      [{ rows: [freshRgp] }, { rows: [spacedRgp] }, { rows: [stalePcc] }],
    ]) {
      const res = inferHopEvents(
        [
          { rows: [{ lineId: 'bakerloo', vehicleId: '492', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId: '492', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
          ...tail,
        ],
        { topology },
      );
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
    }
  });

  test('bounds pending row accumulation across thousands of distinct read times and fails closed on overflow', () => {
    const topology = buildTopologyFromStationSequences();

    // 5,000 observations with strictly increasing read times at the same source timestamp
    // must keep memory bounded and still emit the valid hop.
    const inferer = createHopInferer({ topology });
    inferer.pushPoll({
      rows: [{ lineId: 'bakerloo', vehicleId: '495', currentLocation: 'At Oxford Circus', timestamp: iso(T0), read: iso(T0) }],
    });
    inferer.pushPoll({
      rows: [{ lineId: 'bakerloo', vehicleId: '495', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30), read: iso(T0 + 30) }],
    });
    for (let i = 0; i < 5000; i += 1) {
      inferer.pushPoll({
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '495',
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 60),
            read: iso(T0 + 60 + i),
          },
        ],
      });
    }
    const boundedRes = inferer.finish();
    expect(boundedRes.events).toHaveLength(1);
    expect(boundedRes.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 30 });

    // >1,024 distinct unreadable rows at the same timestamp must fail closed as ambiguous-id.
    const overflowInferer = createHopInferer({ topology });
    overflowInferer.pushPoll({
      rows: [{ lineId: 'bakerloo', vehicleId: '496', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }],
    });
    overflowInferer.pushPoll({
      rows: [{ lineId: 'bakerloo', vehicleId: '496', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }],
    });
    for (let i = 0; i < 1100; i += 1) {
      overflowInferer.pushPoll({
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '496',
            naptanId: `STOP_${i}`,
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 60),
          },
        ],
      });
    }
    const overflowRes = overflowInferer.finish();
    expect(overflowRes.events).toHaveLength(0);
    expect(overflowRes.rejections['ambiguous-id']).toBe(1);
  });

  test('reconciles unseen earlier timestamps, disjoint arrival-only clusters, straddling polls, and separate reorderWindowSec', () => {
    const topology = buildTopologyFromStationSequences();

    const permute = <T>(arr: readonly T[]): T[][] => {
      if (arr.length <= 1) return [[...arr]];
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i += 1) {
        const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
        for (const p of permute(rest)) out.push([arr[i], ...p]);
      }
      return out;
    };

    // Location mode: Poll A (t=59,62) vs Poll B (t=60 Regent's Park, 62) in all orders.
    const headLoc: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '501', currentLocation: 'At Oxford Circus', timestamp: iso(T0), read: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '501', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30), read: iso(T0 + 30) }] },
    ];
    const pollLocA: ArrivalPoll = {
      rows: [
        { lineId: 'bakerloo', vehicleId: '501', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 59), read: iso(T0 + 62) },
        { lineId: 'bakerloo', vehicleId: '501', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 62), read: iso(T0 + 62) },
      ],
    };
    const pollLocB: ArrivalPoll = {
      rows: [
        { lineId: 'bakerloo', vehicleId: '501', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60), read: iso(T0 + 62) },
        { lineId: 'bakerloo', vehicleId: '501', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 62), read: iso(T0 + 62) },
      ],
    };
    for (const tail of [
      [pollLocA, pollLocB],
      [pollLocB, pollLocA],
      [{ rows: [...pollLocA.rows, ...pollLocB.rows] }],
    ]) {
      const res = inferHopEvents([...headLoc, ...tail], { topology });
      expect(res.events).toHaveLength(0);
    }

    // Arrival-only mode: 3 overlapping/bridging polls A [111,112], B [109,110], C [110,111]
    // must produce 0 false BNK->SHA hops across ALL 6 poll permutations.
    const dlrRow = (naptanId: string, eta: number, t: number, read: number): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId: '502',
      naptanId,
      expectedArrival: iso(T0 + eta),
      timestamp: iso(T0 + t),
      read: iso(T0 + read),
    });
    const headDlr: ArrivalPoll[] = [
      { rows: [dlrRow('940GZZDLBNK', 15, 0, 0)] },
      { rows: [dlrRow('940GZZDLSHA', 100, 30, 30)] },
    ];
    const pollA: ArrivalPoll = { rows: [dlrRow('940GZZDLLIM', 210, 111, 112), dlrRow('940GZZDLWFE', 300, 112, 112)] };
    const pollB: ArrivalPoll = { rows: [dlrRow('940GZZDLCAN', 400, 109, 112), dlrRow('940GZZDLSHA', 100, 110, 112)] };
    const pollC: ArrivalPoll = { rows: [dlrRow('940GZZDLWFE', 300, 110, 112), dlrRow('940GZZDLLIM', 210, 111, 112)] };
    const finalDlr: ArrivalPoll = { rows: [dlrRow('940GZZDLLIM', 210, 140, 140), dlrRow('940GZZDLSHA', 150, 140, 140)] };
    for (const order of permute([pollA, pollB, pollC])) {
      const res = inferHopEvents([...headDlr, ...order, finalDlr], { topology });
      expect(res.events).toHaveLength(0);
    }

    // Arrival-only straddling poll (committed t=0 + open t=110) must NOT discard open t=110 evidence.
    const straddleRes = inferHopEvents(
      [
        { rows: [dlrRow('940GZZDLBNK', 15, 0, 0)] },
        { rows: [dlrRow('940GZZDLSHA', 100, 30, 30)] },
        { rows: [dlrRow('940GZZDLLIM', 210, 110, 110)] },
        { rows: [dlrRow('940GZZDLCAN', 400, 0, 110), dlrRow('940GZZDLSHA', 100, 110, 110)] },
      ],
      { topology },
    );
    expect(straddleRes.events).toHaveLength(0);

    // Finalization policy (reorderWindowSec) is decoupled from transition maxGapSec:
    // with maxGapSec=30, default reorderWindowSec stays 90 so an observation 40s behind maxSeenTs still reconciles.
    const decoupledRes = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '503', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '503', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 20) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '503', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 40) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '503', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 80) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '503', currentLocation: "At Regent's Park", timestamp: iso(T0 + 40) }] },
      ],
      { topology, maxGapSec: 30 },
    );
    expect(decoupledRes.events).toHaveLength(0);
    expect(decoupledRes.rejections['ambiguous-id']).toBe(1);
  });

  test('preserves valid transitions across harmless identical repeats of pending observations', () => {
    const topology = buildTopologyFromStationSequences();

    // Location mode: OXC 0 -> App PCC 30 -> PCC 60 -> repeat App PCC 30 -> App CHX 90 -> CHX 120
    const locRes = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '504', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '504', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '504', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '504', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '504', currentLocation: 'Approaching Charing Cross', timestamp: iso(T0 + 90) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '504', currentLocation: 'At Charing Cross', timestamp: iso(T0 + 120) }] },
      ],
      { topology },
    );
    expect(locRes.events).toHaveLength(2);
    expect(locRes.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 30 });
    expect(locRes.events[1]).toMatchObject({ from: '940GZZLUPCC', to: '940GZZLUCHX', runSec: 30, dwellSec: 30 });
    expect(locRes.rejections['backwards-timestamp']).toBe(0);

    // Smaller mixed-poll repeat: [OXC 0, App PCC 30] -> duplicate OXC 0 -> PCC 60
    const smallRes = inferHopEvents(
      [
        {
          rows: [
            { lineId: 'bakerloo', vehicleId: '505', currentLocation: 'At Oxford Circus', timestamp: iso(T0) },
            { lineId: 'bakerloo', vehicleId: '505', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) },
          ],
        },
        { rows: [{ lineId: 'bakerloo', vehicleId: '505', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '505', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(smallRes.events).toHaveLength(1);
    expect(smallRes.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 30 });
    expect(smallRes.rejections['backwards-timestamp']).toBe(0);

    // Arrival-only mode: Bank 15@0 -> Shadwell 100@30 -> identical Bank 15@0 -> Limehouse 210@110
    const arrRes = inferHopEvents(
      [
        { rows: [{ lineId: 'dlr', vehicleId: '506', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '506', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '506', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '506', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
      ],
      { topology },
    );
    expect(arrRes.events).toHaveLength(1);
    expect(arrRes.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 85 });
    expect(arrRes.rejections['backwards-timestamp']).toBe(0);
  });

  test('enforces monotonic accepted arrival times to prevent duplicate ETA publication', () => {
    const topology = buildTopologyFromStationSequences();
    const dlr = (vehicleId: string, naptanId: string, eta: number, t: number): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId,
      naptanId,
      expectedArrival: iso(T0 + eta),
      timestamp: iso(T0 + t),
    });

    // Strictly increasing source timestamps replaying an older Bank/Shadwell ETA pair must emit only 1 hop.
    const monoRes = inferHopEvents(
      [
        { rows: [dlr('507', '940GZZDLBNK', 15, 0)] },
        { rows: [dlr('507', '940GZZDLSHA', 75, 30)] },
        { rows: [dlr('507', '940GZZDLLIM', 210, 80)] },
        { rows: [dlr('507', '940GZZDLBNK', 15, 82)] },
        { rows: [dlr('507', '940GZZDLSHA', 75, 90)] },
        { rows: [dlr('507', '940GZZDLLIM', 210, 100)] },
      ],
      { topology },
    );
    expect(monoRes.events).toHaveLength(1);
    expect(monoRes.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 60 });

    // Backwards Bank t=0 replay after t=80 followed by Shadwell/Limehouse replay must also emit only 1 hop.
    const backReplayRes = inferHopEvents(
      [
        { rows: [dlr('508', '940GZZDLBNK', 15, 0)] },
        { rows: [dlr('508', '940GZZDLSHA', 75, 30)] },
        { rows: [dlr('508', '940GZZDLLIM', 210, 80)] },
        { rows: [dlr('508', '940GZZDLBNK', 15, 0)] },
        { rows: [dlr('508', '940GZZDLBNK', 15, 82)] },
        { rows: [dlr('508', '940GZZDLSHA', 75, 90)] },
        { rows: [dlr('508', '940GZZDLLIM', 210, 100)] },
      ],
      { topology },
    );
    expect(backReplayRes.events).toHaveLength(1);
    expect(backReplayRes.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 60 });
  });

  test('persists poison markers for partially timed location conflicts and carries untimed route constraints', () => {
    const topology = buildTopologyFromStationSequences();

    // Poll A (OXC t=0 + untimed At Regent's Park) then Poll B (OXC t=0), B then A, and combined -> all 0 runs.
    const pollA: ArrivalPoll = {
      rows: [
        { lineId: 'bakerloo', vehicleId: '509', currentLocation: 'At Oxford Circus', timestamp: iso(T0) },
        { lineId: 'bakerloo', vehicleId: '509', currentLocation: "At Regent's Park" },
      ],
    };
    const pollB: ArrivalPoll = {
      rows: [{ lineId: 'bakerloo', vehicleId: '509', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }],
    };
    const tail: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '509', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '509', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
    ];
    for (const head of [
      [pollA, pollB],
      [pollB, pollA],
      [{ rows: [...pollA.rows, ...pollB.rows] }],
      [{ rows: [...pollB.rows, ...pollA.rows] }],
    ]) {
      const res = inferHopEvents([...head, ...tail], { topology });
      expect(res.events).toHaveLength(0);
      expect(res.rejections['ambiguous-id']).toBe(1);
    }

    // Untimed inbound direction / conflicting destination next to a timed arrival must reject as route-change.
    for (const untimedRow of [
      { lineId: 'bakerloo', vehicleId: '510', currentLocation: 'At Piccadilly Circus', direction: 'inbound' },
      { lineId: 'bakerloo', vehicleId: '510', currentLocation: 'At Piccadilly Circus', destinationNaptanId: '940GZZLUHAW' },
    ]) {
      const timedRow = { lineId: 'bakerloo', vehicleId: '510', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) };
      for (const finalRows of [
        [timedRow, untimedRow],
        [untimedRow, timedRow],
      ]) {
        const res = inferHopEvents(
          [
            {
              rows: [
                {
                  lineId: 'bakerloo',
                  vehicleId: '510',
                  currentLocation: 'At Oxford Circus',
                  direction: 'outbound',
                  destinationNaptanId: '940GZZLUEAC',
                  timestamp: iso(T0),
                },
              ],
            },
            {
              rows: [
                {
                  lineId: 'bakerloo',
                  vehicleId: '510',
                  currentLocation: 'Approaching Piccadilly Circus',
                  direction: 'outbound',
                  destinationNaptanId: '940GZZLUEAC',
                  timestamp: iso(T0 + 30),
                },
              ],
            },
            { rows: finalRows },
          ],
          { topology },
        );
        expect(res.events).toHaveLength(0);
        expect(res.rejections['route-change']).toBe(1);
      }
    }
  });

  test('uses effective observation timestamps consistently in arrival-only mode and never advances on unresolved-only timestamps', () => {
    const topology = buildTopologyFromStationSequences();
    const head: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: '511', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
      { rows: [{ lineId: 'dlr', vehicleId: '511', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
    ];
    const lim109 = { lineId: 'dlr', vehicleId: '511', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109) };

    // Explicit t=120.001 / 160 and ISO / receivedAt fallbacks must all reject with gap-too-large (0 hops).
    for (const offsetSec of [120.001, 160]) {
      const explicitRes = inferHopEvents(
        [
          ...head,
          { rows: [lim109, { lineId: 'dlr', vehicleId: '511', naptanId: '940GZZDLWFE', expectedArrival: iso(T0 + 300), timestamp: new Date((T0 + offsetSec) * 1000).toISOString() }] },
        ],
        { topology },
      );
      const isoFallbackRes = inferHopEvents(
        [
          ...head,
          { timestamp: new Date((T0 + offsetSec) * 1000).toISOString(), rows: [lim109, { lineId: 'dlr', vehicleId: '511', naptanId: '940GZZDLWFE', expectedArrival: iso(T0 + 300) }] },
        ],
        { topology },
      );
      const receivedAtFallbackRes = inferHopEvents(
        [
          ...head,
          { receivedAt: Math.round((T0 + offsetSec) * 1000), rows: [lim109, { lineId: 'dlr', vehicleId: '511', naptanId: '940GZZDLWFE', expectedArrival: iso(T0 + 300) }] },
        ],
        { topology },
      );
      expect(explicitRes.events).toHaveLength(0);
      expect(isoFallbackRes.events).toHaveLength(0);
      expect(receivedAtFallbackRes.events).toHaveLength(0);
      expect(explicitRes.rejections['gap-too-large']).toBe(1);
      expect(isoFallbackRes.rejections['gap-too-large']).toBe(1);
      expect(receivedAtFallbackRes.rejections['gap-too-large']).toBe(1);
    }

    // Untimed resolved Westferry accompanied ONLY by a timed unresolved row at t=110 must NOT emit a hop.
    const unresolvedOnlyTs = inferHopEvents(
      [
        ...head,
        {
          rows: [
            { lineId: 'dlr', vehicleId: '511', naptanId: '940GZZDLWFE', expectedArrival: iso(T0 + 300) },
            { lineId: 'dlr', vehicleId: '511', naptanId: '940GZZUNKNOWN', expectedArrival: iso(T0 + 350), timestamp: iso(T0 + 110) },
          ],
        },
      ],
      { topology },
    );
    expect(unresolvedOnlyTs.events).toHaveLength(0);
  });

  test('rejects dashed, unparenthesized post-platform, and mixed station qualifiers while preserving Circle Paddington (H&C)', () => {
    const topology = buildTopologyFromStationSequences();
    const circle = createStationNameResolver(topology.get('circle')!);
    const hc = createStationNameResolver(topology.get('hammersmith-city')!);

    const invalidInputs = [
      'Paddington (Suburban) Platform 2 (Bakerloo)',
      'Paddington (Suburban) Platform 2 - Bakerloo',
      'Paddington (Suburban) Plaform 2 - Bakerloo',
      'Paddington (Suburban) P2 - District Line',
      'Paddington (Suburban) heading towards Edgware Road - Bakerloo',
      'Paddington (Suburban) Platform 2 Bakerloo Line',
      'Paddington (Suburban) (H&C and Bakerloo)',
    ];
    for (const input of invalidInputs) {
      expect(circle.resolve(input)).toBeNull();
      expect(hc.resolve(input)).toBeNull();

      // End-to-end run guard on both Circle and H&C.
      for (const lineId of ['circle', 'hammersmith-city'] as const) {
        const res = inferHopEvents(
          [
            { rows: [{ lineId, vehicleId: '512', currentLocation: 'At Royal Oak', timestamp: iso(T0) }] },
            { rows: [{ lineId, vehicleId: '512', currentLocation: `Approaching ${input}`, timestamp: iso(T0 + 30) }] },
            { rows: [{ lineId, vehicleId: '512', currentLocation: `At ${input}`, timestamp: iso(T0 + 60) }] },
          ],
          { topology },
        );
        expect(res.events).toHaveLength(0);
      }
    }

    // Legitimate Circle Paddington (H&C) / (H&C Line) qualifiers must resolve to PAH while plain Paddington stays PAC.
    expect(circle.resolve('Paddington (H&C)')).toBe('940GZZLUPAH');
    expect(circle.resolve('Paddington (H&C Line)')).toBe('940GZZLUPAH');
    expect(circle.resolve('Paddington (H&C Line)-Underground')).toBe('940GZZLUPAH');
    expect(circle.resolve('Paddington')).toBe('940GZZLUPAC');
    expect(circle.resolve('Paddington (Suburban) heading towards Hammersmith')).toBe('940GZZLUPAH');
  });

  test('preserves stale conflicts across all 120 permutations even with >2 stale rows and within-poll pruning', () => {
    const topology = buildTopologyFromStationSequences();

    const permute = <T>(arr: readonly T[]): T[][] => {
      if (arr.length <= 1) return [[...arr]];
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i += 1) {
        const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
        for (const p of permute(rest)) out.push([arr[i], ...p]);
      }
      return out;
    };

    // Location mode: 5 rows at t=60 (two stale agreeing with distinct naptanIds, one stale conflicting,
    // one fresh agreeing, one unreadable agreeing) -> all 120 split & combined permutations must reject.
    const locHead: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '513', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '513', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
    ];
    const locRows = [
      { lineId: 'bakerloo', vehicleId: '513', naptanId: 'A', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 55) },
      { lineId: 'bakerloo', vehicleId: '513', naptanId: 'B', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 55) },
      { lineId: 'bakerloo', vehicleId: '513', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60), read: iso(T0 + 55) },
      { lineId: 'bakerloo', vehicleId: '513', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 62) },
      { lineId: 'bakerloo', vehicleId: '513', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) },
    ];
    for (const perm of permute(locRows)) {
      const splitRes = inferHopEvents([...locHead, ...perm.map((r) => ({ rows: [r] }))], { topology });
      expect(splitRes.events).toHaveLength(0);
      expect(splitRes.rejections['ambiguous-id']).toBe(1);

      const combRes = inferHopEvents([...locHead, { rows: perm }], { topology });
      expect(combRes.events).toHaveLength(0);
      expect(combRes.rejections['ambiguous-id']).toBe(1);
    }

    // Earlier within-poll pruning regression: stale conflict + fresh agreeing in poll 1, unreadable agreeing in poll 2.
    const locPruneRes = inferHopEvents(
      [
        ...locHead,
        { rows: [locRows[2], locRows[3]] },
        { rows: [locRows[4]] },
      ],
      { topology },
    );
    expect(locPruneRes.events).toHaveLength(0);
    expect(locPruneRes.rejections['ambiguous-id']).toBe(1);

    // Arrival-only mode: 5 Bank rows at t=0 -> all 120 split & combined permutations must reject.
    const arrTail: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: '514', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'dlr', vehicleId: '514', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
    ];
    const arrRows = [
      { lineId: 'dlr', vehicleId: '514', naptanId: '940GZZDLBNK', currentLocation: 'A', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0 + 1) },
      { lineId: 'dlr', vehicleId: '514', naptanId: '940GZZDLBNK', currentLocation: 'B', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0 + 1) },
      { lineId: 'dlr', vehicleId: '514', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 25), timestamp: iso(T0), read: iso(T0 + 1) },
      { lineId: 'dlr', vehicleId: '514', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0 + 2) },
      { lineId: 'dlr', vehicleId: '514', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) },
    ];
    for (const perm of permute(arrRows)) {
      const splitRes = inferHopEvents([...perm.map((r) => ({ rows: [r] })), ...arrTail], { topology });
      expect(splitRes.events).toHaveLength(0);
      expect(splitRes.rejections['ambiguous-id']).toBe(1);

      const combRes = inferHopEvents([{ rows: perm }, ...arrTail], { topology });
      expect(combRes.events).toHaveLength(0);
      expect(combRes.rejections['ambiguous-id']).toBe(1);
    }

    // Arrival-only within-poll pruning regression: stale ETA 25 + fresh ETA 15 in poll 1, unreadable ETA 15 in poll 2.
    const arrPruneRes = inferHopEvents(
      [
        { rows: [arrRows[2], arrRows[3]] },
        { rows: [arrRows[4]] },
        ...arrTail,
      ],
      { topology },
    );
    expect(arrPruneRes.events).toHaveLength(0);
    expect(arrPruneRes.rejections['ambiguous-id']).toBe(1);
  });

  test('preserves stale route and effective-timestamp summaries beyond four witnesses when freshness is disabled (B1)', () => {
    const topology = buildTopologyFromStationSequences();
    const permute = <T>(arr: readonly T[]): T[][] => {
      if (arr.length <= 1) return [[...arr]];
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i += 1) {
        const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
        for (const p of permute(rest)) out.push([arr[i], ...p]);
      }
      return out;
    };

    // Location mode: 4 distinct naptanId rows + 5th direction/destination constraint + fresher + unreadable.
    for (const variant of ['dir', 'dest'] as const) {
      const head: ArrivalPoll[] = [
        {
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '601',
              currentLocation: 'At Oxford Circus',
              timestamp: iso(T0),
              ...(variant === 'dir' ? { direction: 'outbound' } : { destinationNaptanId: '940GZZLUEAC' }),
            },
          ],
        },
        {
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '601',
              currentLocation: 'Approaching Piccadilly Circus',
              timestamp: iso(T0 + 30),
              ...(variant === 'dir' ? { direction: 'outbound' } : { destinationNaptanId: '940GZZLUEAC' }),
            },
          ],
        },
      ];
      const arrivalRows: ArrivalPoll['rows'][number][] = [
        { lineId: 'bakerloo', vehicleId: '601', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 55), naptanId: 'X0' },
        { lineId: 'bakerloo', vehicleId: '601', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 55), naptanId: 'X1' },
        { lineId: 'bakerloo', vehicleId: '601', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 55), naptanId: 'X2' },
        { lineId: 'bakerloo', vehicleId: '601', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 55), naptanId: 'X3' },
        {
          lineId: 'bakerloo',
          vehicleId: '601',
          currentLocation: 'At Piccadilly Circus',
          timestamp: iso(T0 + 60),
          read: iso(T0 + 55),
          ...(variant === 'dir' ? { direction: 'inbound' } : { destinationNaptanId: '940GZZLUHAW' }),
        },
        { lineId: 'bakerloo', vehicleId: '601', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60), read: iso(T0 + 62) },
        { lineId: 'bakerloo', vehicleId: '601', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) },
      ];
      // Verify listed order plus 240 evenly sampled permutations (step 21 across 5,040) reject in combined and split forms.
      const perms = permute(arrivalRows);
      expect(perms).toHaveLength(5040);
      for (let i = 0; i < perms.length; i += 21) {
        expect(inferHopEvents([...head, { rows: perms[i] }], { topology }).events).toHaveLength(0);
        expect(
          inferHopEvents([...head, ...perms[i].map((r) => ({ rows: [r] }))], { topology }).events,
        ).toHaveLength(0);
      }
      // Explicitly verify the exact listed order that broke the 4-witness cap.
      expect(inferHopEvents([...head, { rows: arrivalRows }], { topology }).events).toHaveLength(0);
      expect(
        inferHopEvents([...head, ...arrivalRows.map((r) => ({ rows: [r] }))], { topology }).events,
      ).toHaveLength(0);
    }

    // Arrival-only mode: 4 distinct currentLocation rows + 5th direction/destination constraint + fresher + unreadable.
    for (const variant of ['dir', 'dest'] as const) {
      const bnkRows: ArrivalPoll['rows'][number][] = [
        { lineId: 'dlr', vehicleId: '602', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0 + 1), currentLocation: 'X0' },
        { lineId: 'dlr', vehicleId: '602', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0 + 1), currentLocation: 'X1' },
        { lineId: 'dlr', vehicleId: '602', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0 + 1), currentLocation: 'X2' },
        { lineId: 'dlr', vehicleId: '602', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0 + 1), currentLocation: 'X3' },
        {
          lineId: 'dlr',
          vehicleId: '602',
          naptanId: '940GZZDLBNK',
          expectedArrival: iso(T0 + 15),
          timestamp: iso(T0),
          read: iso(T0 + 1),
          ...(variant === 'dir' ? { direction: 'inbound' } : { destinationNaptanId: '940GZZDLBEC' }),
        },
        { lineId: 'dlr', vehicleId: '602', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0 + 2) },
        { lineId: 'dlr', vehicleId: '602', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) },
      ];
      const tail: ArrivalPoll[] = [
        {
          rows: [
            {
              lineId: 'dlr',
              vehicleId: '602',
              naptanId: '940GZZDLSHA',
              expectedArrival: iso(T0 + 100),
              timestamp: iso(T0 + 30),
              ...(variant === 'dir' ? { direction: 'outbound' } : { destinationNaptanId: '940GZZDLLEW' }),
            },
          ],
        },
        {
          rows: [
            {
              lineId: 'dlr',
              vehicleId: '602',
              naptanId: '940GZZDLLIM',
              expectedArrival: iso(T0 + 210),
              timestamp: iso(T0 + 110),
              ...(variant === 'dir' ? { direction: 'outbound' } : { destinationNaptanId: '940GZZDLLEW' }),
            },
          ],
        },
      ];
      expect(inferHopEvents([{ rows: bnkRows }, ...tail], { topology }).events).toHaveLength(0);
      expect(
        inferHopEvents([...bnkRows.map((r) => ({ rows: [r] })), ...tail], { topology }).events,
      ).toHaveLength(0);
    }

    // Arrival-only effective timestamp: 5th row carries t=160 (130s gap > maxGapSec=90).
    const effHead: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
      { rows: [{ lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
    ];
    const effRows: ArrivalPoll['rows'][number][] = [
      { lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 111), currentLocation: 'X0' },
      { lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 111), currentLocation: 'X1' },
      { lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 111), currentLocation: 'X2' },
      { lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 111), currentLocation: 'X3' },
      { lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 160), read: iso(T0 + 111) },
      { lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 165) },
      { lineId: 'dlr', vehicleId: '603', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109) },
    ];
    const effRes = inferHopEvents([...effHead, { rows: effRows }], { topology });
    expect(effRes.events).toHaveLength(0);
    expect(effRes.rejections['gap-too-large']).toBe(1);
  });

  test('reconciles arrival-cluster bounds when an unreadable row reactivates a stale timestamp (B2)', () => {
    const topology = buildTopologyFromStationSequences();
    const permute = <T>(arr: readonly T[]): T[][] => {
      if (arr.length <= 1) return [[...arr]];
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i += 1) {
        const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
        for (const p of permute(rest)) out.push([arr[i], ...p]);
      }
      return out;
    };

    const head: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: '604', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
      { rows: [{ lineId: 'dlr', vehicleId: '604', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
    ];
    const fin: ArrivalPoll = {
      rows: [
        { lineId: 'dlr', vehicleId: '604', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 140) },
        { lineId: 'dlr', vehicleId: '604', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 150), timestamp: iso(T0 + 140) },
      ],
    };
    const rA1 = { lineId: 'dlr', vehicleId: '604', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 112) };
    const rA2 = { lineId: 'dlr', vehicleId: '604', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110), read: iso(T0 + 111) };
    const rB = { lineId: 'dlr', vehicleId: '604', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109) };
    const rC = { lineId: 'dlr', vehicleId: '604', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 110), read: iso(T0 + 112) };

    for (const aRows of [[rA1, rA2], [rA2, rA1]]) {
      for (const order of permute<ArrivalPoll>([{ rows: aRows }, { rows: [rB] }, { rows: [rC] }])) {
        expect(inferHopEvents([...head, ...order, fin], { topology }).events).toHaveLength(0);
      }
    }
    for (const comb of permute([rA1, rA2, rB, rC])) {
      expect(inferHopEvents([...head, { rows: comb }, fin], { topology }).events).toHaveLength(0);
    }
  });

  test('rejects unseen timestamps outside reorderWindowSec, validates reorderWindowSec, and bounds descending input (B3)', () => {
    const topology = buildTopologyFromStationSequences();

    // Location mode: PCC 1000 -> OXC 0 -> App PCC 30 -> PCC 60 must emit 0 events.
    const locRes = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '605', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 1000) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '605', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '605', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '605', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(locRes.events).toHaveLength(0);

    // Arrival-only mode: LIM 210@1000 -> BNK 15@0 -> SHA 100@30 -> LIM 210@110 must emit 0 events.
    const arrRes = inferHopEvents(
      [
        { rows: [{ lineId: 'dlr', vehicleId: '606', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 1000) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '606', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '606', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'dlr', vehicleId: '606', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
      ],
      { topology },
    );
    expect(arrRes.events).toHaveLength(0);

    // Explicit reorderWindowSec: 0 rejects an unseen observation 1ms behind maxSeenTs.
    const zeroLoc = inferHopEvents(
      [
        { rows: [{ lineId: 'bakerloo', vehicleId: '607', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
        { rows: [{ lineId: 'bakerloo', vehicleId: '607', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 59.999) }] },
      ],
      { topology, reorderWindowSec: 0 },
    );
    expect(zeroLoc.rejections['backwards-timestamp']).toBe(1);

    // Descending timestamps stay bounded and reject everything beyond reorderWindowSec.
    const descLoc = createHopInferer({ topology });
    const descArr = createHopInferer({ topology });
    for (let i = 0; i < 2000; i += 1) {
      descLoc.pushPoll({
        rows: [{ lineId: 'bakerloo', vehicleId: '608', currentLocation: 'At Oxford Circus', timestamp: iso(T0 - i) }],
      });
      descArr.pushPoll({
        rows: [{ lineId: 'dlr', vehicleId: '608', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0 - i) }],
      });
    }
    const descLocRes = descLoc.finish();
    const descArrRes = descArr.finish();
    expect(descLocRes.events).toHaveLength(0);
    expect(descArrRes.events).toHaveLength(0);
    expect(descLocRes.rejections['backwards-timestamp']).toBe(1999);
    expect(descArrRes.rejections['backwards-timestamp']).toBe(1999);

    // Invalid reorderWindowSec values are rejected upfront.
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => createHopInferer({ topology, reorderWindowSec: bad })).toThrow(RangeError);
    }
  });

  test('preserves valid transitions across consistent overlapping and bridged polls inside the window (B4)', () => {
    const topology = buildTopologyFromStationSequences();
    const permute = <T>(arr: readonly T[]): T[][] => {
      if (arr.length <= 1) return [[...arr]];
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i += 1) {
        const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
        for (const p of permute(rest)) out.push([arr[i], ...p]);
      }
      return out;
    };

    // Location mode: A={0,2}, B={1,2} and A={0,2}, B={1}
    const oxc = (t: number): ArrivalPoll['rows'][number] => ({
      lineId: 'bakerloo',
      vehicleId: '609',
      currentLocation: 'At Oxford Circus',
      timestamp: iso(T0 + t),
      read: iso(T0 + 2),
    });
    const locTail: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '609', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '609', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
    ];
    for (const aRows of [[oxc(0), oxc(2)], [oxc(2), oxc(0)]]) {
      for (const bRows of [[oxc(1), oxc(2)], [oxc(2), oxc(1)]]) {
        for (const order of [[{ rows: aRows }, { rows: bRows }], [{ rows: bRows }, { rows: aRows }]]) {
          const res = inferHopEvents([...order, ...locTail], { topology });
          expect(res.events).toHaveLength(1);
          expect(res.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 29 });
        }
      }
    }
    for (const order of [
      [{ rows: [oxc(0), oxc(2)] }, { rows: [oxc(1)] }],
      [{ rows: [oxc(1)] }, { rows: [oxc(0), oxc(2)] }],
    ]) {
      const res = inferHopEvents([...order, ...locTail], { topology });
      expect(res.events).toHaveLength(1);
      expect(res.events[0]).toMatchObject({ from: '940GZZLUOXC', to: '940GZZLUPCC', runSec: 29 });
    }

    // Arrival-only mode: A={2,3}, B={0,1}, C={1,2} in all 6 split orders and combined permutations.
    const bnk = (t: number): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId: '610',
      naptanId: '940GZZDLBNK',
      expectedArrival: iso(T0 + 15),
      timestamp: iso(T0 + t),
      read: iso(T0 + 3),
    });
    const arrTail: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: '610', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'dlr', vehicleId: '610', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
    ];
    for (const order of permute([[bnk(2), bnk(3)], [bnk(0), bnk(1)], [bnk(1), bnk(2)]])) {
      const res = inferHopEvents([...order.map((rows) => ({ rows })), ...arrTail], { topology });
      expect(res.events).toHaveLength(1);
      expect(res.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 85 });
    }
    for (const comb of permute([bnk(2), bnk(3), bnk(0), bnk(1), bnk(1), bnk(2)])) {
      const res = inferHopEvents([{ rows: comb }, ...arrTail], { topology });
      expect(res.events).toHaveLength(1);
      expect(res.events[0]).toMatchObject({ from: '940GZZDLBNK', to: '940GZZDLSHA', runSec: 85 });
    }
  });

  test('does not let fresher untimed locations inherit stale timestamps to fabricate transitions (B5)', () => {
    const topology = buildTopologyFromStationSequences();
    const head: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '611', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '611', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
    ];
    const untimedPcc = { lineId: 'bakerloo', vehicleId: '611', currentLocation: 'At Piccadilly Circus', read: iso(T0 + 62) };

    for (const staleTimed of [
      { lineId: 'bakerloo', vehicleId: '611', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60), read: iso(T0 + 55) },
      { lineId: 'bakerloo', vehicleId: '611', currentLocation: 'Mystery Siding', timestamp: iso(T0 + 60), read: iso(T0 + 55) },
      { lineId: 'bakerloo', vehicleId: '611', currentLocation: 'At Platform', naptanId: '940GZZLURGP', timestamp: iso(T0 + 60), read: iso(T0 + 55) },
    ]) {
      for (const pair of [[staleTimed, untimedPcc], [untimedPcc, staleTimed]]) {
        expect(inferHopEvents([...head, { rows: pair }], { topology }).events).toHaveLength(0);
      }
    }

    // Stronger 3-poll repro: every timed row is Regent's Park, every hop location is untimed.
    const p1 = [
      { lineId: 'bakerloo', vehicleId: '612', currentLocation: "At Regent's Park", timestamp: iso(T0), read: iso(T0) },
      { lineId: 'bakerloo', vehicleId: '612', currentLocation: 'At Oxford Circus', read: iso(T0 + 1) },
    ];
    const p2 = [
      { lineId: 'bakerloo', vehicleId: '612', currentLocation: "At Regent's Park", timestamp: iso(T0 + 30), read: iso(T0 + 30) },
      { lineId: 'bakerloo', vehicleId: '612', currentLocation: 'Approaching Piccadilly Circus', read: iso(T0 + 31) },
    ];
    const p3 = [
      { lineId: 'bakerloo', vehicleId: '612', currentLocation: "At Regent's Park", timestamp: iso(T0 + 60), read: iso(T0 + 60) },
      { lineId: 'bakerloo', vehicleId: '612', currentLocation: 'At Piccadilly Circus', read: iso(T0 + 61) },
    ];
    for (const r1 of [p1, [p1[1], p1[0]]]) {
      for (const r2 of [p2, [p2[1], p2[0]]]) {
        for (const r3 of [p3, [p3[1], p3[0]]]) {
          expect(inferHopEvents([{ rows: r1 }, { rows: r2 }, { rows: r3 }], { topology }).events).toHaveLength(0);
        }
      }
    }
  });

  test('rejects heading/separator/concatenated incompatible station qualifiers (B6) and resolves Circle post-platform H&C qualifiers (N1)', () => {
    const topology = buildTopologyFromStationSequences();
    const circle = createStationNameResolver(topology.get('circle')!);
    const hc = createStationNameResolver(topology.get('hammersmith-city')!);

    const b6Suffixes = [
      'heading towards Edgware Road-Bakerloo',
      'heading towards Edgware Road–Bakerloo',
      'heading towards Edgware Road -Bakerloo',
      'heading towards Edgware Road - Bakerloo (20B-20A)',
      'heading towards Edgware Road / District Line',
      'heading towards Edgware Road, Bakerloo Line',
      'Platform 2 BakerlooLine',
      'heading towards Platform 2 BakerlooLine',
    ];

    for (const suffix of b6Suffixes) {
      const station = `Paddington (Suburban) ${suffix}`;
      expect(circle.resolve(station)).toBeNull();
      expect(hc.resolve(station)).toBeNull();

      for (const lineId of ['circle', 'hammersmith-city'] as const) {
        const runRes = inferHopEvents(
          [
            { rows: [{ lineId, vehicleId: '613', currentLocation: 'At Royal Oak', timestamp: iso(T0) }] },
            { rows: [{ lineId, vehicleId: '613', currentLocation: `Approaching ${station}`, timestamp: iso(T0 + 30) }] },
            { rows: [{ lineId, vehicleId: '613', currentLocation: `At ${station}`, timestamp: iso(T0 + 60) }] },
          ],
          { topology },
        );
        expect(runRes.events).toHaveLength(0);

        const dwellRes = inferHopEvents(
          [
            { rows: [{ lineId, vehicleId: '614', currentLocation: `Approaching ${station}`, timestamp: iso(T0) }] },
            { rows: [{ lineId, vehicleId: '614', currentLocation: 'At Paddington (Suburban)', timestamp: iso(T0 + 30) }] },
            { rows: [{ lineId, vehicleId: '614', currentLocation: 'Left Paddington (Suburban)', timestamp: iso(T0 + 60) }] },
            { rows: [{ lineId, vehicleId: '614', currentLocation: 'At Royal Oak', timestamp: iso(T0 + 90) }] },
          ],
          { topology },
        );
        expect(dwellRes.events).toHaveLength(1);
        expect(dwellRes.events[0].dwellSec).toBeUndefined();
      }
    }

    // N1: Legitimate Circle post-platform H&C qualifiers resolve to PAH while plain Paddington stays PAC.
    for (const q of [
      'Paddington Platform 2 (H&C)',
      'Paddington Platform 2 - H&C',
      'Paddington Platform 2 H&C Line',
    ]) {
      expect(circle.resolve(q)).toBe('940GZZLUPAH');
      expect(hc.resolve(q)).toBe('940GZZLUPAH');
    }
    expect(circle.resolve('Paddington')).toBe('940GZZLUPAC');
    expect(circle.resolve('Paddington (Suburban) heading towards Hammersmith')).toBe('940GZZLUPAH');
  });
  test('reconciles cross-cluster suppressed arrival timestamps when an unreadable row arrives separately', () => {
    const topology = buildTopologyFromStationSequences();
    const permute = <T>(arr: readonly T[]): T[][] => {
      if (arr.length <= 1) return [[...arr]];
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i += 1) {
        const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
        for (const p of permute(rest)) out.push([arr[i], ...p]);
      }
      return out;
    };

    const head: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: '701', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
      { rows: [{ lineId: 'dlr', vehicleId: '701', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
    ];

    // 1. Minimal cross-cluster conflict: Poll A suppresses t=110 (ETA 225) via fresher t=109 (ETA 210);
    //    Poll B arrives with unreadable t=110 (ETA 210).
    const a1: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '701', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 112),
    };
    const a2: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '701', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 225), timestamp: iso(T0 + 110), read: iso(T0 + 111),
    };
    const b1: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '701', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110),
    };
    for (const aRows of [[a1, a2], [a2, a1]]) {
      expect(inferHopEvents([...head, { rows: aRows }, { rows: [b1] }], { topology }).events).toHaveLength(0);
      expect(inferHopEvents([...head, { rows: [b1] }, { rows: aRows }], { topology }).events).toHaveLength(0);
    }
    for (const perm of permute([a1, a2, b1])) {
      expect(inferHopEvents([...head, { rows: perm }], { topology }).events).toHaveLength(0);
    }

    // 2. Suppressed t=110 with separate SHA@110 cluster: all 12 split arrangements and 24 combined permutations emit 0 hops.
    const rA1: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '702', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 112),
    };
    const rA2: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '702', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110), read: iso(T0 + 111),
    };
    const rB: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '702', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110),
    };
    const rC: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '702', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 110), read: iso(T0 + 112),
    };
    const head2: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: '702', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
      { rows: [{ lineId: 'dlr', vehicleId: '702', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
    ];
    const tail2: ArrivalPoll = {
      rows: [
        { lineId: 'dlr', vehicleId: '702', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 140) },
        { lineId: 'dlr', vehicleId: '702', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 150), timestamp: iso(T0 + 140) },
      ],
    };
    for (const aRows of [[rA1, rA2], [rA2, rA1]]) {
      const polls: ArrivalPoll[] = [{ rows: aRows }, { rows: [rB] }, { rows: [rC] }];
      for (const order of permute(polls)) {
        expect(inferHopEvents([...head2, ...order, tail2], { topology }).events).toHaveLength(0);
      }
    }
    for (const perm of permute([rA1, rA2, rB, rC])) {
      expect(inferHopEvents([...head2, { rows: perm }, tail2], { topology }).events).toHaveLength(0);
    }

    // 3. Suppressed t=160 (excessive gap) reactivated by unreadable row at t=160.
    const gA1: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '703', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 109), read: iso(T0 + 112),
    };
    const gA2: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '703', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 160), read: iso(T0 + 111),
    };
    const gB: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '703', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 160),
    };
    const head3: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: '703', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
      { rows: [{ lineId: 'dlr', vehicleId: '703', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
    ];
    for (const aRows of [[gA1, gA2], [gA2, gA1]]) {
      expect(inferHopEvents([...head3, { rows: aRows }, { rows: [gB] }], { topology }).events).toHaveLength(0);
      expect(inferHopEvents([...head3, { rows: [gB] }, { rows: aRows }], { topology }).events).toHaveLength(0);
    }
    for (const perm of permute([gA1, gA2, gB])) {
      expect(inferHopEvents([...head3, { rows: perm }], { topology }).events).toHaveLength(0);
    }
  });

  test('enforces reorder admission on raw arrival timestamps before freshness pruning', () => {
    const topology = buildTopologyFromStationSequences();
    const basePolls = (vid: string): ArrivalPoll[] => [
      { rows: [{ lineId: 'dlr', vehicleId: vid, naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
      { rows: [{ lineId: 'dlr', vehicleId: vid, naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'dlr', vehicleId: vid, naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) }] },
    ];

    // Default 90s window: stale t=0 and t=19.999 rows must be rejected at admission rather than
    // entering the unreadable t=110 bucket and turning a valid hop into an excessive gap.
    for (const staleTs of [0, 19.999]) {
      const fresh: ArrivalPoll['rows'][number] = {
        lineId: 'dlr', vehicleId: '710', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110), read: iso(T0 + 112),
      };
      const stale: ArrivalPoll['rows'][number] = {
        lineId: 'dlr', vehicleId: '710', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + staleTs), read: iso(T0 + 1),
      };
      for (const rows of [[fresh, stale], [stale, fresh]]) {
        const res = inferHopEvents([...basePolls('710'), { rows }], { topology });
        expect(res.events).toHaveLength(1);
        expect(res.events[0].runSec).toBe(85);
        expect(res.rejections['backwards-timestamp']).toBe(1);
        expect(res.rejections['gap-too-large']).toBe(0);
      }
    }

    // Explicit reorderWindowSec: 0: stale t=109.999 row with conflicting ETA must be filtered at admission.
    const freshZero: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '711', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110), read: iso(T0 + 112),
    };
    const staleZero: ArrivalPoll['rows'][number] = {
      lineId: 'dlr', vehicleId: '711', naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 220), timestamp: iso(T0 + 109.999), read: iso(T0 + 1),
    };
    for (const rows of [[freshZero, staleZero], [staleZero, freshZero]]) {
      const res = inferHopEvents([...basePolls('711'), { rows }], { topology, reorderWindowSec: 0 });
      expect(res.events).toHaveLength(1);
      expect(res.events[0].runSec).toBe(85);
      expect(res.rejections['backwards-timestamp']).toBe(1);
      expect(res.rejections['ambiguous-id']).toBe(0);
    }
  });

  test('preserves exact fractional reorderWindowSec boundaries in both inference modes', () => {
    const topology = buildTopologyFromStationSequences();
    const epochBase = 1795444000;
    const isoAt = (offsetSec: number): string => new Date(Math.round((epochBase + offsetSec) * 1000)).toISOString();

    for (const { windowSec, insideLag, exactLag, outsideLag } of [
      { windowSec: 0.2, insideLag: 0.199, exactLag: 0.2, outsideLag: 0.201 },
      { windowSec: 0.29, insideLag: 0.289, exactLag: 0.29, outsideLag: 0.291 },
      { windowSec: 90.002, insideLag: 90.001, exactLag: 90.002, outsideLag: 90.003 },
    ]) {
      const runLoc = (lag: number): ReturnType<typeof inferHopEvents> =>
        inferHopEvents(
          [
            { rows: [{ lineId: 'bakerloo', vehicleId: '720', currentLocation: 'At Oxford Circus', timestamp: isoAt(0) }] },
            { rows: [{ lineId: 'bakerloo', vehicleId: '720', currentLocation: 'Approaching Piccadilly Circus', timestamp: isoAt(30) }] },
            { rows: [{ lineId: 'bakerloo', vehicleId: '720', currentLocation: 'At Piccadilly Circus', timestamp: isoAt(60) }] },
            { rows: [{ lineId: 'bakerloo', vehicleId: '720', currentLocation: 'At Piccadilly Circus', timestamp: isoAt(60 + lag) }] },
            { rows: [{ lineId: 'bakerloo', vehicleId: '720', currentLocation: "At Regent's Park", timestamp: isoAt(60) }] },
          ],
          { topology, reorderWindowSec: windowSec },
        );

      const runArr = (lag: number): ReturnType<typeof inferHopEvents> =>
        inferHopEvents(
          [
            { rows: [{ lineId: 'dlr', vehicleId: '721', naptanId: '940GZZDLBNK', expectedArrival: isoAt(15), timestamp: isoAt(0) }] },
            { rows: [{ lineId: 'dlr', vehicleId: '721', naptanId: '940GZZDLSHA', expectedArrival: isoAt(100), timestamp: isoAt(30) }] },
            { rows: [{ lineId: 'dlr', vehicleId: '721', naptanId: '940GZZDLLIM', expectedArrival: isoAt(210), timestamp: isoAt(110) }] },
            { rows: [{ lineId: 'dlr', vehicleId: '721', naptanId: '940GZZDLSHA', expectedArrival: isoAt(150), timestamp: isoAt(110 + lag) }] },
            { rows: [{ lineId: 'dlr', vehicleId: '721', naptanId: '940GZZDLSHA', expectedArrival: isoAt(100), timestamp: isoAt(110) }] },
          ],
          { topology, reorderWindowSec: windowSec },
        );

      expect(runLoc(insideLag).events).toHaveLength(0);
      expect(runLoc(exactLag).events).toHaveLength(0);
      expect(runLoc(outsideLag).events).toHaveLength(1);

      expect(runArr(insideLag).events).toHaveLength(0);
      expect(runArr(exactLag).events).toHaveLength(0);
      expect(runArr(outsideLag).events).toHaveLength(1);
    }
  });

  test('does not defer a genuine backwards reset when a later poll extends the open location span', () => {
    const topology = buildTopologyFromStationSequences();
    const prefix: ArrivalPoll[] = [
      { rows: [{ lineId: 'bakerloo', vehicleId: '730', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + 30) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '730', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 60) }] },
      { rows: [{ lineId: 'bakerloo', vehicleId: '730', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 45) }] },
    ];
    const dupDep: ArrivalPoll['rows'][number] = {
      lineId: 'bakerloo', vehicleId: '730', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 60),
    };
    const appPcc: ArrivalPoll['rows'][number] = {
      lineId: 'bakerloo', vehicleId: '730', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 75),
    };
    const arrPcc: ArrivalPoll['rows'][number] = {
      lineId: 'bakerloo', vehicleId: '730', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 90),
    };

    for (const finalRows of [
      [dupDep, arrPcc],
      [arrPcc, dupDep],
      [dupDep, appPcc, arrPcc],
      [arrPcc, appPcc, dupDep],
    ]) {
      const res = inferHopEvents([...prefix, { rows: finalRows }], { topology });
      expect(res.events).toHaveLength(0);
      expect(res.rejections['backwards-timestamp']).toBe(1);
    }
  });

  test('rejects punctuated/bracketed/parenthesised heading qualifiers while preserving comma-separated headings', () => {
    const topology = buildTopologyFromStationSequences();
    const circle = createStationNameResolver(topology.get('circle')!);
    const hc = createStationNameResolver(topology.get('hammersmith-city')!);
    const bakerloo = createStationNameResolver(topology.get('bakerloo')!);

    const base = 'Paddington (Suburban) heading towards Edgware Road';
    const invalidSuffixes = [
      ',Bakerloo',
      '; Bakerloo',
      ': Bakerloo',
      ' | Bakerloo',
      '\u2010Bakerloo',
      '\u2011Bakerloo',
      '\u2212Bakerloo',
      ' - Bakerloo (H&C)',
      ' - Bakerloo (Platform 2)',
      ' - Bakerloo (20B\u201320A)',
      ' - Bakerloo (20B-20A).',
      ' / District (20B-20A),',
      ' [Bakerloo]',
    ];
    for (const suffix of invalidSuffixes) {
      const query = `${base}${suffix}`;
      expect(circle.resolve(query)).toBeNull();
      expect(hc.resolve(query)).toBeNull();

      for (const lineId of ['circle', 'hammersmith-city'] as const) {
        const runRes = inferHopEvents(
          [
            { rows: [{ lineId, vehicleId: '740', currentLocation: 'At Royal Oak', timestamp: iso(T0) }] },
            { rows: [{ lineId, vehicleId: '740', currentLocation: `Approaching ${query}`, timestamp: iso(T0 + 30) }] },
            { rows: [{ lineId, vehicleId: '740', currentLocation: `At ${query}`, timestamp: iso(T0 + 60) }] },
          ],
          { topology },
        );
        expect(runRes.events).toHaveLength(0);

        const dwellRes = inferHopEvents(
          [
            { rows: [{ lineId, vehicleId: '741', currentLocation: `Approaching ${query}`, timestamp: iso(T0) }] },
            { rows: [{ lineId, vehicleId: '741', currentLocation: 'At Paddington (Suburban)', timestamp: iso(T0 + 30) }] },
            { rows: [{ lineId, vehicleId: '741', currentLocation: 'Left Paddington (Suburban)', timestamp: iso(T0 + 60) }] },
            { rows: [{ lineId, vehicleId: '741', currentLocation: 'At Royal Oak', timestamp: iso(T0 + 90) }] },
          ],
          { topology },
        );
        expect(dwellRes.events).toHaveLength(1);
        expect(dwellRes.events[0].dwellSec).toBeUndefined();
      }
    }

    // Positive comma-separated headings must remain valid and preserve station identity.
    expect(bakerloo.resolve('Oxford Circus heading towards Piccadilly Circus')).toBe('940GZZLUOXC');
    expect(bakerloo.resolve('Oxford Circus, heading towards Piccadilly Circus')).toBe('940GZZLUOXC');
    expect(bakerloo.resolve('Oxford Circus Platform 2, heading towards Piccadilly Circus')).toBe('940GZZLUOXC');
    expect(circle.resolve('Royal Oak heading towards Hammersmith')).toBe('940GZZLURYO');
    expect(circle.resolve('Royal Oak, heading towards Hammersmith')).toBe('940GZZLURYO');
    expect(circle.resolve('Paddington heading towards Hammersmith')).toBe('940GZZLUPAC');
    expect(circle.resolve('Paddington, heading towards Hammersmith')).toBe('940GZZLUPAC');
    expect(circle.resolve('Paddington (Suburban) heading towards Hammersmith')).toBe('940GZZLUPAH');

    for (const origin of [
      'Oxford Circus, heading towards Piccadilly Circus',
      'Oxford Circus Platform 2, heading towards Piccadilly Circus',
    ]) {
      const res = inferHopEvents(
        [
          { rows: [{ lineId: 'bakerloo', vehicleId: '742', currentLocation: `At ${origin}`, timestamp: iso(T0) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId: '742', currentLocation: 'Approaching Piccadilly Circus', timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId: 'bakerloo', vehicleId: '742', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 60) }] },
        ],
        { topology },
      );
      expect(res.events).toHaveLength(1);
    }

    const ryoRes = inferHopEvents(
      [
        { rows: [{ lineId: 'circle', vehicleId: '743', currentLocation: 'At Paddington (Suburban)', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'circle', vehicleId: '743', currentLocation: 'Approaching Royal Oak, heading towards Hammersmith', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'circle', vehicleId: '743', currentLocation: 'At Royal Oak, heading towards Hammersmith', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(ryoRes.events).toHaveLength(1);

    // Circle Paddington, heading towards Hammersmith resolves to PAC (not adjacent to Royal Oak -> 0 events).
    const pacRes = inferHopEvents(
      [
        { rows: [{ lineId: 'circle', vehicleId: '744', currentLocation: 'At Royal Oak', timestamp: iso(T0) }] },
        { rows: [{ lineId: 'circle', vehicleId: '744', currentLocation: 'Approaching Paddington, heading towards Hammersmith', timestamp: iso(T0 + 30) }] },
        { rows: [{ lineId: 'circle', vehicleId: '744', currentLocation: 'At Paddington, heading towards Hammersmith', timestamp: iso(T0 + 60) }] },
      ],
      { topology },
    );
    expect(pacRes.events).toHaveLength(0);
  });

  test('keeps continuously bridged spans bounded without quadratic growth', () => {
    const topology = buildTopologyFromStationSequences();
    const locInferer = createHopInferer({ topology });
    const arrInferer = createHopInferer({ topology });

    locInferer.pushPoll({
      rows: [{ lineId: 'bakerloo', vehicleId: '750', currentLocation: 'At Oxford Circus', timestamp: iso(T0), read: iso(T0) }],
    });
    arrInferer.pushPoll({
      rows: [{ lineId: 'dlr', vehicleId: '751', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0), read: iso(T0) }],
    });

    let peakRetainedIds = 0;
    for (let i = 1; i < 2000; i += 1) {
      locInferer.pushPoll({
        rows: [{ lineId: 'bakerloo', vehicleId: '750', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + i), read: iso(T0 + i) }],
      });
      locInferer.pushPoll({
        rows: [
          { lineId: 'bakerloo', vehicleId: '750', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + i - 1), read: iso(T0 + i) },
          { lineId: 'bakerloo', vehicleId: '750', currentLocation: 'At Oxford Circus', timestamp: iso(T0 + i), read: iso(T0 + i) },
        ],
      });
      arrInferer.pushPoll({
        rows: [{ lineId: 'dlr', vehicleId: '751', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0 + i), read: iso(T0 + i) }],
      });
      arrInferer.pushPoll({
        rows: [
          { lineId: 'dlr', vehicleId: '751', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0 + i - 1), read: iso(T0 + i) },
          { lineId: 'dlr', vehicleId: '751', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0 + i), read: iso(T0 + i) },
        ],
      });
      peakRetainedIds = Math.max(
        peakRetainedIds,
        countRetainedBackwardsIds(locInferer),
        countRetainedBackwardsIds(arrInferer),
      );
    }

    expect(peakRetainedIds).toBe(0);
    const locOut = locInferer.finish();
    const arrOut = arrInferer.finish();
    expect(locOut.rejections['backwards-timestamp']).toBe(0);
    expect(arrOut.rejections['backwards-timestamp']).toBe(0);
  });

  test('keeps suppressed arrival timestamps reconcilable until their own reorder deadline (round 11 B1)', () => {
    const topology = buildTopologyFromStationSequences();
    const row = (
      vehicleId: string,
      naptanId: string,
      eta: number,
      t: number,
      read?: number,
    ): ArrivalPoll['rows'][number] => {
      const r: ArrivalPoll['rows'][number] = {
        lineId: 'dlr',
        vehicleId,
        naptanId,
        expectedArrival: iso(T0 + eta),
        timestamp: iso(T0 + t),
      };
      if (read !== undefined) r.read = iso(T0 + read);
      return r;
    };
    const head = (v: string): ArrivalPoll[] => [
      { rows: [row(v, '940GZZDLBNK', 15, 0)] },
      { rows: [row(v, '940GZZDLSHA', 100, 30)] },
    ];
    const cases: Array<{ c: number; options: { topology: typeof topology; reorderWindowSec?: number } }> = [
      { c: 200, options: { topology } },
      { c: 199.001, options: { topology } },
      { c: 110, options: { topology, reorderWindowSec: 0 } },
    ];
    for (const { c, options } of cases) {
      for (const reverseA of [false, true]) {
        const v = 'r11b1';
        const a1 = row(v, '940GZZDLLIM', 210, 109, 112);
        const a2 = row(v, '940GZZDLLIM', 225, 110, 111);
        const aRows = reverseA ? [a2, a1] : [a1, a2];
        const cPoll: ArrivalPoll = { rows: [row(v, '940GZZDLWFE', 300, c)] };
        const bPoll: ArrivalPoll = { rows: [row(v, '940GZZDLLIM', 210, 110)] };
        expect(inferHopEvents([...head(v), { rows: aRows }, cPoll, bPoll], options).events).toHaveLength(0);
        expect(inferHopEvents([...head(v), { rows: aRows }, bPoll, cPoll], options).events).toHaveLength(0);
      }
    }
  });

  test('retains suppressed timed arrival evidence when fresher rows are all untimed (round 11 B2)', () => {
    const topology = buildTopologyFromStationSequences();
    const v = 'r11b2';
    const head: ArrivalPoll[] = [
      { rows: [{ lineId: 'dlr', vehicleId: v, naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0) }] },
      { rows: [{ lineId: 'dlr', vehicleId: v, naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + 30) }] },
    ];
    const a1 = { lineId: 'dlr', vehicleId: v, naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 225), timestamp: iso(T0 + 110), read: iso(T0 + 111) };
    const a2 = { lineId: 'dlr', vehicleId: v, naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), read: iso(T0 + 112) };
    const b = { lineId: 'dlr', vehicleId: v, naptanId: '940GZZDLLIM', expectedArrival: iso(T0 + 210), timestamp: iso(T0 + 110) };
    for (const aRows of [[a1, a2], [a2, a1]]) {
      expect(inferHopEvents([...head, { rows: aRows }, { rows: [b] }], { topology }).events).toHaveLength(0);
      expect(inferHopEvents([...head, { rows: [b] }, { rows: aRows }], { topology }).events).toHaveLength(0);
      expect(inferHopEvents([...head, { rows: aRows }], { topology }).events).toHaveLength(0);
    }
    expect(inferHopEvents([...head, { rows: [a1, a2, b] }], { topology }).events).toHaveLength(0);
  });

  test('drops inadmissible location rows before the mixed timed/untimed consistency check (round 11 B3)', () => {
    const topology = buildTopologyFromStationSequences();
    const permute = <T>(arr: readonly T[]): T[][] => {
      if (arr.length <= 1) return [[...arr]];
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i += 1) {
        const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
        for (const p of permute(rest)) out.push([arr[i], ...p]);
      }
      return out;
    };
    const loc = (currentLocation: string, t: number | null): ArrivalPoll['rows'][number] => {
      const r: ArrivalPoll['rows'][number] = { lineId: 'bakerloo', vehicleId: 'r11b3', currentLocation };
      if (t !== null) r.timestamp = iso(T0 + t);
      return r;
    };
    const head: ArrivalPoll[] = [
      { rows: [loc('At Oxford Circus', 0)] },
      { rows: [loc('Approaching Piccadilly Circus', 30)] },
      { rows: [loc('At Piccadilly Circus', 60)] },
    ];
    const pcc = loc('At Piccadilly Circus', 60);
    const untimed = loc('At Piccadilly Circus', null);
    for (const [window, oldTs] of [[0, 0], [0, 59.999], [30, 29.999], [90, -30.001], [120, -60.001]] as const) {
      const old = loc("At Regent's Park", oldTs);
      for (const perm of permute([old, pcc, untimed])) {
        const res = inferHopEvents([...head, { rows: perm }], { topology, reorderWindowSec: window });
        expect(res.events).toHaveLength(1);
        expect(res.events[0].runSec).toBe(30);
      }
    }
  });

  test('accepts transition gaps exactly on a fractional maxGapSec boundary in both modes (round 11 B4)', () => {
    const topology = buildTopologyFromStationSequences();
    const loc = (currentLocation: string, t: number): ArrivalPoll['rows'][number] => ({
      lineId: 'bakerloo',
      vehicleId: 'r11b4l',
      currentLocation,
      timestamp: iso(T0 + t),
    });
    const arr = (naptanId: string, eta: number, t: number): ArrivalPoll['rows'][number] => ({
      lineId: 'dlr',
      vehicleId: 'r11b4a',
      naptanId,
      expectedArrival: iso(T0 + eta),
      timestamp: iso(T0 + t),
    });
    const cases = [
      [30.2, 30.199, 1],
      [30.2, 30.2, 1],
      [30.2, 30.201, 0],
      [30.002, 30.001, 1],
      [30.002, 30.002, 1],
      [30.002, 30.003, 0],
      [30, 30, 1],
    ] as const;
    for (const [maxGapSec, gap, expected] of cases) {
      const location = inferHopEvents(
        [
          { rows: [loc('At Oxford Circus', 0)] },
          { rows: [loc('Approaching Piccadilly Circus', gap)] },
          { rows: [loc('At Piccadilly Circus', gap + 30)] },
        ],
        { topology, maxGapSec },
      );
      const arrival = inferHopEvents(
        [
          { rows: [arr('940GZZDLBNK', 15, 0)] },
          { rows: [arr('940GZZDLSHA', 50, gap)] },
          { rows: [arr('940GZZDLLIM', 210, gap + 30)] },
        ],
        { topology, maxGapSec },
      );
      expect(location.events).toHaveLength(expected);
      expect(arrival.events).toHaveLength(expected);
    }
  });

  test('inspects every heading fragment after the destination and rejects nested or fullwidth qualifiers (round 11 B5)', () => {
    const topology = buildTopologyFromStationSequences();
    const circle = createStationNameResolver(topology.get('circle')!);
    const hc = createStationNameResolver(topology.get('hammersmith-city')!);
    const base = 'Paddington (Suburban) heading towards Edgware Road';
    const suffixes = [
      ' - Bakerloo, Platform 2',
      ' - Bakerloo / Platform 2',
      ' - Bakerloo, eastbound',
      ' - Bakerloo - Eastbound',
      ' - Bakerloo | P2',
      ' - Bakerloo, via Baker Street',
      ' (via (H&C) Bakerloo)',
      ' ((H&C) Bakerloo)',
      ' [[H&C] Bakerloo]',
      ' - Bakerloo (via (H&C))',
      '\uFF0CBakerloo',
      ' - \uFF22\uFF41\uFF4B\uFF45\uFF52\uFF4C\uFF4F\uFF4F',
    ];
    for (const suffix of suffixes) {
      const query = `${base}${suffix}`;
      expect(circle.resolve(query)).toBeNull();
      expect(hc.resolve(query)).toBeNull();
      for (const lineId of ['circle', 'hammersmith-city'] as const) {
        const incoming = inferHopEvents(
          [
            { rows: [{ lineId, vehicleId: 'r11b5', currentLocation: 'At Royal Oak', timestamp: iso(T0) }] },
            { rows: [{ lineId, vehicleId: 'r11b5', currentLocation: `Approaching ${query}`, timestamp: iso(T0 + 30) }] },
            { rows: [{ lineId, vehicleId: 'r11b5', currentLocation: `At ${query}`, timestamp: iso(T0 + 60) }] },
          ],
          { topology },
        );
        expect(incoming.events).toHaveLength(0);
        const outgoing = inferHopEvents(
          [
            { rows: [{ lineId, vehicleId: 'r11b5d', currentLocation: `Approaching ${query}`, timestamp: iso(T0) }] },
            { rows: [{ lineId, vehicleId: 'r11b5d', currentLocation: 'At Paddington (Suburban)', timestamp: iso(T0 + 30) }] },
            { rows: [{ lineId, vehicleId: 'r11b5d', currentLocation: 'Left Paddington (Suburban)', timestamp: iso(T0 + 60) }] },
            { rows: [{ lineId, vehicleId: 'r11b5d', currentLocation: 'At Royal Oak', timestamp: iso(T0 + 90) }] },
          ],
          { topology },
        );
        expect(outgoing.events).toHaveLength(1);
        expect(outgoing.events[0].dwellSec).toBeUndefined();
      }
    }
    // Benign trailing fragments after the destination keep the station identity.
    expect(circle.resolve(`${base}, Platform 2`)).toBe('940GZZLUPAH');
    expect(circle.resolve(`${base}, eastbound`)).toBe('940GZZLUPAH');
    expect(circle.resolve('Paddington (Suburban) heading towards Harrow-on-the-Hill, Platform 2')).toBe('940GZZLUPAH');
  });

  test('keeps bracketed station disambiguators instead of stripping them as qualifiers (round 11 B6)', () => {
    const topology = buildTopologyFromStationSequences();
    const circle = createStationNameResolver(topology.get('circle')!);
    const hc = createStationNameResolver(topology.get('hammersmith-city')!);
    const district = createStationNameResolver(topology.get('district')!);
    const bakerloo = createStationNameResolver(topology.get('bakerloo')!);
    expect(circle.resolve('Aldgate [East]')).toBeNull();
    expect(circle.resolve('Aldgate [East] Platform 2')).toBeNull();
    expect(district.resolve('Paddington [Suburban]')).toBeNull();
    expect(bakerloo.resolve('Paddington [Suburban]')).toBeNull();
    expect(district.resolve('Aldgate [East]')).toBe('940GZZLUADE');
    expect(hc.resolve('Aldgate [East]')).toBe('940GZZLUADE');
    expect(circle.resolve('Paddington [Suburban]')).toBe('940GZZLUPAH');
    expect(circle.resolve('Paddington [Suburban] heading towards Hammersmith')).toBe('940GZZLUPAH');
    expect(circle.resolve('Paddington [Suburban], heading towards Hammersmith')).toBe('940GZZLUPAH');
    expect(circle.resolve('Paddington [H&C]')).toBe('940GZZLUPAH');

    const run = (lineId: string, origin: string, query: string): number =>
      inferHopEvents(
        [
          { rows: [{ lineId, vehicleId: 'r11b6', currentLocation: `At ${origin}`, timestamp: iso(T0) }] },
          { rows: [{ lineId, vehicleId: 'r11b6', currentLocation: `Approaching ${query}`, timestamp: iso(T0 + 30) }] },
          { rows: [{ lineId, vehicleId: 'r11b6', currentLocation: `At ${query}`, timestamp: iso(T0 + 60) }] },
        ],
        { topology },
      ).events.length;
    expect(run('circle', 'Liverpool Street', 'Aldgate [East]')).toBe(0);
    expect(run('circle', 'Liverpool Street', 'Aldgate [East] Platform 2')).toBe(0);
    expect(run('district', 'Edgware Road', 'Paddington [Suburban]')).toBe(0);
    expect(run('bakerloo', 'Edgware Road', 'Paddington [Suburban]')).toBe(0);
    expect(run('circle', 'Royal Oak', 'Paddington [Suburban] heading towards Hammersmith')).toBe(1);
    expect(run('circle', 'Royal Oak', 'Paddington [Suburban], heading towards Hammersmith')).toBe(1);
  });

  test('keeps suppressed-cluster forward ingestion near-linear when unreadable stops differ (round 11 B7)', () => {
    const topology = buildTopologyFromStationSequences();
    const build = (n: number): ArrivalPoll[] =>
      Array.from({ length: n }, (_, i) => ({
        rows: [
          { lineId: 'dlr', vehicleId: 'r11b7', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0 + (2 * i) / 1000), read: iso(T0 + 40) },
          { lineId: 'dlr', vehicleId: 'r11b7', naptanId: '940GZZDLBNK', expectedArrival: iso(T0 + 15), timestamp: iso(T0 + (2 * i + 1) / 1000), read: iso(T0 + 39) },
          { lineId: 'dlr', vehicleId: 'r11b7', naptanId: '940GZZDLSHA', expectedArrival: iso(T0 + 100), timestamp: iso(T0 + (2 * i) / 1000) },
        ],
      }));
    const ingest = (polls: ArrivalPoll[]): number => {
      const inferer = createHopInferer({ topology });
      const start = performance.now();
      for (const poll of polls) inferer.pushPoll(poll);
      const elapsed = performance.now() - start;
      const res = inferer.finish();
      expect(res.events).toHaveLength(0);
      expect(res.rejections['backwards-timestamp']).toBe(0);
      return elapsed;
    };
    ingest(build(2000));
    const elapsed = ingest(build(16000));
    // Quadratic scanning took several seconds at this size; indexed lookup stays well below this bound.
    expect(elapsed).toBeLessThan(2500);
  });

  test('finalizes pending backwards resets without rescanning them at every group (round 11 B8)', () => {
    const topology = buildTopologyFromStationSequences();
    const n = 16000;
    const inferer = createHopInferer({ topology });
    inferer.pushPoll({
      rows: Array.from({ length: n }, (_, i) => ({
        lineId: 'bakerloo',
        vehicleId: 'r11b8',
        currentLocation: 'At Oxford Circus',
        timestamp: iso(T0 + (n + i) / 1000),
      })),
    });
    for (let i = 0; i < n; i += 1) {
      inferer.pushPoll({
        rows: [{
          lineId: 'bakerloo',
          vehicleId: 'r11b8',
          currentLocation: 'At Oxford Circus',
          timestamp: iso(T0 + i / 1000),
        }],
      });
    }
    const start = performance.now();
    const res = inferer.finish();
    const elapsed = performance.now() - start;
    expect(res.events).toHaveLength(0);
    expect(res.rejections['backwards-timestamp']).toBe(n);
    // Full pending-map scans at every group took seconds at this size.
    expect(elapsed).toBeLessThan(1500);
  });

  test('validates maxGapSec as a finite non-negative number', () => {
    const topology = buildTopologyFromStationSequences();
    for (const invalid of [Number.NaN, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => createHopInferer({ topology, maxGapSec: invalid })).toThrow(RangeError);
      expect(() => inferHopEvents([], { topology, maxGapSec: invalid })).toThrow(RangeError);
    }
    expect(() => createHopInferer({ topology, maxGapSec: 0 })).not.toThrow();
  });
});

describe('script/buildRunTimes — deduplication and invalid-input guards', () => {
  test('deduplicates repeated, overlapping, and symlinked --in paths without double-counting', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'tfl-ts-runtimes-dedup-'));
    try {
      const lines = [
        {
          receivedAt: T0 * 1000,
          rows: [{ lineId: 'bakerloo', vehicleId: '501', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }],
        },
        {
          receivedAt: (T0 + 30) * 1000,
          rows: [{ lineId: 'bakerloo', vehicleId: '501', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }],
        },
        {
          receivedAt: (T0 + 90) * 1000,
          rows: [{ lineId: 'bakerloo', vehicleId: '501', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 90) }],
        },
      ].map((obj) => JSON.stringify(obj));

      const dataDir = path.join(tmpDir, 'data');
      const plainFile = path.join(dataDir, '01.ndjson');
      const symlinkFile = path.join(tmpDir, 'alias.ndjson');
      const outFile = path.join(tmpDir, 'out', 'runTimes.ts');

      execFileSync('mkdir', ['-p', dataDir]);
      writeFileSync(plainFile, lines.join('\n') + '\n', 'utf8');
      symlinkSync(plainFile, symlinkFile);

      const repoRoot = path.resolve(__dirname, '../..');
      const tsNodeBin = path.join(repoRoot, 'node_modules', '.bin', 'ts-node');
      const scriptPath = path.join(repoRoot, 'script', 'buildRunTimes.ts');

      const stdout = execFileSync(
        tsNodeBin,
        [
          scriptPath,
          '--in',
          plainFile,
          '--in',
          plainFile,
          '--in',
          dataDir,
          '--in',
          symlinkFile,
          '--out',
          outFile,
          '--min-samples',
          '1',
          '--generated-at',
          '2026-12-23T00:00:00.000Z',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );

      expect(stdout).toContain('files=1');
      expect(stdout).toContain('events=1');
      const generated = readFileSync(outFile, 'utf8');
      expect(generated).toContain('"n": 1');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('refuses to overwrite existing output when input contains no valid poll records', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'tfl-ts-runtimes-invalid-'));
    try {
      const badFile = path.join(tmpDir, 'invalid.ndjson');
      const outFile = path.join(tmpDir, 'runTimes.ts');
      const sentinel = '// existing bundled table sentinel\n';

      writeFileSync(badFile, '{"notRows": true}\n{"stillNoRows": 123}\n', 'utf8');
      writeFileSync(outFile, sentinel, 'utf8');

      const repoRoot = path.resolve(__dirname, '../..');
      const tsNodeBin = path.join(repoRoot, 'node_modules', '.bin', 'ts-node');
      const scriptPath = path.join(repoRoot, 'script', 'buildRunTimes.ts');

      const run = spawnSync(
        tsNodeBin,
        [scriptPath, '--in', badFile, '--out', outFile],
        { cwd: repoRoot, encoding: 'utf8' },
      );

      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('No valid poll records');
      expect(readFileSync(outFile, 'utf8')).toBe(sentinel);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('orders chronologically named symlinks by their own names, not their targets', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'tfl-ts-runtimes-symlink-order-'));
    try {
      const first = [
        { receivedAt: T0 * 1000, rows: [{ lineId: 'bakerloo', vehicleId: '502', currentLocation: 'At Oxford Circus', timestamp: iso(T0) }] },
        { receivedAt: (T0 + 30) * 1000, rows: [{ lineId: 'bakerloo', vehicleId: '502', currentLocation: 'Left Oxford Circus', timestamp: iso(T0 + 30) }] },
      ];
      const second = [
        { receivedAt: (T0 + 90) * 1000, rows: [{ lineId: 'bakerloo', vehicleId: '502', currentLocation: 'At Piccadilly Circus', timestamp: iso(T0 + 90) }] },
      ];
      const toNdjson = (items: object[]): string => items.map((obj) => JSON.stringify(obj)).join('\n') + '\n';

      mkdirSync(path.join(tmpDir, 'z'));
      mkdirSync(path.join(tmpDir, 'a'));
      const linksDir = path.join(tmpDir, 'links');
      mkdirSync(linksDir);
      writeFileSync(path.join(tmpDir, 'z', 'first.ndjson'), toNdjson(first), 'utf8');
      writeFileSync(path.join(tmpDir, 'a', 'second.ndjson'), toNdjson(second), 'utf8');
      symlinkSync(path.join('..', 'z', 'first.ndjson'), path.join(linksDir, '01.ndjson'));
      symlinkSync(path.join('..', 'a', 'second.ndjson'), path.join(linksDir, '02.ndjson'));

      const outFile = path.join(tmpDir, 'out', 'runTimes.ts');
      const repoRoot = path.resolve(__dirname, '../..');
      const stdout = execFileSync(
        path.join(repoRoot, 'node_modules', '.bin', 'ts-node'),
        [
          path.join(repoRoot, 'script', 'buildRunTimes.ts'),
          '--in',
          linksDir,
          '--out',
          outFile,
          '--min-samples',
          '1',
          '--generated-at',
          '2026-12-23T00:00:00.000Z',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );

      expect(stdout).toContain('files=2');
      expect(stdout).toContain('events=1');
      expect(readFileSync(outFile, 'utf8')).toContain('"940GZZLUOXC>940GZZLUPCC"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
