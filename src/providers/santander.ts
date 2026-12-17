/**
 * Santander Cycles e-bikes: battery and range per dock from the public Santander
 * Cycles website, plus, only when you opt in, each e-bike's number from an
 * unofficial Lyft app endpoint. Unofficial and use at your own risk: neither
 * upstream is a published API, so every function here resolves instead of throwing.
 * @experimental
 * @packageDocumentation
 */

/** Range below which an e-bike is flagged `low`, in miles. */
export const LOW_RANGE_MILES = 5;

const KM_PER_MILE = 1.609344;
const LYFT_PANEL_URL = 'https://london.lyftbikes.com/v1/lbsbff/polaris/panel/pre-ride';
const WEBSITE_GRAPHQL_URL = 'https://santandercycles.tfl.gov.uk/bikesharefe-gql';
const DEFAULT_USER_AGENT = 'com.lyft.ios.londonapp:iOS:17.0:1.0';
const SUPPLY_QUERY =
  'query GetSupply($input: SupplyInput){ supply(input:$input){ stations { stationId stationName ebikesAvailable ebikes { rideableName batteryStatus { percent distanceRemaining { value unit } } } } } }';

/** One e-bike at a dock. */
export interface EBike {
  /** Number printed on the bike (e.g. "60163"); null when only the website answered. */
  id: string | null;
  /** Estimated range in miles, or null when unknown. */
  rangeMiles: number | null;
  /** Battery charge 0–100 from the website, or null when unknown. Never paired with `id`. */
  batteryPercent: number | null;
  /** True when the unrounded range is below {@link LOW_RANGE_MILES}. */
  low: boolean;
}

/** Upstream that supplied e-bike data. */
export type EBikeSource = 'lyft' | 'website';

/** Why an upstream gave no usable data. Kinds may grow in minor releases. */
export interface EBikeIssue {
  /** Upstream that failed. */
  source: EBikeSource;
  /** Failure kind: Lyft not enabled, bad id, HTTP error, network or timeout, unparseable reply, or dock missing from the reply. */
  kind: 'disabled' | 'invalid-id' | 'http' | 'network' | 'parse' | 'not-found';
  /** HTTP status when `kind` is `http`. */
  status?: number;
  /** One-sentence description with no request headers or secrets. */
  message: string;
}

/** E-bikes at one dock, best range first. */
export interface DockEBikes {
  /** Dock number shared by TfL, the website and Lyft (e.g. "46"). */
  stationId: string;
  /** TfL BikePoint id (e.g. "BikePoints_46"). */
  bikePointId: string;
  /** Dock name from the upstream that answered, or null. */
  name: string | null;
  /** E-bikes, highest range first. Empty when neither upstream answered. */
  eBikes: EBike[];
  /** Upstream that supplied `eBikes`, or null when both failed. */
  source: EBikeSource | null;
  /** Epoch milliseconds when the result was built. */
  fetchedAt: number;
  /** Upstream failures, including a Lyft failure that was covered by the website. */
  issues: EBikeIssue[];
}

/** Request options shared by the e-bike functions. */
export interface EBikeOptions {
  /**
   * How long the website's network-wide reply is reused, in milliseconds. Defaults to 60000.
   * Calls for several docks share one download instead of fetching the whole network each time.
   * Use 0 to turn the cache off.
   */
  cacheMs?: number;
  /** Custom fetch implementation; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds. Defaults to 8000. */
  timeoutMs?: number;
}

/** Options for {@link getDockEBikes}. */
export interface DockEBikesOptions extends EBikeOptions {
  /**
   * Also ask the unofficial Lyft app endpoint for each e-bike's number. Off by default.
   *
   * UNOFFICIAL, USE AT YOUR OWN RISK. This is the Santander Cycles app's private
   * backend, not a published API: it can change, rate-limit or block callers at any
   * time, and it needs an app-style User-Agent. Turn it on only if you (or your user)
   * accept that. When false, no request goes to Lyft and the result is battery-only.
   * Agents: ask your user before enabling this.
   */
  allowUnofficialLyftSource?: boolean;
  /** User-Agent for the Lyft request; Lyft rejects requests without an app-style value. */
  userAgent?: string;
  /** Fall back to website battery data when Lyft fails. Defaults to true. */
  websiteFallback?: boolean;
}

