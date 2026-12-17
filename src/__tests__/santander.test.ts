import { readFileSync } from 'fs';
import { join } from 'path';
import {
  LOW_RANGE_MILES,
  getDockEBikes,
  clearEBikeCache,
  getEBikeBatteries,
  parseLyftPanel,
  parseWebsiteSupply,
  toStationId,
} from '../providers/santander';

const dir = join(__dirname, 'fixtures/santander');
const panel = (id: string): Uint8Array => new Uint8Array(readFileSync(join(dir, `lyft-panel-${id}.bin`)));
const supply = JSON.parse(readFileSync(join(dir, 'website-supply.json'), 'utf8'));

beforeEach(() => clearEBikeCache());

type Route = (url: string) => Response | Promise<Response>;
function mockFetch(lyft: Route, website: Route): typeof fetch & jest.Mock {
  return jest.fn(async (input: string | URL | Request) => {
    const url = String(input);
    return url.includes('lyftbikes') ? lyft(url) : website(url);
  }) as unknown as typeof fetch & jest.Mock;
}
const protobuf = (bytes: Uint8Array): Response => new Response(Buffer.from(bytes), { status: 200, headers: { 'content-type': 'application/x-protobuf' } });
const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const fail = (): Response => {
  throw new TypeError('network down');
};

describe('parseLyftPanel', () => {
  test('reads bike numbers and ranges, best first', () => {
    const parsed = parseLyftPanel(panel('6'));
    expect(parsed).toEqual({
      name: 'Broadcasting House, Marylebone',
      eBikesAvailable: 3,
      eBikes: [
        { id: '62733', rangeMiles: 36.7, batteryPercent: null, low: false },
        { id: '60200', rangeMiles: 22.4, batteryPercent: null, low: false },
        { id: '62891', rangeMiles: 21.7, batteryPercent: null, low: false },
      ],
    });
  });

  test('flags bikes under the low range from the unrounded value', () => {
    const parsed = parseLyftPanel(panel('14'));
    const lowest = parsed?.eBikes[parsed.eBikes.length - 1];
    expect(lowest).toEqual({ id: '60409', rangeMiles: 5, batteryPercent: null, low: true });
    expect(parsed?.eBikes.filter((b) => b.low)).toHaveLength(1);
    expect(LOW_RANGE_MILES).toBe(5);
  });

  test('reads a dock with no e-bikes as an empty list', () => {
    expect(parseLyftPanel(panel('1'))).toEqual({ name: 'River Street , Clerkenwell', eBikesAvailable: 0, eBikes: [] });
  });

  test('returns null for malformed or unrelated bytes instead of throwing', () => {
    const full = panel('6');
    expect(parseLyftPanel(full.subarray(0, full.length - 7))).toBeNull();
    expect(parseLyftPanel(new Uint8Array([0xff, 0xff, 0xff]))).toBeNull();
    expect(parseLyftPanel(new Uint8Array())).toBeNull();
    expect(parseLyftPanel(new TextEncoder().encode('<html>Service unavailable</html>'))).toBeNull();
  });

  test('returns null when the panel claims e-bikes but the list is gone', () => {
    const bytes = Buffer.from(panel('6'));
    const renamed = Buffer.from(bytes.toString('latin1').replace(/PolarisEbikeListComponent/g, 'PolarisEbikeListWidgetXyz'), 'latin1');
    expect(parseLyftPanel(new Uint8Array(renamed))).toBeNull();
  });

  test('fixtures carry no auth-like or personal strings', () => {
    for (const id of ['1', '6', '14']) {
      const text = Buffer.from(panel(id)).toString('latin1');
      expect(text).not.toMatch(/bearer|authorization|session|token|cookie|@[a-z0-9-]+\.[a-z]{2,}/i);
      const longRuns = text.match(/[A-Za-z0-9_\-+/=.]{24,}/g) ?? [];
      for (const run of longRuns) expect(run).toMatch(/^.?((Polaris\w+Component|spacer|divider)_\d+_[\w-]+|stack_layout_\d+__divider_\d+|polaris-ride-menu--alert)$/);
    }
  });
});

