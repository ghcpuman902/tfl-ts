import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  DEFAULT_MAX_GAP_SEC,
  DEFAULT_MIN_SAMPLES,
  aggregateHopEvents,
  buildTopologyFromStationSequences,
  createHopInferer,
  createStationNameResolver,
  inferHopEvents,
  parseCurrentLocation,
  percentile,
} from '../learn';
import type {
  ArrivalPoll,
  ArrivalRow,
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
    extra: Record<string, string> = {}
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
          {
            lineId: 'bakerloo',
            vehicleId: '',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
          },
          {
            lineId: 'bakerloo',
            vehicleId: '000',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
          },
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
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '251',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '251',
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 60),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '251',
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 45),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '251',
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 90),
          },
        ],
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
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '252',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '252',
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        // Gap of 91s from T0+30 to T0+121
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '252',
            currentLocation: 'At Piccadilly Circus',
            timestamp: iso(T0 + 121),
          },
        ],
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
          {
            lineId: 'bakerloo',
            vehicleId: '255',
            currentLocation: 'At Oxford Circus',
            timestamp: iso(T0),
          },
          {
            lineId: 'dlr',
            vehicleId: '103',
            naptanId: '940GZZDLBNK',
            expectedArrival: iso(T0 + 10),
            timestamp: iso(T0),
          },
          {
            lineId: 'dlr',
            vehicleId: '103',
            naptanId: '940GZZDLLIM',
            expectedArrival: iso(T0 + 80),
            timestamp: iso(T0),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '255',
            currentLocation: 'Left Oxford Circus',
            timestamp: iso(T0 + 30),
          },
          // Bank disappeared -> lastArrival = Bank
          {
            lineId: 'dlr',
            vehicleId: '103',
            naptanId: '940GZZDLLIM',
            expectedArrival: iso(T0 + 80),
            timestamp: iso(T0 + 30),
          },
          {
            lineId: 'dlr',
            vehicleId: '103',
            naptanId: '940GZZDLSHA',
            expectedArrival: iso(T0 + 250),
            timestamp: iso(T0 + 30),
          },
        ],
      },
      {
        rows: [
          {
            lineId: 'bakerloo',
            vehicleId: '255',
            currentLocation: 'At Charing Cross',
            timestamp: iso(T0 + 90),
          },
          // Limehouse disappeared right after Bank -> Bank -> Limehouse is non-adjacent
          {
            lineId: 'dlr',
            vehicleId: '103',
            naptanId: '940GZZDLSHA',
            expectedArrival: iso(T0 + 250),
            timestamp: iso(T0 + 90),
          },
        ],
      },
    ];

    const res = inferHopEvents(polls, { topology });
    expect(res.events).toHaveLength(0);
    expect(res.rejections['non-adjacent-hop']).toBe(2);
  });
});

describe('inferHopEvents — Circle Paddington stations', () => {
  // Recorded Circle vehicle 215 at the Baker Street stop, polls of 23 Nov 2026.
  const recorded = (
    timestamp: string,
    read: string,
    currentLocation: string,
    timeToStation: number
  ): ArrivalPoll => ({
    rows: [
      {
        lineId: 'circle',
        vehicleId: '215',
        naptanId: '940GZZLUBST',
        direction: 'outbound',
        destinationNaptanId: '940GZZLUERC',
        currentLocation,
        timeToStation,
        timestamp,
        read,
      },
    ],
  });
  const atSuburban = recorded(
    '2026-11-23T14:28:16.2026414Z',
    '2026-11-23T14:28:09.13Z',
    'At Paddington (Suburban) Platform 16',
    290
  );
  const between1 = recorded(
    '2026-11-23T14:29:05.4212531Z',
    '2026-11-23T14:29:08.605Z',
    'Between Paddington and Edgware Road',
    242
  );
  const between2 = recorded(
    '2026-11-23T14:30:04.2755723Z',
    '2026-11-23T14:30:08.747Z',
    'Between Paddington and Edgware Road',
    183
  );
  const atEdgwareRoad = recorded(
    '2026-11-23T14:30:34.0465216Z',
    '2026-11-23T14:31:13.611Z',
    'At Edgware Road Platform 1',
    153
  );

  test('matches plain "Paddington" to the Paddington beside the known origin', () => {
    const res = inferHopEvents([atSuburban, between1, between2, atEdgwareRoad]);
    expect(res.events.map((e) => [e.from, e.to, Number(e.runSec.toFixed(3))])).toEqual([
      ['940GZZLUPAH', '940GZZLUERC', 98.349],
    ]);
    expect(res.rejections['ambiguous-id']).toBe(0);
  });

  test('keeps plain "Paddington" as 940GZZLUPAC when the origin is beside it', () => {
    const circle = (sec: number, currentLocation: string): ArrivalPoll => ({
      rows: [
        {
          lineId: 'circle',
          vehicleId: '216',
          naptanId: '940GZZLUBWT',
          currentLocation,
          timestamp: iso(T0 + sec),
        },
      ],
    });
    const res = inferHopEvents([
      circle(0, 'At Bayswater Platform 1'),
      circle(30, 'Between Bayswater and Paddington'),
      circle(80, 'At Paddington Platform 1'),
      circle(110, 'Between Paddington and Edgware Road'),
      circle(170, 'At Edgware Road Platform 1'),
    ]);
    expect(res.events.map((e) => [e.from, e.to])).toEqual([
      ['940GZZLUBWT', '940GZZLUPAC'],
      ['940GZZLUPAC', '940GZZLUERC'],
    ]);
  });
});

