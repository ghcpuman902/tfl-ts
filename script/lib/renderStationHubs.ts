import type { StationHubInfo } from '../../src/generated/meta/StationHubs';

/** Source text of src/generated/meta/StationHubs.ts. */
export const renderStationHubs = (
  hubs: readonly StationHubInfo[],
  aliases: Readonly<Record<string, string>>,
  generatedAt: string
): string =>
  `// Generated from TfL StopPoint hub data. Do not edit by hand.\n` +
  `// Static topology only: hub membership and per-line arrival StopPoint ids; no operational state.\n` +
  `// Regenerate with: pnpm run generate -- --only=station-hubs\n\n` +
  `export type StationHubMember = {\n` +
  `  id: string;\n` +
  `  name: string;\n` +
  `  stopType: string;\n` +
  `  modes: readonly string[];\n` +
  `  lines: readonly string[];\n` +
  `};\n\n` +
  `export type StationHubInfo = {\n` +
  `  hubId?: string;\n` +
  `  hubName?: string;\n` +
  `  members: readonly StationHubMember[];\n` +
  `  lineMemberIds: Readonly<Record<string, string>>;\n` +
  `};\n\n` +
  `/** Date (YYYY-MM-DD) of the TfL fetch behind STATION_HUB_LIST. Only changes when the data does. */\n` +
  `export const STATION_HUBS_GENERATED_AT = ${JSON.stringify(generatedAt)};\n\n` +
  `export const STATION_HUB_LIST: readonly StationHubInfo[] = ${JSON.stringify(hubs, null, 2)};\n\n` +
  `/**\n` +
  ` * Live StopPoint id → bundled member id, for ids TfL swapped (an access area such as\n` +
  ` * \`9100NWCRELL1\` matched to its hub by ICS code). \`STATION_HUBS\` indexes these keys too.\n` +
  ` */\n` +
  `export const STATION_HUB_ALIASES: Readonly<Record<string, string>> = ${JSON.stringify(sortKeys(aliases), null, 2)};\n\n` +
  `const indexHubs = (hubs: readonly StationHubInfo[]): Readonly<Record<string, StationHubInfo>> => {\n` +
  `  const index: Record<string, StationHubInfo> = {};\n` +
  `  for (const hub of hubs) {\n` +
  `    if (hub.hubId) index[hub.hubId] = hub;\n` +
  `    for (const member of hub.members) {\n` +
  `      index[member.id] = hub;\n` +
  `    }\n` +
  `  }\n` +
  `  for (const [alias, memberId] of Object.entries(STATION_HUB_ALIASES)) {\n` +
  `    const hub = index[memberId];\n` +
  `    if (hub && !index[alias]) index[alias] = hub;\n` +
  `  }\n` +
  `  return index;\n` +
  `};\n\n` +
  `export const STATION_HUBS: Readonly<Record<string, StationHubInfo>> = indexHubs(STATION_HUB_LIST);\n`;

const sortKeys = (record: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
