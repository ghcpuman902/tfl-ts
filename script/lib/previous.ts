import { execFileSync } from 'child_process';
import path from 'path';
import { readFileSync } from 'fs';
import { root, unpack } from './pack';

export function previousVersion(): string {
  return process.env.PREV_VERSION || execFileSync('npm', ['view', 'tfl-ts', 'version'], { cwd: root, encoding: 'utf8' }).trim();
}
export function tier(): 'patch' | 'minor' | 'major' {
  const current = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
  const prev = previousVersion();
  const parse = (v: string): number[] => { if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`Invalid release version: ${v}`); return v.split('.').map(Number); };
  const a = parse(current), b = parse(prev);
  const i = a.findIndex((n, index) => n !== b[index]);
  if (i < 0 || a[i] < b[i]) throw new Error(`${current} must be greater than ${prev}`);
  return (['major', 'minor', 'patch'] as const)[i];
}
export function previousPackage(dir: string): string {
  let archive = process.env.PREV_TARBALL;
  if (archive) archive = path.resolve(root, archive);
  else {
    const result = JSON.parse(execFileSync('npm', ['pack', `tfl-ts@${previousVersion()}`, '--json', '--ignore-scripts', '--pack-destination', dir, '--cache', path.join(root, '_agent/npm-cache')], { encoding: 'utf8', cwd: root }));
    archive = path.join(dir, result[0].filename);
  }
  unpack(archive, dir);
  return path.join(dir, 'package');
}
