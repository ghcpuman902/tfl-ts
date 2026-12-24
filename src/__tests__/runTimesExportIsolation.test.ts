import path from 'path';
import * as esbuild from 'esbuild';

const SRC = path.join(__dirname, '..');

const bundle = async (entry: string): Promise<{ code: string; inputs: string[] }> => {
  const result = await esbuild.build({
    entryPoints: [path.join(SRC, entry)],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
    treeShaking: true,
  });
  const inputs = Object.keys(result.metafile.inputs).map((file) => file.split(path.sep).join('/'));
  return { code: result.outputFiles[0].text, inputs };
};

const RUN_TIME_FILES = /(^|\/)src\/(meta\/runTimes(?:Schema)?\.ts|generated\/runTimes\.ts|learn\/)/;

describe('tfl-ts/meta/run-times stays out of the other entries', () => {
  test.each(['index.ts', 'meta.ts', 'ui.ts', 'client.ts', 'utils/ui.ts'])(
    '%s does not pull in run-times table or inference code',
    async (entry) => {
      const { code, inputs } = await bundle(entry);
      expect(inputs.filter((file) => RUN_TIME_FILES.test(file))).toEqual([]);
      expect(code).not.toContain('RUN_TIMES_DATA');
    },
  );

  test('the run-times entry carries only the table and lookup helpers, with no key or network code', async () => {
    const { code, inputs } = await bundle('meta/runTimes.ts');
    expect(inputs.some((file) => file.endsWith('src/generated/runTimes.ts'))).toBe(true);
    expect(inputs.filter((file) => /src\/(core|generated\/rawClient|learn\/)/.test(file))).toEqual([]);
    expect(code).toContain('Contains data from Transport for London. Powered by TfL Open Data.');
    expect(code).not.toContain('TFL_APP_KEY');
    expect(code).not.toContain('process.env');
  });
});
