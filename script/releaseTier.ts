import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { root } from './lib/pack';
import { previousVersion, tier } from './lib/previous';

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string; files: string[] };
const level = tier();
console.log(`Release tier: ${level} (${previousVersion()} -> ${pkg.version}).`);
console.log('AI reviews are local and never run in CI.');
if (level === 'minor') console.log(`Before tagging, run one local headless AI review of git diff v${previousVersion()}..HEAD.`);
if (level === 'major') {
  const changelog = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  const section = changelog.split(/^## /m).find((part) => part.startsWith(`${pkg.version}`)) ?? '';
  const migration = `docs/MIGRATION-v${pkg.version.split('.')[0]}.md`;
  const included = existsSync(path.join(root, migration)) && pkg.files.some((file) => file === migration || file === 'docs/' || file === 'docs');
  if (!/^#{2,6}\s+Breaking changes\b/im.test(section) || (!/^#{2,6}\s+(Migration|Upgrading)\b/im.test(section) && !included)) {
    console.error('Major releases require Breaking changes and Migration or Upgrading sections (or an included migration document).');
    process.exitCode = 1;
  }
  console.log('Before tagging, run a deeper local AI review of code and docs.');
}
