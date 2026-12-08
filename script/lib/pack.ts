import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import path from 'path';

export const root = path.resolve(__dirname, '../..');
export function temporaryDirectory(): string {
  mkdirSync(path.join(root, '_agent'), { recursive: true });
  return mkdtempSync(path.join(root, '_agent', 'release-'));
}
export function pack(destination: string, dryRun = false): { filename: string; unpackedSize: number; files: { path: string }[] } {
  const output = execFileSync('npm', ['pack', ...(dryRun ? ['--dry-run'] : []), '--json', '--ignore-scripts', '--cache', path.join(root, '_agent/npm-cache'), '--pack-destination', destination], { cwd: root, encoding: 'utf8' });
  return JSON.parse(output)[0];
}
export function unpack(tarball: string, destination: string): void {
  execFileSync('tar', ['-xzf', path.resolve(tarball), '-C', destination]);
}
export function cleanup(directory: string): void { rmSync(directory, { recursive: true, force: true }); }