describe('inferHopEvents — Hammersmith & City Paddington platforms', () => {
  // Recorded location formats of a Circle/District train calling at Paddington platforms 1/2,
  // which appear under hammersmith-city, followed by the run to Edgware Road.
  const hc = (sec: number, currentLocation: string): ArrivalPoll => ({
    rows: [
      {
        lineId: 'hammersmith-city',
        vehicleId: '073',
        naptanId: '940GZZLUERC',
        currentLocation,
        timestamp: iso(T0 + sec),
      },
    ],
  });
  const toEdgwareRoad = [
    hc(30, 'Between Paddington and Edgware Road'),
    hc(60, 'Between Paddington and Edgware Road'),
    hc(90, 'Approaching Edgware Road Platform 2'),
    hc(120, 'At Platform'),
  ];

  test.each(['At Paddington Platform 1', 'At Paddington Platform 2'])(
    'does not take "%s" as Paddington (H&C Line)',
    (atPaddington) => {
      const res = inferHopEvents([hc(0, atPaddington), ...toEdgwareRoad]);
      expect(res.events).toEqual([]);
      expect(res.rejections['unresolved-station']).toBe(1);
    }
  );

  test.each(['At Paddington (Suburban) Platform 15', 'At Paddington (Suburban) Platform 16'])(
    'still learns the run from "%s" to Edgware Road',
    (atPaddington) => {
      const res = inferHopEvents([hc(0, atPaddington), ...toEdgwareRoad]);
      expect(res.events.map((e) => [e.from, e.to])).toEqual([['940GZZLUPAH', '940GZZLUERC']]);
    }
  );
});

