import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runGenerateCommand } from '../../src/commands/generate.ts';
import { runCli } from '../../src/cli.ts';
import { VERSION } from '../../src/version.ts';
import { deriveNames } from '../../src/utils/names.ts';
import type { GeneratedFile } from '../../src/utils/file-writer.ts';

const DENO_MANIFEST = (...packages: readonly string[]) =>
  JSON.stringify({
    imports: Object.fromEntries(
      packages.map((p) => [`@setu-ts/${p}`, `jsr:@setu-ts/${p}@^0.1.0-alpha.1`]),
    ),
  });

it('says nothing about a hand-written service when it writes another', async () => {
  const h = harness({ '/app/src/services/plain.service.ts': 'export function work() {}' });
  expect(await h.run(['service', 'other'])).toBe(0);
  expect(h.err.text()).not.toContain('plain.service.ts');
});

it('prints the refused-link finding a barrel rewrite would otherwise drop silently', async () => {
  const h = harness({
    '/app/src/controllers/linked/orders.controller.ts': 'export function registerOrdersRoutes() {}',
  });
  // The fake always installs realPath (it resolves a path to itself when it
  // exists), so the bind below cannot see undefined.
  const base = h.fs.realPath!.bind(h.fs);
  h.fs.realPath = (path: string) =>
    path === '/app/src/controllers/linked' ? Promise.resolve('/outside/linked') : base(path);
  const code = await h.run(['controller', 'extra']);
  // The same line `setu check` prints for the refused link: the rewrite that
  // leaves the linked artifact out of the barrel is never silent.
  expect(h.err.text()).toContain(
    'Skipped src/controllers/linked: it is a link, so it is not read.',
  );
  expect(code).toBe(0);
  expect(h.fs.read('/app/src/controllers/extra.controller.ts')).toContain('registerExtraRoutes');
});

it('dry-run collision refuses without writing, promising no write it would not perform', async () => {
  const h = harness({ '/app/src/services/widget.service.ts': 'mine' });
  expect(await h.run(['service', 'widget', '--dry-run'])).toBe(1);
  expect(h.err.text()).toContain(
    'WOULD REFUSE: /app/src/services/widget.service.ts already exists',
  );
  // A refused run writes nothing, so the plan prints only the refusal lines.
  expect(h.out.text()).not.toContain('would create');
  expect(h.out.text()).not.toContain('would update');
  expect(h.fs.projectWrites).toEqual([]);
  expect(h.fs.read('/app/src/services/widget.service.ts')).toBe('mine');
});

interface Harness {
  readonly fs: FakeFs;
  readonly out: ReturnType<typeof createRecorder>;
  readonly err: ReturnType<typeof createRecorder>;
  run(
    argv: readonly string[],
    load?: (url: string) => Promise<Record<string, unknown>>,
  ): Promise<number>;
}

function harness(seed: Readonly<Record<string, string>> = {}): Harness {
  const fs = createFakeFs({ '/app/deno.json': '{}', ...seed });
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    run: (argv, load) =>
      runGenerateCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        // Fixed clock: the migration schematic's filename must be deterministic.
        now: () => Date.UTC(2026, 6, 28, 12, 30, 45),
        log: out.sink,
        error: err.sink,
        ...(load === undefined ? {} : { load }),
      }),
  };
}

function bareHarness(seed: Readonly<Record<string, string>> = {}): Harness {
  const fs = createFakeFs(seed);
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    run: (argv, load) =>
      runGenerateCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: out.sink,
        error: err.sink,
        ...(load === undefined ? {} : { load }),
      }),
  };
}

