/**
 * The fence compilers type-check documentation through the hand-written path map in
 * `test/fixtures/snippets/tsconfig.json`. A workspace export missing from it resolves through the
 * package's `exports` to a built `dist/` instead: the fences pass on a machine that has built the
 * package and fail on a fresh checkout. This keeps every export mapped to the source file Vitest
 * and the Node subprocess hook use.
 *
 * @module
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sourceExport } from '../scripts/codemods/workspace-sources.ts';
import { workspaceMembers } from '../scripts/lib/workspace.ts';
import { SNIPPET_CONFIG } from './fixtures/snippets/fence-engine.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Resolves a specifier through a tsconfig `paths` map: an exact key first, then `prefix*suffix` patterns. */
function resolvePath(
  paths: Readonly<Record<string, readonly string[]>>,
  base: string,
  specifier: string,
): string | null {
  const exact = paths[specifier];
  if (exact !== undefined) return resolve(base, exact[0]!);
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = pattern.indexOf('*');
    if (star === -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
    return resolve(base, targets[0]!.replace('*', matched));
  }
  return null;
}

/** Every workspace specifier, `@setu-ts/<name>` and each `@setu-ts/<name>/<subpath>`. */
async function workspaceSpecifiers(): Promise<string[]> {
  const specifiers: string[] = [];
  for (const member of await workspaceMembers(root)) {
    const manifest = JSON.parse(readFileSync(resolve(root, member, 'deno.json'), 'utf8')) as {
      name: string;
      exports: string | Record<string, string>;
    };
    const keys = typeof manifest.exports === 'string' ? ['.'] : Object.keys(manifest.exports);
    for (const key of keys) specifiers.push(manifest.name + key.slice(1));
  }
  return specifiers;
}

describe('snippet config paths', () => {
  it('resolves exact keys before patterns, and reports an unmapped specifier', () => {
    const paths = { '@s/*': ['./p/*/src/index.ts'], '@s/a/sub': ['./p/a/src/sub.ts'] };
    expect(resolvePath(paths, '/r', '@s/a/sub')).toBe('/r/p/a/src/sub.ts');
    expect(resolvePath(paths, '/r', '@s/a')).toBe('/r/p/a/src/index.ts');
    expect(resolvePath(paths, '/r', '@s/a/other')).toBe('/r/p/a/other/src/index.ts');
    expect(resolvePath({ '@s/a': ['./a.ts'] }, '/r', '@s/b')).toBeNull();
  });

  it('maps every workspace export to its source file', async () => {
    const config = JSON.parse(readFileSync(resolve(root, SNIPPET_CONFIG), 'utf8')) as {
      compilerOptions: { baseUrl?: string; paths: Record<string, string[]> };
    };
    const base = resolve(root, SNIPPET_CONFIG, '..', config.compilerOptions.baseUrl ?? '.');
    const specifiers = await workspaceSpecifiers();
    expect(specifiers).toContain('@setu-ts/common/trace-headers');
    const wrong = specifiers.flatMap((specifier) => {
      const expected = sourceExport(specifier);
      const actual = resolvePath(config.compilerOptions.paths, base, specifier);
      return actual === expected ? [] : [`${specifier}: ${actual ?? 'unmapped'} ≠ ${expected}`];
    });
    expect(wrong).toEqual([]);
  });
});
