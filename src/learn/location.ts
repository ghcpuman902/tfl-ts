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

/** Station name without its line qualifier, e.g. "Edgware Road" or "Paddington". */
const withoutLineQualifier = (name: string): string =>
  name.replace(LINE_QUALIFIER_RE, '').replace(/[-\s]+underground$/i, '');

type RailMode = 'underground' | 'dlr' | 'rail' | 'overground' | 'elizabeth' | 'tram';

const UNDERGROUND_LINES: ReadonlySet<string> = new Set([
  'bakerloo',
  'central',
  'circle',
  'district',
  'hammersmith-city',
  'jubilee',
  'metropolitan',
  'northern',
  'piccadilly',
  'victoria',
  'waterloo-city',
]);

const OVERGROUND_LINES: ReadonlySet<string> = new Set([
  'liberty',
  'lioness',
  'mildmay',
  'suffragette',
  'weaver',
  'windrush',
  'london-overground',
]);

const lineMode = (lineId: string): RailMode | null => {
  if (UNDERGROUND_LINES.has(lineId)) return 'underground';
  if (lineId === 'dlr') return 'dlr';
  if (lineId === 'elizabeth') return 'elizabeth';
  if (lineId === 'tram') return 'tram';
  if (OVERGROUND_LINES.has(lineId)) return 'overground';
  return null;
};

/**
 * Track/point code parentheticals appended by TfL signalling (e.g. "(20B-20A)",
 * "(21A)", "(42/43)").
 */
const TRACK_CODE_PAREN_RE = /^\s*[a-z]?\d+[a-z]?(?:\s*[-/]\s*[a-z]?\d+[a-z]?)*\s*$/i;

const LINE_QUALIFIER_PATTERNS: ReadonlyArray<{ re: RegExp; lines: readonly string[] }> = [
  { re: /\bbakerloo(?:\s*line)?\b/i, lines: ['bakerloo'] },
  { re: /\bcentral(?:\s*line)?\b/i, lines: ['central'] },
  { re: /\bcircle(?:\s*line)?\b/i, lines: ['circle'] },
  { re: /\b(?:district|dist)(?:\s*line)?\b/i, lines: ['district'] },
  { re: /\b(?:hammersmith|h\s*&\s*c|h\s+and\s+c|hc)(?:\s*line)?\b/i, lines: ['hammersmith-city'] },
  { re: /\bjubilee(?:\s*line)?\b/i, lines: ['jubilee'] },
  { re: /\b(?:metropolitan|met)(?:\s*line)?\b/i, lines: ['metropolitan'] },
  { re: /\bnorthern(?:\s*line)?\b/i, lines: ['northern'] },
  { re: /\b(?:piccadilly|picc)(?:\s*line)?\b/i, lines: ['piccadilly'] },
  { re: /\bvictoria(?:\s*line)?\b/i, lines: ['victoria'] },
  { re: /\b(?:waterloo\s*(?:&|and)\s*city|w\s*&\s*c|w\s+and\s+c)(?:\s*line)?\b/i, lines: ['waterloo-city'] },
  { re: /\bdlr\b/i, lines: ['dlr'] },
  { re: /\belizabeth(?:\s*line)?\b/i, lines: ['elizabeth'] },
  { re: /\boverground\b/i, lines: [...OVERGROUND_LINES] },
  { re: /\bliberty(?:\s*line)?\b/i, lines: ['liberty'] },
  { re: /\blioness(?:\s*line)?\b/i, lines: ['lioness'] },
  { re: /\bmildmay(?:\s*line)?\b/i, lines: ['mildmay'] },
  { re: /\bsuffragette(?:\s*line)?\b/i, lines: ['suffragette'] },
  { re: /\bweaver(?:\s*line)?\b/i, lines: ['weaver'] },
  { re: /\bwindrush(?:\s*line)?\b/i, lines: ['windrush'] },
];

