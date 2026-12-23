/**
 * Pure run-time inference and aggregation from recorded TfL arrivals polls.
 *
 * Contains data from Transport for London. Powered by TfL Open Data.
 */

export {
  DEFAULT_ARRIVAL_ONLY_LINES,
  DEFAULT_MAX_GAP_SEC,
  createHopInferer,
  inferHopEvents,
} from './infer';
export {
  DEFAULT_MIN_SAMPLES,
  DEFAULT_RESOLUTION_SEC,
  aggregateHopEvents,
  percentile,
} from './aggregate';
export {
  createStationNameResolver,
  normalizeStationName,
  parseCurrentLocation,
} from './location';
export type { ParsedLocation, StationNameResolver } from './location';
export { buildTopologyFromStationSequences } from './topology';
export type {
  AggregateHopEventsOptions,
  ArrivalPoll,
  ArrivalRow,
  HopEvent,
  HopInferer,
  InferHopEventsOptions,
  InferHopEventsResult,
  LineTopology,
  RejectionCounts,
  RejectionReason,
} from './types';
