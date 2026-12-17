import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import ts from 'typescript';

export interface ExportInfo { signature: string; documented: boolean; members?: Record<string, { text: string; optional: boolean }>; isInterface?: boolean }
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
      const shapes = declarations.filter((node): node is ts.ClassDeclaration | ts.InterfaceDeclaration => ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node));
      const members: Record<string, { text: string; optional: boolean }> = {};
      for (const shape of shapes) for (const member of shape.members) {
        const key = `${ts.isConstructorDeclaration(member) ? 'constructor' : member.name?.getText() ?? 'index'}${ts.isMethodSignature(member) || ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member) ? '()' : ''}`;
        members[key] = { text: printer.printNode(ts.EmitHint.Unspecified, member, member.getSourceFile()).replace(/\s+/g, ' ').trim(), optional: !!(member as { questionToken?: unknown }).questionToken };
      }
      result[entry][exported.name] = {
        ...(shapes.length === declarations.length && shapes.length ? { members, isInterface: shapes.every(ts.isInterfaceDeclaration) } : {}),
        signature: declarations.map((node) => printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()).replace(/\s+/g, ' ').trim()).sort().join('\n'),
        documented: !!ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim() || symbol.getJsDocTags(checker).length > 0,
      };
    }
  });
  return result;
}
/** A class or interface only breaks when an existing member goes away or changes, or an interface gains a required member. */
function breaks(old: ExportInfo, current: ExportInfo): boolean {
  if (!old.members || !current.members) return old.signature !== current.signature;
  const lost = Object.entries(old.members).some(([key, member]) => current.members?.[key]?.text !== member.text);
  const required = !!current.isInterface && Object.entries(current.members).some(([key, member]) => !old.members?.[key] && !member.optional);
  return lost || required;
}

/** Splits `export type X = A | B;` into its top-level union members, or null when it is not a plain union alias. */
export function unionMembers(signature: string): string[] | null {
  const match = /^export type \w+ = (.+);$/.exec(signature);
  if (!match) return null;
  const parts: string[] = [];
  let depth = 0, quote = '', start = 0;
  const body = match[1].replace(/^\|\s*/, '');
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) { if (c === quote && body[i - 1] !== '\\') quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if ('<({['.includes(c)) depth++;
    else if ('>)}]'.includes(c)) depth--;
    else if (c === '|' && depth === 0) { parts.push(body.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(body.slice(start).trim());
  return parts;
}

interface ApiCompat { dataExports: string[]; reviewed: { export: string; signatureHash: string; reason: string }[] }
export const loadCompat = (): ApiCompat => JSON.parse(readFileSync(path.join(__dirname, '..', 'data', 'apiCompat.json'), 'utf8')) as ApiCompat;
export const signatureHash = (signature: string): string => createHash('sha256').update(signature).digest('hex').slice(0, 16);

/**
 * Data-only changes stay compatible: generated data constants (listed in apiCompat.json) and
 * union aliases that only gain members. Removing a member, or any other change, still breaks.
 */
function compatible(name: string, label: string, old: ExportInfo, current: ExportInfo, compat: ApiCompat): boolean {
  if (compat.dataExports.includes(name)) return true;
  const before = unionMembers(old.signature), after = unionMembers(current.signature);
  if (before && after && before.every((member) => after.includes(member))) return true;
  return compat.reviewed.some((entry) => entry.export === label && entry.signatureHash === signatureHash(current.signature));
}

export function compare(before: Surface, after: Surface, compat: ApiCompat = loadCompat()): { added: string[]; removed: string[]; changed: string[]; modified: string[] } {
  const added: string[] = [], removed: string[] = [], changed: string[] = [], modified: string[] = [];
  for (const entry of new Set([...Object.keys(before), ...Object.keys(after)])) {
    for (const name of new Set([...Object.keys(before[entry] ?? {}), ...Object.keys(after[entry] ?? {})])) {
      const old = before[entry]?.[name], current = after[entry]?.[name], label = `${entry}: ${name}`;
      if (!old) added.push(label);
      else if (!current) removed.push(label);
      else if (old.signature !== current.signature) {
        modified.push(label);
        if (breaks(old, current) && !compatible(name, label, old, current, compat)) changed.push(label);
      }
    }
  }
  return { added, removed, changed, modified };
}
