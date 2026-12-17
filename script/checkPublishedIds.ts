import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { Lines } from '../src/generated/meta/Line';
import { Modes } from '../src/generated/meta/Meta';
import { LINE_STATION_SEQUENCES } from '../src/generated/meta/StationSequence';
import { renderRetiredIds } from './lib/renderRetiredIds';

/**
 * Append-only ledger of every line, mode and station id tfl-ts has published.
 * An id that drops out of the generated data fails this check until it is
 * listed in retiredIds.json, which keeps it in the types as deprecated instead
 * of silently breaking callers. --update appends new ids and rewrites RetiredIds.ts.
 */
type Ledger = { lines: string[]; modes: string[]; stations: string[] };
type Retired = { lines: Record<string, string>; modes: Record<string, string>; stations: Record<string, string> };

const ROOT = path.join(__dirname, '..');
const LEDGER = path.join(ROOT, 'script/data/publishedIds.json');
const RETIRED = path.join(ROOT, 'script/data/retiredIds.json');
const RETIRED_TS = path.join(ROOT, 'src/generated/meta/RetiredIds.ts');

const current: Ledger = {
  lines: Lines.map((line) => line.id),
  modes: Modes.map((mode) => mode.modeName),
  stations: Object.values(LINE_STATION_SEQUENCES).flatMap((sequence) =>
    (sequence.stations as readonly { id: string }[]).map((station) => station.id)
  ),
};

const readJson = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
};

const ledger = readJson<Ledger>(LEDGER, { lines: [], modes: [], stations: [] });
const retired = readJson<Retired>(RETIRED, { lines: {}, modes: {}, stations: {} });
const kinds = ['lines', 'modes', 'stations'] as const;

const failures: string[] = [];
for (const kind of kinds) {
  const present = new Set(current[kind]);
  for (const id of ledger[kind]) {
    if (!present.has(id) && !retired[kind][id]) {
      failures.push(`${kind}: ${id} was published and is gone; add it to script/data/retiredIds.json`);
    }
  }
}

const expectedRetiredTs = renderRetiredIds(retired);

if (process.argv.includes('--update')) {
  const next = Object.fromEntries(
    kinds.map((kind) => [kind, [...new Set([...ledger[kind], ...current[kind]])].sort()])
  );
  writeFileSync(LEDGER, `${JSON.stringify(next, null, 2)}\n`);
  writeFileSync(RETIRED_TS, expectedRetiredTs);
  console.log('Updated published-id ledger and RetiredIds.ts.');
}

const readText = (file: string): string => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
if (readText(RETIRED_TS) !== expectedRetiredTs) {
  failures.push('src/generated/meta/RetiredIds.ts is out of date; run with --update');
}
const unrecorded = kinds.flatMap((kind) => current[kind].filter((id) => !ledger[kind].includes(id)).map((id) => `${kind}: ${id}`));
if (unrecorded.length && !process.argv.includes('--update')) {
  failures.push(`new ids not in the ledger (run with --update): ${unrecorded.slice(0, 10).join(', ')}${unrecorded.length > 10 ? ' …' : ''}`);
}

if (failures.length > 0) {
  console.error(`Published-id check failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`Published ids intact: ${kinds.map((kind) => `${ledger[kind].length} ${kind}`).join(', ')}.`);