describe('runGenerateCommand', () => {
  it('refuses a class-based job without queue before writing and marks help unavailable', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('decorator-plugin') });
    expect(await h.run(['job', 'nightly'])).toBe(1);
    expect(h.err.text()).toContain(`deno run -A --no-lock npm:@setu-ts/cli@${VERSION} add queue`);
    expect(h.fs.projectWrites).toEqual([]);
    expect(await h.run(['--help'])).toBe(0);
    expect(h.out.text()).toContain('job  (unavailable — run `setu add queue`)');
  });

  it('tells the global middleware schematic from the per-route policy one in its listing', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST() });
    expect(await h.run(['--help'])).toBe(0);
    expect(h.out.text()).toContain(
      'middleware runs on every request; policy is for one route or page (pagePolicies).',
    );
    expect(h.out.text()).toContain('\n  middleware\n');
    expect(h.out.text()).toContain('\n  policy\n');
  });

  it('writes an ungated policy and says g middleware is global', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST() });
    expect(await h.run(['policy', 'rate-limit'])).toBe(0);
    expect(h.fs.read('/app/src/policies/rate-limit.policy.ts')).toContain(
      'export function rateLimitPolicy(): MiddlewareFunction',
    );
    expect(h.out.text()).not.toContain('adds this middleware to every request');
    const m = harness({ '/app/deno.json': DENO_MANIFEST() });
    expect(await m.run(['middleware', 'request-id'])).toBe(0);
    expect(m.out.text()).toContain(
      'The middleware barrel (src/middleware/index.ts) adds this middleware to every request once setu.config.ts walks GENERATED_MIDDLEWARE. For one route or page (pagePolicies), run',
    );
    expect(m.out.text()).toContain('generate policy <name>.');
  });

  it('emits decorated ingress once the class-based project has queue', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('decorator-plugin', 'queue-plugin') });
    expect(await h.run(['job', 'nightly'])).toBe(0);
    expect(h.fs.projectWrites.some((path) => path.includes('/ingress/'))).toBe(true);
  });
  it('writes nothing when a JSONC comment splits a manifest token', async () => {
    const h = bareHarness({ '/app/deno.jsonc': '{"compilerOptions":{"strict":tru/*note*/e}}' });
    expect(await h.run(['service', 'billing'])).toBe(1);
    expect(h.err.text()).toContain('Cannot read /app/deno.jsonc:');
    expect(h.fs.projectWrites).toEqual([]);
  });
  it('refuses to write outside a project', async () => {
    const h = bareHarness({ '/app/notes.txt': 'mine' });
    expect(await h.run(['service', 'billing'])).toBe(1);
    expect(h.err.text()).toContain('holds no deno.json, deno.jsonc or package.json');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses a workspace root and points at a member', async () => {
    const h = bareHarness({ '/app/setu.workspace.json': '{}' });
    expect(await h.run(['service', 'billing'])).toBe(1);
    expect(h.err.text()).toContain('--dir apps/<member>');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('generates an ungated schematic and reads the write back', async () => {
    const h = harness();
    expect(await h.run(['service', 'user-profile'])).toBe(0);
    expect(h.fs.projectWrites).toEqual([
      '/app/src/services/user-profile.service.ts',
      '/app/src/services/index.ts',
    ]);
    expect(h.fs.read('/app/src/services/user-profile.service.ts')).toContain(
      'export function describeUserProfile',
    );
    expect(h.out.text()).toContain('created /app/src/services/user-profile.service.ts');
  });

  it('roots generated paths at --dir', async () => {
    const h = harness({ '/elsewhere/deno.json': '{}' });
    expect(await h.run(['service', 'billing', '--dir', '/elsewhere'])).toBe(0);
    expect(h.fs.projectWrites).toEqual([
      '/elsewhere/src/services/billing.service.ts',
      '/elsewhere/src/services/index.ts',
    ]);
  });

  it('creates the parent directory before writing', async () => {
    const h = harness();
    await h.run(['service', 'billing']);
    expect(h.fs.projectMkdirs).toEqual(['/app/src', '/app/src/services']);
  });

  describe('--dry-run', () => {
    it('performs zero writes and zero mkdirs', async () => {
      const h = harness();
      expect(await h.run(['service', 'billing', '--dry-run'])).toBe(0);
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.fs.projectMkdirs).toEqual([]);
    });

    it('reports every path it would create', async () => {
      const h = harness();
      await h.run(['service', 'billing', '--dry-run']);
      // Both planned files, so `--dry-run` stays exact: the functional service
      // now carries its convenience re-export barrel alongside it.
      expect(h.out.text()).toBe(
        'would create /app/src/services/billing.service.ts\n' +
          'would create /app/src/services/index.ts',
      );
    });
  });

  describe('overwrite protection', () => {
    it('aborts with a non-zero code and writes nothing when a target exists', async () => {
      const h = harness({ '/app/src/services/billing.service.ts': 'MINE' });
      expect(await h.run(['service', 'billing'])).toBe(1);
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.fs.projectMkdirs).toEqual([]);
      expect(h.err.text()).toContain('Refusing to overwrite');
      expect(h.err.text()).toContain('/app/src/services/billing.service.ts');
    });

    it('leaves the existing file untouched', async () => {
      const h = harness({ '/app/src/services/billing.service.ts': 'MINE' });
      await h.run(['service', 'billing']);
      expect(h.fs.read('/app/src/services/billing.service.ts')).toBe('MINE');
    });

    it('checks every planned path before the first write', async () => {
      // A custom schematic emitting three files, the second of which exists.
      const load = () =>
        Promise.resolve({
          schematic: (): readonly GeneratedFile[] => [
            { path: 'a.ts', contents: 'A' },
            { path: 'b.ts', contents: 'B' },
            { path: 'c.ts', contents: 'C' },
          ],
        });
      const h = harness({ '/app/b.ts': 'EXISTING' });
      expect(await h.run(['custom', 'triple', 'thing'], load)).toBe(1);
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.fs.has('/app/a.ts')).toBe(false);
      expect(h.fs.has('/app/c.ts')).toBe(false);
    });
  });

  describe('plugin gating', () => {
    it('refuses a gated schematic when its plugin is absent', async () => {
      const h = harness();
      expect(await h.run(['guard', 'admin'])).toBe(1);
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.err.text()).toContain('@setu-ts/auth-plugin');
    });

    it('allows the same schematic once its plugin is installed', async () => {
      const h = harness({ '/app/deno.json': DENO_MANIFEST('auth-plugin') });
      expect(await h.run(['guard', 'admin'])).toBe(0);
      expect(h.fs.read('/app/src/guards/admin.guard.ts')).toContain('export function requireAdmin');
    });

    it('allows an ungated schematic with no plugins installed', async () => {
      const h = harness();
      expect(await h.run(['job', 'nightly'])).toBe(0);
    });

    const gates: readonly (readonly [string, string])[] = [
      ['guard', 'auth-plugin'],
      ['health-indicator', 'health-plugin'],
      ['metric', 'metrics-plugin'],
      ['command-handler', 'cqrs-plugin'],
      ['query-handler', 'cqrs-plugin'],
      ['event-handler', 'events-plugin'],
      ['migration', 'database-plugin'],
    ];

    for (const [schematic, plugin] of gates) {
      it(`gates ${schematic} on ${plugin}`, async () => {
        const blocked = harness();
        expect(await blocked.run([schematic, 'thing'])).toBe(1);
        expect(blocked.err.text()).toContain(plugin);

        // `common` is in every scaffold's base set; `migration` also requires it.
        const allowed = harness({ '/app/deno.json': DENO_MANIFEST(plugin, 'common') });
        expect(await allowed.run([schematic, 'thing'])).toBe(0);
      });
    }
  });

  // AI_GUIDELINES' "5 Optional Rules" promise that no feature requires
  // decorators. Refusing `g controller` with only "install the decorator
  // plugin" told a developer the opposite — that decorators are the way to get
  // an HTTP handler — when `g route` is ungated, wired, and right there.
  describe('generating HTTP artifacts without decorators', () => {
    // M61 gated `controller` and redirected to `g route` in a second directory.
    // E8 merged the two directories, so there is nowhere to redirect TO — the
    // schematic is ungated and emits the functional shape instead, exactly as
    // `service` already did.
    it('emits a functional controller rather than refusing', async () => {
      const h = harness();
      expect(await h.run(['controller', 'widget'])).toBe(0);

      const module = h.fs.read('/app/src/controllers/widget.controller.ts');
      expect(module).toContain('export function registerWidgetRoutes(');
      expect(module).toContain('router: IRouterApi,');
      // The shared barrel passes `services` to every registrar, so a controller
      // that drops the parameter silently stops receiving it.
      expect(module).toContain('services?: IServiceRegistry,');
      // The whole reason the gate existed: an ungated CLASS would emit an import
      // the project cannot resolve (the M34b defect). The functional shape
      // imports only `@setu-ts/common`.
      expect(module).not.toContain('@setu-ts/decorator-plugin');
      expect(module).not.toContain('@Controller');
    });

    it('names no alternative, because there is no second directory', async () => {
      const h = harness();
      await h.run(['controller', 'UserProfile']);
      expect(h.err.text()).not.toContain('setu generate route');
      expect(h.err.text()).not.toContain('Or run');
    });

    it('wires the functional controller through the shared HTTP barrel', async () => {
      const h = harness();
      await h.run(['controller', 'widget']);
      const barrel = h.fs.read('/app/src/controllers/index.ts');
      expect(barrel).toContain('registerWidgetRoutes,');
      expect(barrel).toContain('register(router, services as IServiceRegistry);');
      // No APP_CONTROLLERS in a functional project: the class array would name a
      // symbol none of these modules export.
      expect(barrel).not.toContain('APP_CONTROLLERS');
    });

    it('allows a functional module when decorators are absent', async () => {
      const h = harness();
      expect(await h.run(['module', 'widget'])).toBe(0);
      expect(h.fs.read('/app/src/modules/widget/widget.controller.ts')).toContain(
        'registerWidgetRoutes',
      );
    });

    // A schematic with no honest alternative must print nothing extra —
    // inventing one would be worse than silence.
    it('adds no suggestion to a gate that has no alternative', async () => {
      const h = harness();
      expect(await h.run(['guard', 'admin'])).toBe(1);
      const text = h.err.text();
      expect(text).toContain('@setu-ts/auth-plugin');
      expect(text).not.toContain('Or run');
    });

    it('emits the decorated class once the plugin is installed', async () => {
      const h = harness({ '/app/deno.json': DENO_MANIFEST('decorator-plugin') });
      expect(await h.run(['controller', 'widget'])).toBe(0);
      expect(h.err.text()).not.toContain('Or run');

      const module = h.fs.read('/app/src/controllers/widget.controller.ts');
      expect(module).toContain('@Controller');
      expect(module).toContain('export class WidgetController');
      expect(h.fs.read('/app/src/controllers/index.ts')).toContain('APP_CONTROLLERS');
    });
  });

  describe('usage errors', () => {
    it('prints bare generate usage and the schematic list on stderr with exit 2', async () => {
      const h = harness();
      expect(await h.run([])).toBe(2);
      expect(h.err.text()).toContain('Usage: setu generate <schematic> <name>');
      expect(h.err.text()).toContain('Schematics:');
      expect(h.out.text()).toBe('');
    });

    it.each(['--help', '-h'])('prints generate %s on stdout with exit 0', async (flag) => {
      const h = harness();
      expect(await h.run([flag])).toBe(0);
      expect(h.out.text()).toContain('Schematics:');
      expect(h.err.text()).toBe('');
    });

    it('refuses an invalid --runtime on the bare listing instead of exiting 0 over it', async () => {
      // The `--runtime` validation runs ABOVE the informational return, so the
      // listing cannot silently swallow a typo every generating path refuses.
      const h = harness();
      expect(await h.run(['--runtime', 'deno2'])).toBe(2);
      expect(h.err.text()).toContain('Unknown runtime "deno2"');
      expect(h.out.text()).not.toContain('Schematics:');
    });

    for (const flag of ['--runtime', '--runtime=']) {
      it(`refuses a valueless ${flag} on the bare listing`, async () => {
        const h = harness();
        expect(await h.run([flag])).toBe(2);
        expect(h.err.text()).toContain('Option --runtime requires a value.');
        expect(h.out.text()).not.toContain('Schematics:');
      });
    }

    it('prints bare usage on stderr when --runtime is a valid target', async () => {
      const h = harness();
      expect(await h.run(['--runtime', 'bun'])).toBe(2);
      expect(h.err.text()).toContain('Schematics:');
      expect(h.out.text()).toBe('');
    });

    it('returns 0 for --help', async () => {
      const h = harness();
      expect(await h.run(['--help'])).toBe(0);
      expect(h.out.text()).toContain('Schematics:');
    });

    it('returns 0 for -h', async () => {
      const h = harness();
      expect(await h.run(['-h'])).toBe(0);
    });

    it('returns 0 for --help even when a schematic is named', async () => {
      const h = harness();
      expect(await h.run(['service', 'billing', '--help'])).toBe(0);
      expect(h.fs.projectWrites).toEqual([]);
    });

    it('marks a gated schematic unavailable in --help, naming the command that fixes it', async () => {
      // D3: this used to say "install @setu-ts/auth-plugin" and offer no
      // command to do it, so unlocking a gated schematic meant hand-editing
      // `deno.json`. Every gate the CLI shipped pointed at a step it would not
      // take.
      const h = harness();
      await h.run(['--help']);
      expect(h.out.text()).toContain('guard  (unavailable — run `setu add auth`)');
    });

    it('lists a gated schematic plainly once its plugin is installed', async () => {
      const h = harness({ '/app/deno.json': DENO_MANIFEST('auth-plugin') });
      await h.run(['--help']);
      expect(h.out.text()).not.toContain('guard  (unavailable');
    });

    it('returns 2 for an unknown schematic', async () => {
      const h = harness();
      expect(await h.run(['nonsense', 'thing'])).toBe(2);
      expect(h.err.text()).toContain('Unknown schematic: nonsense');
      // The listing follows the bare form's stderr path: a usage error prints
      // its guidance where the exit code sends it.
      expect(h.err.text()).toContain('Schematics:');
      expect(h.out.text()).toBe('');
    });

    it('returns 2 for an inherited property name rather than crashing', async () => {
      const h = harness();
      expect(await h.run(['constructor', 'thing'])).toBe(2);
      expect(h.err.text()).toContain('Unknown schematic: constructor');
    });

    it('returns 2 when the name is missing', async () => {
      const h = harness();
      expect(await h.run(['service'])).toBe(2);
      expect(h.err.text()).toContain('generate service <name>');
    });
  });

  describe('custom schematics', () => {
    it('generates from a loaded module', async () => {
      const load = () =>
        Promise.resolve({
          schematic: (names: { kebab: string }): readonly GeneratedFile[] => [
            { path: `custom/${names.kebab}.txt`, contents: names.kebab },
          ],
        });
      const h = harness();
      expect(await h.run(['custom', 'my-gen', 'order-item'], load)).toBe(0);
      expect(h.fs.read('/app/custom/order-item.txt')).toBe('order-item');
    });

    it('returns 2 when the custom schematic name is missing', async () => {
      const h = harness();
      expect(await h.run(['custom'])).toBe(2);
      expect(h.err.text()).toContain('generate custom <schematic-name> <name>');
    });

    it('returns 2 when the target name is missing', async () => {
      const h = harness();
      expect(await h.run(['custom', 'my-gen'])).toBe(2);
    });

    it('returns 1 when the module cannot be loaded', async () => {
      const h = harness();
      const load = () => Promise.reject(new Error('boom'));
      expect(await h.run(['custom', 'missing', 'thing'], load)).toBe(1);
      expect(h.err.text()).toContain('Cannot load custom schematic "missing"');
    });

    it('returns 1 when the module exports no schematic function', async () => {
      const h = harness();
      expect(await h.run(['custom', 'bad', 'thing'], () => Promise.resolve({}))).toBe(1);
      expect(h.err.text()).toContain("must export a 'schematic' function");
    });

    it('returns 1 when the schematic throws', async () => {
      const load = () =>
        Promise.resolve({
          schematic: () => {
            throw new Error('template blew up');
          },
        });
      const h = harness();
      expect(await h.run(['custom', 'broken', 'thing'], load)).toBe(1);
      expect(h.err.text()).toContain('template blew up');
      expect(h.fs.projectWrites).toEqual([]);
    });

    it('reports a schematic that throws a non-Error value', async () => {
      const load = () =>
        Promise.resolve({
          schematic: () => {
            throw 'a bare string';
          },
        });
      const h = harness();
      expect(await h.run(['custom', 'broken', 'thing'], load)).toBe(1);
      expect(h.err.text()).toContain('a bare string');
    });

    it('returns 1 when the schematic produces no files', async () => {
      const load = () => Promise.resolve({ schematic: () => [] });
      const h = harness();
      expect(await h.run(['custom', 'empty', 'thing'], load)).toBe(1);
      expect(h.err.text()).toContain('produced no files');
    });

    it('passes the detected plugins and runtime target through to the schematic', async () => {
      let seen: { runtime: string; plugins: readonly string[] } | undefined;
      const load = () =>
        Promise.resolve({
          schematic: (
            _names: unknown,
            options: { runtime: string; plugins: ReadonlySet<string> },
          ): readonly GeneratedFile[] => {
            seen = { runtime: options.runtime, plugins: [...options.plugins] };
            return [{ path: 'x.txt', contents: 'x' }];
          },
        });
      const h = harness({ '/app/deno.json': DENO_MANIFEST('cache-plugin') });
      await h.run(['custom', 'probe', 'thing', '--runtime', 'bun'], load);
      expect(seen).toEqual({ runtime: 'bun', plugins: ['cache-plugin'] });
    });

    it('defaults the runtime target to deno when the flag is absent', async () => {
      let seen: string | undefined;
      const load = () =>
        Promise.resolve({
          schematic: (_names: unknown, options: { runtime: string }): readonly GeneratedFile[] => {
            seen = options.runtime;
            return [{ path: 'x.txt', contents: 'x' }];
          },
        });
      const h = harness();
      await h.run(['custom', 'probe', 'thing'], load);
      expect(seen).toBe('deno');
    });

    it('resolves the schematic module against the cwd for a relative --dir', async () => {
      // Regression: a relative --dir produced file:///proj/... — the filesystem
      // ROOT — so custom schematics were unreachable outside an absolute --dir.
      let seenUrl: string | undefined;
      const load = (url: string) => {
        seenUrl = url;
        return Promise.resolve({ schematic: () => [{ path: 'x.txt', contents: 'x' }] });
      };
      const h = harness({ '/app/proj/deno.json': '{}' });
      expect(await h.run(['custom', 'probe', 'thing', '--dir', 'proj'], load)).toBe(0);
      expect(seenUrl).toBe('file:///app/proj/.setu-ts/schematics/probe.ts');
    });
  });

  it('returns 1 and reports the cause when the write fails', async () => {
    const fs = createFakeFs({ '/app/deno.json': '{}' });
    const err = createRecorder();
    const code = await runGenerateCommand(parseArgs(['service', 'billing']), {
      warnAboutAncestorManifest: () => {},
      fs: {
        ...fs,
        writeFile: (path, bytes) =>
          path.endsWith('/write.lock/owner.json')
            ? fs.writeFile(path, bytes)
            : Promise.reject(new Error('read-only fs')),
      },
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toMatch(/^Failed to write: \/app\/src\/services\/billing\S*: read-only fs/);
  });

  it('refuses every built-in plugin name for g plugin, in either spelling', async () => {
    const { readdirSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const packagesDir = fileURLToPath(new URL('../../../../packages/', import.meta.url));
    const builtins = readdirSync(packagesDir)
      .filter((entry) => entry.endsWith('-plugin'))
      .sort();
    expect(builtins.length).toBeGreaterThan(10);
    for (const pkg of builtins) {
      for (const name of [pkg, pkg.slice(0, -'-plugin'.length)]) {
        const h = harness();
        expect(await h.run(['plugin', name]), name).toBe(2);
        expect(h.err.text(), name).toContain('is a built-in plugin');
        expect(h.fs.projectWrites, name).toEqual([]);
      }
    }
    // A name no built-in plugin owns still generates.
    const ok = harness();
    expect(await ok.run(['plugin', 'orders'])).toBe(0);
    expect(ok.fs.read('/app/src/plugins/orders.plugin.ts')).toContain('OrdersPlugin');
  });

  it('names the file when a first module move fails with no path of its own', async () => {
    const fs = createFakeFs({
      '/app/deno.json': '{}',
      '/app/src/controllers/billing.controller.ts': 'export function registerBillingRoutes() {}',
    });
    const err = createRecorder();
    const code = await runGenerateCommand(parseArgs(['module', 'invoice', '--adopt-controllers']), {
      warnAboutAncestorManifest: () => {},
      fs: {
        ...fs,
        writeFile: (path, bytes) =>
          path.endsWith('/write.lock/owner.json')
            ? fs.writeFile(path, bytes)
            : Promise.reject(
                Object.assign(new Error('ENOSPC: no space left on device, write'), {
                  code: 'ENOSPC',
                }),
              ),
      },
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toContain(
      'Failed to write: /app/src/modules/invoice/billing.controller.ts: ENOSPC: no space left on device, write',
    );
  });

  it('refuses with exit 1 and writes nothing when a runtime marker is unreadable', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}', '/app/bun.lock': '' });
    const err = createRecorder();
    const code = await runGenerateCommand(parseArgs(['service', 'billing']), {
      warnAboutAncestorManifest: () => {},
      fs: {
        ...fs,
        stat: (path: string) =>
          path === '/app/bun.lock' ? Promise.reject(new Error('EIO: i/o error')) : fs.stat(path),
      },
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toContain('Cannot read /app/bun.lock: EIO');
    expect(fs.projectWrites).toEqual([]);
  });

  describe('--runtime validation', () => {
    it('rejects an unknown runtime with exit 2 and zero writes', async () => {
      const h = harness();
      expect(await h.run(['service', 'billing', '--runtime', 'solaris'])).toBe(2);
      expect(h.err.text()).toContain('Unknown runtime "solaris"');
      expect(h.fs.projectWrites).toEqual([]);
    });

    for (const flag of ['--runtime', '--runtime=']) {
      it(`refuses a valueless ${flag} before generating`, async () => {
        const h = harness();
        expect(await h.run(['service', 'billing', flag])).toBe(2);
        expect(h.err.text()).toContain('Option --runtime requires a value.');
        expect(h.fs.projectWrites).toEqual([]);
      });
    }

    it('accepts every supported runtime', async () => {
      for (const runtime of ['deno', 'node', 'bun', 'cloudflare-workers']) {
        const h = harness();
        expect(await h.run(['service', 'billing', '--runtime', runtime])).toBe(0);
      }
    });
  });

  describe('name validation', () => {
    it('rejects a name that normalises to nothing, writing nothing', async () => {
      // Previously emitted src/services/.service.ts containing `class Service`.
      const h = harness();
      expect(await h.run(['service', '___'])).toBe(2);
      expect(h.err.text()).toContain('Invalid name "___"');
      expect(h.fs.projectWrites).toEqual([]);
    });

    it('rejects a non-ASCII name with the accent-free suggestion, writing nothing', async () => {
      const h = harness();
      expect(await h.run(['service', 'crème'])).toBe(2);
      expect(h.err.text()).toContain('Invalid name "crème"');
      expect(h.err.text()).toContain(' `è` is not ASCII; try `creme`.');
      expect(h.fs.projectWrites).toEqual([]);
    });

    it('rejects a digit-leading name, writing nothing', async () => {
      // Previously emitted `class 2faService`, which does not parse.
      const h = harness();
      expect(await h.run(['service', '2fa'])).toBe(2);
      expect(h.err.text()).toContain('Invalid name "2fa"');
      expect(h.fs.projectWrites).toEqual([]);
    });

    // The name guard bounds the KEBAB at 255 bytes, but a schematic appends a
    // suffix (`.controller.ts`), so a name that passes the guard can still plan a
    // file name no filesystem accepts. On a real disk that surfaced as an
    // UNCAUGHT `File name too long (os error 36)` from the overwrite probe — the
    // T5 defect for the verb that appends. It is refused before any write, and
    // before `--dry-run` prints a plan the real run could not carry out.
    for (const dryRun of [false, true]) {
      it(`refuses a planned file name over 255 bytes${dryRun ? ' (dry run)' : ''}`, async () => {
        const h = harness();
        const name = 'a'.repeat(245);
        const args = ['controller', name, ...(dryRun ? ['--dry-run'] : [])];
        expect(await h.run(args)).toBe(2);
        expect(h.err.text()).toContain('255 bytes');
        expect(h.err.text()).toContain(`${name}.controller.ts`);
        expect(h.out.text()).toBe('');
        expect(h.fs.projectWrites).toEqual([]);
      });
    }

    it('still accepts a long name whose file names fit', async () => {
      const h = harness();
      expect(await h.run(['controller', 'a'.repeat(200)])).toBe(0);
    });

    it('rejects a name carrying a Windows path separator, writing nothing', async () => {
      const h = harness();
      expect(await h.run(['service', 'a\\..\\evil'])).toBe(2);
      expect(h.err.text()).toContain('path separator');
      expect(h.fs.projectWrites).toEqual([]);
    });

    // `a:b` emitted `class A:bService`; `x'y` closed the `@Injectable` token
    // literal early — source injection from the command line.
    for (const name of ['a:b', 'a.b', "x'y"]) {
      it(`rejects the non-identifier name ${JSON.stringify(name)}, writing nothing`, async () => {
        const h = harness();
        expect(await h.run(['service', name])).toBe(2);
        expect(h.err.text()).toContain('Invalid name');
        expect(h.fs.projectWrites).toEqual([]);
      });
    }

    it('accepts a reserved word, which schematics always affix', async () => {
      const h = harness();
      expect(await h.run(['route', 'class'])).toBe(0);
      expect(h.fs.read('/app/src/controllers/class.controller.ts')).toContain(
        'export function registerClassRoutes',
      );
    });
  });

  it('reports a non-Error write failure', async () => {
    const fs = createFakeFs({ '/app/deno.json': '{}' });
    const err = createRecorder();
    const code = await runGenerateCommand(parseArgs(['service', 'billing']), {
      warnAboutAncestorManifest: () => {},
      fs: {
        ...fs,
        writeFile: (path, bytes) =>
          path.endsWith('/write.lock/owner.json')
            ? fs.writeFile(path, bytes)
            : Promise.reject('EROFS'),
      },
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toMatch(/^Failed to write: \/app\/src\/services\/billing\S*: EROFS/);
  });

  // E8's migration path, found by review. A project predating the merge is
  // invisible to every other check in this command: the artifact scan reads
  // `src/controllers/`, so a file under `src/routes/` is never scanned, never
  // skipped, and never reported — while `setu.config.ts` still imports the old
  // barrel, because that file is the developer's and the CLI does not rewrite it.
  // Measured against a real scaffold before the fix: two `created` lines, exit 0,
  // and a new barrel nothing imports.
  it('reports a pre-E8 src/routes directory, naming the migration', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST(),
      '/app/src/routes/index.ts': 'export {};',
      '/app/src/routes/orders.routes.ts': 'export {};',
    });

    expect(await h.run(['route', 'billing'])).toBe(0);

    const reported = h.err.text();
    expect(reported).toContain('src/routes/');
    expect(reported).toContain('orders.routes.ts');
    expect(reported).toContain('unreachable');
    // It reports and does not refuse: the developer needs the generator to work
    // inside the project they are migrating.
    expect(h.fs.projectWrites).toContain('/app/src/controllers/billing.controller.ts');
  });

  it('stays silent in a project that has no legacy directory', async () => {
    // The notice must not fire on every generate in every healthy project.
    const h = harness({ '/app/deno.json': DENO_MANIFEST() });

    expect(await h.run(['route', 'billing'])).toBe(0);
    expect(h.err.text()).not.toContain('still holds');
  });

  it('refuses migration without common, naming the command that adds it', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('database-plugin') });
    expect(await h.run(['migration', 'orders'])).toBe(1);
    expect(h.err.text()).toContain('common');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses a migration on a cloudflare-workers project, naming wrangler', async () => {
    const h = harness({
      '/app/wrangler.toml': 'name = "app"',
      '/app/package.json': JSON.stringify({
        scripts: { start: 'wrangler dev' },
        dependencies: { '@setu-ts/database-plugin': '^1', '@setu-ts/common': '^1' },
      }),
    });
    expect(await h.run(['migration', 'add-users'])).toBe(1);
    expect(h.err.text()).toContain(
      'setu g migration is not available on a cloudflare-workers project: D1 tables are managed by wrangler. Run wrangler d1 migrations create <database> <name>, then wrangler d1 migrations apply <database>.',
    );
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.has('/app/src/migrations/index.ts')).toBe(false);
  });

  it('writes the migration unchanged on Node, readiness note included', async () => {
    const h = bareHarness({
      '/app/package.json': JSON.stringify({
        scripts: { start: 'node main.ts' },
        dependencies: { '@setu-ts/database-plugin': '^1', '@setu-ts/common': '^1' },
      }),
    });
    expect(await h.run(['migration', 'add-users'])).toBe(0);
    expect(h.out.text()).toContain('readiness: { migrations: MIGRATION_NAMES }');
    expect(h.out.text()).toContain('./src/migrations/index.ts');
    expect(h.fs.projectWrites.some((path) => path.endsWith('/src/migrations/run.ts'))).toBe(true);
  });

  it('uses the injected clock for the migration filename', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('database-plugin', 'common') });
    expect(await h.run(['migration', 'add-orders'])).toBe(0);
    // The runner and its barrel ride along since D5 — the migration used to be
    // an orphan that nothing imported and nothing could run.
    expect(h.fs.projectWrites).toEqual([
      '/app/src/migrations/20260728123045-add-orders.ts',
      '/app/src/migrations/index.ts',
      '/app/src/migrations/run.ts',
    ]);
    expect(h.out.text()).toContain('readiness: { migrations: MIGRATION_NAMES }');
    expect(h.out.text()).toContain('./src/migrations/index.ts');
    expect(h.out.text()).toContain(
      'setu_migrations table: https://setu-ts.dev/docs/database-errors-health/#migrations-and-readiness',
    );
    expect(h.out.text()).not.toContain('/tree/develop/');
  });

  it('prints no migration hint for other schematics or dry runs', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('database-plugin', 'common') });
    expect(await h.run(['service', 'billing'])).toBe(0);
    expect(await h.run(['migration', 'orders', '--dry-run'])).toBe(0);
    expect(h.out.text()).not.toContain('readiness:');
  });

  // The Zod line is an install line like every other: it names the manager the
  // project's own files pick, not one guessed from the runtime alone.
  const validationProject = JSON.stringify({
    scripts: { start: 'node main.ts' },
    dependencies: { '@setu-ts/validation-plugin': '^0.9' },
  });

  it('names pnpm on the Zod install line for a project with pnpm-lock.yaml', async () => {
    const h = bareHarness({
      '/app/package.json': validationProject,
      '/app/pnpm-lock.yaml': '',
    });
    expect(await h.run(['module', 'invoice'])).toBe(0);
    expect(h.out.text()).toContain('Install Zod: pnpm add zod@^4.6.6');
  });

  it('names npm on the Zod install line for a project with package-lock.json', async () => {
    const h = bareHarness({
      '/app/package.json': validationProject,
      '/app/package-lock.json': '',
    });
    expect(await h.run(['module', 'invoice'])).toBe(0);
    expect(h.out.text()).toContain('Install Zod: npm install zod@^4.6.6');
  });

  it('keeps deno add on the Zod install line for a Deno project', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('validation-plugin') });
    expect(await h.run(['module', 'invoice'])).toBe(0);
    expect(h.out.text()).toContain('Install Zod: deno add npm:zod@^4.6.6');
  });

  it('names add testing when the generated tests import @setu-ts/testing and it is absent', async () => {
    const h = bareHarness({ '/app/package.json': validationProject });
    expect(await h.run(['module', 'invoice']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain(
      `Install the test helpers the generated tests import: npx @setu-ts/cli@${VERSION} add testing`,
    );
  });

  it.each([
    ['apps/api', '/app/apps/api', 'apps/api'],
    ['../my api', '/my api', '../my\\ api'],
    ['-api', '/app/-api', '-api'],
    ['~/svc', '/app/~/svc', '\\~/svc'],
  ])(
    'names the project a command advised with --dir %s must run against',
    async (dir, root, shown) => {
      const cli = `npx @setu-ts/cli@${VERSION}`;
      const run = async (argv: string[], seed: Readonly<Record<string, string>> = {}) => {
        const h = bareHarness(
          Object.fromEntries(
            Object.entries({ 'package.json': validationProject, ...seed }).map(([path, text]) => [
              `${root}/${path}`,
              text,
            ]),
          ),
        );
        await h.run([...argv, `--dir=${dir}`]);
        return h.out.text() + h.err.text();
      };
      expect(await run(['--help'])).toContain(`run \`setu add cqrs --dir=${shown}\``);
      const module = await run(['module', 'invoice'], {
        'AGENTS.md': '<!-- setu-agents:begin -->\n<!-- setu-agents:end -->\n',
      });
      expect(module).toContain(`Run \`${cli} agents --dir=${shown}\` to update AGENTS.md.`);
      expect(module).toContain(`\`${cli} agents --check --dir=${shown}\``);
      expect(module).toContain(`generated tests import: ${cli} add testing --dir=${shown}`);
      expect(module).toContain(`Install Zod in ${dir}: npm install zod@^4.6.6`);
      expect(await run(['job', 'nightly'])).toContain(
        `Install the queue: ${cli} add queue --dir=${shown}`,
      );
      expect(await run(['middleware', 'audit'])).toContain(
        `generate policy --dir=${shown} <name>.`,
      );
      expect(await run(['event-handler', 'order-placed'])).toContain(
        `Run \`${cli} add events --dir=${shown}\`, then this command again.`,
      );
      expect(await run(['service', 'tax', '--module', 'billing'])).toContain(
        `run \`${cli} g module billing --dir=${shown}\` first`,
      );
      const refused = await run(['module', 'invoice'], {
        'src/services/tax.service.ts': 'export const tax = 1;\n',
      });
      expect(refused).toContain(`g module invoice --adopt-controllers --dir=${shown}\``);
      expect(refused).toContain(`${cli} sync --dir=${shown}\``);
    },
  );

  it('judges a kept test/support/app.ts by its content on disk, not the planned text', async () => {
    for (const [own, named] of [
      ['export const support = true;\n', false],
      ["import { createTestApp } from '@setu-ts/testing';\nexport { createTestApp };\n", true],
    ] as const) {
      const h = bareHarness({
        '/app/package.json': validationProject,
        '/app/test/support/app.ts': own,
      });
      expect(await h.run(['module', 'invoice']), h.err.text()).toBe(0);
      expect(h.out.text()).toContain('unchanged /app/test/support/app.ts');
      expect(h.out.text().includes('add testing')).toBe(named);
    }
  });

  it('prints no add testing line when @setu-ts/testing is installed', async () => {
    const h = bareHarness({
      '/app/package.json': JSON.stringify({
        scripts: { start: 'node main.ts' },
        dependencies: { '@setu-ts/validation-plugin': '^0.9' },
        devDependencies: { '@setu-ts/testing': '^0.9' },
      }),
    });
    expect(await h.run(['module', 'invoice']), h.err.text()).toBe(0);
    expect(h.out.text()).not.toContain('add testing');
  });
});

