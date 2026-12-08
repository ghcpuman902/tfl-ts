import path from 'path';
import * as esbuild from 'esbuild';

const SRC = path.join(__dirname, '..');

async function bundle(entry: string): Promise<esbuild.BuildResult<{ metafile: true; write: false }>> {
  return esbuild.build({ entryPoints: [path.join(SRC, entry)], bundle: true, write: false, metafile: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
}

test.each(['index.ts', 'meta.ts', 'ui.ts', 'client.ts'])('%s excludes BODS and its parser', async (entry) => {
  const result = await bundle(entry);
  expect(Object.keys(result.metafile.inputs).filter((file) => /providers\/bods\.ts$/.test(file))).toEqual([]);
  expect(result.outputFiles[0].text).not.toContain('parseBodsXml');
});

test('BODS has no runtime package imports', async () => {
  const result = await bundle('providers/bods.ts');
  expect(Object.keys(result.metafile.inputs).filter((file) => file.includes('node_modules/'))).toEqual([]);
  expect(Object.values(result.metafile.outputs).flatMap((output) => output.imports)).toEqual([]);
});
