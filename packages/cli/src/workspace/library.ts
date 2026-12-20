/**
 * Shared library members — the code two services in a workspace both need.
 *
 * A shared-library generator was deferred until the
 * application case was proven. It is: M62 shipped a three-member workspace whose
 * services resolve and call each other.
 *
 * A library needs no wiring at all, and that was **measured rather than assumed**.
 * A Deno workspace member declaring `name` and `exports` is importable by every
 * sibling under exactly that name, with no import-map entry anywhere:
 *
 * ```ts
 * // apps/orders/src/…            libs/shared/deno.json → { "name": "@acme/shared" }
 * import { greeting } from '@acme/shared';
 * ```
 *
 * checked and RAN in a probe workspace. So there is no per-member manifest edit
 * here, which is what keeps this consistent with the milestone's promise that
 * adding to a workspace rewrites nothing the developer owns. The one thing that
 * can go wrong is the root's member glob, and a workspace created by this CLI
 * already declares `./libs/*` alongside `./apps/*` — a glob matching nothing is
 * valid, so both are written once at creation.
 *
 * Nothing is recorded in `setu.workspace.json` either. A library has no port and
 * is not a service: it must never appear in a discovery map or in the Compose
 * stack, and the directory plus the glob already are the record.
 *
 * @module
 */

import { parse, TomlDate, type TomlTable } from 'smol-toml';
import type { GeneratedFile } from '../utils/file-writer.ts';
import { joinPath } from '../utils/file-writer.ts';
import type { DerivedNames } from '../utils/names.ts';
import { renderReleaseAgeBunInstall } from '../templates/root-settings.ts';
import { workspaceProfile, type WorkspaceRuntimeProfile } from './runtime-profile.ts';

/** Where libraries live, relative to the workspace root. */
export const LIBS_DIR = 'libs';

/** The member glob that makes Deno treat a library as part of the workspace. */
export const LIBS_GLOB: string = `./${LIBS_DIR}/*`;

/** Bun must expose libraries to members that do not declare them individually. */
export const BUNFIG_FILE = 'bunfig.toml';
/**
 * Shared layout with npm; isolated Bun installs cannot resolve undeclared sibling libraries.
 *
 * The root also carries the dependency-age cooldown, so every member inherits
 * it — Bun reads this ROOT file when installing from a member directory.
 */
export const BUN_WORKSPACE_CONFIG: string =
  '[install]\nlinker = "hoisted"\n' + renderReleaseAgeBunInstall();

/**
 * Plans a conservative root edit without rewriting user-owned TOML.
 *
 * The file is read with a TOML parser — the same reader `setu adopt` uses — so
 * quoted keys, quoted headers, comments and multiline strings are read the way
 * Bun reads them: a multiline string holding a fake `[install]` pair is text,
 * not configuration. The stance is unchanged: Setu will not rewrite TOML, so
 * anything that is not unambiguously `linker = "hoisted"` is refused with what
 * was found.
 */
export function planBunWorkspaceLinker(
  source: string | undefined,
):
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'update'; readonly file: GeneratedFile }
  | { readonly kind: 'refused'; readonly message: string } {
  if (source === undefined)
    return {
      kind: 'update',
      file: { path: BUNFIG_FILE, contents: BUN_WORKSPACE_CONFIG, managed: true },
    };
  const read = readBunfigInstall(source);
  if (!read.ok) {
    return {
      kind: 'refused',
      message:
        'bunfig.toml must set [install] linker = "hoisted" so members can import workspace libraries. ' +
        read.reason +
        ' Setu will not rewrite TOML; add or change that setting, then run generate library again.',
    };
  }
  const linker = read.install['linker'];
  if (linker === 'hoisted') return { kind: 'unchanged' };
  return {
    kind: 'refused',
    message:
      'bunfig.toml must set [install] linker = "hoisted" so members can import workspace libraries. ' +
      (linker === undefined
        ? 'No install.linker setting found. '
        : `Found linker = ${describeTomlValue(linker)}. `) +
      'Setu will not rewrite TOML; add or change that setting, then run generate library again.',
  };
}