const MODE_QUALIFIER_PATTERNS: ReadonlyArray<{ re: RegExp; mode: RailMode }> = [
  { re: /\bthameslink\b/i, mode: 'rail' },
  { re: /\brail\b/i, mode: 'rail' },
  { re: /\boverground\b/i, mode: 'overground' },
  { re: /\bdlr\b/i, mode: 'dlr' },
  { re: /\belizabeth\b/i, mode: 'elizabeth' },
  { re: /\btram\b/i, mode: 'tram' },
  { re: /\bunderground\b/i, mode: 'underground' },
];

/** Extract all line IDs explicitly referenced inside a canonical station name fragment. */
const extractQualifierLines = (fragment: string): Set<string> => {
  const lines = new Set<string>();
  for (const { re, lines: matched } of LINE_QUALIFIER_PATTERNS) {
    if (re.test(fragment)) {
      for (const id of matched) lines.add(id);
    }
  }
  return lines;
};

/**
 * Extract one line-ID set per matched line-qualifier pattern so mixed
 * qualifiers such as "(H&C and Bakerloo)" require EVERY named line to be
 * compatible with the station/line.
 */
const extractQualifierLineGroups = (fragment: string): Set<string>[] => {
  const groups: Set<string>[] = [];
  for (const { re, lines: matched } of LINE_QUALIFIER_PATTERNS) {
    if (re.test(fragment)) {
      groups.push(new Set(matched));
    }
  }
  return groups;
};

/** Extract all rail modes explicitly referenced inside a fragment. */
const extractModes = (fragment: string): Set<RailMode> => {
  const modes = new Set<RailMode>();
  for (const { re, mode } of MODE_QUALIFIER_PATTERNS) {
    if (re.test(fragment)) {
      modes.add(mode);
    }
  }
  return modes;
};

const isModeCompatibleWithLine = (mode: RailMode, lineId: string): boolean => {
  const expected = lineMode(lineId);
  if (expected === null) return true;
  if (mode === expected) return true;
  // Elizabeth and Overground stations in TfL sequences carry "Rail Station".
  if (mode === 'rail' && (expected === 'elizabeth' || expected === 'overground')) {
    return true;
  }
  return false;
};

/**
 * Expand common British street/station abbreviations before normalisation so
 * distinct stations like "Edgware Rd", "Euston Sq", and "Aldgate E." stay
 * distinct from "Edgware", "Euston", and "Aldgate".
 */
const expandAbbreviations = (raw: string): string =>
  raw
    .replace(/\bst\.?(?=\s|$)/gi, 'saint')
    .replace(/\brd\.?(?=\s|$)/gi, 'road')
    .replace(/\bsq\.?(?=\s|$)/gi, 'square')
    .replace(/\bpk\.?(?=\s|$)/gi, 'park')
    .replace(/\bjn\.?(?=\s|$)/gi, 'junction')
    .replace(/\be\.(?=\s|$)/gi, 'east')
    .replace(/\bw\.(?=\s|$)/gi, 'west')
    .replace(/\bn\.(?=\s|$)/gi, 'north')
    .replace(/\bs\.(?=\s|$)/gi, 'south');

const normalizeCore = (raw: string): string =>
  expandAbbreviations(raw)
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]/g, '');

interface ParsedStationQuery {
  coreNorm: string;
  /** Each parenthetical or dashed qualifier group's referenced line IDs (every group must be compatible). */
  lineQualifierGroups: Set<string>[];
  /** Explicit rail modes found anywhere in the raw station text. */
  explicitModes: Set<RailMode>;
  /** True if an unrecognised line-like qualifier was present (fail closed). */
  hasUnknownLineQualifier: boolean;
}

/**
 * Parse a raw `stationText` BEFORE stripping platform suffixes so that
 * contradictory qualifiers after a platform number (such as
 * "Paddington (Suburban) Platform 2 (Bakerloo)") are never discarded unseen.
 */
