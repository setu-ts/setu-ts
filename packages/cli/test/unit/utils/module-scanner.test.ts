/**
 * Unit tests for domain-module discovery.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { IFileSystem, StatResult } from '@setu-ts/common';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../../test/node-helpers.ts';

import {
  MODULES_DIR,
  readModuleNames,
  scanModules,
  scanModuleArtifacts,
} from '../../../src/utils/module-scanner.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { MAX_EXISTING_FILE_BYTES } from '../../../src/utils/file-writer.ts';
import { deriveNames } from '../../../src/utils/names.ts';

/** A directory stat, shaped as the real runtime adapters report one. */
const DIR_STAT: StatResult = { isFile: false, isDirectory: true, size: 0 };
/** A file stat. */
const FILE_STAT: StatResult = { isFile: true, isDirectory: false, size: 12 };

/**
 * Builds a filesystem double over a listing plus a per-path stat map.
 *
 * Keyed by the path suffix BELOW the modules root, so a test can describe both a
 * directory and the files inside it — which the scanner has to probe, because a
 * directory alone does not make a module. `readdir` answers per directory: the
 * modules root lists `entries`; a module directory lists the standard evidence
 * names the scanner probes (a well-formed generated module) plus every stats
 * key beneath it, minus the names a stats entry refuses as missing — so a
 * name that is not there is neither listed nor statable, exactly as a real
 * filesystem answers.
 *
 * @param entries - What `readdir` returns for the modules root, or an error to reject with
 * @param stats - Path suffix below the modules root → stat, or an error
 * @returns The double, satisfying the required members of IFileSystem
 */
function fsWith(
  entries: readonly string[] | Error,
  stats: Readonly<Record<string, StatResult | Error>> = {},
): IFileSystem {
  const moduleRoot = `/app/${MODULES_DIR}`;
  return {
    realPath: (path) => Promise.resolve(path),
    readdir: (path: string) => {
      if (entries instanceof Error) return Promise.reject(entries);
      if (path === moduleRoot) return Promise.resolve(entries);
      if (!path.startsWith(`${moduleRoot}/`)) return Promise.resolve([]);
      const prefix = path.slice(moduleRoot.length + 1);
      if (prefix === '' || prefix.includes('/')) return Promise.resolve([]);
      // The standard evidence names of a generated module, plus every stats
      // key beneath the directory, minus the names refused as missing.
      const listed = new Set<string>([
        'index.ts',
        `${prefix}.module.ts`,
        `${prefix}.controller.ts`,
        `${prefix}.service.ts`,
        `${prefix}.token.ts`,
      ]);
      for (const [key, value] of Object.entries(stats)) {
        if (!key.startsWith(`${prefix}/`)) continue;
        const child = key.slice(prefix.length + 1).split('/')[0];
        if (value instanceof Error) listed.delete(child);
        else listed.add(child);
      }
      return Promise.resolve([...listed]);
    },
    stat: (path: string) => {
      const key = path.slice(path.indexOf(MODULES_DIR) + MODULES_DIR.length + 1);
      const result = stats[key];
      if (result !== undefined) {
        return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
      }
      // Unlisted: one segment is a directory, anything deeper is a file — the
      // shape of a well-formed module the CLI generated.
      return Promise.resolve(key.includes('/') ? FILE_STAT : DIR_STAT);
    },
    readFile: (path) => {
      const file = path.slice(path.lastIndexOf('/') + 1);
      const [name, kind] = file.split('.');
      const suffix =
        kind === 'controller' ? 'Controller' : kind === 'service' ? 'Service' : 'Module';
      return Promise.resolve(
        new TextEncoder().encode(`export class ${deriveNames(name ?? '').pascal}${suffix} {}`),
      );
    },
    writeFile: () => Promise.reject(new Error('unused')),
    mkdir: () => Promise.reject(new Error('unused')),
    rm: () => Promise.reject(new Error('unused')),
  };
}

/** A stat rejection shaped like a real runtime's missing-path error. */
const MISSING = Object.assign(new Error('NotFound'), { name: 'NotFound' });

