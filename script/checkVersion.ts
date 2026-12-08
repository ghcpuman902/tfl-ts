import { readFileSync } from 'fs';
import path from 'path';

// Every place the package version is written must agree with package.json.
// With RELEASE_TAG (or --tag=vX.Y.Z) set, the tag must match too.

const ROOT = path.join(__dirname, '..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');

const pkg = JSON.parse(read('package.json')) as { version: string };
const server = JSON.parse(read('server.json')) as {
  version?: string;
  packages?: { identifier?: string; version?: string }[];
};
const changelogTop = /^## (\d+\.\d+\.\d+)\b/m.exec(read('CHANGELOG.md'))?.[1];

const tagArg = process.argv.slice(2).find((arg) => arg.startsWith('--tag='));
const tag = tagArg ? tagArg.slice('--tag='.length) : process.env.RELEASE_TAG;

const version = pkg.version;
const found: [string, string | undefined][] = [
  ['server.json version', server.version],
  ...(server.packages ?? []).map(
    (p, i): [string, string | undefined] => [`server.json packages[${i}].version`, p.version]
  ),
  ['CHANGELOG.md top entry', changelogTop],
];
if (tag) found.push(['release tag', tag.replace(/^v/, '')]);

const failures = found.filter(([, value]) => value !== version);
for (const [where, value] of found) {
  console.log(`${value === version ? 'ok  ' : 'FAIL'} ${where}: ${value ?? '(missing)'}`);
}
if (tag && !/^v\d+\.\d+\.\d+$/.test(tag)) failures.push(['release tag format', tag]);

if (failures.length > 0) {
  console.error(`Version mismatch: package.json is ${version}.`);
  process.exit(1);
}
console.log(`All versions are ${version}.`);
