/**
 * Unit tests for generated-artifact discovery.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IFileSystem, StatResult } from '@setu-ts/common';

import {
  readArtifactNames,
  scanArtifacts,
  blocksWalk,
} from '../../../src/utils/artifact-scanner.ts';
import type { UnreadableArtifact } from '../../../src/utils/artifact-scanner.ts';
import { listSeamSpecs } from '../../../src/seams/registry.ts';
import { FUNCTIONAL_CONTROLLERS_SEAM } from '../../../src/seams/http.ts';
import { FUNCTIONAL_SERVICES_SEAM } from '../../../src/seams/services.ts';
import type { SeamSpec } from '../../../src/seams/seam-spec.ts';
import { seamSpecFor } from '../schematics/_shared.ts';
import { deriveNames } from '../../../src/utils/names.ts';
import { scanModuleArtifacts } from '../../../src/utils/module-scanner.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

/** A file stat, shaped as the real runtime adapters report one. */
const FILE_STAT: StatResult = { isFile: true, isDirectory: false, size: 12 };
/** A directory stat. */
const DIR_STAT: StatResult = { isFile: false, isDirectory: true, size: 0 };
/** A stat rejection shaped like a real runtime's missing-path error. */
// The shape the real adapters throw for a vanished path (`filesystem-errors.ts`).
const MISSING = Object.assign(new Error('gone'), { code: 'ENOENT' });

const ROUTES = FUNCTIONAL_CONTROLLERS_SEAM;
const PLUGINS = seamSpecFor('plugin')!;
const MIDDLEWARE = seamSpecFor('middleware')!;

it('skips a file without its export only where the barrel registers it', async () => {
  for (const [spec, skipped] of [
    [FUNCTIONAL_SERVICES_SEAM, []],
    [ROUTES, ['src/controllers/plain.controller.ts']],
  ] as const) {
    const fs = createFakeFs({
      [`/app/${spec.dir}/plain${spec.suffix}`]: 'export function work() {}',
    });
    const scan = await readArtifactNames(fs, '/app', spec);
    expect(scan.names).toEqual([]);
    expect(scan.skipped.map((skip) => skip.path)).toEqual(skipped);
  }
});

/**
 * Source text that exports everything a spec's barrel imports from one artifact.
 *
 * The double has to honor the REAL contract the scanner reads — the file's EXPORTS, not
 * just its name — or every test here passes against a scanner that never checks them,
 * which is exactly how the upgrade defect shipped.
 *
 * @param spec - The family the artifact belongs to
 * @param name - The artifact's kebab name
 * @returns Source declaring each required export
 */
function wellFormed(spec: SeamSpec, name: string): string {
  return spec
    .importSymbols(deriveNames(name))
    .map((symbol) => `export const ${symbol} = 1;`)
    .join('\n');
}

/**
 * Builds a filesystem double over one directory listing, a stat map, and a source map.
 *
 * @param entries - What `readdir` returns, or an error to reject with
 * @param options - Per-entry stat and source overrides
 * @returns The double, satisfying the required members of IFileSystem
 */
function fsWith(
  entries: readonly string[] | Error,
  options: {
    readonly stats?: Readonly<Record<string, StatResult | Error>>;
    readonly sources?: Readonly<Record<string, string | Error>>;
    readonly spec?: SeamSpec;
  } = {},
): IFileSystem {
  const { stats = {}, sources = {}, spec = ROUTES } = options;
  return {
    realPath: (path) => Promise.resolve(path),
    readdir: (path) =>
      !/\/src\/[^/]+$/.test(path)
        ? Promise.resolve([])
        : entries instanceof Error
          ? Promise.reject(entries)
          : Promise.resolve(entries),
    stat: (path: string) => {
      const entry = path.slice(path.lastIndexOf('/') + 1);
      const result = stats[entry];
      if (result !== undefined) {
        return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
      }
      return Promise.resolve(FILE_STAT);
    },
    readFile: (path: string) => {
      const entry = path.slice(path.lastIndexOf('/') + 1);
      const override = sources[entry];
      if (override instanceof Error) return Promise.reject(override);
      const name = entry.endsWith(spec.suffix) ? entry.slice(0, -spec.suffix.length) : entry;
      const source = override ?? wellFormed(spec, name);
      return Promise.resolve(new TextEncoder().encode(source));
    },
    writeFile: () => Promise.reject(new Error('unused')),
    mkdir: () => Promise.reject(new Error('unused')),
    rm: () => Promise.reject(new Error('unused')),
  };
}

