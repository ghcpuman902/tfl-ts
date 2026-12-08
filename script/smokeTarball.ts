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
assert.equal(typeof modules[0].default, 'function');
assert.ok(modules[1].LINE_COLOURS || Object.keys(modules[1]).length);
for (const m of modules) assert.ok(Object.keys(m).length);
const client = new modules[0].default({appKey:'x', providers:[]});
client.sources.status().then(status => { assert.ok(status.some(s => s.providerId === 'bods' && !s.enabled)); });
assert.ok(modules[2].LINE_STATION_SEQUENCES);
const bods = modules[7];
assert.deepEqual(bods.parseBodsXml('<Siri><ServiceDelivery/></Siri>'), []);
assert.equal(bods.mergeBusFixes([{vehicleId:'A'}], []).length, 1);
`;
  const cjs = `const modules = ${JSON.stringify(names)}.map(name => require(name));\n${checks}`;
  const esm = `import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);\nconst modules = await Promise.all(${JSON.stringify(names)}.map(name => import(name)));\n${checks}`;
  writeFileSync(path.join(project, 'smoke.cjs'), cjs);
  writeFileSync(path.join(project, 'smoke.mjs'), esm);
  for (const file of ['smoke.cjs', 'smoke.mjs']) execFileSync(process.execPath, [file], { cwd: project, stdio: 'inherit' });
  console.log('Tarball CJS and ESM smoke tests passed.');
} finally { cleanup(dir); }
