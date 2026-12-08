import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { cleanup, pack, temporaryDirectory, unpack } from './lib/pack';
import ceiling from './packCeiling.json';

const dir = temporaryDirectory();
try {
  const manifest = pack(dir, true);
  const problems: string[] = [];
  const forbiddenPath = /(?:__tests__|fixtures\/|\.env|\.pnpm-store|_agent)/i;
  for (const file of manifest.files) if (forbiddenPath.test(file.path)) problems.push(`Forbidden path: ${file.path}`);
  if (manifest.unpackedSize > ceiling.packUnpackedBytes) problems.push(`Unpacked size ${manifest.unpackedSize} exceeds ${ceiling.packUnpackedBytes}`);
  const archive = pack(dir);
  unpack(path.join(dir, archive.filename), dir);
  const patterns = [/\/Users\//, /\/home\//, /\/workspace/, /_agent/, /C:\\Users/i, /\.pnpm-store/, /-----BEGIN/, /ghp_[A-Za-z0-9]{20,}/, /sk-[A-Za-z0-9]{20,}/, /(?:api|app)_key=[A-Za-z0-9]{8,}/i];
  function scan(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (entry.isFile()) {
        const content = readFileSync(file, 'utf8');
        for (const pattern of patterns) if (pattern.test(content)) problems.push(`${path.relative(path.join(dir, 'package'), file)}: matches ${pattern}`);
      }
    }
  }
  scan(path.join(dir, 'package'));
  if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1; }
  else console.log(`Package scan passed (${manifest.unpackedSize} bytes).`);
} finally { cleanup(dir); }