describe('readArtifactNames', () => {
  it('refuses hostile artifact names in flat and module families, never importing them', async () => {
    const hostile = ["q'y", 'Bad_Name', '9lives', 'x\nforged', 'x\u001b[31m'];
    for (const name of hostile) {
      const flat = await readArtifactNames(fsWith([`${name}.controller.ts`]), '/app', ROUTES);
      expect(flat.names).toEqual([]);
      expect(flat.skipped.map((skip) => skip.path)).toEqual([
        `${ROUTES.dir}/${name}.controller.ts`,
      ]);
      expect(flat.adopted).toEqual([]);
    }
    const fs = createFakeFs(
      Object.fromEntries(
        hostile.map((name) => [
          `/app/src/modules/orders/${name}.controller.ts`,
          wellFormed(ROUTES, name),
        ]),
      ),
    );
    const scoped = await scanModuleArtifacts(fs, '/app', 'orders');
    expect(scoped.artifacts['controller']).toEqual([]);
    expect(scoped.skipped).toHaveLength(hostile.length);
    expect(ROUTES.renderBarrel(scoped.artifacts)).not.toContain("q'y");
  });
  // A CLI-owned path is predictable, so a repository can commit a link or a special
  // file there; a link to `/dev/zero` read forever. Neither the barrel nor an
  // artifact is opened unless stat reports a regular file under the cap.
  it('never opens a barrel or artifact that is not a regular file under the cap', async () => {
    const base = fsWith(['user.controller.ts', 'huge.controller.ts', 'pipe.controller.ts'], {
      stats: {
        'index.ts': { isFile: false, isDirectory: false, size: 0 },
        'huge.controller.ts': { isFile: true, isDirectory: false, size: 1024 * 1024 + 1 },
        // A FIFO or a link to a device: neither a file nor a directory.
        'pipe.controller.ts': { isFile: false, isDirectory: false, size: 0 },
      },
    });
    const opened: string[] = [];
    const fs: IFileSystem = {
      ...base,
      readFile: (path: string) => {
        opened.push(path.slice(path.lastIndexOf('/') + 1));
        return base.readFile(path);
      },
    };
    const scan = await readArtifactNames(fs, '/app', ROUTES);
    expect(scan.names).toEqual(['user']);
    expect(opened).toEqual(['user.controller.ts']);
    // Left out of the barrel, as before, but reported rather than silently dropped.
    expect(scan.unreadable).toEqual([
      { path: `${ROUTES.dir}/huge.controller.ts`, reason: 'too-large' },
      { path: `${ROUTES.dir}/pipe.controller.ts`, reason: 'not-a-file' },
    ]);
  });

  it('returns names sorted, with the suffix stripped', async () => {
    // Enumeration order is filesystem-defined; the sort is what makes the regenerated
    // barrel byte-identical between two machines holding the same artifacts.
    const scan = await readArtifactNames(
      fsWith(['user.controller.ts', 'billing.controller.ts', 'order.controller.ts']),
      '/app',
      ROUTES,
    );
    expect(scan.names).toEqual(['billing', 'order', 'user']);
    expect(scan.skipped).toEqual([]);
  });

  it('excludes an entry whose suffix does not match', async () => {
    const scan = await readArtifactNames(
      fsWith(['user.controller.ts', 'notes.md', 'helper.ts']),
      '/app',
      ROUTES,
    );
    expect(scan.names).toEqual(['user']);
  });

  // The barrel's own file ends in `.ts`, so a `.ts` suffix would admit it and the barrel
  // would import from itself. This is the case the `.plugin.ts` suffix exists for.
  it('excludes a hand-written module in a scanned directory', async () => {
    const scan = await readArtifactNames(
      fsWith(['user.plugin.ts', 'index.ts', 'notes.ts'], { spec: PLUGINS }),
      '/app',
      PLUGINS,
    );
    expect(scan.names).toEqual(['user']);
  });

  it('excludes a DIRECTORY whose name matches the suffix', async () => {
    // A directory cannot be imported, so admitting one would make the barrel name a
    // module that does not exist.
    const scan = await readArtifactNames(
      fsWith(['user.controller.ts', 'legacy.controller.ts'], {
        stats: { 'legacy.controller.ts': DIR_STAT },
      }),
      '/app',
      ROUTES,
    );
    expect(scan.names).toEqual(['user']);
    // Not a rejection: nothing is wrong with an unrelated directory.
    expect(scan.skipped).toEqual([]);
    // Nor an unreadable artifact: `setu check` must not fail a project over it.
    expect(scan.unreadable).toEqual([]);
  });

  it('excludes a bare suffix, which would derive an empty symbol name', async () => {
    const scan = await readArtifactNames(
      fsWith(['.controller.ts', 'user.controller.ts']),
      '/app',
      ROUTES,
    );
    expect(scan.names).toEqual(['user']);
  });

  it('returns nothing when the directory does not exist', async () => {
    // The common case for a project that has never generated this family — not an error.
    const scan = await readArtifactNames(fsWith(MISSING), '/app', ROUTES);
    expect(scan.names).toEqual([]);
    expect(scan.skipped).toEqual([]);
  });

  it('skips one unreadable entry and keeps the rest', async () => {
    const scan = await readArtifactNames(
      fsWith(['user.controller.ts', 'gone.controller.ts'], {
        stats: { 'gone.controller.ts': MISSING },
      }),
      '/app',
      ROUTES,
    );
    expect(scan.names).toEqual(['user']);
    // Not reported: the filesystem moved under us, the artifact is not at fault.
    expect(scan.skipped).toEqual([]);
    expect(scan.unreadable).toEqual([]);
  });

  it('skips an entry whose source cannot be read', async () => {
    const scan = await readArtifactNames(
      fsWith(['user.controller.ts', 'locked.controller.ts'], {
        sources: { 'locked.controller.ts': new Error('EACCES') },
      }),
      '/app',
      ROUTES,
    );
    expect(scan.names).toEqual(['user']);
    expect(scan.skipped).toEqual([]);
    expect(scan.unreadable).toEqual([
      { path: `${ROUTES.dir}/locked.controller.ts`, reason: 'unclassifiable' },
    ]);
  });

  // The regression that motivated the export check. `middleware` and `metric` each gained
  // a second export, so an artifact generated before that has the right FILENAME and the
  // wrong EXPORTS — and a barrel regenerated over it named a symbol the file did not
  // have, so `deno check` failed on a file the CLI had just reported creating.
  describe('the export check', () => {
    it('rejects an artifact missing a symbol the barrel would import', async () => {
      const scan = await readArtifactNames(
        fsWith(['audit-log.middleware.ts', 'request-id.middleware.ts'], {
          spec: MIDDLEWARE,
          // The pre-seam shape: the factory only, no priority constant.
          sources: {
            'audit-log.middleware.ts': 'export function auditLogMiddleware() {}',
          },
        }),
        '/app',
        MIDDLEWARE,
      );

      expect(scan.names).toEqual(['request-id']);
      expect(scan.skipped).toEqual([
        {
          path: 'src/middleware/audit-log.middleware.ts',
          missing: ['AUDIT_LOG_MIDDLEWARE_PRIORITY'],
        },
      ]);
    });

    it('reports every missing symbol, not just the first', async () => {
      const scan = await readArtifactNames(
        fsWith(['orders.middleware.ts'], {
          spec: MIDDLEWARE,
          sources: { 'orders.middleware.ts': 'export const UNRELATED = 1;' },
        }),
        '/app',
        MIDDLEWARE,
      );

      expect(scan.skipped[0]?.missing).toEqual(['ORDERS_MIDDLEWARE_PRIORITY', 'ordersMiddleware']);
    });

    it('skips an OLD-shape CQRS artifact (class only, no factory) and admits a new one', async () => {
      // M70d: the barrel now references the factory by name, so a pre-M70d
      // artifact that exports only the class is rejected with the factory named —
      // the migration report the developer must act on. A new-shape artifact
      // (class + factory) is admitted.
      const COMMANDS = seamSpecFor('command-handler')!;
      const scan = await readArtifactNames(
        fsWith(['legacy.command-handler.ts', 'current.command-handler.ts'], {
          spec: COMMANDS,
          sources: {
            // Old shape: the class, but no `createLegacyCommandHandler` factory.
            'legacy.command-handler.ts':
              'export const LEGACY_COMMAND = "Legacy";\nexport class LegacyCommandHandler { handle() {} }',
          },
        }),
        '/app',
        COMMANDS,
      );
      expect(scan.names).toEqual(['current']);
      expect(scan.skipped).toEqual([
        { path: 'src/cqrs/legacy.command-handler.ts', missing: ['createLegacyCommandHandler'] },
      ]);
    });

    it('reports a project-relative path, which is what a message should name', async () => {
      const scan = await readArtifactNames(
        fsWith(['user.controller.ts'], {
          sources: { 'user.controller.ts': 'export const X = 1;' },
        }),
        '/some/deep/project',
        ROUTES,
      );
      expect(scan.skipped[0]?.path).toBe('src/controllers/user.controller.ts');
    });

    it('accepts the named-re-export form as well as a declaration', async () => {
      const scan = await readArtifactNames(
        fsWith(['user.controller.ts'], {
          sources: {
            'user.controller.ts': 'function impl() {}\nexport { impl as registerUserRoutes };',
          },
        }),
        '/app',
        ROUTES,
      );
      expect(scan.names).toEqual(['user']);
    });

    it('does not mistake a mere mention for an export', async () => {
      // A doc comment or a call naming the symbol must not admit the file — that would put
      // an unresolvable import in the developer's barrel.
      const scan = await readArtifactNames(
        fsWith(['user.controller.ts'], {
          sources: { 'user.controller.ts': '// see registerUserRoutes\nregisterUserRoutes();' },
        }),
        '/app',
        ROUTES,
      );
      expect(scan.names).toEqual([]);
      expect(scan.skipped[0]?.missing).toEqual(['registerUserRoutes']);
    });
  });
});

