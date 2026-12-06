# Optional data providers

`client.sources.list()` lists known sources and `await client.sources.status()` reports their availability. Optional providers are supplied as instances in `new TflClient({ appKey, providers: [...] })`. TfL remains the source for arrivals. BODS is registered even when it is not configured.

Provider descriptors and issues contain no credentials. The `tfl-ts/providers` subpath exports the provider types, registry and errors. The BODS implementation is available separately from `tfl-ts/providers/bods`.