// `app` is dispatched before the schematic registry, exactly as `custom` is,
// because adding a workspace member reads the workspace and a schematic is a
// pure function that performs no I/O.
describe('the app verb', () => {
  it('reaches the workspace command rather than the schematic registry', async () => {
    const h = harness();
    // No workspace here, so the refusal that comes back is the app command's —
    // "Unknown schematic" would mean the dispatch never happened.
    expect(await h.run(['app', 'orders'])).toBe(1);
    expect(h.err.text()).toContain('setu.workspace.json');
    expect(h.err.text()).not.toContain('Unknown schematic');
  });

  it('adds a member to a real workspace', async () => {
    const h = harness({
      '/app/setu.workspace.json': JSON.stringify({
        version: 1,
        basePort: 3000,
        members: [],
      }),
    });
    expect(await h.run(['app', 'orders'])).toBe(0);
    expect(h.fs.has('/app/apps/orders/main.ts')).toBe(true);
  });

  it('honours --dir like every other generate', async () => {
    const h = harness({
      '/elsewhere/setu.workspace.json': JSON.stringify({
        version: 1,
        basePort: 3000,
        members: [],
      }),
    });
    expect(await h.run(['app', 'orders', '--dir', '/elsewhere'])).toBe(0);
    expect(h.fs.has('/elsewhere/apps/orders/main.ts')).toBe(true);
    expect(h.out.text()).toContain('cd ../elsewhere/apps/orders');
  });

  it('prints its own usage under --help, not the schematic list', async () => {
    const h = harness();
    expect(await h.run(['app', '--help'])).toBe(0);
    expect(h.out.text()).toContain('Adds a service to a Setu workspace');
  });

  it('is listed in the generate help', async () => {
    const h = harness();
    await h.run(['--help']);
    expect(h.out.text()).toContain('app <name>');
  });
});