describe('scanArtifacts', () => {
  it('keys every wired family, even the ones with no artifacts', async () => {
    const scan = await scanArtifacts(fsWith(MISSING), '/app', listSeamSpecs());
    expect(Object.keys(scan.artifacts).sort()).toEqual(
      listSeamSpecs()
        .map((s) => s.schematic)
        .sort(),
    );
    for (const names of Object.values(scan.artifacts)) expect(names).toEqual([]);
    expect(scan.skipped).toEqual([]);
  });

  // `command-handler` and `query-handler` share `src/cqrs/`, so they are told apart by
  // suffix rather than by location — a scan keyed on directory would merge them.
  it('separates two families sharing one directory', async () => {
    const command = seamSpecFor('command-handler')!;
    const query = seamSpecFor('query-handler')!;
    const scan = await scanArtifacts(
      {
        ...fsWith(['a.command-handler.ts', 'b.query-handler.ts', 'index.ts']),
        readFile: (path: string) => {
          const entry = path.slice(path.lastIndexOf('/') + 1);
          const spec = entry.endsWith(command.suffix) ? command : query;
          const name = entry.slice(0, -spec.suffix.length);
          return Promise.resolve(new TextEncoder().encode(wellFormed(spec, name)));
        },
      },
      '/app',
      [command, query],
    );
    expect(scan.artifacts['command-handler']).toEqual(['a']);
    expect(scan.artifacts['query-handler']).toEqual(['b']);
  });

  it('aggregates rejections across families', async () => {
    const scan = await scanArtifacts(
      fsWith(['broken.controller.ts'], {
        sources: { 'broken.controller.ts': 'export const X = 1;' },
      }),
      '/app',
      [ROUTES],
    );
    expect(scan.skipped).toHaveLength(1);
    expect(scan.artifacts['controller']).toEqual([]);
  });
});

describe('blocksWalk', () => {
  it('blocks the walk for every walk-blocking reason and never for a content refusal', () => {
    const cases: readonly [UnreadableArtifact['reason'] | 'outside-link', boolean][] = [
      ['unsafe-directory', true],
      ['depth-limit', true],
      ['unreadable-directory', true],
      ['link-refused', true],
      ['unsafe-name', true],
      ['outside-link', true],
      ['not-a-file', false],
      ['too-large', false],
      ['unclassifiable', false],
      ['symbolic-link', false],
    ];
    for (const [reason, blocking] of cases) expect(blocksWalk(reason)).toBe(blocking);
  });
});
