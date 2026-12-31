/**
 * One hold rule for every writer of a module barrel. `setu sync` plans the
 * aggregate activation barrel and each module's own index through the shared
 * rule (`planBarrel`), and so does every generator: `g module` for the
 * aggregate barrel, `g route/controller/sse --module` and
 * `setu add view --module` for a module's own index.
 *
 * The file covers four scopes, each a table below:
 *
 * 1. **The aggregate barrel** — `setu sync` and `g module` run over
 *    `AGGREGATE_CASES`: refused evidence of every kind, a module directory a
 *    link places outside, a merely missing index, an index that is not a
 *    regular file or cannot be inspected, in both generator modes. Each row
 *    asserts the barrel bytes stay what `setu sync` would produce (unchanged
 *    while held), nothing written imports an activation the run cannot vouch
 *    for, no entry sync keeps is dropped, the generators print the one
 *    held-barrel line naming the barrel, each blocking path and why, and
 *    `setu sync` keeps its own output — printing its findings and exiting 1,
 *    naming the row's blocking path — while no held module aborts the whole
 *    sync. A regression row for a new hold cause goes into `AGGREGATE_CASES`;
 *    both writers pick it up.
 * 2. **The module-index writers** — the four generators (`g route`,
 *    `g controller`, `g sse`, `add view`) over a refused link under the
 *    module and a control with nothing refused, for functional and
 *    class-based modules alike.
 * 3. **Class-based module-index rows** — the same writers where the index
 *    render changes only when a function controller joins it.
 * 4. **The renderer cause table** — `renderHeldBarrel` prints the full
 *    sentence for every `BarrelHoldCause`, one row per cause; a cause added
 *    to the union without a row here is a compile error.
 *
 * The rewrite rows prove the other half of the rule: a generator never drops
 * an entry sync keeps.
 *
 * @module
 */
import { FRAMEWORK_RANGE } from '../../src/templates/framework-specifier.ts';
import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runAddCommand } from '../../src/commands/add.ts';
import { runGenerateCommand } from '../../src/commands/generate.ts';
import { runCli } from '../../src/cli.ts';
import {
  MODULE_INDEX_MARKER,
  renderClassModuleIndex,
  renderFunctionalModuleBarrel,
  renderFunctionalModuleIndex,
} from '../../src/seams/modules.ts';
import { renderModuleBarrel } from '../../src/schematics/module-barrel.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { scanModules } from '../../src/utils/module-scanner.ts';
import { diagnoseProject, type Finding } from '../../src/diagnostics/diagnose.ts';
import { renderCheckFindings, renderHeldBarrel } from '../../src/diagnostics/render.ts';
import { formatForTarget } from '../../src/utils/prettier-format.ts';
import {
  planBarrel,
  type BarrelHoldCause,
  type BarrelHoldReason,
  type BarrelPlanInput,
} from '../../src/diagnostics/barrel-hold.ts';

const ORDER_REGISTRAR =
  'export function registerOrdersRoutes(router: unknown): void { void router; }\n';
const EXTRA_REGISTRAR =
  'export function registerExtraRoutes(router: unknown): void { void router; }\n';
const HELPER = 'export const helper = true;\n';
/** A healthy functional `orders` module, exactly as `setu sync` renders it. */
const ORDERS_INDEX = renderFunctionalModuleIndex(deriveNames('orders'), { controller: ['orders'] });
/** The functional `orders` index listing both controllers the seed provides. */
const BOTH_INDEX = renderFunctionalModuleIndex(deriveNames('orders'), {
  controller: ['extra', 'orders'],
});
const CLASS_BASED_PACKAGE = `{"dependencies":{"@setu-ts/decorator-plugin":"${FRAMEWORK_RANGE}"}}`;
const ORDER_DECLARATION = 'export class OrdersModule {}\n';
const AGGREGATE_BARREL = '/app/src/modules/index.ts';

/** A filesystem error shaped like the one a runtime throws for a refused read. */
function eacces(): Error {
  return Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
}

/** A fake filesystem whose named paths resolve outside the project. */
function holdFs(seed: Record<string, string>, outside: readonly string[]): FakeFs {
  const fs = createFakeFs(seed);
  // The fixture always defines realPath; only its optionality is in the type.
  const base = fs.realPath!.bind(fs);
  return {
    ...fs,
    realPath: (path: string) =>
      outside.includes(path) ? Promise.resolve(`/outside${path}`) : base(path),
  };
}

/** One aggregate-barrel hold case: a seed, what resolves outside, and what the hold names. */
interface AggregateCase {
  readonly name: string;
  readonly seed: Record<string, string>;
  /** Paths whose real path sits outside the project. */
  readonly outside?: readonly string[];
  /** Extra filesystem overrides, applied after the outside-link wrapper. */
  readonly wrap?: (fs: FakeFs) => FakeFs;
  /** The project's generator style; functional unless said otherwise. */
  readonly mode?: 'class-based';
  /** The path the hold line must name; absent for the rewrite row. */
  readonly refusedPath?: string;
  /** The module the case holds, or whose listing the barrel must not drop. */
  readonly heldModule: string;
  /** The barrel bytes the case seeds, when they differ from the default. */
  readonly barrel?: string;
  /** Seed no aggregate barrel at all: the writer creates it. */
  readonly absentBarrel?: true;
  /**
   * The bytes each writer rewrites the barrel to, when the case's holds are
   * ones the writers themselves clear — the functional index whose export
   * this run restores, and a legacy module the barrel lists class by class.
   */
  readonly rewrite?: { readonly sync: string; readonly generate: string };
  /**
   * What `setu sync` writes instead of holding, when the case's restore is
   * one sync itself plans in the same run: the barrel bytes to expect. The
   * generators still hold — only sync can restore the index it would import.
   */
  readonly syncRewrite?: string;
  /**
   * Post-run bytes to assert for files beside the barrel, per writer. A row
   * whose writer must restore (or leave alone) another file says so here.
   */
  readonly expectFiles?: {
    readonly sync?: Record<string, string>;
    readonly generate?: Record<string, string>;
  };
}

/** The barrel bytes a case seeds: drifted, so a rewrite is never a no-op. */
function seedBarrel(testCase: AggregateCase): string {
  if (testCase.barrel !== undefined) return testCase.barrel;
  return testCase.mode === 'class-based'
    ? renderModuleBarrel(['ghost', 'orders'])
    : renderFunctionalModuleBarrel(['ghost', 'orders']);
}

/** A healthy `orders` module beside whatever holds the case. */
function withOrders(seed: Record<string, string>): Record<string, string> {
  return { '/app/package.json': '{}', '/app/src/modules/orders/index.ts': ORDERS_INDEX, ...seed };
}