describe('runGenerateCommand — collisions with installed plugins (M70g, A1)', () => {
  it('refuses a health indicator whose name a plugin already claims', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('health-plugin', 'database-plugin') });

    const code = await h.run(['health-indicator', 'database']);

    expect(code).not.toBe(0);
    // Refused BEFORE writing: the whole point is that the project never reaches the
    // state where `app.start()` throws `Duplicate health indicator name: "database"`.
    expect(h.fs.projectWrites).toEqual([]);
    const report = h.err.lines.join('\n');
    expect(report).toContain('@setu-ts/database-plugin');
    expect(report).toContain('app.start()');
  });

  it('allows the same name when that plugin is not installed', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('health-plugin') });

    const code = await h.run(['health-indicator', 'database']);

    expect(code).toBe(0);
    expect(h.fs.projectWrites.some((path) => path.includes('database'))).toBe(true);
  });
});

describe('runGenerateCommand — adopted and hand-wired artifacts (M70g, X4-4/F2)', () => {
  /** A project whose developer wrote and wired their own routes module. */
  const handWired = {
    '/app/deno.json': DENO_MANIFEST('kernel'),
    '/app/setu.config.ts':
      "import { registerAdminRoutes } from './src/controllers/admin.controller.ts';\n" +
      'export function createApp() { registerAdminRoutes(app.router); }\n',
    '/app/src/controllers/admin.controller.ts': 'export function registerAdminRoutes(): void {}\n',
  };

  it('leaves a hand-registered module out of the barrel and reports why', async () => {
    const h = harness(handWired);

    const code = await h.run(['route', 'report']);

    expect(code).toBe(0);
    const barrel = h.fs.read('/app/src/controllers/index.ts');
    expect(barrel).toContain('registerReportRoutes');
    // Before this, the barrel adopted it and the application refused to boot with
    // `Route 'GET /login' is already registered` — naming two files the developer
    // had not touched.
    expect(barrel).not.toContain('registerAdminRoutes');
    const report = h.err.lines.join('\n');
    expect(report).toContain('src/controllers/admin.controller.ts');
    expect(report).toContain('setu.config.ts');
  });

  it('reports a hand-written module it adopts, when nothing registers it yet', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST('kernel'),
      '/app/setu.config.ts': 'export function createApp() {}\n',
      '/app/src/controllers/admin.controller.ts':
        'export function registerAdminRoutes(): void {}\n',
    });

    const code = await h.run(['route', 'report']);

    expect(code).toBe(0);
    expect(h.fs.read('/app/src/controllers/index.ts')).toContain('registerAdminRoutes');
    expect(h.err.lines.join('\n')).toContain('Adopted src/controllers/admin.controller.ts');
  });

  it('reports no adoption into a barrel this command does not write', async () => {
    // `g plugin` writes only the plugins barrel. The admin module is a controllers
    // candidate, so that barrel is not rewritten and nothing was adopted — saying
    // otherwise names a barrel that does not change, on every unrelated generate.
    const h = harness({
      '/app/deno.json': DENO_MANIFEST('kernel'),
      '/app/setu.config.ts': 'export function createApp() {}\n',
      '/app/src/controllers/admin.controller.ts':
        'export function registerAdminRoutes(): void {}\n',
    });

    expect(await h.run(['plugin', 'billing'])).toBe(0);
    expect(h.fs.has('/app/src/controllers/index.ts')).toBe(false);
    expect(h.err.lines.join('\n')).not.toContain('Adopted');
  });

  it('reports no adoption when a custom schematic writes the barrel path', async () => {
    // PR #416 review: a custom schematic may write `src/controllers/index.ts` with
    // contents that register nothing, so a matching path cannot imply adoption.
    const h = harness({
      '/app/deno.json': DENO_MANIFEST('kernel'),
      '/app/setu.config.ts': 'export function createApp() {}\n',
      '/app/src/controllers/admin.controller.ts':
        'export function registerAdminRoutes(): void {}\n',
    });
    const load = () =>
      Promise.resolve({
        schematic: (): readonly GeneratedFile[] => [
          { path: 'src/controllers/index.ts', contents: 'export {};\n', managed: true },
        ],
      });

    expect(await h.run(['custom', 'barrel', 'thing'], load)).toBe(0);
    expect(h.fs.read('/app/src/controllers/index.ts')).toBe('export {};\n');
    expect(h.err.lines.join('\n')).not.toContain('Adopted');
  });

  it('adopts nothing when the generate is refused or only a dry run', async () => {
    const seed = {
      '/app/deno.json': DENO_MANIFEST('kernel'),
      '/app/setu.config.ts': 'export function createApp() {}\n',
      '/app/src/controllers/admin.controller.ts':
        'export function registerAdminRoutes(): void {}\n',
    };
    // Refused: the planned route module already exists, so nothing is written.
    const refused = harness({
      ...seed,
      '/app/src/controllers/report.controller.ts':
        'export function registerReportRoutes(): void {}\n',
    });
    expect(await refused.run(['route', 'report'])).toBe(1);
    expect(refused.err.lines.join('\n')).not.toContain('Adopted');

    const dry = harness(seed);
    expect(await dry.run(['route', 'report', '--dry-run'])).toBe(0);
    expect(dry.err.lines.join('\n')).not.toContain('Adopted ');
    expect(dry.err.lines.join('\n')).toContain(
      'Would adopt src/controllers/admin.controller.ts into src/controllers/index.ts',
    );
    expect(dry.fs.has('/app/src/controllers/index.ts')).toBe(false);
  });
});