describe('parseWebsiteSupply', () => {
  test('maps docks to battery-only e-bikes', () => {
    const stations = parseWebsiteSupply(supply);
    const dock = stations?.find((s) => s.stationId === '14');
    expect(dock?.bikePointId).toBe('BikePoints_14');
    expect(dock?.eBikes).toHaveLength(3);
    expect(dock?.eBikes.every((b) => b.id === null && b.batteryPercent !== null)).toBe(true);
    expect(dock?.eBikes.map((b) => b.rangeMiles)).toEqual([...(dock?.eBikes.map((b) => b.rangeMiles) ?? [])].sort((a, b) => (b ?? 0) - (a ?? 0)));
  });

  test('tolerates drift: extra fields, missing battery, unknown shape', () => {
    const drifted = { data: { supply: { stations: [{ stationId: '9', newField: 1, ebikes: [{ batteryStatus: null }, {}] }, { stationId: null }] } } };
    expect(parseWebsiteSupply(drifted)).toEqual([
      {
        stationId: '9',
        bikePointId: 'BikePoints_9',
        name: null,
        eBikes: [
          { id: null, rangeMiles: null, batteryPercent: null, low: false },
          { id: null, rangeMiles: null, batteryPercent: null, low: false },
        ],
      },
    ]);
    expect(parseWebsiteSupply({ errors: [{ message: 'nope' }] })).toBeNull();
    expect(parseWebsiteSupply(null)).toBeNull();
  });
});