const AGGREGATE_CASES: readonly AggregateCase[] = [
  {
    name: 'a refused walk entry under an index-less module',
    seed: withOrders({
      '/app/src/modules/foo/util.ts': HELPER,
      '/app/src/modules/foo/assets/.keep': '',
    }),
    outside: ['/app/src/modules/foo/assets'],
    refusedPath: 'src/modules/foo/assets',
    heldModule: 'foo',
  },
  {
    name: 'a refused controller link beside an index-less module',
    seed: withOrders({ '/app/src/modules/foo/foo.controller.ts': EXTRA_REGISTRAR }),
    outside: ['/app/src/modules/foo/foo.controller.ts'],
    refusedPath: 'src/modules/foo/foo.controller.ts',
    heldModule: 'foo',
  },
  {
    name: 'a refused index link',
    seed: withOrders({ '/app/src/modules/foo/index.ts': HELPER }),
    outside: ['/app/src/modules/foo/index.ts'],
    refusedPath: 'src/modules/foo/index.ts',
    heldModule: 'foo',
  },
  {
    name: 'a backslash-named entry under an index-less module',
    seed: withOrders({
      '/app/src/modules/foo/util.ts': HELPER,
      '/app/src/modules/foo/wei\\rd.ts': HELPER,
    }),
    refusedPath: 'src/modules/foo/wei\\rd.ts',
    heldModule: 'foo',
  },
  {
    name: 'a module directory a link places outside',
    seed: withOrders({ '/app/src/modules/ext/keep.ts': HELPER }),
    outside: ['/app/src/modules/ext'],
    refusedPath: 'src/modules/ext',
    heldModule: 'ext',
    barrel: renderFunctionalModuleBarrel(['ext', 'orders']),
  },
  {
    name: 'an unsafe seam directory outside src/modules',
    seed: withOrders({ '/app/src/controllers/keep.ts': HELPER }),
    outside: ['/app/src/controllers'],
    heldModule: 'controllers',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
  },
  {
    name: 'a merely missing index',
    seed: {
      '/app/package.json': '{}',
      '/app/src/modules/orders/orders.controller.ts': ORDER_REGISTRAR,
    },
    refusedPath: 'src/modules/orders/index.ts',
    heldModule: 'orders',
    // `setu sync` restores the index in the same run it plans the barrel, so
    // it rewrites instead of holding; `g module` restores nothing, so it holds.
    syncRewrite: renderFunctionalModuleBarrel(['orders']),
  },
  {
    name: 'a functional index that lacks its registrar export',
    seed: {
      '/app/package.json': '{}',
      '/app/src/modules/orders/index.ts': 'export const orders = true;\n',
    },
    heldModule: 'orders',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
  },
  {
    // A helper directory is one E007: setu cannot list it. The rewrite must
    // not import its index — the barrel would not compile — so the entry is
    // not newly added; the E007 finding still names it.
    name: 'a helper index with no registrar export that the barrel does not list',
    seed: withOrders({ '/app/src/modules/shared/index.ts': HELPER }),
    heldModule: 'shared',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
  },
  {
    // Rule (B): the barrel on disk already lists the helper, so dropping it
    // would be a drop — the entry stays exactly as it is.
    name: 'a helper index with no registrar export that the barrel already lists',
    seed: withOrders({ '/app/src/modules/shared/index.ts': HELPER }),
    barrel: renderFunctionalModuleBarrel(['orders', 'shared']),
    heldModule: 'shared',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders', 'shared']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders', 'shared']),
    },
  },
  {
    // The rule keeps a skipped module only for the entry the rewrite would
    // render — a value import of its registrar from its index. A bare
    // side-effect import, a type-only import or specifier, and an import of
    // another name are not that entry, so keeping the module would write
    // `import { registerSharedModule } from './shared/index.ts'` — a named
    // export its index does not have — and the project would stop compiling.
    // The entry is dropped; the E007 finding still names it.
    name: 'a helper index the barrel imports as a bare side effect',
    seed: withOrders({ '/app/src/modules/shared/index.ts': HELPER }),
    barrel: `${renderFunctionalModuleBarrel(['orders'])}import './shared/index.ts';\n`,
    heldModule: 'shared',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
  },
  {
    name: 'a helper index the barrel imports type-only',
    seed: withOrders({ '/app/src/modules/shared/index.ts': HELPER }),
    barrel: `${renderFunctionalModuleBarrel([
      'orders',
    ])}import type { registerSharedModule } from './shared/index.ts';\n`,
    heldModule: 'shared',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
  },
  {
    name: 'a helper index whose import specifier is type-only',
    seed: withOrders({ '/app/src/modules/shared/index.ts': HELPER }),
    barrel: `${renderFunctionalModuleBarrel([
      'orders',
    ])}import { type registerSharedModule } from './shared/index.ts';\n`,
    heldModule: 'shared',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
  },
  {
    name: 'a helper index the barrel imports under another name',
    seed: withOrders({ '/app/src/modules/shared/index.ts': HELPER }),
    barrel: `${renderFunctionalModuleBarrel(['orders'])}import { helper } from './shared/index.ts';\n`,
    heldModule: 'shared',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
  },
  {
    // A CLI-marked index is setu's to restore: sync rewrites it with the
    // missing export in the same run, so it can vouch for the entry and
    // lists it. `setu g module` restores nothing, so it does not add it.
    name: 'a CLI-marked index that lacks its registrar export',
    seed: withOrders({
      '/app/src/modules/shared/index.ts': `${MODULE_INDEX_MARKER}\n${HELPER}`,
    }),
    heldModule: 'shared',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders', 'shared']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
    expectFiles: {
      sync: {
        '/app/src/modules/shared/index.ts': renderFunctionalModuleIndex(deriveNames('shared'), {}),
      },
      generate: {
        '/app/src/modules/shared/index.ts': `${MODULE_INDEX_MARKER}\n${HELPER}`,
      },
    },
  },
  {
    // With no barrel on disk, the barrel sync creates still lists the module
    // whose CLI-marked index it restores in the same run.
    name: 'a CLI-marked index that lacks its registrar export, with no barrel yet',
    seed: withOrders({
      '/app/src/modules/shared/index.ts': `${MODULE_INDEX_MARKER}\n${HELPER}`,
    }),
    absentBarrel: true,
    heldModule: 'shared',
    rewrite: {
      sync: renderFunctionalModuleBarrel(['orders', 'shared']),
      generate: renderFunctionalModuleBarrel(['bar', 'orders']),
    },
    expectFiles: {
      sync: {
        '/app/src/modules/shared/index.ts': renderFunctionalModuleIndex(deriveNames('shared'), {}),
      },
      generate: {
        '/app/src/modules/shared/index.ts': `${MODULE_INDEX_MARKER}\n${HELPER}`,
      },
    },
  },
  {
    name: 'a legacy module with no declaration',
    mode: 'class-based',
    seed: {
      '/app/package.json': CLASS_BASED_PACKAGE,
      '/app/src/modules/orders/orders.controller.ts': 'export class OrdersController {}\n',
      '/app/src/modules/orders/orders.service.ts': 'export class OrdersService {}\n',
    },
    heldModule: 'orders',
    rewrite: {
      sync: renderModuleBarrel([], ['orders']),
      generate: renderModuleBarrel(['bar'], ['orders']),
    },
  },
  {
    name: 'an index that is a directory',
    seed: { '/app/package.json': '{}', '/app/src/modules/orders/index.ts/.keep': '' },
    refusedPath: 'src/modules/orders/index.ts',
    heldModule: 'orders',
  },
  {
    name: 'an index that cannot be inspected',
    seed: withOrders({}),
    wrap: (fs) => {
      const base = fs.readdir.bind(fs);
      return {
        ...fs,
        readdir: (path: string) =>
          path === '/app/src/modules/orders' ? Promise.reject(eacces()) : base(path),
      };
    },
    refusedPath: 'src/modules/orders/index.ts',
    heldModule: 'orders',
  },
  {
    name: 'a class-based index link the scan never probes',
    mode: 'class-based',
    seed: {
      '/app/package.json': CLASS_BASED_PACKAGE,
      '/app/src/modules/orders/orders.module.ts': ORDER_DECLARATION,
      '/app/src/modules/orders/index.ts': HELPER,
    },
    outside: ['/app/src/modules/orders/index.ts'],
    refusedPath: 'src/modules/orders/index.ts',
    heldModule: 'orders',
  },
  {
    name: 'a class-based index that is a directory',
    mode: 'class-based',
    seed: {
      '/app/package.json': CLASS_BASED_PACKAGE,
      '/app/src/modules/orders/orders.module.ts': ORDER_DECLARATION,
      '/app/src/modules/orders/index.ts/.keep': '',
    },
    refusedPath: 'src/modules/orders/index.ts',
    heldModule: 'orders',
  },
  {
    name: 'a class-based index that cannot be inspected',
    mode: 'class-based',
    seed: {
      '/app/package.json': CLASS_BASED_PACKAGE,
      '/app/src/modules/orders/orders.module.ts': ORDER_DECLARATION,
      '/app/src/modules/orders/index.ts': HELPER,
    },
    wrap: (fs) => {
      const base = fs.stat.bind(fs);
      return {
        ...fs,
        stat: (path: string) =>
          path === '/app/src/modules/orders/index.ts' ? Promise.reject(eacces()) : base(path),
      };
    },
    refusedPath: 'src/modules/orders/index.ts',
    heldModule: 'orders',
  },
];

/** The two writers of the aggregate barrel the table runs over every case. */
const AGGREGATE_WRITERS: readonly {
  readonly label: string;
  readonly run: (fs: FakeFs, err: (line: string) => void) => Promise<number>;
}[] = [
  {
    label: 'setu sync',
    run: (fs, error) => runCli(['sync'], { fs, cwd: '/app', now: () => 0, log: () => {}, error }),
  },
  {
    label: 'setu g module bar',
    run: (fs, error) =>
      runGenerateCommand(parseArgs(['module', 'bar']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error,
      }),
  },
];

