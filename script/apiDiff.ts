import { compare, exportSurface } from './lib/exportSurface';
import { cleanup, root, temporaryDirectory } from './lib/pack';
import { previousPackage, tier } from './lib/previous';

if (process.argv.includes('--offline')) {
  if (process.env.CI) throw new Error('--offline is local only');
  console.warn('WARNING: API comparison skipped in offline mode.');
} else {
  const dir = temporaryDirectory();
  try {
    const diff = compare(exportSurface(previousPackage(dir)), exportSurface(root));
    for (const kind of ['added', 'removed', 'modified', 'changed'] as const) console.log(`${kind}:\n${diff[kind].map((name) => `  ${name}`).join('\n') || '  (none)'}`);
    if (tier() !== 'major' && (diff.removed.length || diff.changed.length)) { console.error('Removed or breaking-changed exports (listed under changed) require a major release; modified lists compatible additions.'); process.exitCode = 1; }
  } finally { cleanup(dir); }
}