describe('functional module scanning', () => {
  it('keeps a module whose index is not a regular file listed, and reports it unreadable without reading it', async () => {
    // The index is a directory the module directory lists (a store entry the
    // stat override turns into a non-file), so the listing oracle and the
    // probe agree.
    const fs = createFakeFs({
      '/app/src/modules/billing/billing.controller.ts': '',
      '/app/src/modules/billing/index.ts': '',
    });
    const probe: IFileSystem = {
      ...fs,
      stat: (path) => (path.endsWith('/index.ts') ? Promise.resolve(DIR_STAT) : fs.stat(path)),
      readFile: () => Promise.reject(new Error('must not read')),
    };
    // A directory at the index cannot be imported and cannot be restored by
    // sync, so its activation is unknown (E013), not missing (E007): the
    // module stays listed on its controller and the aggregate barrel holds.
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: ['billing'],
      skipped: [],
      rejected: [],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/billing/index.ts', reason: 'not-a-file' }],
      recognitionRefused: ['billing'],
    });
  });
  it('keeps a module whose index is a link leaving the project listed, unreadable and never read', async () => {
    const index = '/app/src/modules/billing/index.ts';
    const answers: unknown[] = [];
    for (const outside of [
      'export function registerBillingModule() {}',
      'export const unrelated = true;',
    ]) {
      const fs = createFakeFs({
        '/app/src/modules/billing/billing.controller.ts': '',
        [index]: outside,
      });
      const reads: string[] = [];
      const probe: IFileSystem = {
        ...fs,
        realPath: (path: string) =>
          path === index ? Promise.resolve('/outside/billing-index.ts') : fs.realPath!(path),
        readFile: (path: string) => {
          reads.push(path);
          return fs.readFile(path);
        },
      };
      const scan = await scanModules(probe, '/app', 'functional');
      // Activation is unknown, not absent: no `missing-export` skip (E007).
      expect(scan).toEqual({
        names: ['billing'],
        skipped: [],
        rejected: [],
        indexMissing: [],
        unreadable: [{ path: 'src/modules/billing/index.ts', reason: 'outside-link' }],
        recognitionRefused: ['billing'],
      });
      // The answer never depends on the outside content — it is never read,
      // whatever its size would have said.
      expect(reads).toEqual([]);
      answers.push(scan);
    }
    expect(answers[0]).toEqual(answers[1]);
  });
  for (const oversized of [false, true]) {
    it(`${oversized ? 'skips and reports' : 'admits'} an index ${oversized ? 'over' : 'at'} the read limit`, async () => {
      const index = '/app/src/modules/billing/index.ts';
      const fs = createFakeFs({
        '/app/src/modules/billing/billing.controller.ts': '',
        [index]: 'export function registerBillingModule() {}',
      });
      const reads: string[] = [];
      const probe: IFileSystem = {
        ...fs,
        stat: async (path) => ({
          ...(await fs.stat(path)),
          ...(path === index ? { size: MAX_EXISTING_FILE_BYTES + Number(oversized) } : {}),
        }),
        readFile: (path) => {
          reads.push(path);
          return fs.readFile(path);
        },
      };
      const scan = await scanModules(probe, '/app', 'functional');
      expect(scan.names).toEqual(oversized ? [] : ['billing']);
      expect(scan.skipped).toEqual(
        oversized
          ? [
              {
                kind: 'missing-export',
                name: 'billing',
                path: 'src/modules/billing',
                missing: 'registerBillingModule',
              },
            ]
          : [],
      );
      expect(reads).toEqual(oversized ? [] : [index]);
    });
  }
  it('admits exported registrars and reports invalid declarations while ignoring shared helpers', async () => {
    const fs = createFakeFs({
      '/app/src/modules/zebra/zebra.controller.ts': '',
      '/app/src/modules/zebra/index.ts': 'export function registerZebraModule() {}',
      '/app/src/modules/billing/billing.controller.ts': '',
      '/app/src/modules/billing/index.ts': 'export { registerBillingModule } from "./register.ts";',
      '/app/src/modules/broken/broken.controller.ts': '',
      '/app/src/modules/broken/index.ts': '// registerBrokenModule',
      '/app/src/modules/missing/missing.controller.ts': '',
      '/app/src/modules/legacy/legacy.service.ts': '',
      '/app/src/modules/legacy/index.ts': 'export * from "./legacy.service.ts";',
      '/app/src/modules/shared/helper.ts': '',
    });
    const scan = await scanModules(fs, '/app', 'functional');
    expect(scan.names).toEqual(['billing', 'missing', 'zebra']);
    expect(scan.indexMissing).toEqual(['missing']);
    expect(scan.skipped.map((skip) => skip.name)).toEqual(['broken', 'legacy']);
    expect(scan.skipped[0]?.missing).toBe('registerBrokenModule');
    expect((await scanModules(fs, '/app', 'class-based')).names).toEqual([]);
    const unreadable = { ...fs, readFile: () => Promise.reject(new Error('unreadable')) };
    expect((await scanModules(unreadable, '/app', 'functional')).names).toEqual(['missing']);
  });
  it('scans sibling routes and controllers by the symbols their index imports', async () => {
    const fs = createFakeFs({
      '/app/src/modules/invoices/invoices.controller.ts':
        'export function registerInvoicesRoutes() {}',
      '/app/src/modules/invoices/summary.controller.ts':
        'export function registerSummaryRoutes() {}',
      '/app/src/modules/invoices/billing.controller.ts':
        'export function registerBillingRoutes() {}',
      '/app/src/modules/invoices/broken.controller.ts': 'export const broken = 1;',
      '/app/src/modules/invoices/pricing.service.ts': '',
    });
    const scan = await scanModuleArtifacts(fs, '/app', 'invoices');
    expect(scan.artifacts).toEqual({ controller: ['billing', 'invoices', 'summary'] });
    expect(scan.skipped).toEqual([
      { path: 'src/modules/invoices/broken.controller.ts', missing: ['registerBrokenRoutes'] },
    ]);
  });
});

