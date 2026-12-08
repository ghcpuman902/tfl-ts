import { spawnSync } from 'child_process';
import { rmSync } from 'fs';
import path from 'path';
import { root } from './lib/pack';

const bin = (name: string): string => path.join(root, 'node_modules', '.bin', name);
const steps: { name: string; commands: [string, string[]][] }[] = [
  { name: 'Release tier', commands: [[bin('ts-node'), ['script/releaseTier.ts']]] },
  { name: 'Version alignment', commands: [[bin('ts-node'), ['script/checkVersion.ts']]] },
  { name: 'Typecheck', commands: [[bin('tsc'), ['--noEmit']]] },
  { name: 'Lint', commands: [[bin('eslint'), ['src']]] },
  { name: 'Build', commands: [[bin('tsc'), ['-p', 'tsconfig.json']], [bin('tsc'), ['-p', 'tsconfig.esm.json']], [bin('ts-node'), ['script/rewriteEsmSpecifiers.ts']], [bin('ts-node'), ['script/writeDistModuleType.ts']]] },
  { name: 'Bundle and exports', commands: [[bin('ts-node'), ['script/check.ts']]] },
  { name: 'Tests', commands: [[bin('jest'), ['--runInBand']]] },
  { name: 'Package scan', commands: [[bin('ts-node'), ['script/checkPack.ts']]] },
  { name: 'Package types', commands: [[bin('ts-node'), ['script/checkTypes.ts']]] },
  { name: 'API diff', commands: [[bin('ts-node'), ['script/apiDiff.ts']]] },
  { name: 'Documentation coverage', commands: [[bin('ts-node'), ['script/checkReleaseDocs.ts']]] },
  { name: 'Tarball smoke test', commands: [[bin('ts-node'), ['script/smokeTarball.ts']]] },
];
const passed: string[] = [];
for (const step of steps) {
  console.log(`\n=== ${step.name} ===`);
  if (step.name === 'Build') rmSync(path.join(root, 'dist'), { recursive: true, force: true });
  for (const [command, args] of step.commands) {
    const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
    if (result.status !== 0) {
      console.error(`Release check failed at ${step.name}${result.error ? `: ${result.error.message}` : ''}. Passed: ${passed.join(', ') || '(none)'}.`);
      process.exit(1);
    }
  }
  passed.push(step.name);
}
console.log(`\nRelease checks passed: ${passed.join(', ')}.`);
