import { Modes, ServiceTypes, DisruptionCategories, Severity } from './generated/meta/Meta';
import { Lines } from './generated/meta/Line';
import type { RetiredLineId } from './generated/meta/RetiredIds';
import type { StaticLineId } from './generated/meta/StationSequence';

export type ModeName = (typeof Modes)[number]['modeName'];
export type ServiceType = (typeof ServiceTypes)[number];
export type DisruptionCategory = (typeof DisruptionCategories)[number];
/** Line ids tfl-ts knows about, including ones TfL has retired (see RetiredLineId). */
export type TflLineId = (typeof Lines)[number]['id'] | RetiredLineId;

/**
 * A line id that may be one tfl-ts has not heard of yet. Suggests known ids in
 * the editor but accepts any string, so a new TfL line never breaks a build.
 * Prefer it over TflLineId for values that come from TfL at runtime; the closed
 * unions will move to this shape in a future major release.
 * @example
 * const fromApi: OpenLineId = arrival.lineId; // compiles for new lines too
 */
export type OpenLineId = TflLineId | (string & {});

/**
 * A mode name that may be one tfl-ts has not heard of yet. Suggests known modes
 * but accepts any string. Prefer it for values that come from TfL at runtime.
 * @example
 * const mode: OpenModeName = prediction.modeName;
 */
export type OpenModeName = ModeName | (string & {});

/**
 * A line id for LINE_STATION_SEQUENCES lookups that may not be in the snapshot.
 * Index with it through a Partial record and handle undefined.
 * @example
 * const seq = (LINE_STATION_SEQUENCES as Partial<Record<OpenStaticLineId, unknown>>)[id];
 */
export type OpenStaticLineId = StaticLineId | (string & {});

const modeMetadata: Record<
  string,
  {
    isTflService: boolean;
    isFarePaying: boolean;
    isScheduledService: boolean;
  }
> = Modes.reduce(
  (acc, mode) => {
    acc[mode.modeName] = {
      isTflService: mode.isTflService,
      isFarePaying: mode.isFarePaying,
      isScheduledService: mode.isScheduledService,
    };
    return acc;
  },
  {} as Record<
    string,
    {
      isTflService: boolean;
      isFarePaying: boolean;
      isScheduledService: boolean;
    }
  >,
);

const buildLineIds = () => {
  const lineIds: Record<string, Record<string, string>> = {
    tube: {},
    dlr: {},
    overground: {},
    tram: {},
    bus: {},
  };

  Lines.forEach((line) => {
    const modeName = line.modeName;
    if (modeName in lineIds) {
      lineIds[modeName][line.name.toUpperCase()] = line.id;
    }
  });

  return lineIds;
};

const buildSeverityByMode = (): Record<string, Array<{ level: number; description: string }>> => {
  const severityMap: Record<string, Array<{ level: number; description: string }>> = {};

  Severity.forEach((severity) => {
    if (!severityMap[severity.modeName]) {
      severityMap[severity.modeName] = [];
    }
    severityMap[severity.modeName].push({
      level: severity.severityLevel,
      description: severity.description,
    });
  });

  return severityMap;
};

const buildSeverityDescriptions = (): readonly string[] => {
  const descriptions = new Set<string>();
  Severity.forEach((severity) => {
    descriptions.add(severity.description);
  });
  return Array.from(descriptions).sort();
};

export const LINE_IDS = buildLineIds();
export const MODES = modeMetadata;
export const SERVICE_TYPES = {
  REGULAR: 'Regular' as ServiceType,
  NIGHT: 'Night' as ServiceType,
} as const;
export const DIRECTIONS = {
  INBOUND: 'inbound',
  OUTBOUND: 'outbound',
  ALL: 'all',
} as const;
export const severityByMode = buildSeverityByMode();
export const severityDescriptions = buildSeverityDescriptions();

export type TflMode = keyof typeof MODES;
export type TflServiceType = (typeof SERVICE_TYPES)[keyof typeof SERVICE_TYPES];
export type TflDirection = (typeof DIRECTIONS)[keyof typeof DIRECTIONS];