describe('class-based module exports', () => {
  for (const kind of ['module'] as const) {
    for (const failure of [
      'missing-export',
      'oversized',
      'non-regular',
      'unreadable',
      'stat-error',
    ] as const) {
      it(`reports a ${failure} ${kind} and never calls it legacy`, async () => {
        const files = {
          '/app/src/modules/orders/orders.controller.ts': 'export class OrdersController {}',
          '/app/src/modules/orders/orders.service.ts': 'export class OrdersService {}',
          '/app/src/modules/orders/orders.module.ts': 'export class OrdersModule {}',
        };
        const base = createFakeFs(files);
        const path = `/app/src/modules/orders/orders.${kind}.ts`;
        const fs: IFileSystem = {
          ...base,
          stat: (file) =>
            file !== path
              ? base.stat(file)
              : failure === 'stat-error'
                ? Promise.reject(new Error('EACCES'))
                : failure === 'oversized'
                  ? Promise.resolve({ ...FILE_STAT, size: MAX_EXISTING_FILE_BYTES + 1 })
                  : failure === 'non-regular'
                    ? Promise.resolve({ isFile: false, isDirectory: false, size: 0 })
                    : base.stat(file),
          readFile: (file) =>
            file !== path
              ? base.readFile(file)
              : failure === 'unreadable'
                ? Promise.reject(new Error('EIO'))
                : failure === 'missing-export'
                  ? Promise.resolve(new TextEncoder().encode('// no exports'))
                  : Promise.reject(new Error('must not read rejected file')),
        };
        // A file the scanner can classify but cannot use (no export, over the
        // cap, unreadable) is a missing-export skip (E007). One it cannot
        // classify at all — a non-regular file, a stat that fails — refuses:
        // the module stays listed with its activation unknown (E013).
        expect(await scanModules(fs, '/app', 'class-based')).toEqual(
          failure === 'non-regular' || failure === 'stat-error'
            ? {
                names: ['orders'],
                rejected: [],
                skipped: [],
                indexMissing: [],
                unreadable: [
                  {
                    path: 'src/modules/orders/orders.module.ts',
                    reason: failure === 'non-regular' ? 'not-a-file' : 'unclassifiable',
                  },
                ],
                recognitionRefused: ['orders'],
              }
            : {
                names: [],
                rejected: [],
                skipped: [
                  {
                    kind: 'missing-export',
                    name: 'orders',
                    path: 'src/modules/orders',
                    missing: `Orders${kind[0].toUpperCase()}${kind.slice(1)}`,
                  },
                ],
                indexMissing: [],
              },
        );
      });
    }
  }
  it('reports an absent declaration as legacy when the old controller and service files remain', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': 'export class OrdersController {}',
      '/app/src/modules/orders/orders.service.ts': 'export class OrdersService {}',
    });
    expect(await scanModules(fs, '/app')).toEqual({
      names: [],
      rejected: [],
      skipped: [
        {
          kind: 'legacy',
          name: 'orders',
          path: 'src/modules/orders',
          missing: 'orders.module.ts',
        },
      ],
      indexMissing: [],
    });
  });
  it('keeps a module whose declaration is a link leaving the project listed and unreadable', async () => {
    const declaration = '/app/src/modules/orders/orders.module.ts';
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': 'export class OrdersController {}',
      '/app/src/modules/orders/orders.service.ts': 'export class OrdersService {}',
      [declaration]: 'export class OrdersModule {}',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === declaration ? Promise.resolve('/outside/orders.module.ts') : fs.realPath!(path),
      readFile: () => Promise.reject(new Error('must not read the declaration')),
    };
    // Activation is unknown, not absent: the module stays listed and the
    // linked declaration is reported unreadable instead of skipped.
    expect(await scanModules(probe, '/app', 'class-based')).toEqual({
      names: ['orders'],
      rejected: [],
      skipped: [],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/orders/orders.module.ts', reason: 'outside-link' }],
      recognitionRefused: ['orders'],
    });
  });

  it('keeps a declaration-less module whose controller is a refused link listed and unreadable', async () => {
    const controller = '/app/src/modules/orders/orders.controller.ts';
    const fs = createFakeFs({
      [controller]: 'export class OrdersController {}',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === controller ? Promise.resolve('/outside/orders.controller.ts') : fs.realPath!(path),
    };
    // The pair the legacy scan needs is incomplete and unknowable behind the
    // link, so the module stays listed (E013) instead of dropping out.
    expect(await scanModules(probe, '/app', 'class-based')).toEqual({
      names: ['orders'],
      rejected: [],
      skipped: [],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/orders/orders.controller.ts', reason: 'link-refused' }],
      recognitionRefused: ['orders'],
    });
  });

  it('keeps a declaration-less module whose service is a refused link listed and unreadable', async () => {
    const service = '/app/src/modules/orders/orders.service.ts';
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': 'export class OrdersController {}',
      [service]: 'export class OrdersService {}',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === service ? Promise.resolve('/outside/orders.service.ts') : fs.realPath!(path),
    };
    expect(await scanModules(probe, '/app', 'class-based')).toEqual({
      names: ['orders'],
      rejected: [],
      skipped: [],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/orders/orders.service.ts', reason: 'link-refused' }],
      recognitionRefused: ['orders'],
    });
  });

  it('answers missing-export when a classified index cannot be statted again', async () => {
    const index = '/app/src/modules/billing/index.ts';
    const base = createFakeFs({
      '/app/src/modules/billing/billing.controller.ts': '',
      [index]: 'export function registerBillingModule() {}',
    });
    let statCalls = 0;
    const probe: IFileSystem = {
      ...base,
      stat: (path: string) => {
        if (path === index && (statCalls += 1) >= 2) return Promise.reject(new Error('EIO'));
        return base.stat(path);
      },
    };
    // The index classified as a file, then vanished before its read: a race,
    // answered as unusable (E007) rather than re-probed.
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: [],
      skipped: [
        {
          kind: 'missing-export',
          name: 'billing',
          path: 'src/modules/billing',
          missing: 'registerBillingModule',
        },
      ],
      rejected: [],
      indexMissing: [],
    });
  });
});

