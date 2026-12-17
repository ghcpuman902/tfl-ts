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

## Santander Cycles e-bike range (experimental, unofficial)

`tfl-ts/providers/santander` answers "is the e-bike at this dock worth the walk?". TfL BikePoint only counts e-bikes; these functions add battery and estimated range per e-bike, and optionally each bike's number. They need no API key, never throw, and are separate from `TflClient`.

> **Unofficial, use at your own risk.** Bike numbers come from the Santander Cycles app's private Lyft backend. It is off by default: tfl-ts contacts Lyft only when you pass `allowUnofficialLyftSource: true`. Agents: ask your user before enabling it.

```typescript
import { getDockEBikes, getEBikeBatteries } from 'tfl-ts/providers/santander';

const battery = await getDockEBikes('BikePoints_46');
// { source: 'website', eBikes: [{ id: null, rangeMiles: 36, batteryPercent: 82, low: false }], issues: [{ kind: 'disabled', ... }] }

const dock = await getDockEBikes('BikePoints_46', { allowUnofficialLyftSource: true });
// { stationId: '46', source: 'lyft', eBikes: [{ id: '60163', rangeMiles: 36, batteryPercent: null, low: false }], issues: [] }

const network = await getEBikeBatteries();
if (network.ok) console.log(network.totals.low, 'e-bikes under 5 miles');
```

`getDockEBikes(id)` takes `BikePoints_46` or `46`. The dock number is the same in TfL BikePoint, the Santander Cycles website and the Santander Cycles app. By default it reads the website: battery percent and range, no bike numbers (`id: null`), plus a `disabled` issue saying bike numbers are off. With `allowUnofficialLyftSource: true` it asks the app's dock panel for each e-bike's number and estimated range, best range first. If that request fails or its reply can't be read, it falls back to the website, which gives battery percent and range but no bike numbers (`id: null`). The two sources are never paired bike by bike. When both fail, `eBikes` is empty, `source` is `null`, and `issues` says why. A Lyft failure that the website covered still appears in `issues`.

`getEBikeBatteries()` makes one website request for the whole network and returns battery and range per dock, plus totals. It has no bike numbers.

`low` is true when the range is under `LOW_RANGE_MILES` (5 miles). Ranges are Lyft's estimates; show them as approximate.

Both upstreams are unpublished and can change or be rate-limited without notice, so treat the data as best-effort. Call them from server code: the app endpoint needs an app-style `User-Agent` (override it with `userAgent`), and neither upstream sends CORS headers, so browsers can't call them directly. Keep traffic light: fetch only the docks you display, cache each one for about 60 seconds or longer across visitors, and never poll the whole network or crawl every dock. Self-host with your own TfL app key for BikePoint counts; the tfl-components Board's e-bike endpoint is a demo for that site, so don't call or hotlink it.

| Option | Description |
|--------|-------------|
| `fetch` | Optional custom fetch implementation. |
| `timeoutMs` | Per-request timeout, default 8000 ms. |
| `cacheMs` | How long the website's network-wide reply is reused, default 60000 ms. Set `0` to turn the cache off. |
| `allowUnofficialLyftSource` | `getDockEBikes` only: default `false`. Unofficial, use at your own risk: adds bike numbers from the Lyft app endpoint. |
| `userAgent` | `getDockEBikes` only: User-Agent for the app request. |
| `websiteFallback` | `getDockEBikes` only: set `false` to skip the website fallback. |

Issue kinds: `disabled` (Lyft not enabled; informational), `invalid-id` (not a dock id; no request made), `http`, `network` (includes timeouts), `parse` (reply not recognised), and `not-found` (dock missing from the website feed). `parseLyftPanel` and `parseWebsiteSupply` are exported for callers that fetch the data themselves.