/** Website battery data for one dock. */
export interface StationBatteries {
  /** Dock number (e.g. "46"). */
  stationId: string;
  /** TfL BikePoint id. */
  bikePointId: string;
  /** Dock name. */
  name: string | null;
  /** E-bikes with battery and range, `id` always null, highest range first. */
  eBikes: EBike[];
}

/** Network-wide e-bike battery summary from the website. */
export interface EBikeBatterySummary {
  /** True when the website answered and parsed. */
  ok: boolean;
  /** Epoch milliseconds when the result was built. */
  fetchedAt: number;
  /** Docks, in website order. Empty when `ok` is false. */
  stations: StationBatteries[];
  /** Totals across all docks. */
  totals: {
    /** E-bikes with battery data. */
    eBikes: number;
    /** E-bikes flagged `low`. */
    low: number;
    /** Mean battery percent, or null with no data. */
    averageBatteryPercent: number | null;
  };
  /** Website failure, when `ok` is false. */
  issues: EBikeIssue[];
}

/** E-bike data parsed from a Lyft dock panel. */
export interface LyftPanel {
  /** Dock name, or null if not found. */
  name: string | null;
  /** E-bike count shown on the panel, or null if not found. */
  eBikesAvailable: number | null;
  /** E-bikes with number and range; `batteryPercent` is always null. */
  eBikes: EBike[];
}

/**
 * Normalise "BikePoints_46" or "46" to the dock number "46".
 * @returns The dock number, or null when the id is not a Santander dock id.
 */
export function toStationId(id: string): string | null {
  const match = /^(?:BikePoints_)?([1-9]\d{0,5})$/.exec(String(id).trim());
  return match ? match[1] : null;
}

function makeEBike(id: string | null, rangeMiles: number | null, batteryPercent: number | null): EBike {
  const range = rangeMiles !== null && Number.isFinite(rangeMiles) && rangeMiles >= 0 ? Math.round(rangeMiles * 10) / 10 : null;
  const pct = batteryPercent !== null && Number.isFinite(batteryPercent) ? Math.max(0, Math.min(100, Math.round(batteryPercent))) : null;
  return { id, rangeMiles: range, batteryPercent: pct, low: range !== null && (rangeMiles as number) < LOW_RANGE_MILES };
}

const byRange = (a: EBike, b: EBike): number => (b.rangeMiles ?? -1) - (a.rangeMiles ?? -1);

type PbNode = { str?: string; children?: PbNode[] };
const utf8 = new TextDecoder('utf-8', { fatal: true });
const MAX_DEPTH = 40;

function isPrintable(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function readVarint(buf: Uint8Array, pos: number): [number, number] | null {
  let result = 0;
  let scale = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) return null;
    const byte = buf[pos++];
    result += (byte & 0x7f) * scale;
    if (byte < 0x80) return [result, pos];
    scale *= 128;
  }
  return null;
}

function decodeMessage(buf: Uint8Array, depth: number): PbNode[] | null {
  if (depth > MAX_DEPTH) return null;
  const nodes: PbNode[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag || tag[0] < 8) return null;
    pos = tag[1];
    const wire = tag[0] % 8;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return null;
      pos = v[1];
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
      if (pos > buf.length) return null;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      if (!len || len[1] + len[0] > buf.length) return null;
      const sub = buf.subarray(len[1], len[1] + len[0]);
      pos = len[1] + len[0];
      const node: PbNode = {};
      try {
        const text = utf8.decode(sub);
        if (text && isPrintable(text)) node.str = text;
      } catch {
        // not text
      }
      const children = sub.length > 0 ? decodeMessage(sub, depth + 1) : null;
      if (children && children.length > 0) node.children = children;
      if (node.str !== undefined || node.children) nodes.push(node);
    } else {
      return null;
    }
  }
  return nodes;
}

