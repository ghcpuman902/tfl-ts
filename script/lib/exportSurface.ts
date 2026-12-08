import { readFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';

export interface ExportInfo { signature: string; documented: boolean }
export type Surface = Record<string, Record<string, ExportInfo>>;
export function exportSurface(root: string): Surface {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { exports: Record<string, { types?: string } | string> };
  const entries = Object.entries(pkg.exports).filter(([name, value]) => name !== './package.json' && !name.startsWith('./dist/') && typeof value !== 'string' && value.types);
  const files = entries.map(([, value]) => path.resolve(root, (value as { types: string }).types));
  const program = ts.createProgram(files, { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, skipLibCheck: true });
  const checker = program.getTypeChecker();
  const printer = ts.createPrinter({ removeComments: true });
  const result: Surface = {};
  entries.forEach(([entry], index) => {
    const source = program.getSourceFile(files[index]);
    const module = source && checker.getSymbolAtLocation(source);
    if (!module) throw new Error(`Cannot resolve declarations for ${entry}`);
    result[entry] = {};
    for (const exported of checker.getExportsOfModule(module)) {
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const declarations = symbol.getDeclarations() ?? [];
      result[entry][exported.name] = {
        signature: declarations.map((node) => printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()).replace(/\s+/g, ' ').trim()).sort().join('\n'),
        documented: !!ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim() || symbol.getJsDocTags(checker).length > 0,
      };
    }
  });
  return result;
}
export function compare(before: Surface, after: Surface): { added: string[]; removed: string[]; changed: string[] } {
  const added: string[] = [], removed: string[] = [], changed: string[] = [];
  for (const entry of new Set([...Object.keys(before), ...Object.keys(after)])) {
    for (const name of new Set([...Object.keys(before[entry] ?? {}), ...Object.keys(after[entry] ?? {})])) {
      const old = before[entry]?.[name], current = after[entry]?.[name], label = `${entry}: ${name}`;
      if (!old) added.push(label); else if (!current) removed.push(label); else if (old.signature !== current.signature) changed.push(label);
    }
  }
  return { added, removed, changed };
}
