# Optional data providers

`client.sources.list()` lists known sources and `await client.sources.status()` reports their availability. Optional providers are supplied as instances in `new TflClient({ appKey, providers: [...] })`. TfL remains the source for arrivals. BODS is registered even when it is not configured.

Provider descriptors and issues contain no secret values. Each issue includes the provider name and ID; credential issues include signup details, rate limits include `retryAfterMs`, stale issues include `ageMs`, unsupported runtimes include `needs: 'node'`, and coverage issues include the requested `mode`. The `tfl-ts/providers` subpath exports the provider types, registry and errors. The BODS implementation is available separately from `tfl-ts/providers/bods`.

## Bus positions from BODS

```typescript
import TflClient from 'tfl-ts';
import { BodsProvider, mergeBusFixes } from 'tfl-ts/providers/bods';

const client = new TflClient({
  appKey: 'your-tfl-key',
  providers: [new BodsProvider({ apiKey: 'your-bods-key' })],
});
const result = await client.sources.vehiclePositions({ mode: 'bus', lineIds: ['83'] });
if (result.ok) {
  const buses = mergeBusFixes(arrivals, result.data);
}
```

Supply the BODS key directly from your own code; no environment fallback is used. BODS does not allow browser cross-origin requests, so browser calls return an `unsupported-runtime` issue. The provider coalesces requests within five seconds and filters positions older than two minutes by default. Set `staleAfterMs` to change the cutoff. A bounding box is `[minLon, minLat, maxLon, maxLat]`. If a cached bounded request cannot cover a different query during the interval, the result reports `rate-limited` with the remaining `retryAfterMs`. The join keeps TfL predictions and BODS positions per vehicle; mismatched route names are marked divergent.
