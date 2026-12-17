import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { compare, exportSurface, loadCompat } from './lib/exportSurface';
import { cleanup, root, temporaryDirectory } from './lib/pack';
import { previousPackage } from './lib/previous';

const dir = temporaryDirectory();
try {
  const current = exportSurface(root);
  const diff = compare(exportSurface(previousPackage(dir)), current);
  const failures: string[] = [];
  const { dataExports } = loadCompat();
  for (const label of [...diff.added, ...diff.modified]) {
    const [entry, name] = label.split(': ');
    // A data refresh changes generated constants' contents, not their meaning.
    if (!diff.added.includes(label) && dataExports.includes(name)) continue;
    if (!current[entry][name].documented) failures.push(`${label}: missing TSDoc`);
  }
  function documents(directory: string): string {
    return readdirSync(directory, { withFileTypes: true }).map((entry) => {
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? documents(file) : entry.isFile() && entry.name.endsWith('.md') ? readFileSync(file, 'utf8') : '';
    }).join('\n');
  }
  const docs = readFileSync(path.join(root, 'README.md'), 'utf8') + documents(path.join(root, 'docs'));
  for (const entry of Object.keys(current)) if (entry !== '.' && !docs.includes(`tfl-ts/${entry.slice(2)}`)) failures.push(`${entry}: missing documentation mention`);
  if (failures.length) { console.error(`Missing export documentation:\n${failures.join('\n')}`); process.exitCode = 1; }
  else console.log('New and changed exports and subpaths are documented.');
} finally { cleanup(dir); }