describe('every writer of the aggregate barrel decides through the shared hold rule', () => {
  for (const writer of AGGREGATE_WRITERS) {
    for (const testCase of AGGREGATE_CASES) {
      const held = testCase.refusedPath !== undefined;
      const syncRewrites = testCase.syncRewrite;
      it(`${writer.label} ${held || syncRewrites ? 'holds' : 'rewrites'} the barrel for ${testCase.name}`, async () => {
        let fs = holdFs(
          testCase.absentBarrel === true
            ? testCase.seed
            : { ...testCase.seed, [AGGREGATE_BARREL]: seedBarrel(testCase) },
          testCase.outside ?? [],
        );
        if (testCase.wrap !== undefined) fs = testCase.wrap(fs);
        const err = createRecorder();
        const code = await writer.run(fs, err.sink);
        const printed = err.text();
        const isSync = writer.label === 'setu sync';

        if (!held) {
          // The rewrite row: sync keeps the entry it can vouch for (and exits
          // 1 on its E007 finding), and the generator keeps it too and adds
          // its own.
          expect(fs.read(AGGREGATE_BARREL)).toBe(
            isSync ? testCase.rewrite!.sync : testCase.rewrite!.generate,
          );
          const expectFiles = isSync ? testCase.expectFiles?.sync : testCase.expectFiles?.generate;
          for (const [path, contents] of Object.entries(expectFiles ?? {}))
            expect(fs.read(path), path).toBe(contents);
          expect(printed).not.toContain('Held ');
          return;
        }
        if (syncRewrites && isSync) {
          // Sync restores the missing index in the same run, so it rewrites
          // the barrel to the entries it can now vouch for — and prints no
          // held-barrel line.
          expect(code, printed).toBe(0);
          expect(fs.read(AGGREGATE_BARREL)).toBe(syncRewrites);
          expect(printed).not.toContain('Held ');
          return;
        }
        // The barrel keeps its bytes — and every module it lists keeps its
        // place in it — exactly what `setu sync` would produce.
        expect(fs.read(AGGREGATE_BARREL)).toBe(seedBarrel(testCase));
        expect(fs.projectWrites).not.toContain(AGGREGATE_BARREL);
        if (isSync) {
          // Sync's output is its findings; it prints no held-barrel line. It
          // still runs to its findings and exits 1, naming every held row's
          // blocking path — a held module never aborts the whole sync.
          expect(printed).not.toContain('Held ');
          expect(code, printed).toBe(1);
          expect(printed).toContain(testCase.refusedPath!);
          return;
        }
        // The generator prints the one held-barrel line: the barrel, the
        // blocking path and why, that the new module is not active yet, and
        // the next step.
        expect(code, printed).toBe(0);
        expect(printed).toContain('Held src/modules/index.ts:');
        expect(printed).toContain(testCase.refusedPath!);
        expect(printed).toContain('is not active yet');
        expect(printed).toContain('run setu sync after fixing the named path');
        // The new module's own files are still written, and no written file
        // imports the held module's unknown activation.
        expect(fs.has('/app/src/modules/bar/index.ts'), printed).toBe(true);
        for (const path of fs.projectWrites)
          expect(fs.read(path), path).not.toContain(`from './${testCase.heldModule}/index.ts'`);
      });
    }
  }
});

