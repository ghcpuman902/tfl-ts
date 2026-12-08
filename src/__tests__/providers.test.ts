import { BODS_DESCRIPTOR, SourceRegistry } from '../providers';

test('unconfigured sources report missing credentials', async () => {
  const sources = new SourceRegistry();
  expect(await sources.status()).toEqual([
    {
      providerId: 'bods',
      enabled: false,
      health: {
        status: 'unavailable',
        issue: {
          kind: 'missing-credentials',
          providerId: 'bods',
          name: BODS_DESCRIPTOR.name,
          credentials: BODS_DESCRIPTOR.credentials,
        },
      },
    },
  ]);
  expect(await sources.vehiclePositions({ mode: 'bus' })).toEqual({
    ok: false,
    issue: {
      kind: 'missing-credentials',
      providerId: 'bods',
      name: BODS_DESCRIPTOR.name,
      credentials: BODS_DESCRIPTOR.credentials,
    },
  });
});


test('supplied providers take precedence and the BODS stub remains available', async () => {
  const result = { ok: true as const, data: [], providerId: 'custom', asOf: 1, attribution: '' };
  const vehiclePositions = jest.fn().mockResolvedValue(result);
  const custom = {
    descriptor: { ...BODS_DESCRIPTOR, id: 'custom' },
    health: async () => ({ status: 'ok' as const }),
    vehiclePositions,
  };
  const sources = new SourceRegistry([custom]);
  expect(sources.list()).toEqual([custom.descriptor, BODS_DESCRIPTOR]);
  expect(await sources.vehiclePositions({ mode: 'bus' })).toEqual(result);
  expect(vehiclePositions).toHaveBeenCalledTimes(1);
  const other = new SourceRegistry([{ ...custom, descriptor: { ...custom.descriptor, coverage: ['tube'] } }]);
  expect(await other.vehiclePositions({ mode: 'bus' })).toMatchObject({
    ok: false, issue: { kind: 'missing-credentials', providerId: 'bods' },
  });
});

test('listed descriptors cannot change provider routing', async () => {
  const custom = {
    descriptor: { ...BODS_DESCRIPTOR, id: 'custom', coverage: ['bus' as const] },
    health: async () => ({ status: 'ok' as const }),
    vehiclePositions: jest.fn().mockResolvedValue({ ok: true, data: [], providerId: 'custom', asOf: 1, attribution: '' }),
  };
  const sources = new SourceRegistry([custom]);
  sources.list()[0].coverage.length = 0;
  expect((await sources.vehiclePositions({ mode: 'bus' })).ok).toBe(true);
  expect(Object.isFrozen(BODS_DESCRIPTOR)).toBe(true);
  expect(Object.isFrozen(BODS_DESCRIPTOR.credentials.configKeys)).toBe(true);
});