describe('platform-qualified stations', () => {
  const topology = buildTopologyFromStationSequences();

  test.each([
    ['hammersmith-city', 'Hammersmith Platform 1', '940GZZLUHSC'],
    ['hammersmith-city', 'Hammersmith Platform 2', '940GZZLUHSC'],
    ['hammersmith-city', 'Hammersmith Platform 3', '940GZZLUHSC'],
    ['hammersmith-city', 'Hammersmith Platform 4', null],
    ['hammersmith-city', 'Hammersmith Platform 5', '940GZZLUHSC'],
    ['circle', 'Hammersmith Platform 4', null],
    ['district', 'Hammersmith Platform 4', '940GZZLUHSD'],
    ['piccadilly', 'Hammersmith Platform 4', '940GZZLUHSD'],
    ['district', 'Hammersmith Platform 1', '940GZZLUHSD'],
    ['hammersmith-city', 'Paddington Platform 1', null],
    ['district', 'Paddington Platform 2', '940GZZLUPAC'],
    ['bakerloo', 'Paddington Platform 3', '940GZZLUPAC'],
    ['bakerloo', 'Paddington Platform 4', '940GZZLUPAC'],
    ['circle', 'Paddington (Suburban) Platform 15', '940GZZLUPAH'],
    ['district', 'Paddington Platform 16', null],
    ['bakerloo', 'Paddington Platform 9', '940GZZLUPAC'],
  ])('%s resolves "%s" to %s', (lineId, text, expected) => {
    expect(createStationNameResolver(topology.get(lineId)!).resolve(text)).toBe(expected);
  });

  const infer = (lineId: string, steps: string[]): InferHopEventsResult =>
    inferHopEvents(
      steps.map((currentLocation, i) => ({
        rows: [{ lineId, vehicleId: '025', currentLocation, timestamp: iso(T0 + i * 40) }],
      }))
    );

  test('counts arrivals at Hammersmith Platform 4 only on District and Piccadilly', () => {
    const hc = (platform: number): InferHopEventsResult =>
      infer('hammersmith-city', [
        'At Goldhawk Road Platform 2',
        'Between Goldhawk Road and Hammersmith',
        `Approaching Hammersmith Platform ${platform}`,
        `At Hammersmith Platform ${platform}`,
      ]);
    const wrong = hc(4);
    expect(wrong.events).toEqual([]);
    expect(wrong.rejections['unresolved-station']).toBe(2);
    expect(hc(2).events.map((e) => [e.from, e.to])).toEqual([['940GZZLUGHK', '940GZZLUHSC']]);

    const district = infer('district', [
      'At Barons Court',
      'Between Barons Court and Hammersmith',
      'Approaching Hammersmith Platform 4',
      'At Hammersmith Platform 4',
    ]);
    expect(district.events.map((e) => [e.from, e.to])).toEqual([['940GZZLUBSC', '940GZZLUHSD']]);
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
      'Contains data from Transport for London. Powered by TfL Open Data.'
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
        { cwd: repoRoot, encoding: 'utf8' }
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

describe('createStationNameResolver', () => {
  const topology = buildTopologyFromStationSequences();
  const resolverFor = (lineId: string): StationNameResolver =>
    createStationNameResolver(topology.get(lineId)!);
  const nameOf = (lineId: string, text: string): string | null => {
    const id = resolverFor(lineId).resolve(text);
    return id === null ? null : (topology.get(lineId)!.stations.get(id) ?? null);
  };

  test.each([
    ['bakerloo', 'Oxford Circus Platform 3', 'Oxford Circus'],
    ['bakerloo', 'Edgware Road Platform 1 and 2', 'Edgware Road'],
    ['bakerloo', 'Elephant and Castle', 'Elephant & Castle'],
    ['northern', 'East Finchley, Platform 1', 'East Finchley'],
    ['northern', 'Angel platform', 'Angel'],
    ['northern', 'London Bridge Plaform 1', 'London Bridge'],
    ['northern', 'Kings Cross P7', "King's Cross St. Pancras"],
    ['northern', 'Camden Town (20B-20A)', 'Camden Town'],
    ['northern', 'Camden Town at Point 20A', 'Camden Town'],
    ['northern', 'Angel, heading towards Kings Cross', 'Angel'],
    ['northern', 'West Finchley, heading to Woodside Park', 'West Finchley'],
    ['northern', 'Battersea Power Station Platform 1', 'Battersea Power Station'],
    ['jubilee', 'St. John Wood', "St. John's Wood"],
    ['piccadilly', 'Heathrow Terminal 1,2,3 Platform 2', 'Heathrow Terminals 2 & 3'],
    ['circle', 'Paddington (Suburban) Platform 16', 'Paddington (H&C Line)-Underground'],
    ['district', 'Kensington (Olympia) Platform 1', 'Kensington (Olympia)'],
  ])('%s resolves "%s"', (lineId, text, expected) => {
    expect(nameOf(lineId, text)).toContain(expected);
  });

  test("fails closed on other lines' stations, ambiguous prefixes and unknown suffixes", () => {
    expect(nameOf('hammersmith-city', 'Aldgate Platform 4')).toBeNull();
    expect(nameOf('district', 'Dagenham')).toBeNull();
    expect(nameOf('bakerloo', 'Oxford Circus [Bakerloo]')).toBeNull();
    expect(nameOf('bakerloo', 'Oxford Circus - Bakerloo')).toBeNull();
  });
});

describe('inferHopEvents — observation handling', () => {
  const topology = makeTestTopology();
  const tube = (
    sec: number,
    currentLocation: string,
    extra: Partial<ArrivalRow> = {}
  ): ArrivalRow => ({
    lineId: 'bakerloo',
    vehicleId: '601',
    currentLocation,
    timestamp: new Date(T0 * 1000 + Math.round(sec * 1000)).toISOString(),
    ...extra,
  });
  const poll = (...rows: ArrivalRow[]): ArrivalPoll => ({ rows });
  const run = (polls: ArrivalPoll[]): InferHopEventsResult => inferHopEvents(polls, { topology });
  const seq = (...steps: Array<[number, string]>): ArrivalPoll[] =>
    steps.map(([sec, loc]) => poll(tube(sec, loc)));

  test('computes midpoint durations exactly in milliseconds', () => {
    const at = (a: number, b: number, c: number): HopEvent[] =>
      run(
        seq(
          [0, 'At Oxford Circus'],
          [a, 'Left Oxford Circus'],
          [b, 'Approaching Piccadilly Circus'],
          [c, 'At Piccadilly Circus']
        )
      ).events;
    expect(at(5.015, 10.001, 15.014).map((e) => e.runSec)).toEqual([10]);
    expect(at(25.015, 30.001, 56.014).map((e) => e.runSec)).toEqual([30.5]);
  });

  test('ignores repeated observations, including replays of an earlier timestamp', () => {
    const res = run(
      seq(
        [0, 'At Oxford Circus'],
        [20, 'At Oxford Circus'],
        [0, 'At Oxford Circus'],
        [40, 'Left Oxford Circus'],
        [40, 'Left Oxford Circus'],
        [100, 'At Piccadilly Circus']
      )
    );
    expect(res.events.map((e) => e.runSec)).toEqual([40]);
    expect(res.rejections['backwards-timestamp']).toBe(0);
  });

  test('rejects conflicting observations at the same timestamp', () => {
    const res = run(
      seq(
        [0, 'At Oxford Circus'],
        [30, 'Left Oxford Circus'],
        [30, 'At Oxford Circus'],
        [90, 'At Piccadilly Circus']
      )
    );
    expect(res.events).toHaveLength(0);
    expect(res.rejections['ambiguous-id']).toBe(1);
  });

  test('drops observations older than the buffered window', () => {
    const res = run(
      seq(
        [0, 'At Oxford Circus'],
        [60, 'Left Oxford Circus'],
        [120, 'Left Oxford Circus'],
        [0, 'At Oxford Circus'],
        [150, 'At Piccadilly Circus']
      )
    );
    expect(res.events).toHaveLength(0);
    expect(res.rejections['backwards-timestamp']).toBe(1);
  });

  test('ignores deleted predictions', () => {
    const res = run([
      poll(tube(0, 'At Oxford Circus')),
      poll(tube(30, 'Left Oxford Circus'), tube(30, 'At Embankment', { operationType: 2 })),
      poll(tube(90, 'At Piccadilly Circus')),
    ]);
    expect(res.events).toHaveLength(1);
  });

  test('rejects "At Platform" mixed with an away location or another station', () => {
    const platform = tube(0, 'At Platform', { naptanId: '940GZZLUOXC' });
    expect(run([poll(platform, tube(0, 'Left Oxford Circus'))]).rejections['ambiguous-id']).toBe(1);
    expect(run([poll(platform, tube(0, 'At Piccadilly Circus'))]).rejections['ambiguous-id']).toBe(
      1
    );
  });

  test('accepts between locations and rejects away locations that contradict the hop', () => {
    const hop = (...away: string[]): InferHopEventsResult =>
      run(
        seq(
          [0, 'At Oxford Circus'],
          ...away.map((loc, i): [number, string] => [20 * (i + 1), loc]),
          [80, 'At Piccadilly Circus']
        )
      );
    expect(hop('Between Oxford Circus and Piccadilly Circus').events).toHaveLength(1);
    expect(hop('Approaching Embankment').rejections['non-adjacent-hop']).toBe(1);
    expect(hop('Left Charing Cross').rejections['ambiguous-id']).toBe(1);
    expect(hop('Between Oxford Circus and Nowhere').rejections['unresolved-station']).toBe(1);
  });

  test('discards a departure when the vehicle returns to its origin', () => {
    const res = run(
      seq(
        [0, 'At Oxford Circus'],
        [20, 'Left Oxford Circus'],
        [40, 'At Oxford Circus'],
        [60, 'Left Oxford Circus'],
        [120, 'At Piccadilly Circus']
      )
    );
    expect(res.events.map((e) => e.runSec)).toEqual([40]);
  });

  test('rejects an invalid maxGapSec', () => {
    expect(() => createHopInferer({ maxGapSec: -1 })).toThrow(RangeError);
    expect(() => createHopInferer({ maxGapSec: Number.NaN })).toThrow(RangeError);
  });

  const dlr = (
    sec: number,
    stop: string,
    eta: number,
    extra: Partial<ArrivalRow> = {}
  ): ArrivalRow => ({
    lineId: 'dlr',
    vehicleId: '701',
    naptanId: `940GZZDL${stop}`,
    expectedArrival: iso(T0 + eta),
    timestamp: iso(T0 + sec),
    ...extra,
  });
  const dlrHop = (middle: ArrivalRow[]): ArrivalPoll[] => [
    poll(dlr(0, 'BNK', 15), dlr(0, 'SHA', 100)),
    poll(dlr(30, 'SHA', 100), dlr(30, 'LIM', 220)),
    poll(...middle),
    poll(dlr(110, 'LIM', 220)),
  ];

  test('uses the freshest duplicate prediction and rejects conflicting ones', () => {
    const read = (sec: number): Partial<ArrivalRow> => ({ read: iso(T0 + sec) });
    expect(run(dlrHop([dlr(60, 'SHA', 100), dlr(60, 'LIM', 220)])).events).toHaveLength(1);
    expect(
      run(
        dlrHop([dlr(60, 'SHA', 90, read(50)), dlr(60, 'SHA', 100, read(60)), dlr(60, 'LIM', 220)])
      ).events.map((e) => e.runSec)
    ).toEqual([85]);
    const conflict = run(dlrHop([dlr(60, 'SHA', 90), dlr(60, 'SHA', 100), dlr(60, 'LIM', 220)]));
    expect(conflict.events).toHaveLength(0);
    expect(conflict.rejections['ambiguous-id']).toBe(1);
  });

  test('does not treat a stop that disappears before its ETA as an arrival', () => {
    const res = run([
      poll(dlr(0, 'BNK', 15), dlr(0, 'SHA', 200)),
      poll(dlr(30, 'SHA', 200), dlr(30, 'LIM', 300)),
      poll(dlr(60, 'LIM', 300)),
    ]);
    expect(res.events).toHaveLength(0);
  });
});

describe('percentile', () => {
  test.each([
    [30, 45, 41],
    [10, 15, 14],
    [60, 75, 71],
  ])('rounds an exact half-second interpolation of %d and %d up to %d', (lo, hi, expected) => {
    const sorted = [...Array<number>(21).fill(lo), ...Array<number>(3).fill(hi)];
    expect(percentile(sorted, 0.9)).toBe(expected);
  });

  test('rounds a single half-second value up', () => {
    expect(percentile([30.5], 0.5)).toBe(31);
    expect(percentile([], 0.5)).toBe(0);
  });
});

describe('script/buildRunTimes — deduplication and invalid-input guards', () => {
  test('deduplicates repeated, overlapping, and symlinked --in paths without double-counting', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'tfl-ts-runtimes-dedup-'));
    try {
      const lines = [
        {
          receivedAt: T0 * 1000,
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '501',
              currentLocation: 'At Oxford Circus',
              timestamp: iso(T0),
            },
          ],
        },
        {
          receivedAt: (T0 + 30) * 1000,
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '501',
              currentLocation: 'Left Oxford Circus',
              timestamp: iso(T0 + 30),
            },
          ],
        },
        {
          receivedAt: (T0 + 90) * 1000,
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '501',
              currentLocation: 'At Piccadilly Circus',
              timestamp: iso(T0 + 90),
            },
          ],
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
        { cwd: repoRoot, encoding: 'utf8' }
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

      const run = spawnSync(tsNodeBin, [scriptPath, '--in', badFile, '--out', outFile], {
        cwd: repoRoot,
        encoding: 'utf8',
      });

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
        {
          receivedAt: T0 * 1000,
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '502',
              currentLocation: 'At Oxford Circus',
              timestamp: iso(T0),
            },
          ],
        },
        {
          receivedAt: (T0 + 30) * 1000,
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '502',
              currentLocation: 'Left Oxford Circus',
              timestamp: iso(T0 + 30),
            },
          ],
        },
        {
          receivedAt: (T0 + 100) * 1000,
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '502',
              currentLocation: 'Left Oxford Circus',
              timestamp: iso(T0 + 100),
            },
          ],
        },
      ];
      const second = [
        {
          receivedAt: (T0 + 150) * 1000,
          rows: [
            {
              lineId: 'bakerloo',
              vehicleId: '502',
              currentLocation: 'At Piccadilly Circus',
              timestamp: iso(T0 + 150),
            },
          ],
        },
      ];
      const toNdjson = (items: object[]): string =>
        items.map((obj) => JSON.stringify(obj)).join('\n') + '\n';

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
        { cwd: repoRoot, encoding: 'utf8' }
      );

      expect(stdout).toContain('files=2');
      expect(stdout).toContain('events=1');
      expect(readFileSync(outFile, 'utf8')).toContain('"940GZZLUOXC>940GZZLUPCC"');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