/** One per-module-index writer: the command, its argv, and what it writes. */
const MODULE_INDEX_WRITERS: readonly {
  readonly label: string;
  readonly kind: string;
  readonly name: string;
  readonly file: string;
  readonly registrar: string;
  readonly run: (fs: FakeFs, err: (line: string) => void) => Promise<number>;
}[] = [
  {
    label: 'setu g route --module orders',
    kind: 'route',
    name: 'summary',
    file: '/app/src/modules/orders/summary.controller.ts',
    registrar: 'registerSummaryRoutes',
    run: (fs, error) =>
      runGenerateCommand(parseArgs(['route', 'summary', '--module', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error,
      }),
  },
  {
    label: 'setu g controller --module orders',
    kind: 'controller',
    name: 'summary',
    file: '/app/src/modules/orders/summary.controller.ts',
    registrar: 'registerSummaryRoutes',
    run: (fs, error) =>
      runGenerateCommand(parseArgs(['controller', 'summary', '--module', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error,
      }),
  },
  {
    label: 'setu g sse --module orders',
    kind: 'sse',
    name: 'feed',
    file: '/app/src/modules/orders/feed.controller.ts',
    registrar: 'registerFeedRoutes',
    run: (fs, error) =>
      runGenerateCommand(parseArgs(['sse', 'feed', '--module', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error,
      }),
  },
  {
    label: 'setu add view --module orders',
    kind: 'view',
    name: 'views',
    file: '/app/src/modules/orders/views.controller.ts',
    registrar: 'registerViewsRoutes',
    run: (fs, error) =>
      runAddCommand(parseArgs(['view', '--module', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        log: () => {},
        error,
      }),
  },
];

const MODULE_BARREL = '/app/src/modules/orders/index.ts';

/** A modular project whose `orders` index lists both controllers the seed provides. */
function moduleIndexProject(): Record<string, string> {
  return {
    '/app/package.json': `{"dependencies":{"@setu-ts/sse-plugin":"${FRAMEWORK_RANGE}"}}`,
    '/app/src/modules/index.ts': renderFunctionalModuleBarrel(['orders']),
    [MODULE_BARREL]: BOTH_INDEX,
    '/app/src/modules/orders/orders.controller.ts': ORDER_REGISTRAR,
    '/app/src/modules/orders/extra.controller.ts': EXTRA_REGISTRAR,
  };
}

describe('every writer of a module index decides through the shared hold rule', () => {
  for (const writer of MODULE_INDEX_WRITERS) {
    it(`${writer.label} holds the module index while a path under the module is a refused link`, async () => {
      const fs = holdFs(moduleIndexProject(), ['/app/src/modules/orders/extra.controller.ts']);
      const err = createRecorder();

      const code = await writer.run(fs, err.sink);
      const printed = err.text();

      // The index keeps its bytes — the registrar the refused link hides
      // stays listed, exactly what `setu sync` would produce — and the new
      // controller file itself is still written.
      expect(code, printed).toBe(0);
      expect(fs.read(MODULE_BARREL)).toBe(BOTH_INDEX);
      expect(fs.projectWrites).not.toContain(MODULE_BARREL);
      expect(fs.has(writer.file), printed).toBe(true);
      expect(printed).toContain('Held src/modules/orders/index.ts:');
      expect(printed).toContain(
        'src/modules/orders/extra.controller.ts is a link, so it is not read',
      );
      expect(printed).toContain(`The new ${writer.kind} "${writer.name}" is not active yet`);
      expect(printed).toContain('run setu sync after fixing the named path');
    });

    it(`${writer.label} rewrites the module index, dropping nothing sync keeps, when nothing under the module is refused`, async () => {
      const fs = createFakeFs(moduleIndexProject());
      const err = createRecorder();

      const code = await writer.run(fs, err.sink);
      const printed = err.text();

      expect(code, printed).toBe(0);
      expect(printed).not.toContain('Held ');
      const index = fs.read(MODULE_BARREL);
      expect(index).toContain('registerExtraRoutes');
      expect(index).toContain(writer.registrar);
      expect(fs.has(writer.file), printed).toBe(true);
    });
  }
});

describe('the planner itself', () => {
  it('never stats an activation path whose real path sits outside the project', async () => {
    const fs = holdFs({ '/app/src/modules/orders/index.ts': ORDERS_INDEX }, [
      '/app/src/modules/orders/index.ts',
    ]);
    const stats: string[] = [];
    const recording: FakeFs = {
      ...fs,
      stat: (path: string) => {
        stats.push(path);
        return fs.stat(path);
      },
    };
    const input: BarrelPlanInput = {
      mode: 'functional',
      modules: ['orders'],
      recognitionRefused: [],
      findings: [],
      moduleArtifacts: new Map(),
      presentBarrels: new Set(['src/modules/index.ts']),
    };

    const plan = await planBarrel(recording, '/app', input, 'src/modules/index.ts');

    // The probe refuses the path through its real path alone: no stat, so no
    // outside target is ever probed.
    expect(plan.kind).toBe('hold');
    const reasons = plan.kind === 'hold' ? plan.reasons : [];
    expect(reasons.map(({ path, cause }) => `${path}: ${cause}`)).toEqual([
      'src/modules/orders/index.ts: outside-link',
    ]);
    expect(stats).toEqual([]);
  });

  it('stats a present activation file only after its real path is confirmed inside', async () => {
    const fs = createFakeFs({ '/app/src/modules/orders/index.ts': ORDERS_INDEX });
    const stats: string[] = [];
    const recording: FakeFs = {
      ...fs,
      stat: (path: string) => {
        stats.push(path);
        return fs.stat(path);
      },
    };
    const input: BarrelPlanInput = {
      mode: 'functional',
      modules: ['orders'],
      recognitionRefused: [],
      findings: [],
      moduleArtifacts: new Map(),
      presentBarrels: new Set(['src/modules/index.ts']),
    };

    const plan = await planBarrel(recording, '/app', input, 'src/modules/index.ts');

    expect(plan.kind).toBe('rewrite-aggregate');
    expect(stats).toEqual(['/app/src/modules/orders/index.ts']);
  });

  it('records on a missing index whether sync restores it, by the refused paths under its module', async () => {
    // `setu sync` restores an absent module index only when its own
    // per-module plan is a rewrite — no refused path under the module, the
    // very test `planBarrel` applies to `src/modules/<m>/index.ts`. The
    // reason carries that fact, so the held-barrel line promises a restore
    // only where one is true.
    const fs = createFakeFs({});
    const input: BarrelPlanInput = {
      mode: 'functional',
      modules: ['orders'],
      recognitionRefused: [],
      findings: [],
      moduleArtifacts: new Map(),
      presentBarrels: new Set(['src/modules/index.ts']),
    };

    const restorable = await planBarrel(fs, '/app', input, 'src/modules/index.ts');

    expect(restorable.kind, JSON.stringify(restorable)).toBe('hold');
    expect(restorable.kind === 'hold' ? restorable.reasons : []).toEqual([
      { path: 'src/modules/orders/index.ts', cause: 'missing-index', syncRestores: true },
    ]);

    // A refused path under the module holds the index's own plan back, so
    // sync leaves it missing: the reason carries no restore.
    const held = await planBarrel(
      fs,
      '/app',
      {
        ...input,
        findings: [
          {
            kind: 'artifact-unreadable',
            path: 'src/modules/orders/extra.controller.ts',
            reason: 'link-refused',
          },
        ],
      },
      'src/modules/index.ts',
    );

    expect(held.kind, JSON.stringify(held)).toBe('hold');
    expect(held.kind === 'hold' ? held.reasons : []).toEqual([
      { path: 'src/modules/orders/index.ts', cause: 'missing-index' },
    ]);
  });

  it('skips a barrel no project state warrants', async () => {
    const fs = createFakeFs({});
    const input: BarrelPlanInput = {
      mode: 'functional',
      modules: [],
      recognitionRefused: [],
      findings: [],
      moduleArtifacts: new Map(),
      presentBarrels: new Set(),
    };

    const plan = await planBarrel(fs, '/app', input, 'src/modules/index.ts');

    expect(plan.kind).toBe('skip');
  });

  it('refuses to decide a barrel that is not a module barrel', () => {
    const fs = createFakeFs({});
    const input: BarrelPlanInput = {
      mode: 'functional',
      modules: [],
      recognitionRefused: [],
      findings: [],
      moduleArtifacts: new Map(),
      presentBarrels: new Set(),
    };

    expect(() => planBarrel(fs, '/app', input, 'src/controllers/index.ts')).toThrow(
      'planBarrel decides a module barrel only',
    );
  });
});

describe('the held-barrel line prints the full sentence for every hold cause', () => {
  // One list per cause of `BarrelHoldCause`: the `Record` type makes a cause
  // added to the union without a row here a compile error, and each assertion
  // is the whole line the writer prints, wording and all. A cause may need
  // more than one row when its wording depends on the reason (`missing-index`
  // promises a restore only when the reason carries `syncRestores` — the
  // planner records it when no refused path sits under the missing file's
  // module, which is the same test `setu sync`'s own per-module plan applies).
  const HOLD_LINE_CASES: Readonly<
    Record<
      BarrelHoldCause,
      readonly {
        readonly path: string;
        readonly syncRestores?: true;
        readonly phrase: string;
      }[]
    >
  > = {
    'missing-index': [
      {
        // The planner records `syncRestores` for a module index whose own
        // plan is a rewrite: sync restores it in the same run it plans the
        // barrel, so the line promises the restore.
        path: 'src/modules/orders/index.ts',
        syncRestores: true,
        phrase: 'src/modules/orders/index.ts is missing; setu sync restores it',
      },
      {
        // A module whose own plan holds — a refused path under it — gets no
        // restore promise: sync holds that index back, it does not restore
        // it, and the E007 line beside this one says so too.
        path: 'src/modules/orders/index.ts',
        phrase: 'src/modules/orders/index.ts is missing',
      },
      {
        // A class-based module's declaration is never written by sync, so the
        // line promises no restore for it.
        path: 'src/modules/orders/orders.module.ts',
        phrase: 'src/modules/orders/orders.module.ts is missing',
      },
    ],
    'not-a-file': [
      {
        path: 'src/modules/orders/index.ts',
        phrase: 'src/modules/orders/index.ts is not a regular file',
      },
    ],
    unclassifiable: [
      {
        path: 'src/modules/orders/orders.controller.ts',
        phrase: 'src/modules/orders/orders.controller.ts cannot be inspected',
      },
    ],
    'link-refused': [
      {
        path: 'src/modules/orders/extra.controller.ts',
        phrase: 'src/modules/orders/extra.controller.ts is a link, so it is not read',
      },
    ],
    'symbolic-link': [
      {
        path: 'src/modules/orders/index.ts',
        phrase: 'src/modules/orders/index.ts is a link, so it is not read',
      },
    ],
    'outside-link': [
      {
        path: 'src/modules/ext',
        phrase:
          'src/modules/ext is a link that does not resolve to a file inside the project, so it is not read',
      },
    ],
    'unsafe-name': [
      {
        path: 'src/modules/orders/wei\\rd.ts',
        phrase:
          'src/modules/orders/wei\\rd.ts contains a backslash, which names a different file on each platform, so it is not read',
      },
    ],
    'unsafe-directory': [
      {
        path: 'src/modules/ext',
        phrase: 'src/modules/ext cannot be verified without following a link inside the project',
      },
    ],
    'depth-limit': [
      {
        path: 'src/modules/orders/a/b/c/d/e/f/g/h/deep.controller.ts',
        phrase:
          'src/modules/orders/a/b/c/d/e/f/g/h/deep.controller.ts exceeds the scan limit of 8 subdirectories',
      },
    ],
    'unreadable-directory': [
      {
        path: 'src/modules/orders',
        phrase: 'src/modules/orders cannot be read',
      },
    ],
    'too-large': [
      {
        path: 'src/modules/orders/big.controller.ts',
        phrase: 'src/modules/orders/big.controller.ts is over the 1 MiB read limit',
      },
    ],
    'retired-suffix': [
      {
        path: 'src/modules/orders/export.routes.ts',
        phrase:
          'src/modules/orders/export.routes.ts has the retired suffix .routes.ts, so a rewrite would drop it',
      },
    ],
    'module-registrar-missing': [
      {
        path: 'src/modules/orders/index.ts',
        phrase: "src/modules/orders/index.ts does not export its module's registrar",
      },
    ],
  };
  for (const cause of Object.keys(HOLD_LINE_CASES) as readonly BarrelHoldCause[]) {
    for (const row of HOLD_LINE_CASES[cause]) {
      it(`prints the whole held-barrel line for ${cause}: ${row.phrase}`, () => {
        const err = createRecorder();
        const reasons: readonly BarrelHoldReason[] = [
          {
            path: row.path,
            cause,
            ...(row.syncRestores === undefined ? {} : { syncRestores: row.syncRestores }),
          },
        ];

        renderHeldBarrel(
          'src/modules/orders/index.ts',
          reasons,
          { kind: 'controller', name: 'summary' },
          err.sink,
        );

        expect(err.text()).toBe(
          `Held src/modules/orders/index.ts: ${row.phrase}. The new controller "summary" is not active yet: run setu sync after fixing the named path.`,
        );
      });
    }
  }
});

describe('every writer of a class-based module index decides through the shared hold rule', () => {
  /** A class-based declaration with the plain array literals the CLI edits. */
  const CLASS_MODULE_DECLARATION = `import { Module } from '@setu-ts/decorator-plugin';

@Module({
  controllers: [],
  providers: [],
})
export class OrdersModule {}
`;
  const CLASS_BASED_PROJECT = `{"dependencies":{"@setu-ts/decorator-plugin":"${FRAMEWORK_RANGE}","@setu-ts/sse-plugin":"${FRAMEWORK_RANGE}"}}`;

  /** A class-based `orders` module: its class controllers live in the declaration. */
  function classModuleProject(): Record<string, string> {
    return {
      '/app/package.json': CLASS_BASED_PROJECT,
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts': CLASS_MODULE_DECLARATION,
      // Seeded so `holdFs` can place its real path outside the project.
      '/app/src/modules/orders/extra.controller.ts': 'export class ExtraController {}\n',
      [MODULE_BARREL]: renderClassModuleIndex(deriveNames('orders'), {}),
    };
  }

  /** One writer over a class-based module, and whether its index render changes. */
  const CLASS_ROWS: readonly {
    readonly label: string;
    /** The artifact's own file the writer still writes while held. */
    readonly file: string;
    /** The class the declaration gains, when the artifact is a class. */
    readonly declared?: string;
    /** Whether the re-rendered index differs from the file on disk. */
    readonly changesIndex: boolean;
    readonly run: (fs: FakeFs, err: (line: string) => void) => Promise<number>;
  }[] = [
    {
      label: 'setu g controller --module orders',
      file: '/app/src/modules/orders/summary.controller.ts',
      declared: 'SummaryController',
      // The class joins the @Module declaration, so the index render — which
      // lists only function controllers — stays the file on disk.
      changesIndex: false,
      run: (fs, error) =>
        runGenerateCommand(parseArgs(['controller', 'summary', '--module', 'orders']), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: '/app',
          now: () => 0,
          log: () => {},
          error,
        }),
    },
    {
      label: 'setu g sse feed --module orders',
      file: '/app/src/modules/orders/feed.controller.ts',
      declared: 'FeedController',
      changesIndex: false,
      run: (fs, error) =>
        runGenerateCommand(parseArgs(['sse', 'feed', '--module', 'orders']), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: '/app',
          now: () => 0,
          log: () => {},
          error,
        }),
    },
    {
      // A route is a function controller: the index render lists it, so the
      // refused path still holds the rewrite — the new route is not active yet.
      label: 'setu g route summary --module orders',
      file: '/app/src/modules/orders/summary.controller.ts',
      changesIndex: true,
      run: (fs, error) =>
        runGenerateCommand(parseArgs(['route', 'summary', '--module', 'orders']), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: '/app',
          now: () => 0,
          log: () => {},
          error,
        }),
    },
    {
      label: 'setu add view --module orders',
      file: '/app/src/modules/orders/views.controller.ts',
      changesIndex: true,
      run: (fs, error) =>
        runAddCommand(parseArgs(['view', '--module', 'orders']), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: '/app',
          log: () => {},
          error,
        }),
    },
  ];

  for (const row of CLASS_ROWS) {
    it(`${row.label} ${row.changesIndex ? 'holds' : 'does not hold'} the module index while a path under the module is a refused link`, async () => {
      const fs = holdFs(classModuleProject(), ['/app/src/modules/orders/extra.controller.ts']);
      const err = createRecorder();

      const code = await row.run(fs, err.sink);
      const printed = err.text();

      expect(code, printed).toBe(0);
      // The new artifact's own file is written either way.
      expect(fs.has(row.file), printed).toBe(true);
      if (!row.changesIndex) {
        // The class joins the @Module declaration, which activates it: the
        // re-rendered index is byte-for-byte the file on disk, so nothing is
        // held and no "not active yet" line prints.
        expect(printed).not.toContain('Held ');
        expect(fs.read('/app/src/modules/orders/orders.module.ts'), printed).toContain(
          row.declared,
        );
        expect(fs.read(MODULE_BARREL)).toBe(renderClassModuleIndex(deriveNames('orders'), {}));
        return;
      }
      // The index render lists the new function controller, so the refused
      // path holds the rewrite: the bytes stay and the hold prints.
      expect(fs.read(MODULE_BARREL)).toBe(renderClassModuleIndex(deriveNames('orders'), {}));
      expect(fs.projectWrites).not.toContain(MODULE_BARREL);
      expect(printed).toContain('Held src/modules/orders/index.ts:');
      expect(printed).toContain('is not active yet');
    });
  }
});