it('generates without classification or wiring notices for computed keys and re-exported createApp', async () => {
  // A class-based project, where generate does report wiring: the positive
  // control below proves the notice prints when the config really is unwired.
  const manifest = DENO_MANIFEST('decorator-plugin', 'di-plugin');
  const configs = [
    "import { APP_SERVICES } from './src/services/index.ts';\n" +
      'const ROUTE_ID = "root";\n' +
      'const pagePolicies = { [ROUTE_ID]: policy };\n' +
      'export const plugins = [{ services: [...APP_SERVICES] }, pagePolicies];\n',
    "export { createApp } from './app.ts';\n",
  ];
  for (const config of configs) {
    const h = harness({ '/app/deno.json': manifest, '/app/setu.config.ts': config });
    expect(await h.run(['service', 'billing']), config).toBe(0);
    expect(h.err.text()).not.toContain('could not classify');
    expect(h.err.text()).not.toContain('does not reference');
  }
  const unwired = harness({
    '/app/deno.json': manifest,
    '/app/setu.config.ts': 'export const plugins = [];\n',
  });
  expect(await unwired.run(['service', 'billing'])).toBe(0);
  expect(unwired.err.text()).toContain('setu.config.ts does not reference APP_SERVICES;');
  const undecidable = harness({
    '/app/deno.json': manifest,
    '/app/setu.config.ts': 'export const plugins = [globalThis];\n',
  });
  expect(await undecidable.run(['service', 'billing'])).toBe(0);
  expect(undecidable.err.text()).toContain('could not classify');
});

