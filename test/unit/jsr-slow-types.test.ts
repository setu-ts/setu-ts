import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { SLOW_TYPE_PACKAGES } from '../../scripts/jsr-publish.ts';
import { PUBLISHED_PACKAGES } from '../../scripts/release-packages.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * The `@setu-ts/*` modules a source file augments: top-level
 * `declare module '<name>'` statements with a string-literal name, read from
 * the syntax tree, so the same text inside a string or a template is not one.
 */
function augmentedModules(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  return source.statements
    .filter(ts.isModuleDeclaration)
    .filter((statement) => ts.isStringLiteral(statement.name))
    .map((statement) => (statement.name as ts.StringLiteral).text)
    .filter((name) => name.startsWith('@setu-ts/'));
}

async function augmentingPackages(): Promise<string[]> {
  const found: string[] = [];
  for (const dir of PUBLISHED_PACKAGES) {
    const src = join(ROOT, dir, 'src');
    const entries = await readdir(src, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      if (augmentedModules(file, await readFile(file, 'utf8')).length > 0) {
        const manifest = JSON.parse(await readFile(join(ROOT, dir, 'package.json'), 'utf8')) as {
          name: string;
        };
        found.push(manifest.name);
        break;
      }
    }
  }
  return found.sort();
}

describe('SLOW_TYPE_PACKAGES', () => {
  it('reads an augmentation from the syntax tree, never from a string', () => {
    expect(augmentedModules('a.ts', "export {};\ndeclare module '@setu-ts/common' {\n}\n")).toEqual(
      ['@setu-ts/common'],
    );
    expect(augmentedModules('b.ts', "declare module 'hono' {}\n")).toEqual([]);
    expect(
      augmentedModules(
        'c.ts',
        "export const template = `\ndeclare module '@setu-ts/common' {}\n`;\n",
      ),
    ).toEqual([]);
    expect(augmentedModules('d.ts', 'declare namespace Setu {}\n')).toEqual([]);
  });

  it('lists exactly the published packages that augment a @setu-ts module', async () => {
    // A new augmentation needs `--allow-slow-types` on JSR; add it to the list
    // in scripts/jsr-publish.ts and to the four named in docs/releasing.md.
    expect(await augmentingPackages()).toEqual([...SLOW_TYPE_PACKAGES].sort());
  }, 60_000);
});
