import fs from 'fs';

/**
 * Keep generated files byte-stable: reuse the previous `*_GENERATED_AT` date when
 * nothing else in the file changed, otherwise stamp today's date (no clock time).
 */
export const stableGeneratedAt = (
  outputPath: string,
  constName: string,
  render: (generatedAt: string) => string,
  today: string = new Date().toISOString().slice(0, 10)
): string => {
  const previous = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : '';
  const match = new RegExp(`export const ${constName} = "([^"]*)";`).exec(previous);
  if (match) {
    const reused = render(match[1]);
    if (reused === previous) return reused;
  }
  return render(today);
};
