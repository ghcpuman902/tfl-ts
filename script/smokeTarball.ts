import { execFileSync } from 'child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { cleanup, pack, root, temporaryDirectory, unpack } from './lib/pack';

const dir = temporaryDirectory();
try {
  const archive = path.join(dir, pack(dir).filename);
  const project = path.join(dir, 'project');
  mkdirSync(project);
  writeFileSync(path.join(project, 'package.json'), '{"private":true}');
  try {
    execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', '--cache', path.join(root, '_agent/npm-cache'), archive], { cwd: project, stdio: 'pipe' });
  } catch {
    const modules = path.join(project, 'node_modules');
    mkdirSync(modules, { recursive: true });
    unpack(archive, modules);
    require('fs').renameSync(path.join(modules, 'package'), path.join(modules, 'tfl-ts'));
  }
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const entries = Object.keys(pkg.exports).filter((key) => key !== './package.json' && !key.startsWith('./dist/'));
  const names = entries.map((key) => key === '.' ? 'tfl-ts' : `tfl-ts/${key.slice(2)}`);
  const checks = `
const assert = require('node:assert/strict');
assert.equal(typeof modules['tfl-ts'].default, 'function');
assert.ok(modules['tfl-ts/ui'].LINE_COLOURS || Object.keys(modules['tfl-ts/ui']).length);
for (const m of Object.values(modules)) assert.ok(Object.keys(m).length);
const client = new modules['tfl-ts'].default({appKey:'x', providers:[]});
const status = await client.sources.status();
assert.ok(status.some(s => s.providerId === 'bods' && !s.enabled));
assert.ok(modules['tfl-ts/meta'].LINE_STATION_SEQUENCES);
const bods = modules['tfl-ts/providers/bods'];
assert.deepEqual(bods.parseBodsXml('<Siri><ServiceDelivery/></Siri>'), []);
assert.equal(bods.mergeBusFixes([{vehicleId:'A'}], []).length, 1);
const santander = modules['tfl-ts/providers/santander'];
assert.equal(santander.parseLyftPanel(new Uint8Array()), null);
assert.equal(santander.toStationId('BikePoints_46'), '46');
`;
  const cjs = `const modules = Object.fromEntries(${JSON.stringify(names)}.map(name => [name, require(name)]));\n(async () => { ${checks} })().catch(error => { console.error(error); process.exitCode = 1; });`;
  const esm = `import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);\nconst modules = Object.fromEntries(await Promise.all(${JSON.stringify(names)}.map(async name => [name, await import(name)])));\n${checks}`;
  writeFileSync(path.join(project, 'smoke.cjs'), cjs);
  writeFileSync(path.join(project, 'smoke.mjs'), esm);
  for (const file of ['smoke.cjs', 'smoke.mjs']) execFileSync(process.execPath, [file], { cwd: project, stdio: 'inherit' });
  console.log('Tarball CJS and ESM smoke tests passed.');
} finally { cleanup(dir); }
