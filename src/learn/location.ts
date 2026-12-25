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
export const parseCurrentLocation = (location: string | null | undefined): ParsedLocation | null => {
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

/** Keywords inside a parenthetical that identify a line or rail-mode disambiguator. */
const EXPLICIT_QUALIFIER_RE =
  /\b(line|bakerloo|central|circle|district|dist|piccadilly|picc|hammersmith|h\s*&\s*c|metropolitan|jubilee|northern|victoria|waterloo|dlr|overground|elizabeth|thameslink|rail)\b/i;

/** Station name without its line qualifier, e.g. "Edgware Road" or "Paddington". */
const withoutLineQualifier = (name: string): string =>
  name.replace(LINE_QUALIFIER_RE, '').replace(/[-\s]+underground$/i, '');

/**
 * Return true when `stationText` carries an explicit parenthetical line/mode
 * qualifier (such as "(Circle)" or "(District Line)") that does not match
 * `entryNorm`. Non-line parentheticals such as track point codes "(20B-20A)"
 * are ignored.
 */
const hasIncompatibleLineQualifier = (stationText: string, entryNorm: string): boolean => {
  for (const match of stationText.matchAll(/\(([^)]+)\)/g)) {
    const inner = match[1];
    if (!EXPLICIT_QUALIFIER_RE.test(inner)) continue;
    const qualCore = normalizeStationName(inner).replace(/line$/, '');
    if (qualCore.length > 0 && !entryNorm.includes(qualCore)) {
      return true;
    }
  }
  return false;
};

let cachedKnownStationNames: Set<string> | null = null;
let cachedKnownStationNameList: string[] | null = null;

/**
 * Normalised names of every station in the bundled catalogue (line sequences
 * and station hubs), across all lines, including names without their line
 * qualifier ("edgwareroad").
 */
const knownStationNames = (): { set: Set<string>; list: readonly string[] } => {
  if (cachedKnownStationNames && cachedKnownStationNameList) {
    return { set: cachedKnownStationNames, list: cachedKnownStationNameList };
  }
  const names = new Set<string>();
  const addName = (name: string): void => {
    names.add(normalizeStationName(name));
    names.add(normalizeStationName(withoutLineQualifier(name)));
  };
  for (const seq of Object.values(LINE_STATION_SEQUENCES)) {
    for (const station of seq.stations) {
      addName(station.name);
    }
  }
  for (const hub of STATION_HUB_LIST) {
    for (const member of hub.members) {
      addName(member.name);
    }
  }
  for (const [alias, target] of LOCATION_NAME_ALIASES.entries()) {
    names.add(alias);
    names.add(target);
  }
  names.delete('');
  cachedKnownStationNames = names;
  cachedKnownStationNameList = [...names];
  return { set: cachedKnownStationNames, list: cachedKnownStationNameList };
};

/** Pre-indexed normalised station lookup for a single line. */
export interface StationNameResolver {
  resolve(stationText: string): string | null;
}

/**
 * Build a fail-closed station name resolver for a line.
 * Returns a NaPTAN id only on an exact match or a unique prefix match.
 */
export const createStationNameResolver = (topology: LineTopology): StationNameResolver => {
  const exact = new Map<string, string | null>();
  const entries: Array<{ norm: string; id: string }> = [];

  for (const [id, name] of topology.stations.entries()) {
    const norm = normalizeStationName(name);
    if (norm.length < 3) continue;
    const prev = exact.get(norm);
    if (prev === undefined) {
      exact.set(norm, id);
    } else if (prev !== id) {
      // Ambiguous normalized name across two distinct NaPTAN ids -> fail closed.
      exact.set(norm, null);
    }
    entries.push({ norm, id });
  }

  // Location strings drop line qualifiers ("Edgware Road" for "Edgware Road
  // (Bakerloo)", "Shepherd's Bush" for "Shepherd's Bush (Central)"), so index
  // the unqualified name for exact matching only (never general prefix matching,
  // which would let "Edgware Road (Circle)" match Bakerloo's station).
  for (const [id, name] of topology.stations.entries()) {
    const unqualified = withoutLineQualifier(name);
    if (unqualified === name) continue;
    const norm = normalizeStationName(unqualified);
    if (norm.length < 3 || exact.has(norm)) continue;
    exact.set(norm, id);
  }

  return {
    resolve(stationText: string): string | null {
      const rawNorm = normalizeStationName(stationText);
      const norm = LOCATION_NAME_ALIASES.get(rawNorm) ?? rawNorm;
      if (norm.length < 3) return null;

      if (exact.has(norm)) {
        return exact.get(norm) ?? null;
      }

      const known = knownStationNames();

      // A full name of a different station elsewhere in the catalogue must not
      // be reinterpreted as a prefix match on this line ("Aldgate East" is not
      // Aldgate, "Edgware Road" is not Edgware).
      if (known.set.has(norm)) return null;

      const matches = new Set<string>();
      for (const entry of entries) {
        if (entry.norm.startsWith(norm)) {
          matches.add(entry.id);
          if (matches.size > 1) return null;
        } else if (norm.startsWith(entry.norm)) {
          if (hasIncompatibleLineQualifier(stationText, entry.norm)) {
            continue;
          }
          // Reject when the input starts with a longer known station name
          // from elsewhere in the catalogue (e.g. "Aldgate East Underground"
          // must not match "Aldgate"; "West Hampstead Thameslink" must not
          // match "West Ham").
          const matchedLongerKnown = known.list.some(
            (k) => k.length > entry.norm.length && norm.startsWith(k),
          );
          if (matchedLongerKnown) {
            continue;
          }
          matches.add(entry.id);
          if (matches.size > 1) return null;
        }
      }

      if (matches.size === 1) {
        return matches.values().next().value ?? null;
      }
      return null;
    },
  };
};