const parseStationQuery = (stationText: string): ParsedStationQuery => {
  // Normalise all Unicode dash/hyphen variants (U+2010..U+2015, U+2212) to ASCII '-'
  // so track codes and separator-delimited qualifiers parse uniformly.
  const normalizedInput = stationText.normalize('NFKC').replace(/[\u2010-\u2015\u2212]/g, '-');
  const lineQualifierGroups: Set<string>[] = [];
  const explicitModes = extractModes(normalizedInput);
  let hasUnknownLineQualifier = false;

  // 1. Inspect every parenthetical (...) and bracketed [...] qualifier anywhere
  //    in the raw string (including after "Platform N" or "heading towards ...").
  for (const match of normalizedInput.matchAll(/\(([^)]+)\)|\[([^\]]+)\]/g)) {
    const inner = match[1] ?? match[2];
    if (TRACK_CODE_PAREN_RE.test(inner)) continue;
    const groups = extractQualifierLineGroups(inner);
    if (groups.length > 0) {
      lineQualifierGroups.push(...groups);
    } else if (/(?:\b|[a-z])line\b/i.test(inner)) {
      hasUnknownLineQualifier = true;
    }
  }

  const isStrippableTrailingParen = (inner: string): boolean => {
    if (TRACK_CODE_PAREN_RE.test(inner)) return true;
    if (/^\s*london\s*$/i.test(inner)) return true;
    if (/^\s*(?:plat?form(?:\s*\d+)?|p\d+)\s*$/i.test(inner)) return true;
    if (extractQualifierLines(inner).size > 0) return true;
    if (extractModes(inner).size > 0) return true;
    if (/(?:\b|[a-z])line\b/i.test(inner)) return true;
    return false;
  };

  const stripTrailingPunctAndQualifierParens = (input: string): string => {
    let text = input.replace(/[.,;:!?\s]+$/, '').trim();
    while (true) {
      const m = /^(.*?)\s*(?:\(([^)]+)\)|\[([^\]]+)\])\s*$/.exec(text);
      if (!m) break;
      const inner = m[2] ?? m[3];
      // Only recognised benign qualifiers are stripped, so bracketed station
      // disambiguators such as "[East]" or "[Suburban]" stay part of the core.
      if (!isStrippableTrailingParen(inner)) break;
      text = m[1].replace(/[.,;:!?\s]+$/, '').trim();
    }
    return text;
  };

  const inspectQualifierFragment = (fragment: string): boolean => {
    const cleaned = fragment
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/[.,;:!?\s]+$/, '')
      .trim();
    if (!cleaned) return false;
    const groups = extractQualifierLineGroups(cleaned);
    if (groups.length > 0) {
      lineQualifierGroups.push(...groups);
      return true;
    }
    if (extractModes(cleaned).size > 0) {
      return true;
    }
    if (/(?:\b|[a-z])line\b/i.test(cleaned)) {
      hasUnknownLineQualifier = true;
      return true;
    }
    return false;
  };

  const stripTrailingSeparatorQualifiers = (input: string): string => {
    let text = stripTrailingPunctAndQualifierParens(input);
    while (true) {
      // Match trailing qualifiers separated by dash, slash, comma, semicolon,
      // colon, or pipe (with or without surrounding whitespace).
      const sepMatch = /^(.+?)\s*[-/,;:|]\s*([^-/,;:|()[\]]+)$/.exec(text);
      if (!sepMatch) break;
      // Prefer the rightmost separator so hyphenated station names like
      // "Harrow-on-the-Hill - Metropolitan" keep their full station core.
      const lastSepMatch = /^(.+)\s*[-/,;:|]\s*([^-/,;:|()[\]]+)$/.exec(text);
      const chosen = lastSepMatch ?? sepMatch;
      const head = chosen[1].trim();
      const tail = chosen[2].trim();
      if (!head || !tail) break;
      if (inspectQualifierFragment(tail)) {
        text = stripTrailingPunctAndQualifierParens(head);
      } else {
        break;
      }
    }
    return text;
  };

  // 2. Split destination text ("heading towards ...") BEFORE separator-qualifier
  //    parsing so comma-separated headings ("Oxford Circus, heading towards
  //    Piccadilly Circus", "Paddington, heading towards Hammersmith") never have
  //    their destination station name misread as a line qualifier, while explicit
  //    qualifiers appended inside the heading tail are still inspected.
  let workingText = normalizedInput;
  // Nested or unbalanced delimiters hide qualifier text from the flat scans
  // below, so fail closed instead of guessing.
  let delimiterDepth = 0;
  for (const ch of normalizedInput) {
    if (ch === '(' || ch === '[') {
      delimiterDepth += 1;
      if (delimiterDepth > 1) hasUnknownLineQualifier = true;
    } else if (ch === ')' || ch === ']') {
      delimiterDepth -= 1;
      if (delimiterDepth < 0) hasUnknownLineQualifier = true;
    }
  }
  if (delimiterDepth !== 0) hasUnknownLineQualifier = true;

  const headingMatch = /,?\s*\bheading\s+towards\b(.*)$/i.exec(workingText);
  if (headingMatch) {
    // Parentheticals and brackets were already inspected in step 1; strip them
    // from the heading tail so trailing "(H&C)", "(Platform 2)", or "(20B-20A)."
    // cannot shield an adjacent separator qualifier like "- Bakerloo".
    const headingNoParens = headingMatch[1]
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .replace(/[.,;:!?\s]+$/, '')
      .trim();
    // Inspect every separator fragment after the destination clause so a later
    // benign or unrecognised fragment cannot hide an earlier line qualifier.
    const headingFragments = headingNoParens.split(/\s*[-/,;:|]\s*/);
    for (const fragment of headingFragments.slice(1)) {
      inspectQualifierFragment(fragment);
    }
    const headingTail = stripTrailingSeparatorQualifiers(headingNoParens);
    const headingPlat = /(?:\bplat?form(?:\s*\d+)?|\b(?:p\d+)\b)(.*)$/i.exec(headingTail);
    if (headingPlat) {
      inspectQualifierFragment(headingPlat[1]);
    }
    // Check for explicit "... Line" / "...Line" qualifiers left inside the heading tail
    // (preserving bare destination station names like "heading towards Hammersmith").
    if (/(?:\b|[a-z])line\b/i.test(headingTail)) {
      inspectQualifierFragment(headingTail);
    }
    workingText = workingText.slice(0, headingMatch.index).trim();
  }

  // 3. Inspect separator-delimited trailing qualifiers on the station clause
  //    BEFORE stripping platform suffixes (catches "Paddington P2 - H&C",
  //    "Paddington Platform 2 - H&C", "Paddington (H&C Line)-Underground").
  workingText = stripTrailingSeparatorQualifiers(workingText);

  // 4. Inspect any unparenthesized line qualifier inside a platform suffix
  //    (e.g. "Platform 2 Bakerloo Line", "Platform 2 BakerlooLine", "Plaform 2 District")
  //    BEFORE stripping it.
  const platMatch = /(?:\bplat?form(?:\s*\d+)?|\s+\bp\d+\b)(.*)$/i.exec(workingText);
  if (platMatch) {
    const platTail = platMatch[1].replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').trim();
    if (platTail.length > 0) {
      const platGroups = extractQualifierLineGroups(platTail);
      if (platGroups.length > 0) {
        lineQualifierGroups.push(...platGroups);
      } else if (/(?:\b|[a-z])line\b/i.test(platTail)) {
        hasUnknownLineQualifier = true;
      }
    }
    workingText = workingText.slice(0, platMatch.index).trim();
  }

  // 5. Also capture separator-delimited qualifiers that sat immediately before
  //    a stripped platform suffix (e.g. "Paddington - District Line Platform 2").
  let coreText = stripTrailingSeparatorQualifiers(workingText);

  // 3. Strip recognised benign suffixes from coreText:
  //    - track/point code parentheticals "(20B-20A)"
  //    - explicit line/mode parentheticals (already captured in lineQualifierGroups/explicitModes)
  //    - "(London)" city suffix
  //    - trailing mode/station words ("Underground Station", "Underground", "Rail Station", "Station")
  coreText = coreText.replace(/\s*\(([^)]+)\)/g, (full, inner: string) => {
    if (TRACK_CODE_PAREN_RE.test(inner)) return '';
    if (/^\s*london\s*$/i.test(inner)) return '';
    if (extractQualifierLines(inner).size > 0) return '';
    if (extractModes(inner).size > 0 && /^\s*(?:underground|dlr|rail|overground|elizabeth|tram|thameslink)(?:\s+station)?\s*$/i.test(inner)) {
      return '';
    }
    return full;
  });

  coreText = coreText
    .replace(/[-\s]+\b(?:underground|dlr|rail|overground|elizabeth|tram)\s+station\b\s*$/i, '')
    .replace(/[-\s]+\b(?:underground|dlr|overground)\b\s*$/i, '')
    .replace(/\s+\bstation\b\s*$/i, '')
    .trim();

  return {
    coreNorm: normalizeCore(coreText),
    lineQualifierGroups,
    explicitModes,
    hasUnknownLineQualifier,
  };
};

