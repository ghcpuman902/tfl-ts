import { STATION_HUB_LIST } from '../generated/meta/StationHubs';
import { LINE_STATION_SEQUENCES } from '../generated/meta/StationSequence';
import type { LineTopology } from './types';

/** Parsed state of a TfL `currentLocation` string. */
export type ParsedLocation =
  | { state: 'at'; stationText: string }
  | { state: 'away'; phase: 'departed' | 'between' | 'approaching'; stationText: string };

/**
 * Normalise a station name or `currentLocation` fragment for matching against
 * static station names on a line.
 */
export const normalizeStationName = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/platform\s*\d+.*$/i, '')
    .replace(/\b(underground|dlr|rail|overground)\s+station\b/g, '')
    .replace(/\bstation\b/g, '')
    .replace(/\bst\.?(?=\s|$)/g, 'saint')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]/g, '');

const AT_RE = /^At\s+(.+)$/;
const DEPARTED_RE = /^(?:Left|Departed|Leaving|Departing)\s+(.+)$/;
const BETWEEN_RE = /^Between\s+(.+)$/;
const APPROACHING_RE = /^Approaching\s+(.+)$/;

/**
 * Strict, fail-closed parser for TfL `currentLocation` strings.
 *
 * Returns `null` for blank, depot/siding, malformed, or unfamiliar strings so
 * callers skip uncertain transitions rather than guessing.
 */
export const parseCurrentLocation = (
  location: string | null | undefined
): ParsedLocation | null => {
  if (!location) return null;
  const trimmed = location.trim();
  if (!trimmed) return null;

  // Reject sidings, depots, loops, and vague proximity strings explicitly.
  if (/\b(siding|sidings|depot|loop|vicinity)\b/i.test(trimmed)) {
    return null;
  }

  let match = AT_RE.exec(trimmed);
  if (match) {
    const stationText = match[1].trim();
    return stationText ? { state: 'at', stationText } : null;
  }

  match = DEPARTED_RE.exec(trimmed);
  if (match) {
    const stationText = match[1].trim();
    return stationText ? { state: 'away', phase: 'departed', stationText } : null;
  }

  match = BETWEEN_RE.exec(trimmed);
  if (match) {
    const stationText = match[1].trim();
    return stationText ? { state: 'away', phase: 'between', stationText } : null;
  }

  match = APPROACHING_RE.exec(trimmed);
  if (match) {
    const stationText = match[1].trim();
    return stationText ? { state: 'away', phase: 'approaching', stationText } : null;
  }

  return null;
};

/**
 * Location-string spellings that differ from the station names in the bundled
 * sequences, keyed and valued by {@link normalizeStationName} output.
 */
const LOCATION_NAME_ALIASES: ReadonlyMap<string, string> = new Map([
  ['saintjohnwood', 'saintjohnswood'],
  ['heathrowterminal123', 'heathrowterminals2and3'],
  ['paddingtonsuburban', 'paddingtonhandclineunderground'],
]);

/**
 * Parenthetical line qualifiers that distinguish same-named stations, such as
 * "Edgware Road (Bakerloo)". Dropping them yields the name used in location strings.
 */
const LINE_QUALIFIER_RE = /\s*\((?:[^)]*\bline\b|bakerloo|central|london)\)/gi;

/** Station name without its line qualifier, e.g. "Edgware Road" or "Paddington". */
const withoutLineQualifier = (name: string): string =>
  name.replace(LINE_QUALIFIER_RE, '').replace(/[-\s]+underground$/i, '');

/**
 * Suffixes seen after station names in recorded location strings:
 * ", heading towards Kings Cross", "Platform 2", ", platform 1", "Plaform 1",
 * "platform", "P7", "Platform 1 and 2", "(20B-20A)" and "at Point 20A".
 */
const LOCATION_SUFFIX_RE =
  /(?:,?\s+heading\s+(?:towards|to)\s.*|,?\s+(?:plat?form(?:\s*\d+(?:\s+and\s+\d+)?)?|p\d+)|\s+\(\d+[a-z]?(?:-\d+[a-z]?)?\)|\s+at\s+point\s+\d+[a-z]?)$/i;