// L1 audit: a CLI-owned managed file (a schematic's regenerated barrel) that is
// a committed link or special file used to be read without bound — a link to
// `/dev/zero` hung `setu g job x --dry-run` and `setu g job x` forever. The
// fake's `stat` reports the planted path's kind and size instead of touching
// the special file.
describe('bounded read of a managed file (L1 audit)', () => {
  const barrel = '/app/src/jobs/index.ts';

  // A schematic that regenerates the jobs barrel and one job module, the
  // shape of `setu g job x`.
  const load = () =>
    Promise.resolve({
      schematic: (): readonly GeneratedFile[] => [
        {
          path: 'src/jobs/index.ts',
          contents: 'export const JOB_NAMES = ["nightly"];\n',
          managed: true,
        },
        { path: 'src/jobs/nightly.ts', contents: 'export const nightly = true;\n' },
      ],
    });

  /** A project whose planted barrel's `stat` reports the given kind and size. */
  function plantedHarness(metadata: { readonly isFile: boolean; readonly size: number }): Harness {
    const fs = createFakeFs({ '/app/deno.json': '{}', [barrel]: 'old' });
    const out = createRecorder();
    const err = createRecorder();
    return {
      fs,
      out,
      err,
      run: (argv, load) =>
        runGenerateCommand(parseArgs(argv), {
          warnAboutAncestorManifest: () => {},
          fs: {
            ...fs,
            stat: (path) =>
              path === barrel
                ? Promise.resolve({
                    isFile: metadata.isFile,
                    isDirectory: false,
                    size: metadata.size,
                  })
                : fs.stat(path),
          },
          cwd: '/app',
          now: () => 0,
          log: out.sink,
          error: err.sink,
          ...(load === undefined ? {} : { load }),
        }),
    };
  }

  it('refuses a dry run with exit 1 when a managed file is not a regular file', async () => {
    const h = plantedHarness({ isFile: false, size: 0 });
    expect(await h.run(['custom', 'jobs', 'nightly', '--dry-run'], load)).toBe(1);
    expect(h.err.text()).toContain('Cannot plan:');
    expect(h.err.text()).not.toContain('Failed to write');
    expect(h.err.text()).toContain(
      `${barrel} is not a regular file; the CLI will not read or replace it.`,
    );
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses a write with exit 1, leaving no partial files, when a managed file is not a regular file', async () => {
    const h = plantedHarness({ isFile: false, size: 0 });
    expect(await h.run(['custom', 'jobs', 'nightly'], load)).toBe(1);
    expect(h.err.text()).toContain(
      `${barrel} is not a regular file; the CLI will not read or replace it.`,
    );
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.has('/app/src/jobs/nightly.ts')).toBe(false);
    expect(h.fs.read(barrel)).toBe('old');
  });

  it('refuses a dry run and a write with exit 1 when a managed file exceeds 1 MiB', async () => {
    const dry = plantedHarness({ isFile: true, size: 2 * 1024 * 1024 });
    expect(await dry.run(['custom', 'jobs', 'nightly', '--dry-run'], load)).toBe(1);
    expect(dry.err.text()).toContain('is 2097152 bytes, larger than the 1 MiB');
    expect(dry.fs.projectWrites).toEqual([]);

    const real = plantedHarness({ isFile: true, size: 2 * 1024 * 1024 });
    expect(await real.run(['custom', 'jobs', 'nightly'], load)).toBe(1);
    expect(real.err.text()).toContain('is 2097152 bytes, larger than the 1 MiB');
    expect(real.fs.projectWrites).toEqual([]);
    expect(real.fs.has('/app/src/jobs/nightly.ts')).toBe(false);
    expect(real.fs.read(barrel)).toBe('old');
  });

  it('still rewrites an ordinary managed file under the cap', async () => {
    const h = harness({ [barrel]: 'old' });
    expect(await h.run(['custom', 'jobs', 'nightly'], load)).toBe(0);
    expect(h.fs.read(barrel)).toBe('export const JOB_NAMES = ["nightly"];\n');
    expect(h.fs.has('/app/src/jobs/nightly.ts')).toBe(true);
  });
});