describe('a held module index whose rewrite changes only what the comparison ignores', () => {
  // `compareManagedFiles` compares parsed statements: a developer comment on
  // disk shows up only as `removed`, and the kind is still `same`. On `same`
  // the rewrite changes nothing structural, so writing the render would
  // change exactly one thing no hold line names — it would drop the comment
  // — while a hold keeps the bytes. The index therefore leaves the write
  // set: no write, no hold and no line, and the class still joins the
  // `@Module` declaration that activates it.
  const CLASS_DECLARATION = `import { Module } from '@setu-ts/decorator-plugin';

@Module({
  controllers: [],
  providers: [],
})
export class OrdersModule {}
`;
  const CLASS_PROJECT = `{"dependencies":{"@setu-ts/decorator-plugin":"${FRAMEWORK_RANGE}"}}`;
  // Trailing, so the CLI's marker line stays first and the file stays one
  // the CLI may rewrite.
  const COMMENT = '// keep: orders are billed nightly\n';
  const DECLARATION_PATH = '/app/src/modules/orders/orders.module.ts';

  it('setu g controller summary --module orders keeps the commented index byte-for-byte', async () => {
    const render = renderClassModuleIndex(deriveNames('orders'), {});
    const fs = holdFs(
      {
        '/app/package.json': CLASS_PROJECT,
        '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
        [DECLARATION_PATH]: CLASS_DECLARATION,
        '/app/src/modules/orders/extra.controller.ts': 'export class ExtraController {}\n',
        [MODULE_BARREL]: `${render}\n${COMMENT}`,
      },
      ['/app/src/modules/orders/extra.controller.ts'],
    );
    const err = createRecorder();

    const code = await runGenerateCommand(
      parseArgs(['controller', 'summary', '--module', 'orders']),
      {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: err.sink,
      },
    );
    const printed = err.text();

    expect(code, printed).toBe(0);
    // The class joins the @Module declaration and the new controller's own
    // file is written — but the index is not: the refused path would hold
    // any real rewrite, and a rewrite that changes nothing structural must
    // not drop the comment silently either.
    expect(fs.has('/app/src/modules/orders/summary.controller.ts'), printed).toBe(true);
    expect(fs.read(DECLARATION_PATH), printed).toContain('SummaryController');
    expect(fs.read(MODULE_BARREL)).toBe(`${render}\n${COMMENT}`);
    expect(fs.projectWrites).not.toContain(MODULE_BARREL);
    expect(printed).not.toContain('Held ');
    expect(printed).not.toContain('is not active yet');
  });

  it('setu add view --module orders keeps the commented index byte-for-byte', async () => {
    // The index on disk already lists the views registrar and the views
    // controller file is absent, so the registration render — which adds
    // the views controller to the scanned artifacts — is structurally the
    // file on disk. The refused path under the module would hold any real
    // rewrite; a same render writes nothing at all.
    const render = renderFunctionalModuleIndex(deriveNames('orders'), {
      controller: ['orders', 'views'],
    });
    const fs = holdFs(
      {
        '/app/package.json': '{}',
        '/app/src/modules/index.ts': renderFunctionalModuleBarrel(['orders']),
        [MODULE_BARREL]: `${render}\n${COMMENT}`,
        '/app/src/modules/orders/orders.controller.ts': ORDER_REGISTRAR,
        '/app/src/modules/orders/extra.controller.ts': EXTRA_REGISTRAR,
      },
      ['/app/src/modules/orders/extra.controller.ts'],
    );
    const err = createRecorder();

    const code = await runAddCommand(parseArgs(['view', '--module', 'orders']), {
      warnAboutAncestorManifest: () => {},
      fs,
      cwd: '/app',
      log: () => {},
      error: err.sink,
    });
    const printed = err.text();

    expect(code, printed).toBe(0);
    // The views controller itself is still written; the index keeps its
    // bytes, comment included, and no hold prints.
    expect(fs.has('/app/src/modules/orders/views.controller.ts'), printed).toBe(true);
    expect(fs.read(MODULE_BARREL)).toBe(`${render}\n${COMMENT}`);
    expect(fs.projectWrites).not.toContain(MODULE_BARREL);
    expect(printed).not.toContain('Held ');
    expect(printed).not.toContain('is not active yet');
  });
});