describe('module evidence on directories that cannot be listed', () => {
  it('answers every probe absent and drops the entry when its directory cannot be listed', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': '',
    });
    const probe: IFileSystem = {
      ...fs,
      readdir: (path: string) =>
        path.endsWith('/orders') ? Promise.reject(MISSING) : fs.readdir(path),
    };
    // The module directory vanished between the entry listing and the probes:
    // no evidence answers, so the module is not recognised (a race, answered
    // as absence rather than refusal — the entry itself is gone).
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: [],
      skipped: [],
      rejected: [],
      indexMissing: [],
    });
  });

  it('refuses the evidence of an entry whose directory cannot be listed', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': '',
    });
    const probe: IFileSystem = {
      ...fs,
      readdir: (path: string) =>
        path.endsWith('/orders') ? Promise.reject(new Error('EACCES')) : fs.readdir(path),
    };
    // An unlistable evidence directory leaves every name's existence unknown:
    // refused, never absent, so the module stays listed (E013) instead of
    // dropping out of the barrel. The walk's own refusal of the same
    // directory is one more unreadable path, deduped by path everywhere.
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: ['orders'],
      skipped: [],
      rejected: [],
      indexMissing: [],
      unreadable: [
        { path: 'src/modules/orders/index.ts', reason: 'unclassifiable' },
        { path: 'src/modules/orders/orders.controller.ts', reason: 'unclassifiable' },
        { path: 'src/modules/orders/orders.token.ts', reason: 'unclassifiable' },
        { path: 'src/modules/orders', reason: 'unreadable-directory' },
      ],
      recognitionRefused: ['orders'],
    });
  });
});

