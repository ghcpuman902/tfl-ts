/** Identifier for a data provider. */
export type ProviderId = string;
/** Data a provider can supply. */
export type Capability = 'arrivals' | 'vehicle-positions';
/** Transport mode supported by a provider. */
export type TravelMode =
  | 'bus'
  | 'tube'
  | 'dlr'
  | 'tram'
  | 'overground'
  | 'elizabeth-line'
  | 'national-rail'
  | 'river-bus';
/** How to obtain and configure provider credentials. */
export interface CredentialSpec {
  kind: 'api-key';
  configKeys: string[];
  free: boolean;
  signupUrl: string;
  docsUrl: string;
  summary: string;
}
/** Provider capabilities, coverage, runtime and licence. */
export interface ProviderDescriptor {
  id: ProviderId;
  name: string;
  role: 'reference';
  capabilities: Capability[];
  coverage: TravelMode[];
  runtime: 'any' | 'node-only';
  credentials: CredentialSpec;
  minIntervalMs: number;
  licence: { name: string; url: string; attribution: string };
}
/** Reason a provider cannot return data. */
export type SourceIssue = { providerId: ProviderId; name: string } & (
  | { kind: 'missing-credentials' | 'invalid-credentials'; credentials: CredentialSpec }
  | { kind: 'unsupported-runtime'; needs: 'node' }
  | { kind: 'rate-limited'; retryAfterMs: number }
  | { kind: 'stale'; ageMs: number }
  | { kind: 'no-coverage'; mode: TravelMode }
  | { kind: 'unavailable' }
);
/** Current availability of a provider. */
export type ProviderHealth =
  | { status: 'ok' }
  | { status: 'degraded' | 'unavailable'; issue: SourceIssue };
/** Provider data or an issue explaining its absence. */
export type ProviderResult<T> =
  | { ok: true; data: T; providerId: ProviderId; asOf: number; attribution: string }
  | { ok: false; issue: SourceIssue };
/** A recorded vehicle position. */
export interface VehicleFix {
  vehicleId: string;
  lineId: string;
  lat: number;
  lon: number;
  bearingDeg?: number;
  destinationName?: string;
  recordedAt: number;
  operatorRef?: string;
  directionRef?: string;
}
/** Filters for a vehicle positions request. */
export interface VehiclePositionsQuery {
  mode: TravelMode;
  lineIds?: string[];
  boundingBox?: [number, number, number, number];
}
/** Interface implemented by an optional data provider. */
export interface DataProvider {
  descriptor: ProviderDescriptor;
  health(): Promise<ProviderHealth>;
  vehiclePositions?(query: VehiclePositionsQuery): Promise<ProviderResult<VehicleFix[]>>;
}
/** Metadata for the Bus Open Data Service provider. */
export const BODS_DESCRIPTOR: ProviderDescriptor = {
  id: 'bods',
  name: 'Bus Open Data Service',
  role: 'reference',
  capabilities: ['vehicle-positions'],
  coverage: ['bus'],
  runtime: 'node-only',
  credentials: {
    kind: 'api-key',
    configKeys: ['apiKey'],
    free: true,
    signupUrl: 'https://www.bus-data.dft.gov.uk/',
    docsUrl: 'https://data.bus-data.dft.gov.uk/guidance/',
    summary: 'Register for a free BODS API key.',
  },
  minIntervalMs: 5000,
  licence: {
    name: 'Bus Open Data Service terms',
    url: 'https://www.bus-data.dft.gov.uk/',
    attribution: 'Bus location data from the Bus Open Data Service (Department for Transport).',
  },
};
Object.freeze(BODS_DESCRIPTOR.capabilities);
Object.freeze(BODS_DESCRIPTOR.coverage);
Object.freeze(BODS_DESCRIPTOR.credentials.configKeys);
Object.freeze(BODS_DESCRIPTOR.credentials);
Object.freeze(BODS_DESCRIPTOR.licence);
Object.freeze(BODS_DESCRIPTOR);
/** Registry of optional data providers. */
export class SourceRegistry {
  private readonly providers: DataProvider[];
  /** Duplicate provider IDs are ignored after the first occurrence. */
  constructor(providers: DataProvider[] = []) {
    this.providers = providers.filter((provider, index) =>
      providers.findIndex((other) => other.descriptor.id === provider.descriptor.id) === index
    );
  }
  list(): ProviderDescriptor[] {
    return [
      ...this.providers.map(({ descriptor }) => ({
        ...descriptor,
        capabilities: [...descriptor.capabilities],
        coverage: [...descriptor.coverage],
        credentials: { ...descriptor.credentials, configKeys: [...descriptor.credentials.configKeys] },
        licence: { ...descriptor.licence },
      })),
      ...(!this.providers.some((p) => p.descriptor.id === 'bods') ? [BODS_DESCRIPTOR] : []),
    ];
  }
  async status(): Promise<{ providerId: ProviderId; enabled: boolean; health: ProviderHealth }[]> {
    return Promise.all(
      this.list().map(async (descriptor) => {
        const provider = this.providers.find((p) => p.descriptor.id === descriptor.id);
        if (!provider)
          return {
            providerId: descriptor.id,
            enabled: false,
            health: {
              status: 'unavailable',
              issue: {
                kind: 'missing-credentials',
                providerId: descriptor.id,
                name: descriptor.name,
                credentials: descriptor.credentials,
              },
            },
          };
        try {
          const health = await provider.health();
          return {
            providerId: descriptor.id,
            enabled: !(health.status !== 'ok' && health.issue.kind === 'missing-credentials'),
            health,
          };
        } catch {
          return {
            providerId: descriptor.id,
            enabled: true,
            health: {
              status: 'unavailable',
              issue: { kind: 'unavailable', providerId: descriptor.id, name: descriptor.name },
            },
          };
        }
      })
    );
  }
  /** Query the first matching provider; failures do not fall back to another provider. */
  async vehiclePositions(query: VehiclePositionsQuery): Promise<ProviderResult<VehicleFix[]>> {
    const provider = this.providers.find(
      (p) => p.descriptor.coverage.includes(query.mode) && p.vehiclePositions
    );
    if (provider?.vehiclePositions) {
      try {
        return await provider.vehiclePositions(query);
      } catch {
        return { ok: false, issue: { kind: 'unavailable', providerId: provider.descriptor.id, name: provider.descriptor.name } };
      }
    }
    if (query.mode === 'bus')
      return {
        ok: false,
        issue: {
          kind: 'missing-credentials',
          providerId: BODS_DESCRIPTOR.id,
          name: BODS_DESCRIPTOR.name,
          credentials: BODS_DESCRIPTOR.credentials,
        },
      };
    return {
      ok: false,
      issue: {
        kind: 'no-coverage',
        providerId: 'sources',
        name: 'Data sources',
        mode: query.mode,
      },
    };
  }
}