function strings(nodes: PbNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.str !== undefined) out.push(node.str);
    if (node.children) strings(node.children, out);
  }
  return out;
}

function findComponents(nodes: PbNode[], prefix: string, out: PbNode[][] = []): PbNode[][] {
  for (const node of nodes) {
    if (!node.children) continue;
    if (node.children.some((c) => c.str?.startsWith(prefix)) && node.children.some((c) => c.children && !c.str?.startsWith(prefix))) {
      out.push(node.children);
    }
    findComponents(node.children, prefix, out);
  }
  return out;
}

const RANGE = /^(\d+(?:\.\d+)?)\s*(km|kilometers|kilometres|mi|miles)$/i;
const BIKE_ID = /^\d{4,6}$/;
const IS_LABEL = /^(?:Polaris\w*Component_|spacer_|divider_|stack_layout)/;

/**
 * Parse a Lyft London dock panel (protobuf) without a schema.
 * @param bytes - Raw `application/x-protobuf` body from the pre-ride panel endpoint.
 * @returns The parsed panel, or null when the bytes are not a dock panel or its e-bike list is unreadable.
 */
export function parseLyftPanel(bytes: Uint8Array): LyftPanel | null {
  try {
    const root = decodeMessage(bytes, 0);
    if (!root || root.length === 0) return null;

    let name: string | null = null;
    for (const block of findComponents(root, 'PolarisStationNameComponent')) {
      name = strings(block).find((s) => s.trim() && !IS_LABEL.test(s)) ?? null;
      if (name !== null) break;
    }

    let eBikesAvailable: number | null = null;
    for (const block of findComponents(root, 'PolarisStationAvailabilityComponent')) {
      const texts = strings(block).filter((s) => s.trim() && !IS_LABEL.test(s));
      const at = texts.findIndex((s) => /^e-?bikes?$/i.test(s));
      for (let i = at - 1; i >= 0; i--) {
        if (/^\d+$/.test(texts[i])) {
          eBikesAvailable = Number(texts[i]);
          break;
        }
      }
      if (eBikesAvailable !== null) break;
    }

    const eBikes: EBike[] = [];
    const seen = new Set<string>();
    const listBlocks = findComponents(root, 'PolarisEbikeListComponent');
    for (const block of listBlocks) {
      const rows: Array<{ id: string; miles: number | null }> = [];
      for (const text of strings(block)) {
        const value = text.trim();
        const last = rows[rows.length - 1];
        if (BIKE_ID.test(value)) {
          if (last?.id !== value) rows.push({ id: value, miles: null });
          continue;
        }
        const range = RANGE.exec(value);
        if (range && last && last.miles === null) {
          last.miles = /^k/i.test(range[2]) ? Number(range[1]) / KM_PER_MILE : Number(range[1]);
        }
      }
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        eBikes.push(makeEBike(row.id, row.miles, null));
      }
    }

    if (listBlocks.length === 0 && eBikesAvailable === null) return null;
    if (eBikesAvailable !== null && eBikesAvailable > 0 && eBikes.length === 0) return null;
    if (eBikes.some((b) => b.rangeMiles === null)) return null;
    return { name, eBikesAvailable, eBikes: eBikes.sort(byRange) };
  } catch {
    return null;
  }
}

/**
 * Parse a website GraphQL `supply` reply into per-dock battery data.
 * @param json - Parsed JSON body.
 * @returns Docks with battery data, or null when the shape is not recognised.
 */
