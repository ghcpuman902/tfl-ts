import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';
import TflClient from '../index';
import { BodsProvider, mergeBusFixes, parseBodsXml } from '../providers/bods';

afterEach(() => jest.restoreAllMocks());

const xml = readFileSync(join(__dirname, 'fixtures/bods.xml'), 'utf8');

test('parses recorded activities and skips malformed items', () => {
  const fixes = parseBodsXml(xml);
  expect(fixes).toHaveLength(3);
  expect(fixes[0]).toMatchObject({
    vehicleId: 'LV23DJF',
    lineId: '83',
    lat: 51.53258,
    lon: -0.307846,
    directionRef: '2',
    operatorRef: 'TFLO',
  });
});

test('shares requests and filters stale fixes', async () => {
  const now = parseBodsXml(xml)[0].recordedAt + 240000;
  jest.spyOn(Date, 'now').mockReturnValue(now);
  const fetcher = jest.fn(async () => new Response(xml, { status: 200 }));
  const provider = new BodsProvider({ apiKey: 'private', fetch: fetcher, staleAfterMs: 300000 });
  const [first, second] = await Promise.all([
    provider.vehiclePositions({ mode: 'bus' }),
    provider.vehiclePositions({ mode: 'bus', lineIds: ['83'] }),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(first.ok && first.data.map((f) => f.vehicleId)).toEqual(['LV23DJF']);
  expect(second.ok && second.data.map((f) => f.lineId)).toEqual(['83']);
});

test('joins positions and arrivals by normalized vehicle registration', () => {
  const fixes = parseBodsXml(xml).slice(0, 2);
  const result = mergeBusFixes(
    [
      { vehicleId: 'lv23 djf', lineId: '83', timeToStation: 50 },
      { vehicleId: 'lk62dvf', lineId: '29', timeToStation: 80 },
      { vehicleId: 'other', lineId: '83', timeToStation: 10 },
    ],
    fixes
  );
  expect(result.map((v) => [v.vehicleId, v.timeToStation, v.agreement])).toEqual([
    ['LV23DJF', 50, 'consistent'],
    ['LK62DVF', 80, 'divergent'],
    ['other', 10, 'unmatched'],
  ]);
});

test('reports retry time when a different bounding box cannot use the cached request', async () => {
  const now = 1700000000000;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  const fetcher = jest.fn(async () => new Response(xml, { status: 200 }));
  const provider = new BodsProvider({ apiKey: 'private', fetch: fetcher });
  await provider.vehiclePositions({ mode: 'bus', boundingBox: [-1, 51, 0, 52] });
  clock.mockReturnValue(now + 1200);
  expect(await provider.vehiclePositions({ mode: 'bus', boundingBox: [0, 51, 1, 52] })).toEqual({
    ok: false,
    issue: {
      kind: 'rate-limited',
      providerId: 'bods',
      name: 'Bus Open Data Service',
      retryAfterMs: 3800,
    },
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  clock.mockRestore();
});

test.each([401, 403, 429, 500])('handles HTTP %i without exposing the key', async (status) => {
  const key = 'private-key-value';
  const provider = new BodsProvider({ apiKey: key, fetch: async (): Promise<Response> => new Response('', { status }) });
  const result = await provider.vehiclePositions({ mode: 'bus' });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.issue.kind).toBe(status === 429 ? 'rate-limited' : status === 500 ? 'unavailable' : 'invalid-credentials');
  }
  expect(JSON.stringify(result)).not.toContain(key);
});

test('handles network errors without exposing the key', async () => {
  const key = 'private-key-value';
  const provider = new BodsProvider({ apiKey: key, fetch: async (): Promise<Response> => { throw new Error(key); } });
  const result = await provider.vehiclePositions({ mode: 'bus' });
  expect(result).toMatchObject({ ok: false, issue: { kind: 'unavailable' } });
  expect(JSON.stringify(result)).not.toContain(key);
});


test.each([true, false])('keeps the key private after a request (success: %s)', async (success) => {
  const key = 'sk-test-secret-key';
  const provider = new BodsProvider({ apiKey: key, fetch: async (): Promise<Response> => {
    if (!success) throw new Error(key);
    return new Response('<Siri/>');
  } });
  const client = new TflClient({ appKey: 'x', providers: [provider] });
  const result = await client.sources.vehiclePositions({ mode: 'bus' });
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  console.log(client);
  for (const output of [JSON.stringify(client.sources), JSON.stringify(provider), inspect(client, { depth: 10 }), inspect(provider, { depth: 10 }), JSON.stringify(result), inspect(log.mock.calls, { depth: 10 })]) {
    expect(output).not.toContain(key);
  }
  log.mockRestore();
});


test('returns stale when every fix is old, but accepts an empty feed', async () => {
  const fixes = parseBodsXml(xml);
  const now = Math.max(...fixes.map((f) => f.recordedAt)) + 1000;
  jest.spyOn(Date, 'now').mockReturnValue(now);
  const provider = new BodsProvider({ apiKey: 'x', staleAfterMs: 999, fetch: async () => new Response(xml) });
  expect(await provider.vehiclePositions({ mode: 'bus' })).toMatchObject({ ok: false, issue: { kind: 'stale', ageMs: 1000 } });
  const empty = new BodsProvider({ apiKey: 'x', fetch: async () => new Response('<Siri/>') });
  expect(await empty.vehiclePositions({ mode: 'bus' })).toMatchObject({ ok: true, data: [] });
});

test('aborts a slow request and releases the in-flight guard', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(0);
  const fetcher: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const provider = new BodsProvider({ apiKey: 'x', timeoutMs: 10, fetch: fetcher });
  expect(await provider.vehiclePositions({ mode: 'bus', boundingBox: [0, 0, 1, 1] })).toMatchObject({ ok: false, issue: { kind: 'unavailable' } });
  clock.mockReturnValue(5001);
  expect(await provider.vehiclePositions({ mode: 'bus', boundingBox: [1, 1, 2, 2] })).toMatchObject({ ok: false, issue: { kind: 'unavailable' } });
});

test('reads CDATA and preserves arrival types', () => {
  const cdata = xml.replace('LV23DJF', '<![CDATA[LV23DJF]]>');
  expect(parseBodsXml(cdata)[0].vehicleId).toBe('LV23DJF');
  const merged = mergeBusFixes([{ vehicleId: 'LV23DJF', extra: 42 }], parseBodsXml(xml));
  const extra: number = merged[0].arrivals[0].extra;
  expect(extra).toBe(42);
});

test('rejects invalid bounding boxes', async () => {
  const provider = new BodsProvider({ apiKey: 'x' });
  for (const boundingBox of [[NaN, 0, 1, 1], [2, 0, 1, 1]] as [number, number, number, number][]) {
    expect(await provider.vehiclePositions({ mode: 'bus', boundingBox })).toMatchObject({ ok: false, issue: { kind: 'unavailable' } });
  }
});

test('listed BODS metadata cannot disable the request guard', async () => {
  const { SourceRegistry } = await import('../providers');
  const fetcher = jest.fn(async () => new Response('<Siri/>'));
  const provider = new BodsProvider({ apiKey: 'x', fetch: fetcher });
  const descriptor = new SourceRegistry([provider]).list()[0];
  descriptor.minIntervalMs = 0;
  await provider.vehiclePositions({ mode: 'bus' });
  await provider.vehiclePositions({ mode: 'bus' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