describe('a command targeting a module whose recognition evidence is refused', () => {
  for (const held of ['walk', 'controller', 'index'] as const) {
    const seed =
      held === 'walk'
        ? withOrders({
            '/app/src/modules/foo/util.ts': HELPER,
            '/app/src/modules/foo/assets/.keep': '',
          })
        : held === 'controller'
          ? withOrders({ '/app/src/modules/foo/foo.controller.ts': EXTRA_REGISTRAR })
          : withOrders({ '/app/src/modules/foo/index.ts': HELPER });
    const outside =
      held === 'walk'
        ? ['/app/src/modules/foo/assets']
        : held === 'controller'
          ? ['/app/src/modules/foo/foo.controller.ts']
          : ['/app/src/modules/foo/index.ts'];
    const refusedPath =
      held === 'walk'
        ? 'src/modules/foo/assets'
        : held === 'controller'
          ? 'src/modules/foo/foo.controller.ts'
          : 'src/modules/foo/index.ts';

    it(`refuses --module foo for generate and add view while the ${held} evidence is refused`, async () => {
      for (const row of [
        {
          argv: ['route', 'summary', '--module', 'foo'],
          run: runGenerateCommand,
        },
        { argv: ['view', '--module', 'foo'], run: runAddCommand },
      ] as const) {
        const fs = holdFs(seed, outside);
        const err: string[] = [];
        const code = await row.run(parseArgs(row.argv), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: '/app',
          now: () => 0,
          log: () => {},
          error: (line) => err.push(line),
        });
        const printed = err.join('\n');
        expect(code, `${row.argv.join(' ')}: ${printed}`).toBe(1);
        // The refusal names the module, the finding id and its cause, and
        // nothing is written.
        expect(printed).toContain('"foo" is held');
        expect(printed).toContain('setu.E013');
        expect(printed).toContain(refusedPath);
        expect(printed).toContain('Nothing was written.');
        expect(fs.projectWrites, row.argv.join(' ')).toEqual([]);
      }
    });
  }
});

describe('a helper directory under src/modules', () => {
  it('prints a refused entry and no rename finding for a non-kebab name with only refused evidence', async () => {
    const fs = holdFs(
      {
        '/app/package.json': '{}',
        '/app/src/modules/_shared/util.ts': HELPER,
        '/app/src/modules/_shared/assets/.keep': '',
        '/app/src/modules/index.ts': renderFunctionalModuleBarrel([]),
      },
      ['/app/src/modules/_shared/assets'],
    );

    const scan = await scanModules(fs, '/app', 'functional');

    expect(scan.names).toEqual([]);
    expect(scan.rejected).toEqual([]);
    expect(scan.recognitionRefused).toBeUndefined();
    expect(scan.unreadable).toEqual([
      { path: 'src/modules/_shared/assets', reason: 'link-refused' },
    ]);

    const diagnosis = await diagnoseProject(fs, '/app', new Set());
    expect(diagnosis.findings.some((finding) => finding.kind === 'module-rejected')).toBe(false);
    expect(diagnosis.findings).toContainEqual({
      kind: 'artifact-unreadable',
      path: 'src/modules/_shared/assets',
      reason: 'link-refused',
    });
    // Not listed, so the barrel's imports are unaffected and it stays planned.
    expect(diagnosis.modules).toEqual([]);
    expect(diagnosis.managedRenders.has('src/modules/index.ts')).toBe(true);
  });

  it('renders module evidence that is not a regular file with its own readable sentence', async () => {
    const fs = createFakeFs({
      '/app/package.json': '{}',
      '/app/src/modules/billing/billing.controller.ts':
        'export function registerBillingRoutes(router: unknown): void { void router; }\n',
      '/app/src/modules/billing/index.ts': ORDER_REGISTRAR,
      '/app/src/modules/index.ts': renderFunctionalModuleBarrel(['billing']),
    });
    const base = fs.stat.bind(fs);
    const probe: FakeFs = {
      ...fs,
      stat: (path: string) =>
        path === '/app/src/modules/billing/index.ts'
          ? Promise.resolve({ isFile: false, isDirectory: true, size: 0 })
          : base(path),
    };

    const diagnosis = await diagnoseProject(probe, '/app', new Set());
    const lines: string[] = [];
    renderCheckFindings(diagnosis.findings, (line) => lines.push(line));
    const printed = lines.join('\n');

    expect(printed).toContain(
      'Skipped src/modules/billing/index.ts: it is not a regular file, so whether it wires the module cannot be checked.',
    );
    expect(printed).not.toContain('so whether it is wired cannot be checked');
    // The held activation holds the aggregate barrel back from planning too.
    expect(diagnosis.recognitionRefused).toEqual(['billing']);
    expect(diagnosis.managedRenders.has('src/modules/index.ts')).toBe(false);
  });

  it('renders module evidence that cannot be inspected with its own readable sentence', async () => {
    const fs = createFakeFs({
      '/app/package.json': '{}',
      '/app/src/modules/billing/billing.controller.ts':
        'export function registerBillingRoutes(router: unknown): void { void router; }\n',
      '/app/src/modules/index.ts': renderFunctionalModuleBarrel([]),
    });
    const base = fs.readdir.bind(fs);
    const probe: FakeFs = {
      ...fs,
      readdir: (path: string) =>
        path === '/app/src/modules/billing' ? Promise.reject(eacces()) : base(path),
    };

    const diagnosis = await diagnoseProject(probe, '/app', new Set());
    const lines: string[] = [];
    renderCheckFindings(diagnosis.findings, (line) => lines.push(line));
    const printed = lines.join('\n');

    expect(printed).toContain(
      'Skipped src/modules/billing/index.ts: it cannot be inspected, so whether it wires the module cannot be checked.',
    );
    expect(printed).not.toContain('so whether it is wired cannot be checked');
    expect(diagnosis.recognitionRefused).toEqual(['billing']);
    expect(diagnosis.managedRenders.has('src/modules/index.ts')).toBe(false);
  });
});

describe('a long module name whose index a formatter wrapped', () => {
  // Prettier wraps the registrar signature for a PascalCase name over ~13
  // characters, so the index on disk — written formatted by `g module` on an
  // npm target — is never the raw render again. The unchanged decision is
  // `setu sync`'s structural comparison, which formatting cannot fool; the
  // short-circuit used to compare bytes and miss it.
  const MODULE = 'customer-accounts';
  const LONG_MODULE_BARREL = `/app/src/modules/${MODULE}/index.ts`;
  const LONG_DECLARATION = `import { Module } from '@setu-ts/decorator-plugin';

@Module({
  controllers: [],
  providers: [],
})
export class CustomerAccountsModule {}
`;
  const LONG_CLASS_PROJECT = `{"dependencies":{"@setu-ts/decorator-plugin":"${FRAMEWORK_RANGE}","@setu-ts/sse-plugin":"${FRAMEWORK_RANGE}"}}`;

  /** The project, its index exactly as `g module` writes it: formatted. */
  async function formattedProject(): Promise<FakeFs> {
    const rendered = renderClassModuleIndex(deriveNames(MODULE), {});
    const [formatted] = await formatForTarget(
      [{ path: LONG_MODULE_BARREL, contents: rendered, managed: true }],
      'node',
      '/app',
      () => {},
    );
    return holdFs(
      {
        '/app/package.json': LONG_CLASS_PROJECT,
        '/app/src/modules/index.ts': renderModuleBarrel([MODULE]),
        [`/app/src/modules/${MODULE}/${MODULE}.module.ts`]: LONG_DECLARATION,
        '/app/src/modules/customer-accounts/extra.controller.ts': EXTRA_REGISTRAR,
        [LONG_MODULE_BARREL]: formatted!.contents,
      },
      [`/app/src/modules/${MODULE}/extra.controller.ts`],
    );
  }

  const LONG_NAME_ROWS: readonly {
    readonly label: string;
    readonly argv: readonly string[];
    readonly declared?: string;
    /** Whether the re-rendered index differs from the file on disk. */
    readonly changesIndex: boolean;
  }[] = [
    {
      label: 'setu g controller summary --module customer-accounts',
      argv: ['controller', 'summary', '--module', MODULE],
      declared: 'SummaryController',
      // The class joins the @Module declaration, so the index render — which
      // lists only function controllers — is structurally the file on disk,
      // formatted bytes and all.
      changesIndex: false,
    },
    {
      // A route is a function controller: the index render lists it, so the
      // refused path still holds the rewrite — a real change is still held.
      label: 'setu g route summary --module customer-accounts',
      argv: ['route', 'summary', '--module', MODULE],
      changesIndex: true,
    },
  ];

  for (const row of LONG_NAME_ROWS) {
    it(`${row.label} ${row.changesIndex ? 'holds' : 'does not hold'} the module index while a path under the module is a refused link`, async () => {
      const fs = await formattedProject();
      const err = createRecorder();

      const code = await runGenerateCommand(parseArgs([...row.argv]), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: err.sink,
      });
      const printed = err.text();

      expect(code, printed).toBe(0);
      const written = '/app/src/modules/customer-accounts/summary.controller.ts';
      expect(fs.has(written), printed).toBe(true);
      const declaration = `/app/src/modules/${MODULE}/${MODULE}.module.ts`;
      if (!row.changesIndex) {
        // The class joins the @Module declaration, which activates it: the
        // re-rendered index is structurally the file on disk, so nothing is
        // held and no "not active yet" line prints.
        expect(printed).not.toContain('Held ');
        expect(printed).not.toContain('is not active yet');
        expect(fs.read(declaration), printed).toContain(row.declared!);
        expect(fs.read(LONG_MODULE_BARREL)).toContain('registerCustomerAccountsModule(\n');
        return;
      }
      // The index render lists the new function controller, so the refused
      // path holds the rewrite: the formatted bytes stay and the hold prints.
      expect(fs.read(LONG_MODULE_BARREL)).toContain('registerCustomerAccountsModule(\n');
      expect(fs.projectWrites).not.toContain(LONG_MODULE_BARREL);
      expect(printed).toContain('Held src/modules/customer-accounts/index.ts:');
      expect(printed).toContain('is not active yet');
    });
  }
});

