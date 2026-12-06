import { TflError } from '../errors';

export type ProviderId = string;
export type Capability = 'arrivals' | 'vehicle-positions' | 'movements' | 'berth-steps' | 'segment-times';
export type TravelMode = 'bus' | 'tube' | 'dlr' | 'tram' | 'overground' | 'elizabeth-line' | 'national-rail' | 'river-bus';
export interface CredentialSpec { kind: 'api-key'; configKeys: string[]; free: boolean; signupUrl: string; docsUrl: string; summary: string }
export interface ProviderDescriptor {
  id: ProviderId; name: string; role: 'primary' | 'reference'; capabilities: Capability[];
  coverage: TravelMode[]; runtime: 'any' | 'node-only' | 'relay-required'; credentials: CredentialSpec;
  minIntervalMs: number; licence: { name: string; url: string; attribution: string };
}
export type SourceIssue = { kind: 'missing-credentials' | 'invalid-credentials' | 'unsupported-runtime' | 'rate-limited' | 'stale' | 'no-coverage' | 'unavailable'; providerId: ProviderId };
export type ProviderHealth = { status: 'ok' } | { status: 'degraded' | 'unavailable'; issue: SourceIssue };
export type ProviderResult<T> = { ok: true; data: T; providerId: ProviderId; asOf: number; attribution: string } | { ok: false; issue: SourceIssue };
export interface VehicleFix { vehicleId: string; lineId: string; lat: number; lon: number; bearingDeg?: number; destinationName?: string; recordedAt: number; operatorRef?: string; directionRef?: string }
export interface VehiclePositionsQuery { mode: TravelMode; lineIds?: string[]; boundingBox?: [number, number, number, number] }
export interface DataProvider { descriptor: ProviderDescriptor; health(): Promise<ProviderHealth>; vehiclePositions?(query: VehiclePositionsQuery): Promise<ProviderResult<VehicleFix[]>> }
export class ProviderError extends TflError {
  constructor(public readonly issue: SourceIssue) { super(`Provider ${issue.providerId}: ${issue.kind}`); this.name = 'ProviderError'; }
}
export class MissingCredentialsError extends ProviderError {
  constructor(providerId: ProviderId) { super({ kind: 'missing-credentials', providerId }); this.name = 'MissingCredentialsError'; }
}
export const BODS_DESCRIPTOR: ProviderDescriptor = {
  id: 'bods', name: 'Bus Open Data Service', role: 'reference', capabilities: ['vehicle-positions'], coverage: ['bus'], runtime: 'node-only',
  credentials: { kind: 'api-key', configKeys: ['apiKey'], free: true, signupUrl: 'https://www.bus-data.dft.gov.uk/', docsUrl: 'https://data.bus-data.dft.gov.uk/guidance/', summary: 'Register for a free BODS API key.' },
  minIntervalMs: 5000, licence: { name: 'Open Government Licence v3.0', url: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/', attribution: 'Contains public sector information licensed under the Open Government Licence v3.0.' },
};
export class SourceRegistry {
  private readonly providers: DataProvider[];
  constructor(providers: DataProvider[] = []) { this.providers = providers; }
  list(): ProviderDescriptor[] { return [BODS_DESCRIPTOR, ...this.providers.filter(p => p.descriptor.id !== 'bods').map(p => p.descriptor)]; }
  async status(): Promise<{ providerId: ProviderId; enabled: boolean; health: ProviderHealth }[]> {
    return Promise.all(this.list().map(async descriptor => {
      const provider = this.providers.find(p => p.descriptor.id === descriptor.id);
      if (!provider) return { providerId: descriptor.id, enabled: false, health: { status: 'unavailable', issue: { kind: 'missing-credentials', providerId: descriptor.id } } };
      try { const health = await provider.health(); return { providerId: descriptor.id, enabled: !(health.status !== 'ok' && health.issue.kind === 'missing-credentials'), health }; }
      catch { return { providerId: descriptor.id, enabled: true, health: { status: 'unavailable', issue: { kind: 'unavailable', providerId: descriptor.id } } }; }
    }));
  }
  async vehiclePositions(query: VehiclePositionsQuery): Promise<ProviderResult<VehicleFix[]>> {
    const descriptor = this.list().find(d => d.coverage.includes(query.mode) && d.capabilities.includes('vehicle-positions'));
    if (!descriptor) return { ok: false, issue: { kind: 'no-coverage', providerId: 'sources' } };
    const provider = this.providers.find(p => p.descriptor.id === descriptor.id);
    if (!provider?.vehiclePositions) return { ok: false, issue: { kind: 'missing-credentials', providerId: descriptor.id } };
    return provider.vehiclePositions(query);
  }
}
