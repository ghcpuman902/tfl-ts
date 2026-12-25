import { LINE_STATION_SEQUENCES } from '../generated/meta/StationSequence';
import { hopKey } from '../meta/runTimesSchema';
import type { LineTopology } from './types';

let cachedDefaultTopology: Map<string, LineTopology> | null = null;

/**
 * Build per-line station and directed-adjacency topology maps from the bundled
 * `LINE_STATION_SEQUENCES` snapshot.
 */
export const buildTopologyFromStationSequences = (): Map<string, LineTopology> => {
  if (cachedDefaultTopology) return cachedDefaultTopology;

  const result = new Map<string, LineTopology>();

  for (const [lineId, seq] of Object.entries(LINE_STATION_SEQUENCES)) {
    const stations = new Map<string, string>();
    for (const st of seq.stations) {
      stations.set(st.id, st.name);
    }

    const adjacency = new Set<string>();
    const addPairs = (ids: readonly string[]): void => {
      for (let i = 0; i + 1 < ids.length; i++) {
        const from = ids[i];
        const to = ids[i + 1];
        if (from && to && from !== to) {
          adjacency.add(hopKey(from, to));
        }
      }
    };

    for (const branch of seq.branches) {
      addPairs(branch.stationIds);
    }
    for (const route of seq.orderedRoutes) {
      addPairs(route.stationIds);
    }

    result.set(lineId, { lineId, stations, adjacency });
  }

  cachedDefaultTopology = result;
  return result;
};