describe('generate output', () => {
  const workersProject = {
    '/app/wrangler.toml': 'name = "app"',
    '/app/package.json': JSON.stringify({
      scripts: { start: 'wrangler dev' },
      dependencies: { '@setu-ts/common': '^1' },
    }),
  };

  it('V13-17 names the queue restriction on Workers instead of a dead add command', async () => {
    for (const seed of [
      workersProject,
      {
        ...workersProject,
        '/app/package.json': JSON.stringify({
          scripts: { start: 'wrangler dev' },
          dependencies: {
            '@setu-ts/common': '^1',
            '@setu-ts/config-plugin': '^1',
            '@setu-ts/validation-plugin': '^1',
          },
        }),
      },
    ]) {
      const h = harness(seed);
      expect(await h.run(['job', 'nightly']), h.err.text()).toBe(0);
      expect(h.out.text()).not.toContain('add queue');
      expect(h.out.text()).toContain(
        '@setu-ts/queue-plugin is not available on a cloudflare-workers project:',
      );
      expect(h.out.text()).toContain("its default queue lives in one isolate's memory");
    }
  });

  it('V13-17 keeps the add queue hint on a Node project without queue-plugin (negative)', async () => {
    const h = bareHarness({
      '/app/package.json': JSON.stringify({
        scripts: { start: 'node main.ts' },
        dependencies: { '@setu-ts/common': '^1' },
      }),
    });
    expect(await h.run(['job', 'nightly']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain('add queue');
    expect(h.out.text()).not.toContain('not available on a node project');
  });

  it('V13-159 refuses a duplicate migration name, writing nothing', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('database-plugin', 'common') });
    expect(await h.run(['migration', 'add-users'])).toBe(0);
    const writes = [...h.fs.projectWrites];
    expect(await h.run(['migration', 'add-users'])).toBe(1);
    expect(h.err.text()).toContain(
      'Another migration is already named add-users: src/migrations/20260728123045-add-users.ts. Choose another name.',
    );
    expect(h.fs.projectWrites).toEqual(writes);
  });

  it('V13-159 allows a longer name sharing the prefix (negative)', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('database-plugin', 'common') });
    expect(await h.run(['migration', 'add-users'])).toBe(0);
    expect(await h.run(['migration', 'add-users-index']), h.err.text()).toBe(0);
    expect(h.fs.has('/app/src/migrations/20260728123045-add-users-index.ts')).toBe(true);
  });

  it('V13-159 refuses the duplicate on a dry run too', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('database-plugin', 'common') });
    expect(await h.run(['migration', 'add-users'])).toBe(0);
    const writes = [...h.fs.projectWrites];
    expect(await h.run(['migration', 'add-users', '--dry-run'])).toBe(1);
    expect(h.err.text()).toContain('Another migration is already named add-users:');
    expect(h.fs.projectWrites).toEqual(writes);
  });

  it('V13-165 suggests the nearest schematic for a typo', async () => {
    const h = harness();
    expect(await h.run(['contoller', 'thing'])).toBe(2);
    expect(h.err.text()).toContain('Unknown schematic: contoller.');
    expect(h.err.text()).toContain('Did you mean `controller`?');
  });

  it('V13-165 gives no suggestion for a name far from every schematic (negative)', async () => {
    const h = harness();
    expect(await h.run(['xyzzyq', 'thing'])).toBe(2);
    expect(h.err.text()).toContain('Unknown schematic: xyzzyq.');
    expect(h.err.text()).not.toContain('Did you mean');
  });

  const schemaModule = (module: string) =>
    harness({
      '/app/deno.json': DENO_MANIFEST('validation-plugin', 'common'),
      [`/app/src/modules/${module}/index.ts`]: `export function register${deriveNames(module).pascal}Module() {}\n`,
    });

  it.each([
    ['order', 'orders'],
    ['orders', 'orders'],
    ['box', 'boxes'],
    ['category', 'categories'],
    // The reverse direction: schema plural beside module singular drives the
    // `plurals(schema)` clause, which no case exercised before.
    ['orders', 'order'],
    ['categories', 'category'],
  ])('V12-65 refuses schema %s beside module %s, writing nothing', async (schema, module) => {
    const h = schemaModule(module);
    expect(await h.run(['schema', schema, '--module', module])).toBe(1);
    expect(h.err.text()).toContain(
      `${module}'s shapes live in src/modules/${module}/${module}.schemas.ts; add `,
    );
    expect(h.err.text()).toContain(
      `or choose a name that is not ${module} or its singular or plural.`,
    );
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('V12-65 writes a schema whose name is not the module or its singular (negative)', async () => {
    const h = schemaModule('orders');
    expect(await h.run(['schema', 'order-line', '--module', 'orders']), h.err.text()).toBe(0);
    expect(h.fs.has('/app/src/modules/orders/order-line.schemas.ts')).toBe(true);
  });

  it('V12-65 leaves an app-wide schema unchanged without --module (negative)', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('validation-plugin') });
    expect(await h.run(['schema', 'order']), h.err.text()).toBe(0);
    expect(h.fs.has('/app/src/shared/schemas/order.schemas.ts')).toBe(true);
  });

  it('V13-18 reports E020 after generating a service into a non-plain providers array', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST('decorator-plugin', 'di-plugin'),
      '/app/src/modules/orders/orders.module.ts':
        "import { Module } from '@setu-ts/decorator-plugin';\n@Module({ providers: [...SHARED] })\nexport class OrdersModule {}\n",
      '/app/src/modules/index.ts':
        "import { OrdersModule } from './orders/orders.module.ts';\nexport const MODULES = [OrdersModule];\n",
    });
    expect(await h.run(['service', 'x', '--module', 'orders']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain(
      'Add XService to @Module({ providers }) in src/modules/orders/orders.module.ts; the CLI edits only a plain array literal there.',
    );
    const generated = h.fs.read('/app/src/modules/orders/x.service.ts');
    expect(generated).not.toContain('Registered in');
    expect(generated).toContain('List it in orders.module.ts');
    // The spread decides nothing statically, so the scanner proves nothing and
    // reports no E020 here (the run's other findings are unchanged); a PLAIN
    // array that does not list the class is what E020 reports.
    const undecided = createRecorder();
    await runCli(['check'], {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: undecided.sink,
    });
    expect(undecided.text()).not.toContain('setu.E020');
    await h.fs.writeFile(
      '/app/src/modules/orders/orders.module.ts',
      new TextEncoder().encode(
        "import { Module } from '@setu-ts/decorator-plugin';\n@Module({ providers: [] })\nexport class OrdersModule {}\n",
      ),
    );
    const err = createRecorder();
    expect(
      await runCli(['check'], {
        fs: h.fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: err.sink,
      }),
    ).toBe(1);
    expect(err.text()).toContain('setu.E020');
    expect(err.text()).toContain(
      'src/modules/orders/x.service.ts: XService is not listed in @Module({ providers }) in src/modules/orders/orders.module.ts; add it there.',
    );
  });
});

