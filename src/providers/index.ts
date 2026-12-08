import { TflError } from '../errors';

/** Identifier for a data provider. */
export type ProviderId = string;
/** Data a provider can supply. */
export type Capability =
  | 'arrivals'
  | 'vehicle-positions'
  | 'movements'
  | 'berth-steps'
  | 'segment-times';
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
  role: 'primary' | 'reference';
  capabilities: Capability[];
  coverage: TravelMode[];
  runtime: 'any' | 'node-only' | 'relay-required';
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
/** Error carrying a provider issue. */
export class ProviderError extends TflError {
  constructor(public readonly issue: SourceIssue) {
    super(`Provider ${issue.providerId}: ${issue.kind}`);
    this.name = 'ProviderError';
  }
}
/** Error indicating that provider credentials are missing. */
export class MissingCredentialsError extends ProviderError {
  constructor(descriptor: ProviderDescriptor) {
    super({
      kind: 'missing-credentials',
      providerId: descriptor.id,
      name: descriptor.name,
      credentials: descriptor.credentials,
    });
    this.name = 'MissingCredentialsError';
  }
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
/** Registry of optional data providers. */
export class SourceRegistry {
  private readonly providers: DataProvider[];
  constructor(providers: DataProvider[] = []) {
    this.providers = providers;
  }
  list(): ProviderDescriptor[] {
    return [
      BODS_DESCRIPTOR,
      ...this.providers.filter((p) => p.descriptor.id !== 'bods').map((p) => p.descriptor),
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
  async vehiclePositions(query: VehiclePositionsQuery): Promise<ProviderResult<VehicleFix[]>> {
    const descriptor = this.list().find(
      (d) => d.coverage.includes(query.mode) && d.capabilities.includes('vehicle-positions')
    );
    if (!descriptor)
      return {
        ok: false,
        issue: {
          kind: 'no-coverage',
          providerId: 'sources',
          name: 'Data sources',
          mode: query.mode,
        },
      };
    const provider = this.providers.find((p) => p.descriptor.id === descriptor.id);
    if (!provider?.vehiclePositions)
      return {
        ok: false,
        issue: {
          kind: 'missing-credentials',
          providerId: descriptor.id,
          name: descriptor.name,
          credentials: descriptor.credentials,
        },
      };
    return provider.vehiclePositions(query);
  }
}