/**
 * Reads a `bunfig.toml`'s `[install]` table with a real TOML parser.
 *
 * Both consumers of the root file — {@linkcode planBunWorkspaceLinker} here and
 * `setu adopt` — go through this one reader, so quoted keys, quoted
 * `["install"]` headers, comments and multiline strings are read the same way
 * everywhere, and no line scan of TOML remains in the CLI. A file with no
 * `[install]` key reads as an empty table; the two reasons a file cannot be
 * read are the parser's own failure (its message, quoted) and an `install` key
 * that is present but not a table.
 *
 * @param source - The file's bytes
 * @returns The parsed `[install]` table (empty when the file has none), or why
 *   the file could not be read
 */
export function readBunfigInstall(
  source: string,
):
  | { readonly ok: true; readonly install: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string } {
  let parsed: TomlTable;
  try {
    parsed = parse(source);
  } catch (error) {
    // The parser's message leads with the reason; the lines below it are a
    // code block, which a one-line refusal does not carry.
    const line = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    return { ok: false, reason: line.endsWith('.') ? line : `${line}.` };
  }
  const install = parsed['install'];
  if (install === undefined) return { ok: true, install: {} };
  if (!isTomlTable(install)) return { ok: false, reason: 'The [install] key is not a table.' };
  return { ok: true, install };
}

/**
 * Whether a parsed TOML value is a table. The parser builds tables as plain
 * objects with no prototype, so anything else — a date of any kind, an array,
 * a scalar — fails the prototype check. A prototype check rather than an
 * `instanceof` list, because the parser's declared value type differs by
 * runtime (it adds the Temporal types where they exist).
 *
 * @param value - A parsed value
 * @returns Whether it is a table
 */
function isTomlTable(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/**
 * Describes a parsed TOML value for a refusal message. A top-level value
 * prints as itself: strings keep their quotes, numbers print honestly —
 * `Infinity` and `NaN` included — dates in their TOML form, and booleans
 * through `String`. Arrays and tables print as JSON, so a non-finite number
 * inside one prints as `null` and a date inside one as a quoted string.
 *
 * A table needs its own branch: the parser builds tables with no prototype,
 * so `String` on one throws instead of describing it.
 *
 * @param value - The parsed value
 * @returns The text a refusal names
 */
export function describeTomlValue(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value instanceof TomlDate) return value.toISOString();
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value);
}

/**
 * The library's import specifier: `@<scope>/<name>`.
 *
 * Scoped because that is what Deno and JSR accept as a member name, and a bare
 * name would be indistinguishable from an npm package to a reader of the import.
 *
 * @param scope - The workspace scope, without the leading `@`
 * @param name - The library's kebab-case name
 * @returns The specifier siblings import it by
 */
export function librarySpecifier(scope: string, name: string): string {
  return `@${scope}/${name}`;
}

/**
 * Builds a library member's files.
 *
 * The example export is a pure function and the manifest pins no framework
 * package, deliberately: a library that imported `@setu-ts/common` for a type
 * nothing uses would ship a dead pin, and a developer who needs one adds it to
 * this manifest — the comment says so.
 *
 * @param scope - The workspace scope, without the leading `@`
 * @param names - The library's derived names
 * @returns The files to create, relative to the workspace root
 */