describe('module scanning without realPath', () => {
  it('refuses every module entry on a filesystem that cannot resolve links', async () => {
    const root = await tempDir({ prefix: 'module-norealpath-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
      await nodeFs.writeFile(
        `${project}/src/modules/orders/index.ts`,
        'export function registerOrdersModule(): void {}\n',
      );
      await nodeFs.mkdir(`${project}/src/modules/linked`, { recursive: true });
      await nodeFs.symlink(`${root}/nowhere`, `${project}/src/modules/linked/index.ts`);
      const fs: IFileSystem = { ...createNodeRuntimeServices().fs! };
      delete (fs as { realPath?: unknown }).realPath;

      const scan = await scanModules(fs, project, 'functional');

      // Without link resolution nothing can be verified inside the project,
      // so the scan refuses at the root before any evidence is probed:
      // nothing is listed and nothing is dropped silently.
      expect(scan.names).toEqual([]);
      expect(scan.indexMissing).toEqual([]);
      expect(scan.skipped).toEqual([]);
      expect(scan.unreadable).toEqual([{ path: 'src/modules', reason: 'unsafe-directory' }]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('readModuleNames', () => {
  it('returns directory names sorted', () => {
    // Enumeration order is filesystem-defined; the sort is what makes the
    // rendered barrel stable across machines.
    return readModuleNames(fsWith(['user', 'billing', 'order']), '/app').then((names) => {
      expect(names).toEqual(['billing', 'order', 'user']);
    });
  });

  it('excludes files, so the barrel never imports from index.ts', async () => {
    const names = await readModuleNames(
      fsWith(['user', 'index.ts'], { 'index.ts': FILE_STAT }),
      '/app',
    );

    expect(names).toEqual(['user']);
  });

  it('returns an empty list when src/modules does not exist', async () => {
    // A project that has never generated a module is the common case, not an
    // error — every other schematic must keep working there.
    const names = await readModuleNames(fsWith(new Error('NotFound')), '/app');

    expect(names).toEqual([]);
  });

  it('skips an entry whose stat fails and keeps the rest', async () => {
    const names = await readModuleNames(
      fsWith(['user', 'vanished'], { vanished: new Error('NotFound') }),
      '/app',
    );

    expect(names).toEqual(['user']);
  });

  it('returns an empty list for an empty directory', async () => {
    expect(await readModuleNames(fsWith([]), '/app')).toEqual([]);
  });

  it('excludes a directory that is not a generated module', async () => {
    // A `shared/` helper folder under src/modules is a natural thing to create.
    // Treating it as a module makes the regenerated barrel import
    // `./shared/shared.controller.ts`, which does not exist — so the developer's
    // project stops compiling, from a command that reported success.
    const names = await readModuleNames(
      fsWith(['user', 'shared'], {
        'shared/shared.module.ts': MISSING,
        'shared/shared.controller.ts': MISSING,
        'shared/shared.service.ts': MISSING,
      }),
      '/app',
    );

    expect(names).toEqual(['user']);
  });

  it('admits a declared module independently of its controller location', async () => {
    // The declaration supplies module identity; file locations do not.
    const names = await readModuleNames(
      fsWith(['user', 'half'], { 'half/half.controller.ts': MISSING }),
      '/app',
    );

    expect(names).toEqual(['half', 'user']);
  });

  it('admits a declared module independently of its service location', async () => {
    const names = await readModuleNames(
      fsWith(['user', 'half'], { 'half/half.service.ts': MISSING }),
      '/app',
    );

    expect(names).toEqual(['half', 'user']);
  });

  it('reports a legacy generated module missing its declaration', async () => {
    const scan = await scanModules(
      fsWith(['legacy'], { 'legacy/legacy.module.ts': MISSING }),
      '/app',
    );

    expect(scan.names).toEqual([]);
    expect(scan.skipped).toEqual([
      { kind: 'legacy', name: 'legacy', path: 'src/modules/legacy', missing: 'legacy.module.ts' },
    ]);
  });

  it('keeps a module whose declaration path holds a directory listed, refusing the evidence', async () => {
    // A directory named `user.module.ts` satisfies a bare existence probe but
    // cannot be imported, so the check requires a FILE: the evidence is
    // refused rather than answered missing, the module stays listed with its
    // activation unknown (E013), and the aggregate barrel holds.
    const scan = await scanModules(fsWith(['user'], { 'user/user.module.ts': DIR_STAT }), '/app');

    expect(scan).toEqual({
      names: ['user'],
      skipped: [],
      rejected: [],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/user/user.module.ts', reason: 'not-a-file' }],
      recognitionRefused: ['user'],
    });
  });

  it('scans under the directory it is given', async () => {
    const seen: string[] = [];
    const fs = fsWith(['user']);
    const probe: IFileSystem = {
      ...fs,
      readdir: (path: string) => {
        seen.push(path);
        return fs.readdir(path);
      },
    };

    await readModuleNames(probe, '/somewhere/else');

    // `--dir` must root the scan, or the scan and the write disagree: every
    // listing happens below the given directory.
    expect(seen[0]).toEqual(`/somewhere/else/${MODULES_DIR}`);
    expect(seen.every((path) => path.startsWith(`/somewhere/else/`))).toBe(true);
  });
});

it('sorts multiple skipped legacy modules independently of filesystem enumeration', async () => {
  const result = await scanModules(
    fsWith(['zeta', 'alpha'], {
      'zeta/zeta.module.ts': MISSING,
      'alpha/alpha.module.ts': MISSING,
    }),
    '/app',
  );
  expect(result.skipped.map((entry) => entry.name)).toEqual(['alpha', 'zeta']);
});

describe('refusals beside recognised module files', () => {
  it('gives a module a walk-found controller both its missing-index finding and the walk refusal', async () => {
    const assets = '/app/src/modules/orders/assets';
    const fs = createFakeFs({
      '/app/src/modules/orders/http/tracking.controller.ts':
        'export function registerTrackingRoutes() {}',
      [`${assets}/.keep`]: '',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === assets ? Promise.resolve('/outside/assets') : fs.realPath!(path),
    };
    // The controller the walk finds is a FILE that recognises the module, so
    // the unrelated refusal in the same walk is not recognition evidence: the
    // module keeps its missing-index finding (E007) and the refusal reports
    // through the artifact scan, instead of silencing the index behind an
    // unknown activation.
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: ['orders'],
      skipped: [],
      rejected: [],
      indexMissing: ['orders'],
    });
  });

  it('gives a module a token beside it its missing-index finding, not an unknown activation', async () => {
    const assets = '/app/src/modules/orders/assets';
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.token.ts': 'export const ORDERS = true;',
      [`${assets}/.keep`]: '',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === assets ? Promise.resolve('/outside/assets') : fs.realPath!(path),
    };
    // The token beside the module is a FILE that recognises it — the same rule
    // the walk-found controller applies — so the refusal the walk reports
    // beside it is not recognition evidence either: the module keeps its
    // missing-index finding (E007) and the refusal reports through the artifact
    // scan, instead of silencing the index behind an unknown activation.
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: ['orders'],
      skipped: [],
      rejected: [],
      indexMissing: ['orders'],
    });
  });

  it('keeps the missing-index finding of a controller-recognised module whose token is a refused link', async () => {
    const token = '/app/src/modules/orders/orders.token.ts';
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
      [token]: 'export const ORDERS = true;',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === token ? Promise.resolve('/outside/orders.token.ts') : fs.realPath!(path),
    };
    // The controller beside the module already recognises it, so the token
    // is not recognition evidence and its refusal cannot make the activation
    // unknown: the module keeps its missing-index finding (E007).
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: ['orders'],
      skipped: [],
      rejected: [],
      indexMissing: ['orders'],
    });
  });

  it('reports a non-kebab directory a token recognises with its rename finding and the walk refusal beside it', async () => {
    const assets = '/app/src/modules/fooBar/assets';
    const fs = createFakeFs({
      '/app/src/modules/fooBar/fooBar.token.ts': 'export const FOO = true;',
      [`${assets}/.keep`]: '',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === assets ? Promise.resolve('/outside/assets') : fs.realPath!(path),
    };
    // A non-kebab directory is never listed, so the artifact scan never walks
    // it: the walk refusal under it is recognition evidence nowhere and prints
    // as its own finding (E013) beside the rename finding (E008), instead of
    // going silent because a token recognised the directory.
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: [],
      skipped: [],
      rejected: ['src/modules/fooBar'],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/fooBar/assets', reason: 'link-refused' }],
    });
  });

  it('reports a non-kebab directory a walk-found controller recognises with its rename finding and the walk refusal beside it', async () => {
    const assets = '/app/src/modules/fooBar/assets';
    const fs = createFakeFs({
      '/app/src/modules/fooBar/http/tracking.controller.ts':
        'export function registerTrackingRoutes() {}',
      [`${assets}/.keep`]: '',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === assets ? Promise.resolve('/outside/assets') : fs.realPath!(path),
    };
    // The controller the walk finds recognises the directory (E008), but the
    // walk refusal beside it is not recognition evidence for a directory that
    // is never listed: it prints as its own finding (E013).
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: [],
      skipped: [],
      rejected: ['src/modules/fooBar'],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/fooBar/assets', reason: 'link-refused' }],
    });
  });

  it('answers a non-kebab directory whose only evidence is refused with its refusals and no rename finding', async () => {
    const assets = '/app/src/modules/_shared/assets';
    const fs = createFakeFs({
      '/app/src/modules/_shared/util.ts': 'export const helper = true;',
      [`${assets}/.keep`]: '',
    });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === assets ? Promise.resolve('/outside/assets') : fs.realPath!(path),
    };
    // A helper the scan cannot inspect is not a module the barrel mislists:
    // it is never admitted, so the rename rule stays silent and the refused
    // path prints on its own.
    expect(await scanModules(probe, '/app', 'functional')).toEqual({
      names: [],
      skipped: [],
      rejected: [],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/_shared/assets', reason: 'link-refused' }],
    });
  });

  it('answers a non-kebab class-based directory whose only evidence is refused with its refusals and no rename finding', async () => {
    const controller = '/app/src/modules/_shared/_shared.controller.ts';
    const fs = createFakeFs({ [controller]: 'export class SharedController {}' });
    const probe: IFileSystem = {
      ...fs,
      realPath: (path: string) =>
        path === controller ? Promise.resolve('/outside/shared.controller.ts') : fs.realPath!(path),
    };
    // The same rule the functional scan applies: the pair cannot be inspected
    // behind the link, so the refusals print and the rename rule stays silent.
    expect(await scanModules(probe, '/app', 'class-based')).toEqual({
      names: [],
      skipped: [],
      rejected: [],
      indexMissing: [],
      unreadable: [{ path: 'src/modules/_shared/_shared.controller.ts', reason: 'link-refused' }],
    });
  });

  it('reports a non-kebab directory a file recognises for its name alone when nothing is refused', async () => {
    const fs = createFakeFs({
      '/app/src/modules/_shared/_shared.controller.ts': 'export function registerSharedRoutes() {}',
    });
    // A real file recognises the directory, so the rename finding stands.
    expect(await scanModules(fs, '/app', 'functional')).toEqual({
      names: [],
      skipped: [],
      rejected: ['src/modules/_shared'],
      indexMissing: [],
    });
  });
});

