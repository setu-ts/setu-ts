/**
 * The fence compilers type-check documentation through the hand-written path map in
 * `test/fixtures/snippets/tsconfig.json`. A workspace export missing from it resolves through the
 * package's `exports` to a built `dist/` instead: the fences pass on a machine that has built the
 * package and fail on a fresh checkout. This resolves every export the way the fence compiler does,
 * with TypeScript's own module resolution under that config, and requires the source file Vitest
 * and the Node subprocess hook use.
 *
 * @module
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { sourceExport } from '../scripts/codemods/workspace-sources.ts';
import { workspaceMembers } from '../scripts/lib/workspace.ts';
import { SNIPPET_CONFIG } from './fixtures/snippets/fence-engine.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The fields of a member's `deno.json` this test reads. */
const MANIFEST = z.object({
  name: z.string().startsWith('@setu-ts/'),
  exports: z.union([z.string(), z.record(z.string().startsWith('.'), z.string())]),
});

/** Every workspace specifier, `@setu-ts/<name>` and each `@setu-ts/<name>/<subpath>`. */
async function workspaceSpecifiers(): Promise<string[]> {
  const specifiers: string[] = [];
  for (const member of await workspaceMembers(root)) {
    const manifest = MANIFEST.parse(
      JSON.parse(readFileSync(resolve(root, member, 'deno.json'), 'utf8')),
    );
    const keys = typeof manifest.exports === 'string' ? ['.'] : Object.keys(manifest.exports);
    for (const key of keys) specifiers.push(manifest.name + key.slice(1));
  }
  return specifiers;
}

describe('snippet config paths', () => {
  it('resolves every workspace export to its source file', async () => {
    const configPath = resolve(root, SNIPPET_CONFIG);
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    expect(config.error).toBeUndefined();
    const { options } = ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      resolve(configPath, '..'),
    );
    const importer = resolve(configPath, '..', 'fence.ts');
    const specifiers = await workspaceSpecifiers();
    expect(specifiers).toContain('@setu-ts/common/trace-headers');
    const wrong = specifiers.flatMap((specifier) => {
      const expected = sourceExport(specifier);
      const found = ts.resolveModuleName(specifier, importer, options, ts.sys).resolvedModule;
      const actual = found === undefined ? null : resolve(found.resolvedFileName);
      return actual === expected ? [] : [`${specifier}: ${actual ?? 'unresolved'} ≠ ${expected}`];
    });
    expect(wrong).toEqual([]);
  });
});