export function libraryFiles(
  scope: string,
  names: DerivedNames,
  profile: WorkspaceRuntimeProfile = workspaceProfile('node'),
): readonly GeneratedFile[] {
  const specifier = librarySpecifier(scope, names.kebab);
  const root = joinPath(LIBS_DIR, names.kebab);
  const onDeno = profile.manifestKind === 'deno';

  // Two manifest shapes for one property. Both toolchains resolve a workspace
  // member by its declared NAME — measured under each — but they declare it in
  // different files, and a library carrying the wrong one is invisible to the
  // workspace that holds it.
  const manifest = onDeno
    ? {
        path: joinPath(root, 'deno.json'),
        contents: `${JSON.stringify(
          {
            name: specifier,
            version: '0.1.0',
            // Both required for a sibling to import it: `name` is the specifier
            // and `exports` is what that specifier resolves to. A member
            // declaring `name` without `exports` warns and resolves nothing.
            exports: { '.': './src/index.ts' },
            tasks: { test: 'deno test' },
            imports: {
              '@std/testing': 'jsr:@std/testing@^1.0.0',
              '@std/expect': 'jsr:@std/expect@^1.0.0',
            },
          },
          null,
          2,
        )}\n`,
      }
    : {
        path: joinPath(root, 'package.json'),
        contents: `${JSON.stringify(
          {
            name: specifier,
            version: '0.1.0',
            private: true,
            type: 'module',
            // `exports` for a modern resolver and `main` for anything older, both
            // pointing at the TypeScript source: the sibling that imports this is
            // itself run through a TypeScript runner, so there is no build step
            // between them.
            exports: { '.': './src/index.ts' },
            main: './src/index.ts',
            scripts: { test: profile.runtime === 'bun' ? 'bun test' : 'tsx --test test/*.ts' },
            ...(profile.runtime === 'bun'
              ? { devDependencies: { '@types/bun': '^1.2.0' } }
              : { devDependencies: { '@types/node': '^24.0.0', tsx: '^4.20.0' } }),
          },
          null,
          2,
        )}\n`,
      };

  const barrel = `/**
 * ${specifier} — code shared by this workspace's services.
 *
 * Import it from any member by name; the workspace resolves it, so no member
 * needs an entry for it:
 *
 * \`\`\`ts
 * import { ${names.camel} } from '${specifier}';
 * \`\`\`
 *
 * To use a framework package here, declare it in this library's own
 * \`${onDeno ? 'deno.json' : 'package.json'}\` — a member's dependencies do not
 * extend to the libraries it imports.
 *
 * @module
 */

/**
 * Replace this with something the services actually share.
 *
 * @param value - The value to describe
 * @returns A description of it
 */
export function ${names.camel}(value: string): string {
  return \`${names.kebab}: \${value}\`;
}
`;

  // Each toolchain's own runner, because a library must be testable with what its
  // workspace already installs: a `@std/testing` import in a Node library would
  // need a JSR dependency nothing else there uses.
  const test = onDeno
    ? `import { describe, it } from '@std/testing/bdd';
import { expect } from '@std/expect';
import { ${names.camel} } from '../src/index.ts';

describe('${names.kebab}', () => {
  it('describes the value it is given', () => {
    expect(${names.camel}('x')).toBe('${names.kebab}: x');
  });
});
`
    : `import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ${names.camel} } from '../src/index.ts';

describe('${names.kebab}', () => {
  it('describes the value it is given', () => {
    assert.equal(${names.camel}('x'), '${names.kebab}: x');
  });
});
`;

  const readme = `# ${specifier}

Shared code for this workspace. Import it from any member:

\`\`\`ts
import { ${names.camel} } from '${specifier}';
\`\`\`

No wiring is needed: the workspace resolves a member by its declared \`name\`.

## Test

\`\`\`bash
${onDeno ? 'deno task test' : 'npm test'}
\`\`\`
`;

  // A Deno library ALSO declares its name and exports in a `package.json`, so
  // that `deno install` under the root's `nodeModulesDir: "auto"` links it into
  // `node_modules` — the only place the Node `setu` CLI can resolve it from when
  // it imports a member's `setu.config.ts` (M111d §3.4, probed). Deno itself
  // keeps resolving it through the `deno.json` above.
  const nodeVisibility = onDeno
    ? [
        {
          path: joinPath(root, 'package.json'),
          contents: `${JSON.stringify(
            {
              name: specifier,
              version: '0.1.0',
              private: true,
              type: 'module',
              exports: { '.': './src/index.ts' },
            },
            null,
            2,
          )}\n`,
        },
      ]
    : [];

  return [
    manifest,
    ...nodeVisibility,
    { path: joinPath(root, 'src/index.ts'), contents: barrel },
    { path: joinPath(root, `test/${names.kebab}.test.ts`), contents: test },
    { path: joinPath(root, 'README.md'), contents: readme },
  ];
}