describe('the planner reads the aggregate barrel the way sync parses it', () => {
  // The listed entries come from the same Babel parse `compareManagedFiles` —
  // `setu sync`'s comparator — runs on the aggregate barrel, so anything sync
  // can compare, the rule can read; the hand lexer classified a narrower
  // language and held barrels sync rewrites, silently.
  /** One functional project whose skipped module is a helper directory. */
  function input(): BarrelPlanInput {
    return {
      mode: 'functional',
      modules: ['orders'],
      recognitionRefused: [],
      findings: [
        {
          kind: 'module-skipped',
          path: 'src/modules/shared',
          missing: 'registerSharedModule',
          legacy: false,
          mode: 'functional',
        },
      ],
      moduleArtifacts: new Map(),
      presentBarrels: new Set(['src/modules/index.ts']),
    };
  }

  const PARSER_CASES: readonly {
    readonly name: string;
    /** The aggregate barrel's bytes. */
    readonly barrel: string;
    readonly wrap?: (fs: FakeFs) => FakeFs;
    readonly parseBudget?: { usedBytes: number; limitBytes: number };
    readonly plan: 'rewrite' | 'hold';
    readonly cause?: BarrelHoldCause;
    readonly retained: readonly string[];
  }[] = [
    {
      // A template literal is JavaScript Babel parses; the masker refused it.
      name: 'a template-literal barrel that lists the helper keeps it listed',
      barrel: `${renderFunctionalModuleBarrel(['orders', 'shared'])}export const tag = \`x\`;\n`,
      plan: 'rewrite',
      retained: ['orders', 'shared'],
    },
    {
      // Still parsed, and a helper the barrel does not list is not newly added.
      name: 'a template-literal barrel that does not list the helper leaves it out',
      barrel: `${renderFunctionalModuleBarrel(['orders'])}export const tag = \`x\`;\n`,
      plan: 'rewrite',
      retained: ['orders'],
    },
    {
      // Neither the comparator nor the rule can parse a syntax error.
      name: 'a barrel with a syntax error holds as unclassifiable',
      barrel: 'export const broken = ;\n',
      plan: 'hold',
      cause: 'unclassifiable',
      retained: [],
    },
    {
      // The parse is charged to the diagnosis-wide budget like every other
      // managed-file parse; past the bound the barrel holds as too large.
      name: 'a parse past the budget bound holds as too large',
      barrel: renderFunctionalModuleBarrel(['orders']),
      parseBudget: { usedBytes: 16, limitBytes: 16 },
      plan: 'hold',
      cause: 'too-large',
      retained: [],
    },
    {
      name: 'a barrel over the read limit holds with the read reason',
      barrel: renderFunctionalModuleBarrel(['orders']),
      wrap: (fs) => {
        const base = fs.stat.bind(fs);
        return {
          ...fs,
          stat: (path: string) =>
            path === AGGREGATE_BARREL
              ? Promise.resolve({ isFile: true, isDirectory: false, size: 1024 * 1024 + 1 })
              : base(path),
        };
      },
      plan: 'hold',
      cause: 'too-large',
      retained: [],
    },
    {
      name: 'a barrel that is a directory holds as not a regular file',
      barrel: renderFunctionalModuleBarrel(['orders']),
      wrap: (fs) => {
        const base = fs.stat.bind(fs);
        return {
          ...fs,
          stat: (path: string) =>
            path === AGGREGATE_BARREL
              ? Promise.resolve({ isFile: false, isDirectory: true, size: 0 })
              : base(path),
        };
      },
      plan: 'hold',
      cause: 'not-a-file',
      retained: [],
    },
    {
      name: 'a barrel linked outside the project holds as a symbolic link',
      barrel: renderFunctionalModuleBarrel(['orders']),
      wrap: (fs) => {
        const base = fs.realPath!.bind(fs);
        return {
          ...fs,
          realPath: (path: string) =>
            path === AGGREGATE_BARREL
              ? Promise.resolve('/outside/app/src/modules/index.ts')
              : base(path),
        };
      },
      plan: 'hold',
      cause: 'symbolic-link',
      retained: [],
    },
    {
      // The rule counts exactly what the rewrite would keep: a value import
      // of the module's registrar from its index. Every shape below names
      // the index without importing that registrar by value, so keeping the
      // module would have the rewrite render an import of a named export
      // the skipped module's index does not have.
      name: 'a barrel that imports the helper index as a bare side effect leaves it out',
      barrel: `${renderFunctionalModuleBarrel(['orders'])}import './shared/index.ts';\n`,
      plan: 'rewrite',
      retained: ['orders'],
    },
    {
      name: 'a barrel that imports the registrar type-only leaves it out',
      barrel: `${renderFunctionalModuleBarrel([
        'orders',
      ])}import type { registerSharedModule } from './shared/index.ts';\n`,
      plan: 'rewrite',
      retained: ['orders'],
    },
    {
      name: 'a barrel whose import specifier is type-only leaves it out',
      barrel: `${renderFunctionalModuleBarrel([
        'orders',
      ])}import { type registerSharedModule } from './shared/index.ts';\n`,
      plan: 'rewrite',
      retained: ['orders'],
    },
    {
      name: 'a barrel that imports another name from the helper index leaves it out',
      barrel: `${renderFunctionalModuleBarrel(['orders'])}import { helper } from './shared/index.ts';\n`,
      plan: 'rewrite',
      retained: ['orders'],
    },
    {
      name: 'a barrel that imports the registrar by value keeps the helper listed',
      barrel: `${renderFunctionalModuleBarrel(['orders'])}import { registerSharedModule } from './shared/index.ts';\n`,
      plan: 'rewrite',
      retained: ['orders', 'shared'],
    },
  ];

  for (const testCase of PARSER_CASES) {
    it(`${testCase.plan === 'hold' ? 'holds' : 'rewrites'} for ${testCase.name}`, async () => {
      let fs = createFakeFs({
        [AGGREGATE_BARREL]: testCase.barrel,
        '/app/src/modules/orders/index.ts': ORDERS_INDEX,
        // The helper's own index: a retained entry is activation-probed, so
        // the file the barrel's entry names must exist.
        '/app/src/modules/shared/index.ts': HELPER,
      });
      if (testCase.wrap !== undefined) fs = testCase.wrap(fs);

      const plan = await planBarrel(fs, '/app', input(), 'src/modules/index.ts', {
        ...(testCase.parseBudget === undefined ? {} : { parseBudget: testCase.parseBudget }),
      });

      if (testCase.plan === 'hold') {
        expect(plan.kind, JSON.stringify(plan)).toBe('hold');
        const reasons = plan.kind === 'hold' ? plan.reasons : [];
        expect(reasons).toEqual([
          { path: 'src/modules/index.ts', cause: testCase.cause ?? 'unclassifiable' },
        ]);
        return;
      }
      expect(plan.kind, JSON.stringify(plan)).toBe('rewrite-aggregate');
      expect(plan.kind === 'rewrite-aggregate' ? plan.modules : []).toEqual(testCase.retained);
    });
  }
});

