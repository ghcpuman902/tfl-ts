import { STATION_HUB_ALIASES, STATION_HUBS } from './generated/meta/StationHubs';

/**
 * StopPoint ids TfL has swapped for an older id that the bundled data (and the
 * Arrivals API) still uses. Key: id seen in live data. Value: bundled id.
 *
 * TfL's Windrush route sequence lists New Cross as the access area
 * `9100NWCRELL1`, while Arrivals and `STATION_HUBS` use `910GNWCRELL`.
 *
 * @example
 * STATION_ID_ALIASES['9100NWCRELL1']; // '910GNWCRELL'
 */
export const STATION_ID_ALIASES: Readonly<Record<string, string>> = {
  '9100NWCRELL1': '910GNWCRELL',
};

/**
 * The bundled id for a StopPoint id from live data. Follows {@link STATION_ID_ALIASES}
 * and the generated `STATION_HUB_ALIASES` (access areas matched to a hub by ICS code).
 * Unknown ids come back trimmed and otherwise unchanged, so callers can keep the
 * live row with TfL's own name; this never throws.
 *
 * @example
 * resolveStationId('9100NWCRELL1'); // '910GNWCRELL'
 * resolveStationId('940GZZLUOXC');  // '940GZZLUOXC'
 * resolveStationId('9100NEWSTOP');  // '9100NEWSTOP' (unknown, passed through)
 */
export const resolveStationId = (id: string): string => {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!trimmed) return trimmed;
  return STATION_ID_ALIASES[trimmed] ?? STATION_HUB_ALIASES[trimmed] ?? trimmed;
};

/**
 * Whether a live StopPoint id resolves to a station in the bundled `STATION_HUBS`.
 * `false` means unknown to this release: keep the live row and mark it unknown.
 *
 * @example
 * isKnownStationId('9100NWCRELL1'); // true (aliased)
 * isKnownStationId('9100NEWSTOP');  // false
 */
export const isKnownStationId = (id: string): boolean =>
  Boolean(STATION_HUBS[resolveStationId(id)]);