describe('module directory names', () => {
  // A directory name is spliced into an import specifier and an identifier in the
  // CLI-owned activation barrel, so a name that does not round-trip through
  // `deriveNames` is rejected rather than written into generated source.
  // `café` is a Unicode identifier but not ASCII: the barrel scanners read ASCII only.
  const hostile = ['Bad_Name', '9lives', 'a"b', 'x\u001b[31m', 'café'];
  it('rejects a functional module whose name is not a kebab-case identifier', async () => {
    const files: Record<string, string> = {
      '/app/src/modules/billing/billing.controller.ts': '',
      '/app/src/modules/billing/index.ts': 'export function registerBillingModule() {}',
    };
    for (const name of hostile) {
      // Both evidence shapes reject: one with an index that exports, one whose
      // only evidence is the controller beside an absent index.
      files[`/app/src/modules/${name}/${name}.controller.ts`] = '';
      files[`/app/src/modules/${name}/index.ts`] = 'export function registerX() {}';
    }
    const scan = await scanModules(createFakeFs(files), '/app', 'functional');
    expect(scan.names).toEqual(['billing']);
    expect(scan.skipped).toEqual([]);
    expect(scan.rejected).toEqual(hostile.map((name) => `${MODULES_DIR}/${name}`).sort());
  });
  it('rejects a functional module whose only evidence is a controller and whose name is not a kebab-case identifier', async () => {
    const files: Record<string, string> = {};
    for (const name of hostile) files[`/app/src/modules/${name}/${name}.controller.ts`] = '';
    const scan = await scanModules(createFakeFs(files), '/app', 'functional');
    expect(scan.names).toEqual([]);
    expect(scan.rejected).toEqual(hostile.map((name) => `${MODULES_DIR}/${name}`).sort());
  });
  it('rejects a class-based module whose name is not a kebab-case identifier', async () => {
    // Both evidence shapes reject: one declared, one recognized only by the
    // legacy controller/service pair.
    const undeclared = hostile.slice(2);
    const scan = await scanModules(
      fsWith(['orders', ...hostile], {
        ...Object.fromEntries(undeclared.map((name) => [`${name}/${name}.module.ts`, MISSING])),
      }),
      '/app',
      'class-based',
    );
    expect(scan.names).toEqual(['orders']);
    expect(scan.rejected).toEqual(hostile.map((name) => `${MODULES_DIR}/${name}`).sort());
  });
  it('does not reject a hostile directory that is not a module at all', async () => {
    const scan = await scanModules(
      createFakeFs({ '/app/src/modules/Bad_Name/helper.ts': '' }),
      '/app',
      'functional',
    );
    expect(scan.rejected).toEqual([]);
  });
});
