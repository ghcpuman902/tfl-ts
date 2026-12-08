import {
  BODS_DESCRIPTOR,
  type DataProvider,
  type ProviderHealth,
  type ProviderResult,
  type VehicleFix,
  type VehiclePositionsQuery,
} from './index';

export { BODS_DESCRIPTOR } from './index';

function decode(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (entity[0] !== '#') return named[entity] ?? match;
    const n =
      entity[1]?.toLowerCase() === 'x'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
      ? String.fromCodePoint(n)
      : match;
  });
}
const fieldNames = ['VehicleRef', 'PublishedLineName', 'Latitude', 'Longitude', 'RecordedAtTime', 'Bearing', 'DestinationName', 'OperatorRef', 'DirectionRef'] as const;
type FieldName = typeof fieldNames[number];
const fieldPatterns = Object.fromEntries(fieldNames.map((name) => [name, new RegExp(
  `<(?:(?:[\\w.-]+):)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:(?:[\\w.-]+):)?${name}\\s*>`
)])) as Record<FieldName, RegExp>;
function field(xml: string, name: FieldName): string | undefined {
  const match = fieldPatterns[name].exec(xml);
  return match ? match[1].trim().replace(/<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+)/g, (_match, cdata: string | undefined, text: string | undefined) => cdata ?? decode(text ?? '')) : undefined;
}
/** Parse BODS vehicle activities into position fixes. */
export function parseBodsXml(xml: string): VehicleFix[] {
  const fixes: VehicleFix[] = [];
  const activities = xml.matchAll(
    /<(?:[\w.-]+:)?VehicleActivity(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?VehicleActivity\s*>/g
  );
  for (const activity of activities) {
    const item = activity[1];
    const vehicleId = field(item, 'VehicleRef');
    const lineId = field(item, 'PublishedLineName');
    const latText = field(item, 'Latitude');
    const lonText = field(item, 'Longitude');
    const recordedAt = Date.parse(field(item, 'RecordedAtTime') ?? '');
    if (!vehicleId || !lineId || !latText || !lonText || !Number.isFinite(recordedAt)) continue;
    const lat = Number(latText),
      lon = Number(lonText);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
      continue;
    const bearing = field(item, 'Bearing');
    const destinationName = field(item, 'DestinationName');
    const operatorRef = field(item, 'OperatorRef');
    const directionRef = field(item, 'DirectionRef');
    fixes.push({
      vehicleId,
      lineId,
      lat,
      lon,
      recordedAt,
      ...(bearing && Number.isFinite(Number(bearing)) ? { bearingDeg: Number(bearing) } : {}),
      ...(destinationName ? { destinationName } : {}),
      ...(operatorRef ? { operatorRef } : {}),
      ...(directionRef ? { directionRef } : {}),
    });
  }
  return fixes;
}
/** Credentials and request options for BODS. */
export interface BodsOptions {
  /** BODS API key. */
  apiKey: string;
  /** Maximum fix age in milliseconds. Defaults to 120000. */
  staleAfterMs?: number;
  /** Request timeout in milliseconds. Defaults to 15000. */
  timeoutMs?: number;
  /** Custom fetch implementation; defaults to the global fetch. */
  fetch?: typeof fetch;
}
/** Fetch and filter BODS bus positions. */
export class BodsProvider implements DataProvider {
  readonly descriptor = BODS_DESCRIPTOR;
  readonly #apiKey: string;
  private readonly staleAfterMs: number;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;
  private lastStarted = -Infinity;
  private cached?: Promise<ProviderResult<VehicleFix[]>>;
  private bounds?: string;
  private inFlight = false;
  constructor(options: BodsOptions) {
    this.#apiKey = options.apiKey;
    this.staleAfterMs = options.staleAfterMs ?? 120000;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetcher = options.fetch ?? globalThis.fetch;
  }
  async health(): Promise<ProviderHealth> {
    if (!this.#apiKey)
      return {
        status: 'unavailable',
        issue: {
          kind: 'missing-credentials',
          providerId: 'bods',
          name: BODS_DESCRIPTOR.name,
          credentials: BODS_DESCRIPTOR.credentials,
        },
      };
    if (typeof window !== 'undefined')
      return {
        status: 'unavailable',
        issue: {
          kind: 'unsupported-runtime',
          providerId: 'bods',
          name: BODS_DESCRIPTOR.name,
          needs: 'node',
        },
      };
    return { status: 'ok' };
  }
  async vehiclePositions(query: VehiclePositionsQuery): Promise<ProviderResult<VehicleFix[]>> {
    const health = await this.health();
    if (health.status !== 'ok') return { ok: false, issue: health.issue };
    if (query.mode !== 'bus')
      return {
        ok: false,
        issue: {
          kind: 'no-coverage',
          providerId: 'bods',
          name: BODS_DESCRIPTOR.name,
          mode: query.mode,
        },
      };
    const box = query.boundingBox;
    if (box && (!box.every(Number.isFinite) || box[0] > box[2] || box[1] > box[3]))
      return { ok: false, issue: { kind: 'unavailable', providerId: 'bods', name: BODS_DESCRIPTOR.name } };
    const bounds = box?.join(',');
    if (
      !this.cached ||
      (!this.inFlight && Date.now() - this.lastStarted >= BODS_DESCRIPTOR.minIntervalMs)
    ) {
      this.lastStarted = Date.now();
      this.bounds = bounds;
      this.inFlight = true;
      this.cached = this.request(bounds).finally(() => {
        this.inFlight = false;
      });
    } else if (this.bounds && this.bounds !== bounds) {
      return {
        ok: false,
        issue: {
          kind: 'rate-limited',
          providerId: 'bods',
          name: BODS_DESCRIPTOR.name,
          retryAfterMs: Math.max(
            this.inFlight ? 1000 : 1,
            BODS_DESCRIPTOR.minIntervalMs - (Date.now() - this.lastStarted)
          ),
        },
      };
    }
    const result = await this.cached;
    if (!result.ok) return result;
    const now = Date.now();
    const fresh = result.data.filter((fix) => now - fix.recordedAt <= this.staleAfterMs);
    if (result.data.length && !fresh.length)
      return { ok: false, issue: { kind: 'stale', providerId: 'bods', name: BODS_DESCRIPTOR.name, ageMs: now - Math.max(...result.data.map((fix) => fix.recordedAt)) } };
    const lines = query.lineIds?.map((line) => line.toLowerCase());
    const data = fresh.filter(
      (fix) =>
        (!lines?.length || lines.includes(fix.lineId.toLowerCase())) &&
        (!query.boundingBox ||
          (fix.lon >= query.boundingBox[0] &&
            fix.lat >= query.boundingBox[1] &&
            fix.lon <= query.boundingBox[2] &&
            fix.lat <= query.boundingBox[3]))
    );
    return { ...result, data };
  }
  private async request(bounds?: string): Promise<ProviderResult<VehicleFix[]>> {
    const url = new URL('https://data.bus-data.dft.gov.uk/api/v1/datafeed/');
    url.searchParams.set('api_key', this.#apiKey);
    url.searchParams.set('operatorRef', 'TFLO');
    if (bounds) url.searchParams.set('boundingBox', bounds);
    try {
      const response = await this.fetcher(url.toString(), { signal: AbortSignal.timeout(this.timeoutMs) });
      if (response.status === 401 || response.status === 403)
        return {
          ok: false,
          issue: {
            kind: 'invalid-credentials',
            providerId: 'bods',
            name: BODS_DESCRIPTOR.name,
            credentials: BODS_DESCRIPTOR.credentials,
          },
        };
      if (response.status === 429)
        return {
          ok: false,
          issue: {
            kind: 'rate-limited',
            providerId: 'bods',
            name: BODS_DESCRIPTOR.name,
            retryAfterMs: BODS_DESCRIPTOR.minIntervalMs,
          },
        };
      if (!response.ok)
        return {
          ok: false,
          issue: { kind: 'unavailable', providerId: 'bods', name: BODS_DESCRIPTOR.name },
        };
      return {
        ok: true,
        data: parseBodsXml(await response.text()),
        providerId: 'bods',
        asOf: Date.now(),
        attribution: BODS_DESCRIPTOR.licence.attribution,
      };
    } catch {
      return {
        ok: false,
        issue: { kind: 'unavailable', providerId: 'bods', name: BODS_DESCRIPTOR.name },
      };
    }
  }
}
/** TfL arrival fields used to match a vehicle. */
export interface BusArrival {
  /** Vehicle registration or identifier. */
  vehicleId?: string | null;
  /** Line identifier. */
  lineId?: string | null;
  /** Time to station in seconds. */
  timeToStation?: number | null;
}
/** A vehicle position and its matching arrivals. */
export interface MergedBusFix<A extends BusArrival = BusArrival> {
  /** Vehicle registration or identifier. */
  vehicleId: string;
  /** Newest matching position, if available. */
  fix?: VehicleFix;
  /** Matching TfL arrivals. */
  arrivals: A[];
  /** Time to station in seconds. */
  timeToStation?: number;
  /** Whether matching arrival lines agree with the fix. */
  agreement: 'consistent' | 'divergent' | 'unmatched';
}
const normalize = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
/** Join TfL arrivals and BODS fixes by vehicle registration. */
export function mergeBusFixes<A extends BusArrival>(tflArrivals: A[], fixes: VehicleFix[]): MergedBusFix<A>[] {
  const vehicles = new Map<string, MergedBusFix<A>>();
  for (const fix of fixes) {
    const id = normalize(fix.vehicleId);
    if (!id) continue;
    const existing = vehicles.get(id);
    if (!existing || !existing.fix || existing.fix.recordedAt < fix.recordedAt)
      vehicles.set(id, { vehicleId: fix.vehicleId, fix, arrivals: [], agreement: 'unmatched' });
  }
  for (const arrival of tflArrivals) {
    const id = normalize(arrival.vehicleId ?? '');
    if (!id) continue;
    const vehicle = vehicles.get(id) ?? {
      vehicleId: arrival.vehicleId ?? id,
      arrivals: [],
      agreement: 'unmatched',
    };
    vehicle.arrivals.push(arrival);
    if (
      arrival.timeToStation != null &&
      (vehicle.timeToStation == null || arrival.timeToStation < vehicle.timeToStation)
    )
      vehicle.timeToStation = arrival.timeToStation;
    vehicles.set(id, vehicle);
  }
  for (const vehicle of vehicles.values()) {
    if (vehicle.fix && vehicle.arrivals.length)
      vehicle.agreement = vehicle.arrivals.some(
        (a) => a.lineId && normalize(a.lineId) !== normalize(vehicle.fix?.lineId ?? '')
      )
        ? 'divergent'
        : 'consistent';
  }
  return [...vehicles.values()];
}
