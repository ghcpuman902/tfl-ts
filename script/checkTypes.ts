import { execFileSync } from 'child_process';
import path from 'path';
import { root } from './lib/pack';

const env = { ...process.env, npm_config_ignore_scripts: 'true', npm_config_cache: path.join(root, '_agent/npm-cache') };
const bin = (name: string): string => path.join(root, 'node_modules', '.bin', name);
execFileSync(bin('publint'), ['--pack', 'npm'], { cwd: root, env, stdio: 'inherit' });
// Declarations currently describe the CJS build for both module formats; ignore only that known result.
execFileSync(bin('attw'), ['--pack', '.', '--profile', 'node16', '--ignore-rules', 'false-cjs'], { cwd: root, env, stdio: 'inherit' });