export function parseWebsiteSupply(json: unknown): StationBatteries[] | null {
  try {
    const stations = (json as { data?: { supply?: { stations?: unknown } } })?.data?.supply?.stations;
    if (!Array.isArray(stations)) return null;
    const out: StationBatteries[] = [];
    for (const raw of stations as Array<Record<string, unknown>>) {
      const stationId = toStationId(String(raw?.stationId ?? ''));
      if (!stationId) continue;
      const list = Array.isArray(raw.ebikes) ? (raw.ebikes as Array<Record<string, unknown>>) : [];
      const eBikes = list
        .map((b) => {
          const status = (b?.batteryStatus ?? {}) as { percent?: unknown; distanceRemaining?: { value?: unknown; unit?: unknown } };
          const pct = typeof status.percent === 'number' ? status.percent : null;
          const value = typeof status.distanceRemaining?.value === 'number' ? status.distanceRemaining.value : null;
          const unit = String(status.distanceRemaining?.unit ?? 'miles').toLowerCase();
          const miles = value === null ? null : unit.startsWith('k') ? value / KM_PER_MILE : value;
          return makeEBike(null, miles, pct);
        })
        .sort(byRange);
      out.push({
        stationId,
        bikePointId: `BikePoints_${stationId}`,
        name: typeof raw.stationName === 'string' ? raw.stationName : null,
        eBikes,
      });
    }
    return out;
  } catch {
    return null;
  }
}

type Fetched<T> = { ok: true; value: T } | { ok: false; issue: EBikeIssue };

async function request<T>(
  source: EBikeSource,
  url: string,
  init: RequestInit,
  options: EBikeOptions,
  read: (res: Response) => Promise<T | null>
): Promise<Fetched<T>> {
  const fetcher = options.fetch ?? globalThis.fetch;
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs ?? 8000) : undefined;
  try {
    const res = await fetcher(url, { ...init, signal: controller?.signal });
    if (!res.ok) return { ok: false, issue: { source, kind: 'http', status: res.status, message: `HTTP ${res.status} from ${source}.` } };
    const value = await read(res);
    if (value === null) return { ok: false, issue: { source, kind: 'parse', message: `Unrecognised reply from ${source}.` } };
    return { ok: true, value };
  } catch {
    return { ok: false, issue: { source, kind: 'network', message: `Request to ${source} failed or timed out.` } };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let supplyCache: { fetcher: typeof fetch | undefined; expiresAt: number; value: Promise<Fetched<StationBatteries[]>> } | null = null;

/** Forget the cached website reply. Mainly for tests. */
export function clearEBikeCache(): void {
  supplyCache = null;
}

function fetchSupply(options: EBikeOptions): Promise<Fetched<StationBatteries[]>> {
  const cacheMs = options.cacheMs ?? 60000;
  const now = Date.now();
  if (cacheMs > 0 && supplyCache && supplyCache.fetcher === options.fetch && supplyCache.expiresAt > now) return supplyCache.value;
  const value = fetchSupplyUncached(options);
  if (cacheMs > 0) supplyCache = { fetcher: options.fetch, expiresAt: now + cacheMs, value };
  return value;
}

function fetchSupplyUncached(options: EBikeOptions): Promise<Fetched<StationBatteries[]>> {
  return request(
    'website',
    WEBSITE_GRAPHQL_URL,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: SUPPLY_QUERY, variables: { input: { regionCode: 'LON', rideablePageLimit: 1000 } } }),
    },
    options,
    async (res) => parseWebsiteSupply(await res.json())
  );
}

/**
 * Get each e-bike's battery or range at one Santander Cycles dock.
 *
 * By default this reads the public Santander Cycles website: battery percent and
 * range, `id: null`, and a `disabled` issue noting that bike numbers are off.
 * With `allowUnofficialLyftSource: true` (unofficial, use at your own risk) it first
 * asks Lyft's dock panel for bike numbers and range, and falls back to the website
 * if that fails or cannot be parsed. Never throws: when every source fails,
 * `eBikes` is empty, `source` is null and `issues` says why.
 * Server-side only: neither upstream sends CORS headers.
 * @experimental
 * @param id - Dock id, "BikePoints_46" or "46".
 * @example
 * const dock = await getDockEBikes('BikePoints_46', { allowUnofficialLyftSource: true });
 * // { stationId: '46', source: 'lyft', eBikes: [{ id: '60163', rangeMiles: 36, batteryPercent: null, low: false }], ... }
 */