describe('--fields', () => {
  it('is refused on a schematic that does not take it', async () => {
    const h = harness();
    expect(await h.run(['controller', 'x', '--fields', 'title:string'])).toBe(2);
    expect(h.err.text()).toContain(
      '--fields applies only to `g module`, `g job` and `g event-handler`',
    );
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses a bad list before writing, on a dry run too', async () => {
    for (const dryRun of [false, true]) {
      const h = harness({ '/app/deno.json': DENO_MANIFEST('common', 'validation-plugin') });
      const argv = [
        'module',
        'products',
        '--fields',
        'Title:string',
        ...(dryRun ? ['--dry-run'] : []),
      ];
      expect(await h.run(argv)).toBe(2);
      expect(h.err.text()).toContain('Invalid --fields');
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.fs.has('/app/src/modules/products/products.schemas.ts')).toBe(false);
    }
  });

  it('escapes the offending entry in the refusal', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('common', 'validation-plugin') });
    expect(await h.run(['module', 'products', '--fields', 'title:string\tprice:number'])).toBe(2);
    expect(h.err.text()).toContain('\\u0009');
  });

  it('writes the fields into the module schemas', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST('common', 'validation-plugin') });
    expect(
      await h.run(['module', 'products', '--fields', 'title:string,price:number']),
      h.err.text(),
    ).toBe(0);
    const schemas = h.fs.read('/app/src/modules/products/products.schemas.ts');
    expect(schemas).toContain('title: z.string().min(1).max(200)');
    expect(schemas).toContain('price: z.number()');
  });
});
