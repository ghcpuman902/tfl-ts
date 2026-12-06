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
