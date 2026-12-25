/**
 * `tfl-ts/meta/run-times`: static table of learned per-hop run and dwell times
 * for TfL rail lines, plus lookup helpers. No network, no key. Opt in by
 * importing this subpath; the main entry and `tfl-ts/meta` do not include it.
 *
 * Contains data from Transport for London. Powered by TfL Open Data.
 *
 * @example
 * import { RUN_TIMES, runTime } from 'tfl-ts/meta/run-times';
 *
 * const stat = runTime(RUN_TIMES, 'bakerloo', '940GZZLUOXC', '940GZZLUPCC');
 */

import { RUN_TIMES_DATA } from '../generated/runTimes';
import type { RunTimeTable } from './runTimesSchema';

export {
  RUN_TIMES_ATTRIBUTION,
  RUN_TIMES_FORMAT,
  hopKey,
  runTime,
} from './runTimesSchema';
export type {
  HopStat,
  PercentileTriple,
  RunTimeKind,
  RunTimeMethod,
  RunTimeTable,
  RunTimeWindow,
} from './runTimesSchema';

/** The bundled per-hop run-time table, generated from recorded TfL arrivals polls. */
export const RUN_TIMES: RunTimeTable = RUN_TIMES_DATA;