describe('getDockEBikes', () => {
  test('is off by default: never calls Lyft and returns battery-only data', async () => {
    const fetcher = mockFetch(() => protobuf(panel('6')), () => json(supply));
    const dock = await getDockEBikes('BikePoints_6', { fetch: fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0][0])).toContain('santandercycles.tfl.gov.uk');
    expect(dock.source).toBe('website');
    expect(dock.eBikes).toHaveLength(3);
    expect(dock.eBikes.every((b) => b.id === null && b.batteryPercent !== null)).toBe(true);
    expect(dock.issues).toEqual([{ source: 'lyft', kind: 'disabled', message: expect.stringContaining('allowUnofficialLyftSource') }]);
  });

  test('stays silent and safe when off and the website is down', async () => {
    const fetcher = mockFetch(fail, fail);
    const dock = await getDockEBikes('6', { fetch: fetcher });
    expect(dock).toMatchObject({ source: null, eBikes: [] });
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('lyftbikes'))).toBe(false);
  });

  test('accepts BikePoints ids and asks Lyft anonymously', async () => {
    const fetcher = mockFetch(() => protobuf(panel('6')), () => json(supply));
    const dock = await getDockEBikes('BikePoints_6', { allowUnofficialLyftSource: true, fetch: fetcher });
    expect(dock).toMatchObject({ stationId: '6', bikePointId: 'BikePoints_6', source: 'lyft', issues: [] });
    expect(dock.eBikes.map((b) => b.id)).toEqual(['62733', '60200', '62891']);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://london.lyftbikes.com/v1/lbsbff/polaris/panel/pre-ride');
    expect(JSON.parse(String(init.body))).toEqual({ device_id: '6', device_type: 1, panel_request: { server_actions: {} } });
    const headers = init.headers as Record<string, string>;
    expect(Object.keys(headers).map((h) => h.toLowerCase()).sort()).toEqual(['accept', 'content-type', 'user-agent']);
  });

  test('falls back to website battery data when Lyft fails', async () => {
    const dock = await getDockEBikes('14', { allowUnofficialLyftSource: true, fetch: mockFetch(() => new Response('', { status: 403 }), () => json(supply)) });
    expect(dock.source).toBe('website');
    expect(dock.name).toBe('Argyle Street, Kings Cross');
    expect(dock.eBikes).toHaveLength(3);
    expect(dock.eBikes.every((b) => b.id === null)).toBe(true);
    expect(dock.issues).toEqual([{ source: 'lyft', kind: 'http', status: 403, message: 'HTTP 403 from lyft.' }]);
  });

  test('falls back when the Lyft protobuf is malformed', async () => {
    const dock = await getDockEBikes('6', { allowUnofficialLyftSource: true, fetch: mockFetch(() => protobuf(new Uint8Array([8, 0xff])), () => json(supply)) });
    expect(dock.source).toBe('website');
    expect(dock.issues[0]).toMatchObject({ source: 'lyft', kind: 'parse' });
  });

  test('resolves with an empty list when both upstreams fail', async () => {
    const dock = await getDockEBikes('6', { allowUnofficialLyftSource: true, fetch: mockFetch(fail, () => new Response('{}', { status: 502 })) });
    expect(dock).toMatchObject({ stationId: '6', source: null, eBikes: [], name: null });
    expect(dock.issues.map((i) => `${i.source}:${i.kind}`)).toEqual(['lyft:network', 'website:http']);
  });

  test('reports a dock missing from the website feed and bad ids without fetching', async () => {
    const missing = await getDockEBikes('999', { allowUnofficialLyftSource: true, fetch: mockFetch(fail, () => json(supply)) });
    expect(missing.issues[missing.issues.length - 1]).toMatchObject({ source: 'website', kind: 'not-found' });
    const fetcher = mockFetch(fail, fail);
    const bad = await getDockEBikes('Oxford Circus', { fetch: fetcher });
    expect(bad).toMatchObject({ source: null, eBikes: [], issues: [{ kind: 'invalid-id' }] });
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('skips the fallback when asked', async () => {
    const fetcher = mockFetch(fail, () => json(supply));
    const dock = await getDockEBikes('6', { allowUnofficialLyftSource: true, fetch: fetcher, websiteFallback: false });
    expect(dock.source).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('website cache', () => {
  test('several docks share one network download', async () => {
    const fetcher = mockFetch(() => new Response('', { status: 403 }), () => json(supply));
    for (const id of ['6', '14', '46']) await getDockEBikes(id, { fetch: fetcher });
    await getEBikeBatteries({ fetch: fetcher });
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('santandercycles'))).toHaveLength(1);
  });

  test('cacheMs: 0 turns it off, and a different fetch does not share it', async () => {
    const a = mockFetch(fail, () => json(supply));
    await getDockEBikes('6', { fetch: a, cacheMs: 0 });
    await getDockEBikes('6', { fetch: a, cacheMs: 0 });
    expect(a).toHaveBeenCalledTimes(2);
    const b = mockFetch(fail, () => json(supply));
    await getDockEBikes('6', { fetch: b });
    await getDockEBikes('6', { fetch: mockFetch(fail, () => json(supply)) });
    expect(b).toHaveBeenCalledTimes(1);
  });

  test('expires after cacheMs', async () => {
    const fetcher = mockFetch(fail, () => json(supply));
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    await getDockEBikes('6', { fetch: fetcher });
    now.mockReturnValue(1000 + 60001);
    await getDockEBikes('6', { fetch: fetcher });
    now.mockRestore();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('getEBikeBatteries', () => {
  test('summarises the network in one request', async () => {
    const fetcher = mockFetch(fail, () => json(supply));
    const summary = await getEBikeBatteries({ fetch: fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(summary.ok).toBe(true);
    expect(summary.stations.map((s) => s.stationId)).toEqual(['1', '6', '14', '46']);
    expect(summary.totals.eBikes).toBe(7);
    expect(summary.totals.low).toBe(summary.stations.flatMap((s) => s.eBikes).filter((b) => b.low).length);
    expect(summary.totals.averageBatteryPercent).toEqual(expect.any(Number));
  });

  test('resolves not ok on failure or GraphQL errors', async () => {
    const down = await getEBikeBatteries({ fetch: mockFetch(fail, fail) });
    expect(down).toMatchObject({ ok: false, stations: [], totals: { eBikes: 0, low: 0, averageBatteryPercent: null } });
    const errors = await getEBikeBatteries({ fetch: mockFetch(fail, () => json({ errors: [{ message: 'x' }] })) });
    expect(errors.issues).toEqual([{ source: 'website', kind: 'parse', message: 'Unrecognised reply from website.' }]);
  });
});

test('toStationId', () => {
  expect(toStationId('BikePoints_46')).toBe('46');
  expect(toStationId(' 46 ')).toBe('46');
  expect(toStationId('BikePoints_')).toBeNull();
  expect(toStationId('06')).toBeNull();
  expect(toStationId('BikePoints_0046')).toBeNull();
  expect(toStationId('0')).toBeNull();
  expect(toStationId('940GZZLUOXC')).toBeNull();
});
