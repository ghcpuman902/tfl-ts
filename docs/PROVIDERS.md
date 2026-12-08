# Optional data providers

`client.sources.list()` lists known sources and `await client.sources.status()` reports their availability as `SourceStatus` entries. Optional providers are supplied as instances in `new TflClient({ appKey, providers: [...] })`. TfL remains the source for arrivals. BODS is registered even when it is not configured. If provider IDs repeat, the registry keeps the first. Vehicle position queries use the first provider covering the requested mode; if it fails, the registry reports an `unavailable` issue without trying another provider.

Provider descriptors and issues contain no secret values. Each issue includes the provider name and ID; credential issues include signup details, rate limits include `retryAfterMs`, stale issues include `ageMs`, unsupported runtimes include `needs: 'node'`, and coverage issues include the requested `mode`. The `tfl-ts/providers` subpath exports the provider types and registry. The BODS implementation is available separately from `tfl-ts/providers/bods`.

## Bus positions from BODS

```typescript
import TflClient from 'tfl-ts';
import { BodsProvider, mergeBusFixes } from 'tfl-ts/providers/bods';

const client = new TflClient({
  appKey: 'your-tfl-key',
  providers: [new BodsProvider({ apiKey: process.env.BODS_API_KEY ?? '' })],
});
const arrivals = await client.line.getArrivals({ lineIds: ['83'] });
const result = await client.sources.vehiclePositions({ mode: 'bus', lineIds: ['83'] });
if (result.ok) {
  const buses = mergeBusFixes(arrivals, result.data);
  console.log(buses);
}
```

Read `BODS_API_KEY` in your own server code as shown above; the library never reads that variable. The key travels in the BODS `api_key` query string. A custom `fetch`, proxy or HTTP logger can record it, so configure them not to log URLs.

BODS does not allow browser cross-origin requests, so browser calls return an `unsupported-runtime` issue. Keep one `BodsProvider` per process: its five-second request guard is per instance. Each request downloads the whole TfL bus feed (several MB) unless a bounding box is given. A bounding box is `[minLon, minLat, maxLon, maxLat]`. If a cached bounded request cannot cover a different query during the interval, the result reports `rate-limited` with `retryAfterMs`. The join keeps TfL predictions and BODS positions per vehicle; mismatched route names are marked divergent.

| Option | Description |
|--------|-------------|
| `apiKey` | Required BODS API key. |
| `staleAfterMs` | Maximum age of a fix, default 120000 ms. |
| `timeoutMs` | Request timeout, default 15000 ms. |
| `fetch` | Optional custom fetch implementation. |

Issues have these kinds:

- `missing-credentials`: the provider has no key or is not configured.
- `invalid-credentials`: BODS returned HTTP 401 or 403.
- `unsupported-runtime`: a browser attempted a BODS request; BODS does not provide CORS access.
- `rate-limited`: BODS returned HTTP 429, or a different bounded query cannot reuse a request within five seconds. `retryAfterMs` gives the wait.
- `stale`: all returned fixes are older than the cutoff; `ageMs` is the age of the freshest fix.
- `no-coverage`: no source supports the requested mode.
- `unavailable`: the request failed or returned another unsuccessful HTTP status.

`mergeBusFixes` returns one entry per normalized vehicle ID, with the newest fix, matching arrivals, minimum `timeToStation`, and an `agreement` of `consistent`, `divergent`, or `unmatched`. Entries can contain only a fix or only arrivals. Data is subject to the [BODS terms](https://www.bus-data.dft.gov.uk/); attribute it as “Bus location data from the Bus Open Data Service (Department for Transport).”

