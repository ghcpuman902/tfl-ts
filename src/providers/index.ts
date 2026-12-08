/** Identifier for a data provider. */
export type ProviderId = string;
/** Data a provider can supply. */
export type Capability = 'arrivals' | 'vehicle-positions';
/** Transport mode supported by a provider. Members may grow in minor releases. */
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
  /** Credential mechanism. */
  kind: 'api-key';
  /** Configuration keys used for credentials. */
  configKeys: string[];
  /** Whether credentials are free. */
  free: boolean;
  /** Credential registration URL. */
  signupUrl: string;
  /** Credential documentation URL. */
  docsUrl: string;
  /** How to obtain credentials. */
  summary: string;
}
/** Provider capabilities, coverage, runtime and licence. */
export interface ProviderDescriptor {
  /** Provider identifier. */
  id: ProviderId;
  /** Provider display name. */
  name: string;
  /** Provider role. */
  role: 'reference';
  /** Supported data capabilities. */
  capabilities: Capability[];
  /** Supported transport modes. */
  coverage: TravelMode[];
  /** Supported runtime. */
  runtime: 'any' | 'node-only';
  /** Credential requirements. */
  credentials: CredentialSpec;
  /** Minimum request interval in milliseconds. */
  minIntervalMs: number;
  /** Licence name, URL, and required attribution. */
  licence: {
    /** Licence name. */
    name: string;
    /** Licence URL. */
    url: string;
    /** Attribution to display with provider data. */
    attribution: string;
  };
}
/** Reason a provider cannot return data. Kinds may grow in minor releases.
 * `providerId` and `name` identify the source. Credential issues include `credentials`;
 * `needs` identifies the required runtime, `retryAfterMs` is the wait before retrying,
 * `ageMs` is the age of the freshest fix, and `mode` is the requested mode.
 */
export type SourceIssue = {
  /** Provider identifier. */
  providerId: ProviderId;
  /** Provider display name. */
  name: string;
} & (
  | { /** Credential failure. */ kind: 'missing-credentials' | 'invalid-credentials'; /** Credential requirements. */ credentials: CredentialSpec }
  | { /** Runtime failure. */ kind: 'unsupported-runtime'; /** Required runtime. */ needs: 'node' }
  | { /** Rate limit failure. */ kind: 'rate-limited'; /** Milliseconds to wait before retrying. */ retryAfterMs: number }
  | { /** Stale data. */ kind: 'stale'; /** Age of the freshest fix in milliseconds. */ ageMs: number }
  | { /** Unsupported mode. */ kind: 'no-coverage'; /** Requested mode. */ mode: TravelMode }
  | { /** Provider unavailable. */ kind: 'unavailable' }
);
/** Current availability of a provider. */
export type ProviderHealth =
  | { /** Health state. */ status: 'ok' }
  | { /** Health state. */ status: 'degraded' | 'unavailable'; /** Reason for the state. */ issue: SourceIssue };
/** Provider data or an issue explaining its absence. */
export type ProviderResult<T> =
  | {
      /** Marks a successful result. */
      ok: true;
      /** Returned data. */
      data: T;
      /** Provider identifier. */
      providerId: ProviderId;
      /** Result timestamp in epoch milliseconds. */
      asOf: number;
      /** Attribution to display with the data. */
      attribution: string;
    }
  | { /** Marks a failed result. */ ok: false; /** Reason data is unavailable. */ issue: SourceIssue };
/** A recorded vehicle position. */
export interface VehicleFix {
  /** Vehicle identifier. */
  vehicleId: string;
  /** Line identifier. */
  lineId: string;
  /** Latitude in degrees. */
  lat: number;
  /** Longitude in degrees. */
  lon: number;
  /** Bearing in degrees. */
  bearingDeg?: number;
  /** Destination name. */
  destinationName?: string;
  /** Position timestamp in epoch milliseconds. */
  recordedAt: number;
  /** Operator reference. */
  operatorRef?: string;
  /** Direction reference. */
  directionRef?: string;
}
/** Filters for a vehicle positions request. */
export interface VehiclePositionsQuery {
  /** Requested transport mode. */
  mode: TravelMode;
  /** Optional line identifiers to filter. */
  lineIds?: string[];
  /** Optional bounds in [minLon, minLat, maxLon, maxLat] order. Invalid bounds return unavailable without a request. */
  boundingBox?: [number, number, number, number];
}
/** Interface implemented by an optional data provider. */
export interface DataProvider {
  /** Provider metadata. */
  descriptor: ProviderDescriptor;
  /** Report provider availability. */
  health(): Promise<ProviderHealth>;
  /** Fetch positions matching the query. */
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
/** Availability of a registered provider. */
export interface SourceStatus {
  /** Provider identifier. */
  providerId: ProviderId;
  /** Whether the provider is configured. */
  enabled: boolean;
  /** Current provider health. */
  health: ProviderHealth;
}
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
  async status(): Promise<SourceStatus[]> {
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