let cachedKnownStationNames: Set<string> | null = null;

/**
 * Normalised names of every station in the bundled catalogue (line sequences
 * and station hubs), across all lines, including names without their line
 * qualifier ("edgwareroad").
 */
const knownStationNames = (): Set<string> => {
  if (cachedKnownStationNames) {
    return cachedKnownStationNames;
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
  return cachedKnownStationNames;
};

/** Pre-indexed normalised station lookup for a single line. */
export interface StationNameResolver {
  resolve(stationText: string): string | null;
}

/**
 * Build a fail-closed station name resolver for a line.
 * Returns a NaPTAN id only on an exact match or a unique prefix-of-entry match,
 * after validating explicit line and mode qualifiers against station membership.
 */
export const createStationNameResolver = (topology: LineTopology): StationNameResolver => {
  const exact = new Map<string, string | null>();
  const coreCandidates = new Map<string, string[]>();
  const addCoreCandidate = (norm: string, id: string): void => {
    if (norm.length < 3) return;
    let list = coreCandidates.get(norm);
    if (!list) {
      list = [id];
      coreCandidates.set(norm, list);
    } else if (!list.includes(id)) {
      list.push(id);
    }
  };
  const stationMeta = new Map<string, { canonicalLines: Set<string>; canonicalModes: Set<RailMode> }>();
  const entries: Array<{ norm: string; id: string }> = [];

  for (const [id, name] of topology.stations.entries()) {
    const norm = normalizeStationName(name);
    if (norm.length < 3) continue;
    const prev = exact.get(norm);
    if (prev === undefined) {
      exact.set(norm, id);
    } else if (prev !== id) {
      exact.set(norm, null);
    }
    entries.push({ norm, id });
    addCoreCandidate(norm, id);

    const canonicalLines = new Set<string>();
    for (const match of name.matchAll(/\(([^)]+)\)/g)) {
      for (const lid of extractQualifierLines(match[1])) {
        canonicalLines.add(lid);
      }
    }
    stationMeta.set(id, {
      canonicalLines,
      canonicalModes: extractModes(name),
    });
  }

  // Location strings drop line qualifiers ("Edgware Road" for "Edgware Road
  // (Bakerloo)", "Shepherd's Bush" for "Shepherd's Bush (Central)"), so index
  // the unqualified name for exact matching only.
  for (const [id, name] of topology.stations.entries()) {
    const unqualified = withoutLineQualifier(name);
    if (unqualified === name) continue;
    const norm = normalizeStationName(unqualified);
    if (norm.length < 3) continue;
    addCoreCandidate(norm, id);
    if (exact.has(norm)) continue;
    exact.set(norm, id);
  }

  const isCompatibleWithStation = (query: ParsedStationQuery, stationId: string): boolean => {
    if (query.hasUnknownLineQualifier) return false;
    const meta = stationMeta.get(stationId);
    for (const mode of query.explicitModes) {
      if (!isModeCompatibleWithLine(mode, topology.lineId) && !meta?.canonicalModes.has(mode)) {
        return false;
      }
    }
    for (const group of query.lineQualifierGroups) {
      const matchesLine = group.has(topology.lineId);
      const matchesStation =
        meta !== undefined && [...group].some((lid) => meta.canonicalLines.has(lid));
      if (!matchesLine && !matchesStation) {
        return false;
      }
    }
    return true;
  };

  return {
    resolve(stationText: string): string | null {
      const query = parseStationQuery(stationText);
      if (query.hasUnknownLineQualifier) return null;

      // Also check full normalised form (which preserves canonical qualifiers like
      // "Edgware Road (Bakerloo Line)" -> "edgwareroadbakerlooline" or aliases
      // like "Paddington (Suburban)" -> "paddingtonsuburban").
      const rawNorm = normalizeStationName(stationText);
      const rawAliased = LOCATION_NAME_ALIASES.get(rawNorm) ?? rawNorm;
      const coreAliased = LOCATION_NAME_ALIASES.get(query.coreNorm) ?? query.coreNorm;

      // 1. Exact match on full raw/aliased form (e.g. "Paddington (Suburban)",
      //    "Edgware Road (Circle Line)", "St. John Wood"). When explicit line
      //    qualifiers are present and the unqualified raw match is incompatible
      //    (e.g. "Paddington Platform 2 (H&C)" on Circle matching PAC instead of PAH),
      //    fall through to step 2's multi-candidate resolution.
      if (rawAliased.length >= 3 && exact.has(rawAliased)) {
        const hit = exact.get(rawAliased) ?? null;
        if (hit !== null && isCompatibleWithStation(query, hit)) {
          return hit;
        }
        if (query.lineQualifierGroups.length === 0) {
          return null;
        }
      }

      // 2. Match on core form after stripping benign suffixes (e.g.
      //    "Oxford Circus (Bakerloo)", "Edgware Road (20B-20A)",
      //    "Paddington (Suburban) (20B-20A)", "Paddington (H&C)" on Circle).
      if (coreAliased.length >= 3) {
        if (query.lineQualifierGroups.length > 0) {
          const candidates = coreCandidates.get(coreAliased);
          if (candidates && candidates.length > 0) {
            const compatible = candidates.filter((id) => isCompatibleWithStation(query, id));
            if (compatible.length === 1) return compatible[0];
            if (compatible.length === 0) return null;
            const exactCanonical = compatible.filter((id) => {
              const meta = stationMeta.get(id);
              return (
                meta !== undefined &&
                query.lineQualifierGroups.every((group) =>
                  [...group].some((lid) => meta.canonicalLines.has(lid)),
                )
              );
            });
            if (exactCanonical.length === 1) return exactCanonical[0];
            const hit = exact.get(coreAliased) ?? null;
            return hit !== null && compatible.includes(hit) ? hit : null;
          }
        }
        if (exact.has(coreAliased)) {
          const hit = exact.get(coreAliased) ?? null;
          return hit !== null && isCompatibleWithStation(query, hit) ? hit : null;
        }
      }

      const norm = coreAliased;
      if (norm.length < 3) return null;

      // A full name of a different station elsewhere in the catalogue must not
      // be reinterpreted as a prefix match on this line ("Aldgate" on H&C,
      // "Aldgate East" on Circle, "Edgware Road" / "Edgware Rd" on Northern).
      const known = knownStationNames();
      if (known.has(norm) || known.has(rawAliased)) return null;

      // 3. Unique prefix-of-entry match only (e.g. "Oxford" -> "Oxford Circus",
      //    "Piccadilly" -> "Piccadilly Circus"). Never allow arbitrary trailing
      //    suffixes via norm.startsWith(entry.norm).
      const matches = new Set<string>();
      for (const entry of entries) {
        if (entry.norm.startsWith(norm) && isCompatibleWithStation(query, entry.id)) {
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