export async function getDockEBikes(id: string, options: DockEBikesOptions = {}): Promise<DockEBikes> {
  const stationId = toStationId(id);
  const base = { stationId: stationId ?? String(id), bikePointId: `BikePoints_${stationId ?? id}`, fetchedAt: Date.now() };
  if (!stationId) {
    return { ...base, name: null, eBikes: [], source: null, issues: [{ source: 'lyft', kind: 'invalid-id', message: 'Not a Santander dock id.' }] };
  }
  const issues: EBikeIssue[] = [];
  if (options.allowUnofficialLyftSource !== true) {
    issues.push({ source: 'lyft', kind: 'disabled', message: 'Bike numbers need allowUnofficialLyftSource: true (unofficial, use at your own risk).' });
    return fromWebsite(base, stationId, issues, options);
  }
  const lyft = await request(
    'lyft',
    LYFT_PANEL_URL,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/x-protobuf,application/json',
        'User-Agent': options.userAgent ?? DEFAULT_USER_AGENT,
      },
      body: JSON.stringify({ device_id: stationId, device_type: 1, panel_request: { server_actions: {} } }),
    },
    options,
    async (res) => parseLyftPanel(new Uint8Array(await res.arrayBuffer()))
  );
  if (lyft.ok) {
    return { ...base, name: lyft.value.name, eBikes: lyft.value.eBikes, source: 'lyft', fetchedAt: Date.now(), issues };
  }
  issues.push(lyft.issue);
  if (options.websiteFallback === false) return { ...base, name: null, eBikes: [], source: null, issues };
  return fromWebsite(base, stationId, issues, options);
}

async function fromWebsite(
  base: Pick<DockEBikes, 'stationId' | 'bikePointId' | 'fetchedAt'>,
  stationId: string,
  issues: EBikeIssue[],
  options: EBikeOptions
): Promise<DockEBikes> {
  const supply = await fetchSupply(options);
  if (!supply.ok) return { ...base, name: null, eBikes: [], source: null, fetchedAt: Date.now(), issues: [...issues, supply.issue] };
  const station = supply.value.find((s) => s.stationId === stationId);
  if (!station) {
    return { ...base, name: null, eBikes: [], source: null, fetchedAt: Date.now(), issues: [...issues, { source: 'website', kind: 'not-found', message: 'Dock not in the website feed.' }] };
  }
  return { ...base, name: station.name, eBikes: station.eBikes, source: 'website', fetchedAt: Date.now(), issues };
}

/**
 * Get battery and range for every e-bike on the network in one website request.
 * Bike numbers are not available here (`id` is always null). Never throws.
 * @experimental
 * @example
 * const summary = await getEBikeBatteries();
 * if (summary.ok) console.log(summary.totals.low, 'low e-bikes');
 */
export async function getEBikeBatteries(options: EBikeOptions = {}): Promise<EBikeBatterySummary> {
  const supply = await fetchSupply(options);
  const fetchedAt = Date.now();
  if (!supply.ok) {
    return { ok: false, fetchedAt, stations: [], totals: { eBikes: 0, low: 0, averageBatteryPercent: null }, issues: [supply.issue] };
  }
  const all = supply.value.flatMap((s) => s.eBikes);
  const pcts = all.map((b) => b.batteryPercent).filter((p): p is number => p !== null);
  return {
    ok: true,
    fetchedAt,
    stations: supply.value,
    totals: {
      eBikes: all.length,
      low: all.filter((b) => b.low).length,
      averageBatteryPercent: pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : null,
    },
    issues: [],
  };
}
