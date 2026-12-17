import { STATION_HUBS } from '../../src/generated/meta/StationHubs';
import { LINE_STATION_SEQUENCES } from '../../src/generated/meta/StationSequence';

type CoverageSequence = { lineId: string; modeName: string; stations: readonly { id: string }[] };

/**
 * Every station on a non-river line must sit in a hub, and that hub must hold
 * a member that serves the line. Catches TfL swapping a station for a
 * hub-less access area (New Cross on windrush) before it ships.
 * Tram stops have no hub id, so the check looks at member lines, not hubId.
 */
export const stationCoverageFailures = (): string[] => {
  const failures: string[] = [];
  for (const sequence of Object.values(LINE_STATION_SEQUENCES) as CoverageSequence[]) {
    if (sequence.modeName === 'river-bus') continue;
    for (const { id } of sequence.stations) {
      const hub = STATION_HUBS[id];
      if (!hub) {
        failures.push(`${sequence.lineId}: ${id} has no hub or main station`);
        continue;
      }
      if (!hub.members.some((member) => member.lines.includes(sequence.lineId))) {
        failures.push(`${sequence.lineId}: ${id} hub has no member serving the line`);
      }
    }
  }
  return failures;
};
