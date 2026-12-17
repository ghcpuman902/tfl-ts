/** Source text of src/generated/meta/RetiredIds.ts from script/data/retiredIds.json. */
export const renderRetiredIds = (retired: { lines: Record<string, string> }): string => {
  const ids = Object.keys(retired.lines).sort();
  const members = ids.length ? ids.map((id) => `\n  | ${JSON.stringify(id)} // retired ${retired.lines[id]}`).join('') : ' never';
  return (
    `// Generated from script/data/retiredIds.json. Do not edit by hand.\n` +
    `// Regenerate with: pnpm exec ts-node script/checkPublishedIds.ts --update\n\n` +
    `/**\n` +
    ` * Line ids TfL has stopped publishing. They stay in TflLineId so code that\n` +
    ` * names them still compiles; no live data will come back for them.\n` +
    ` * @deprecated Retired by TfL. Stop referring to these ids.\n` +
    ` */\n` +
    `export type RetiredLineId =${members};\n`
  );
};