const locationName = (stationText: string): string => {
  const norm = normalizeStationName(stationText.trim().replace(LOCATION_SUFFIX_RE, ''));
  return LOCATION_NAME_ALIASES.get(norm) ?? norm;
};

let cachedKnownStationNames: Set<string> | null = null;

/** Normalised names of every station in the bundled catalogue, across all lines. */
const knownStationNames = (): Set<string> => {
  if (cachedKnownStationNames) return cachedKnownStationNames;
  const names = new Set<string>();
  const addName = (name: string): void => {
    names.add(normalizeStationName(name));
    names.add(normalizeStationName(withoutLineQualifier(name)));
  };
  for (const seq of Object.values(LINE_STATION_SEQUENCES)) {
    for (const station of seq.stations) addName(station.name);
  }
  for (const hub of STATION_HUB_LIST) {
    for (const member of hub.members) addName(member.name);
  }
  for (const target of LOCATION_NAME_ALIASES.values()) names.add(target);
  names.delete('');
  cachedKnownStationNames = names;
  return names;
};

/** Platforms that identify one of several stations with the same name. */
const PADDINGTON_PLATFORMS: ReadonlyMap<string, string> = new Map([
  ['1', '940GZZLUPAC'],
  ['2', '940GZZLUPAC'],
  ['3', '940GZZLUPAC'],
  ['4', '940GZZLUPAC'],
  ['15', '940GZZLUPAH'],
  ['16', '940GZZLUPAH'],
]);

const STATION_PLATFORMS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ['paddington', PADDINGTON_PLATFORMS],
  ['paddington(suburban)', PADDINGTON_PLATFORMS],
  // Both Hammersmith stations have platforms 1–3; only District/Piccadilly has platform 4.
  ['hammersmith', new Map([['4', '940GZZLUHSD']])],
]);

const PLATFORM_LOCATION_RE = /^(.+?)\s*,?\s*plat?form\s*(\d+)$/i;

/** Pre-indexed normalised station lookup for a single line. */
export interface StationNameResolver {
  resolve(stationText: string): string | null;
}

/**
 * Build a fail-closed station name resolver for a line.
 * Returns a NaPTAN id only on an exact match or a unique prefix of a station name.
 */
export const createStationNameResolver = (topology: LineTopology): StationNameResolver => {
  const exact = new Map<string, string | null>();
  const entries: Array<{ norm: string; id: string }> = [];

  for (const [id, name] of topology.stations.entries()) {
    const norm = normalizeStationName(name);
    if (norm.length < 3) continue;
    const prev = exact.get(norm);
    exact.set(norm, prev === undefined || prev === id ? id : null);
    entries.push({ norm, id });
  }

  // Location strings drop line qualifiers ("Edgware Road" for "Edgware Road (Bakerloo)").
  const unqualifiedIds = new Map<string, Set<string>>();
  for (const [id, name] of topology.stations.entries()) {
    const unqualified = withoutLineQualifier(name);
    if (unqualified === name) continue;
    const norm = normalizeStationName(unqualified);
    if (norm.length < 3 || exact.has(norm)) continue;
    const ids = unqualifiedIds.get(norm) ?? new Set<string>();
    ids.add(id);
    unqualifiedIds.set(norm, ids);
  }
  for (const [norm, ids] of unqualifiedIds) {
    exact.set(norm, ids.size === 1 ? [...ids][0] : null);
  }

  return {
    resolve(stationText: string): string | null {
      const platform = PLATFORM_LOCATION_RE.exec(stationText.trim());
      if (platform) {
        const name = platform[1].trim().toLowerCase().replace(/\s*\(/g, '(');
        const id = STATION_PLATFORMS.get(name)?.get(platform[2]);
        if (id !== undefined) return topology.stations.has(id) ? id : null;
      }
      const norm = locationName(stationText);
      if (norm.length < 3) return null;
      if (exact.has(norm)) return exact.get(norm) ?? null;
      // A full name of a station on another line is not a prefix of this line's stations.
      if (knownStationNames().has(norm)) return null;

      const matches = new Set<string>();
      for (const entry of entries) {
        if (entry.norm.startsWith(norm)) matches.add(entry.id);
      }
      return matches.size === 1 ? [...matches][0] : null;
    },
  };
};
