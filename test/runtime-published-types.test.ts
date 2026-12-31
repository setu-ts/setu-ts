/**
 * The type declarations `@setu-ts/runtime` publishes must compile in a project
 * that has no Deno or Bun types, so none may name those globals.
 *
 * @module
 */
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

/** Emits the declarations of the runtime package, by source path. */
function runtimeDeclarations(): ReadonlyMap<string, string> {
  const path = join(root, 'tsconfig.check.json');
  const { config } = ts.readConfigFile(path, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root, {}, path);
  const program = ts.createProgram([join(root, 'packages/runtime/src/index.ts')], {
    ...options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    noEmitOnError: false,
    rewriteRelativeImportExtensions: true,
    outDir: join(root, 'declarations-in-memory'),
  });
  const files = new Map<string, string>();
  program.emit(undefined, (file, text) => {
    if (file.includes('/packages/runtime/')) files.set(file, text);
  });
  return files;
}

/** Names of the `Deno.*` and `Bun.*` types a declaration file refers to. */
function runtimeGlobals(path: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isQualifiedName(node) && ts.isIdentifier(node.left)) {
      if (['Deno', 'Bun'].includes(node.left.text)) found.push(node.getText());
    }
    if (ts.isTypeQueryNode(node) && ts.isIdentifier(node.exprName)) {
      if (['Deno', 'Bun'].includes(node.exprName.text)) found.push(node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  return found;
}

describe('the published types of @setu-ts/runtime', () => {
  it('finds a runtime global when there is one', () => {
    expect(runtimeGlobals('a.d.ts', 'export declare const f: Deno.FsFile;')).toEqual([
      'Deno.FsFile',
    ]);
    expect(runtimeGlobals('a.d.ts', 'export declare const d: typeof Deno;')).toEqual([
      'typeof Deno',
    ]);
  });

  it('name no Deno or Bun global', () => {
    const files = runtimeDeclarations();
    expect([...files.keys()].some((path) => path.endsWith('deno-runtime.d.ts'))).toBe(true);
    const globals = [...files].flatMap(([path, text]) => runtimeGlobals(path, text));
    expect(globals).toEqual([]);
  });
});