describe('an aggregate barrel the rule cannot read still reports itself', () => {
  // A helper directory (one E007) used to make the aggregate hold silently:
  // the barrel left the managed plan, so its own barrel-unreadable / drift
  // finding vanished and sync stopped rewriting it. The hold must never hide
  // the barrel's own finding.
  /**
   * A healthy functional `orders` module beside an optional helper directory.
   * `barrel` seeds the aggregate's bytes; without one the path is seeded as a
   * directory by the caller.
   */
  function project(barrel: string | undefined, helper: boolean): Record<string, string> {
    return {
      '/app/package.json': '{}',
      '/app/src/modules/orders/index.ts': ORDERS_INDEX,
      '/app/src/modules/orders/orders.controller.ts': ORDER_REGISTRAR,
      ...(helper ? { '/app/src/modules/shared/index.ts': HELPER } : {}),
      ...(barrel === undefined ? {} : { [AGGREGATE_BARREL]: barrel }),
    };
  }
  /** A barrel over the 1 MiB read limit: one giant comment line. */
  const TOO_LARGE = `// ${'x'.repeat(1024 * 1024)}`;
  /** A drift line the old hand lexer refused to classify. */
  const DRIFT_LINE = 'export const tag = `x`;\n';
  const TEMPLATE_BARREL = (helper: boolean): string =>
    `${renderFunctionalModuleBarrel(helper ? ['orders', 'shared'] : ['orders'])}${DRIFT_LINE}`;

  const REPORT_CASES: readonly {
    readonly name: string;
    readonly barrel: (helper: boolean) => string;
    /** The finding the barrel itself must keep reporting. */
    readonly signature: string;
    /** Whether sync and `g module` runs join the diagnose row. */
    readonly holdWriters?: boolean;
  }[] = [
    {
      name: 'a barrel over the read limit',
      barrel: () => TOO_LARGE,
      signature: 'barrel-unreadable@src/modules/index.ts',
      holdWriters: true,
    },
    {
      name: 'a barrel with a syntax error',
      barrel: () => `${renderFunctionalModuleBarrel(['orders'])}export const broken = ;\n`,
      signature: 'barrel-unreadable@src/modules/index.ts',
    },
    {
      name: 'a barrel that is a directory',
      barrel: () => renderFunctionalModuleBarrel(['orders']),
      signature: 'barrel-unreadable@src/modules/index.ts',
    },
    {
      name: 'a template-literal barrel with drift',
      barrel: (helper) => TEMPLATE_BARREL(helper),
      signature: 'barrel-drift@src/modules/index.ts',
      holdWriters: true,
    },
  ];

  /** The finding signatures a diagnosis reports, without skipped-module rows. */
  function signatures(findings: readonly Finding[]): readonly string[] {
    return findings
      .filter((finding) => finding.kind !== 'module-skipped')
      .map((finding) => {
        const place =
          'barrel' in finding
            ? finding.barrel
            : finding.kind === 'module-inactive'
              ? `src/modules/${finding.module}`
              : 'path' in finding
                ? finding.path
                : 'setu.config.ts';
        return `${finding.kind}@${place}`;
      })
      .sort();
  }

  for (const testCase of REPORT_CASES) {
    for (const helper of [false, true]) {
      it(`reports the barrel finding for ${testCase.name}${helper ? ' with a helper dir' : ''}`, async () => {
        // A directory at the barrel path is seeded without the file entry: the
        // fixture prefers an exact file key over the implied directory.
        const seedFor = (h: boolean): Record<string, string> =>
          testCase.name === 'a barrel that is a directory'
            ? { ...project(undefined, h), [`${AGGREGATE_BARREL}/.keep`]: '' }
            : project(testCase.barrel(h), h);
        const diagnosis = await diagnoseProject(createFakeFs(seedFor(helper)), '/app', new Set());
        const reported = signatures(diagnosis.findings);

        // The helper's E007 is the only intended difference between the two
        // variants: the barrel's own finding must survive it.
        const withoutHelper = signatures(
          (await diagnoseProject(createFakeFs(seedFor(false)), '/app', new Set())).findings,
        );
        expect(reported, reported.join(' | ')).toContain(testCase.signature);
        expect(reported, reported.join(' | ')).toEqual(withoutHelper);
      });

      if (testCase.holdWriters !== true) continue;

      it(`setu sync reports or rewrites the barrel for ${testCase.name}${helper ? ' with a helper dir' : ''}`, async () => {
        const fs = createFakeFs(project(testCase.barrel(helper), helper));
        const err = createRecorder();

        const code = await runCli(['sync'], {
          fs,
          cwd: '/app',
          now: () => 0,
          log: () => {},
          error: err.sink,
        });
        const printed = err.text();

        // Sync never holds silently and never prints a held-barrel line.
        expect(printed).not.toContain('Held ');
        if (testCase.name === 'a barrel over the read limit') {
          // The barrel itself stays out of reach: without the helper the
          // planned rewrite is refused by the writer's own 1 MiB read guard;
          // with the helper the rule holds and the barrel's own finding
          // prints in sync's findings.
          expect(code, printed).toBe(1);
          expect(fs.read(AGGREGATE_BARREL)).toBe(TOO_LARGE);
          if (helper) {
            expect(printed).toContain('Cannot check src/modules/index.ts: too-large.');
            expect(printed).toContain('Skipped src/modules/shared:');
          } else {
            expect(printed).toContain('larger than the 1 MiB');
          }
          return;
        }
        // The barrel is rewritten like sync would without the helper,
        // dropping nothing; the helper stays skipped and unlisted.
        const listed = helper ? ['orders', 'shared'] : ['orders'];
        expect(fs.read(AGGREGATE_BARREL)).toBe(renderFunctionalModuleBarrel(listed));
        if (helper) expect(printed).toContain('Skipped src/modules/shared:');
      });

      it(`setu g module bar holds or rewrites the barrel for ${testCase.name}${helper ? ' with a helper dir' : ''}`, async () => {
        const fs = createFakeFs(project(testCase.barrel(helper), helper));
        const err = createRecorder();

        const code = await runGenerateCommand(parseArgs(['module', 'bar']), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: '/app',
          now: () => 0,
          log: () => {},
          error: err.sink,
        });
        const printed = err.text();

        if (testCase.name === 'a barrel over the read limit') {
          if (helper) {
            // The hold prints, naming the barrel's own path and reason, and
            // the new module's own files are still written.
            expect(code, printed).toBe(0);
            expect(printed).toContain('Held src/modules/index.ts:');
            expect(printed).toContain('is over the 1 MiB read limit');
            expect(printed).toContain('is not active yet');
            expect(fs.has('/app/src/modules/bar/index.ts'), printed).toBe(true);
            expect(fs.read(AGGREGATE_BARREL)).toBe(TOO_LARGE);
            return;
          }
          // No skipped module, so no hold is decided: the planned rewrite
          // reaches the writer, whose 1 MiB read guard refuses the whole run.
          expect(code, printed).toBe(1);
          expect(printed).toContain('larger than the 1 MiB');
          expect(fs.read(AGGREGATE_BARREL)).toBe(TOO_LARGE);
          return;
        }
        expect(code, printed).toBe(0);
        expect(fs.has('/app/src/modules/bar/index.ts'), printed).toBe(true);
        // No hold: the barrel is rewritten like sync would, dropping nothing.
        expect(printed).not.toContain('Held ');
        const listed = helper ? ['bar', 'orders', 'shared'] : ['bar', 'orders'];
        expect(fs.read(AGGREGATE_BARREL)).toBe(renderFunctionalModuleBarrel(listed));
      });
    }
  }
});

describe('a held barrel names the project the run was pointed at', () => {
  const generate = async (fs: FakeFs, ...argv: string[]): Promise<string> => {
    const err = createRecorder();
    await runGenerateCommand(parseArgs([...argv, '--dir=/app']), {
      warnAboutAncestorManifest: () => {},
      fs,
      cwd: '/',
      now: () => 0,
      log: () => {},
      error: err.sink,
    });
    return err.text();
  };

  it('for the module index', async () => {
    const fs = holdFs(moduleIndexProject(), ['/app/src/modules/orders/extra.controller.ts']);
    const printed = await generate(fs, 'sse', 'feed', '--module', 'orders');
    expect(printed).toContain('Held src/modules/orders/index.ts:');
    expect(printed).toContain('run setu sync --dir=/app after fixing the named path');
  });

  it('for the aggregate barrel', async () => {
    const held = AGGREGATE_CASES.find(
      (entry) => entry.refusedPath !== undefined && entry.absentBarrel !== true,
    )!;
    const fs = holdFs({ ...held.seed, [AGGREGATE_BARREL]: seedBarrel(held) }, held.outside ?? []);
    const printed = await generate(held.wrap === undefined ? fs : held.wrap(fs), 'module', 'bar');
    expect(printed).toContain('Held src/modules/index.ts:');
    expect(printed).toContain('run setu sync --dir=/app after fixing the named path');
  });
});
