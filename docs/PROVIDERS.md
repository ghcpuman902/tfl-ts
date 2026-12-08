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
const arrivals: { vehicleId: string; lineId: string; timeToStation: number }[] = [];
const result = await client.sources.vehiclePositions({ mode: 'bus', lineIds: ['83'] });
if (result.ok) {
  const buses = mergeBusFixes(arrivals, result.data);
  console.log(buses);
}
```

Supply the BODS key directly from your own code; no environment fallback is used. BODS does not allow browser cross-origin requests, so browser calls return an `unsupported-runtime` issue. The provider coalesces requests within five seconds and filters positions older than two minutes by default. Set `staleAfterMs` to change the cutoff. A bounding box is `[minLon, minLat, maxLon, maxLat]`. If a cached bounded request cannot cover a different query during the interval, the result reports `rate-limited` with the remaining `retryAfterMs`. The join keeps TfL predictions and BODS positions per vehicle; mismatched route names are marked divergent.

`BodsProvider` takes `apiKey` (required), `staleAfterMs` (default 120000), and an optional `fetch` implementation. Keep the key in your own server environment or code. The provider does not log it or put it in issues or errors. It has no environment fallback.

Issues have these kinds:

- `missing-credentials`: the provider has no key or is not configured.
- `invalid-credentials`: BODS returned HTTP 401 or 403.
- `unsupported-runtime`: a browser attempted a BODS request; BODS does not provide CORS access.
- `rate-limited`: BODS returned HTTP 429, or a different bounded query cannot reuse a request within five seconds. `retryAfterMs` gives the wait.
- `stale`: a provider reports data age in `ageMs`. BODS instead filters stale fixes from successful results.
- `no-coverage`: no source supports the requested mode.
- `unavailable`: the request failed or returned another unsuccessful HTTP status.

`mergeBusFixes` returns one entry per normalized vehicle ID, with the newest fix, matching arrivals, minimum `timeToStation`, and an `agreement` of `consistent`, `divergent`, or `unmatched`. Entries can contain only a fix or only arrivals. Data is subject to the [BODS terms](https://www.bus-data.dft.gov.uk/); attribute it as “Bus location data from the Bus Open Data Service (Department for Transport).”

