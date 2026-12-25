/**
 * `setu add telemetry` and the project's database driver: the
 * instrumentation installs per database arm, the generated preload hooks the
 * driver's modules, the Prisma-on-MySQL (mariadb adapter) project stays
 * uninstrumented and is told so, and a developer-owned preload is left as it
 * is with the modules printed instead.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import { TextEncoder } from 'node:util';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';
import { CLIENT_RANGES } from '../../src/templates/client-dependencies.ts';
import {
  isGeneratedTelemetryPreload,
  telemetryArmsOfDependencies,
  TELEMETRY_HOOK_MODULES,
  TELEMETRY_PRELOAD_CONTENTS,
  telemetryHookModules,
  telemetryPreloadContents,
  type TelemetryDriverArm,
} from '../../src/templates/telemetry-preload.ts';
import { renderWorkspaceManifest, type WorkspaceManifest } from '../../src/workspace/manifest.ts';

/** A CLI run over an in-memory project, with its logs and errors. */
function harness(seed: Readonly<Record<string, string>> = {}) {
  const fs = createFakeFs(seed);
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    fs,
    logs,
    errors,
    run: async (args: readonly string[]) =>
      await runCli(args, {
        fs,
        cwd: '/work',
        now: () => 0,
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
      }),
  };
}

/** The project's recorded dependencies. */
function dependencies(h: ReturnType<typeof harness>): Record<string, string> {
  return (
    (
      JSON.parse(h.fs.read('/work/svc/package.json')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      }
    ).dependencies ?? {}
  );
}

/** The generated preload's hook module list. */
function preload(h: ReturnType<typeof harness>): string {
  return h.fs.read('/work/svc/instrumentation.mjs');
}

describe('the telemetry hook modules per database arm', () => {
  it('is a table: base modules for no arm, the driver modules added per arm', () => {
    const base = [
      'http',
      'https',
      'ioredis',
      'redis',
      '@redis/client',
      '@node-redis/client',
      'amqplib',
      'kafkajs',
    ];
    expect(telemetryHookModules()).toEqual(base);
    expect(TELEMETRY_HOOK_MODULES).toEqual(base);
    const arms: readonly [TelemetryDriverArm, readonly string[]][] = [
      ['pg', ['pg', 'pg-pool']],
      ['mysql2', ['mysql2', 'mysql2/promise']],
      ['mongodb', ['mongodb']],
    ];
    for (const [arm, modules] of arms) {
      expect(telemetryHookModules([arm])).toEqual([...base, ...modules]);
      const contents = telemetryPreloadContents([arm]);
      for (const name of telemetryHookModules([arm])) {
        expect(contents).toContain(`'${name}',`);
      }
    }
    // Several drivers are listed in one fixed order, whatever order they come in.
    expect(telemetryHookModules(['mongodb', 'pg'])).toEqual([...base, 'pg', 'pg-pool', 'mongodb']);
    // The arm-less contents stay byte-identical to the constant.
    expect(telemetryPreloadContents()).toBe(TELEMETRY_PRELOAD_CONTENTS);
  });

  it('reads every driver from the dependency names of a project', () => {
    const cases: readonly [string[], readonly TelemetryDriverArm[]][] = [
      [['pg'], ['pg']],
      [['@prisma/adapter-pg'], ['pg']],
      [['mysql2'], ['mysql2']],
      [['mongodb'], ['mongodb']],
      [
        ['mongodb', 'hono', '@prisma/adapter-pg', 'pg'],
        ['pg', 'mongodb'],
      ],
      [['@prisma/adapter-mariadb'], []],
      [['hono', '@setu-ts/kernel'], []],
    ];
    for (const [names, expected] of cases) {
      expect(telemetryArmsOfDependencies(names)).toEqual(expected);
    }
  });
});

describe('setu add telemetry installs the project driver', () => {
  it('the pg arm: instrumentation-pg installs and the preload hooks pg and pg-pool', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node'])).toBe(0);
    expect(
      await h.run([
        'add',
        'database',
        '--type',
        'drizzle',
        '--dialect',
        'postgresql',
        '--dir',
        '/work/svc',
      ]),
      h.errors.join('\n'),
    ).toBe(0);
    expect(await h.run(['add', 'telemetry', '--dir', '/work/svc']), h.errors.join('\n')).toBe(0);
    expect(dependencies(h)['@opentelemetry/instrumentation-pg']).toBe(
      CLIENT_RANGES['@opentelemetry/instrumentation-pg'],
    );
    const contents = preload(h);
    expect(contents).toContain(`'pg',`);
    expect(contents).toContain(`'pg-pool',`);
    const guidance = h.logs.join('\n');
    expect(guidance).toContain('instrumentations: { pg: true }');
    expect(guidance).toContain('masks the statement by default; pg passes values as parameters');
  });

  it('the mysql2 arm: instrumentation-mysql2 installs and masks by default, named in the guidance', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node'])).toBe(0);
    const pkg = JSON.parse(h.fs.read('/work/svc/package.json')) as {
      dependencies: Record<string, string>;
    };
    pkg.dependencies['mysql2'] = '^3.24.4';
    h.fs.writeFile(
      '/work/svc/package.json',
      new TextEncoder().encode(`${JSON.stringify(pkg, null, 2)}\n`),
    );
    const added = await h.run(['add', 'telemetry', '--dir', '/work/svc']);
    expect(added, h.errors.join('\n')).toBe(0);
    expect(dependencies(h)['@opentelemetry/instrumentation-mysql2']).toBe(
      CLIENT_RANGES['@opentelemetry/instrumentation-mysql2'],
    );
    const contents = preload(h);
    expect(contents).toContain(`'mysql2',`);
    expect(contents).toContain(`'mysql2/promise',`);
    expect(h.logs.join('\n')).toContain('instrumentations: { mysql2: true }');
  });

  it('the mongodb arm: instrumentation-mongodb installs and the preload hooks mongodb', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node'])).toBe(0);
    expect(
      await h.run(['add', 'database', '--type', 'mongodb', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    const added = await h.run(['add', 'telemetry', '--dir', '/work/svc']);
    expect(added, h.errors.join('\n')).toBe(0);
    expect(dependencies(h)['@opentelemetry/instrumentation-mongodb']).toBe(
      CLIENT_RANGES['@opentelemetry/instrumentation-mongodb'],
    );
    expect(preload(h)).toContain(`'mongodb',`);
    expect(h.logs.join('\n')).toContain('instrumentations: { mongodb: true }');
  });

  it('a Prisma-on-MySQL project (the mariadb adapter) stays uninstrumented, and says so', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node'])).toBe(0);
    const pkg = JSON.parse(h.fs.read('/work/svc/package.json')) as {
      dependencies: Record<string, string>;
    };
    pkg.dependencies['@prisma/adapter-mariadb'] = '^7.10.1';
    h.fs.writeFile(
      '/work/svc/package.json',
      new TextEncoder().encode(`${JSON.stringify(pkg, null, 2)}\n`),
    );
    const added = await h.run(['add', 'telemetry', '--dir', '/work/svc']);
    expect(added, h.errors.join('\n')).toBe(0);
    const deps = dependencies(h);
    expect(deps['@opentelemetry/instrumentation-pg']).toBeUndefined();
    expect(deps['@opentelemetry/instrumentation-mysql2']).toBeUndefined();
    expect(deps['@opentelemetry/instrumentation-mongodb']).toBeUndefined();
    // The preload is untouched: no driver modules joined it.
    expect(preload(h)).toBe(TELEMETRY_PRELOAD_CONTENTS);
    expect(h.logs.join('\n')).toContain('mariadb adapter');
    expect(h.logs.join('\n')).toContain('stays uninstrumented');
  });

  it('a preload the developer changed is left as it is, with the modules printed', async () => {
    const owned = `${TELEMETRY_PRELOAD_CONTENTS}// a developer's own note\n`;
    // A hand-scaffolded project: the CLI's own preload bytes, changed; a
    // config; and the driver the manifests declare.
    const h = harness({
      '/work/svc/instrumentation.mjs': owned,
      '/work/svc/package.json': `${JSON.stringify(
        {
          name: 'svc',
          version: '0.1.0',
          type: 'module',
          dependencies: { pg: '^8.0.0' },
        },
        null,
        2,
      )}\n`,
      '/work/svc/setu.config.ts':
        "import { createRestAppFromConfig } from '@setu-ts/rest-starter';\nexport default createRestAppFromConfig({});\n",
    });
    const added = await h.run(['add', 'telemetry', '--dir', '/work/svc']);
    expect(added, h.errors.join('\n')).toBe(0);
    // The file keeps the developer's bytes.
    expect(h.fs.read('/work/svc/instrumentation.mjs')).toBe(owned);
    const guidance = h.logs.join('\n');
    expect(guidance).toContain('changed since the CLI wrote it');
    expect(guidance).toContain(`'pg',`);
    expect(guidance).toContain(`'pg-pool',`);
    // A formatter's double quotes are the same list.
    await h.fs.writeFile(
      '/work/svc/instrumentation.mjs',
      new TextEncoder().encode(`${owned}const more = ["pg", "pg-pool"];\n`),
    );
    const before = h.logs.length;
    expect(await h.run(['add', 'telemetry', '--dir', '/work/svc'])).toBe(0);
    expect(h.logs.slice(before).join('\n')).not.toContain('include list');
    // The instrumentation still installs.
    expect(dependencies(h)['@opentelemetry/instrumentation-pg']).toBe(
      CLIENT_RANGES['@opentelemetry/instrumentation-pg'],
    );
  });
});

describe('preload placement and re-run', () => {
  function workspaceHarness(seed: Readonly<Record<string, string>> = {}) {
    const fs = createFakeFs(seed);
    const logs: string[] = [];
    const errors: string[] = [];
    return {
      fs,
      logs,
      errors,
      run: async (args: readonly string[]) =>
        await runCli(args, {
          fs,
          cwd: '/work',
          now: () => 0,
          log: (line) => logs.push(line),
          error: (line) => errors.push(line),
        }),
    };
  }

  function memberPkg(deps: Record<string, string>): string {
    return `${JSON.stringify(
      { name: 'api', version: '0.1.0', type: 'module', dependencies: { ...deps } },
      null,
      2,
    )}\n`;
  }

  it('a workspace member gets the preload in the member, never a stray root file, ', async () => {
    // A real setu workspace: `setu.workspace.json` at the root, the member under
    // `apps/`. Recording the OTel peers at the root moves `writeRoot` up to the
    // workspace root, so a preload joined against `writeRoot` lands as a stray
    // root file while the member — whose start scripts load it — stays unhooked.
    // The preload belongs to the member, where its other files are written.
    const manifest: WorkspaceManifest = {
      version: 2,
      name: 'ws',
      runtime: 'node',
      basePort: 3000,
      broker: 'redis',
      members: [{ name: 'api', port: 3000 }],
    };
    const h = workspaceHarness({
      '/work/ws/setu.workspace.json': renderWorkspaceManifest(manifest),
      '/work/ws/package.json': `${JSON.stringify(
        { name: 'ws', version: '0.1.0', type: 'module' },
        null,
        2,
      )}\n`,
      '/work/ws/apps/api/package.json': memberPkg({ pg: '^8.0.0' }),
      '/work/ws/apps/api/setu.config.ts':
        "import { createRestAppFromConfig } from '@setu-ts/rest-starter';\nexport default createRestAppFromConfig({});\n",
    });
    expect(
      await h.run(['add', 'telemetry', '--dir', '/work/ws/apps/api']),
      h.errors.join('\n'),
    ).toBe(0);
    // The MEMBER's preload hooks the driver; the workspace root has none.
    const memberPreload = h.fs.read('/work/ws/apps/api/instrumentation.mjs');
    expect(memberPreload).toContain(`'pg',`);
    expect(memberPreload).toContain(`'pg-pool',`);
    expect(h.fs.has('/work/ws/instrumentation.mjs')).toBe(false);
  });

  it('updates an arm-less preload when the driver and instrumentation peer are already installed', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node'])).toBe(0);
    expect(await h.run(['add', 'telemetry', '--dir', '/work/svc']), h.errors.join('\n')).toBe(0);
    expect(preload(h)).toBe(TELEMETRY_PRELOAD_CONTENTS);
    const manifestPath = '/work/svc/package.json';
    const pkg = JSON.parse(h.fs.read(manifestPath)) as { dependencies: Record<string, string> };
    pkg.dependencies['pg'] = '^8.0.0';
    pkg.dependencies['@opentelemetry/instrumentation-pg'] =
      CLIENT_RANGES['@opentelemetry/instrumentation-pg'];
    h.fs.writeFile(manifestPath, new TextEncoder().encode(JSON.stringify(pkg)));
    expect(await h.run(['add', 'telemetry', '--dir', '/work/svc']), h.errors.join('\n')).toBe(0);
    expect(preload(h)).toBe(telemetryPreloadContents(['pg']));
  });

  it('installs and hooks every declared driver, and extends a preload an earlier run wrote', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node'])).toBe(0);
    const manifestPath = '/work/svc/package.json';
    const declare = async (name: string): Promise<void> => {
      const pkg = JSON.parse(h.fs.read(manifestPath)) as { dependencies: Record<string, string> };
      pkg.dependencies[name] = '^1.0.0';
      await h.fs.writeFile(manifestPath, new TextEncoder().encode(JSON.stringify(pkg)));
    };
    await declare('pg');
    expect(await h.run(['add', 'telemetry', '--dir', '/work/svc']), h.errors.join('\n')).toBe(0);
    expect(preload(h)).toBe(telemetryPreloadContents(['pg']));

    await declare('mongodb');
    expect(await h.run(['add', 'telemetry', '--dir', '/work/svc']), h.errors.join('\n')).toBe(0);
    expect(preload(h)).toBe(telemetryPreloadContents(['pg', 'mongodb']));
    for (const name of ['pg', 'mongodb'])
      expect(dependencies(h)).toHaveProperty([`@opentelemetry/instrumentation-${name}`]);
    expect(h.logs.join('\n')).toContain('instrumentations: { pg: true, mongodb: true }');
  });

  it('adds the pg driver of a kept PostgreSQL drizzle.config.ts beside a declared one', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node'])).toBe(0);
    const pkg = JSON.parse(h.fs.read('/work/svc/package.json')) as {
      dependencies: Record<string, string>;
    };
    pkg.dependencies['mongodb'] = '^1.0.0';
    const encoder = new TextEncoder();
    await h.fs.writeFile('/work/svc/package.json', encoder.encode(JSON.stringify(pkg)));
    await h.fs.writeFile(
      '/work/svc/drizzle.config.ts',
      encoder.encode("export default { dialect: 'postgresql', schema: './src/schema.ts' };\n"),
    );
    expect(await h.run(['add', 'telemetry', '--dir', '/work/svc']), h.errors.join('\n')).toBe(0);
    expect(preload(h)).toBe(telemetryPreloadContents(['pg', 'mongodb']));
  });

  it('recognises a preload for any set of drivers, and prints only what a changed one lacks', async () => {
    const drivers: readonly TelemetryDriverArm[] = ['pg', 'mysql2', 'mongodb'];
    const sets: readonly (readonly TelemetryDriverArm[])[] = [
      [],
      ['pg'],
      ['mysql2'],
      ['mongodb'],
      ['pg', 'mongodb'],
      drivers,
    ];
    for (const set of sets)
      expect(isGeneratedTelemetryPreload(telemetryPreloadContents(set))).toBe(true);
    // The file 0.14.1 wrote for a project with no driver.
    const released = `${TELEMETRY_PRELOAD_CONTENTS.slice(0, TELEMETRY_PRELOAD_CONTENTS.indexOf('import { register }'))}import { register } from 'node:module';

try {
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, {
    data: {
      include: [
${TELEMETRY_HOOK_MODULES.map((name) => `        '${name}',`).join('\n')}
      ],
    },
  });
} catch {
  // No instrumentation package: start without the hook.
}
`;
    expect(isGeneratedTelemetryPreload(released)).toBe(true);
    const owned = `${telemetryPreloadContents(['pg'])}// mine\n`;
    expect(isGeneratedTelemetryPreload(owned)).toBe(false);
    const h = harness({
      '/work/svc/instrumentation.mjs': owned,
      '/work/svc/package.json': JSON.stringify({
        name: 'svc',
        type: 'module',
        dependencies: { pg: '^8.0.0', mysql2: '^3.0.0' },
      }),
    });
    expect(await h.run(['add', 'telemetry', '--dir', '/work/svc']), h.errors.join('\n')).toBe(0);
    expect(preload(h)).toBe(owned);
    expect(h.logs).toContain("          'mysql2',");
    expect(h.logs).not.toContain("          'pg',");
  });

  it('a preload this command wrote with the driver arm is not reported as changed, ', async () => {
    // The driver preload EXACTLY as `add telemetry` writes it — but the plugin
    // itself is being installed in this invocation.
    const driverPreload = telemetryPreloadContents(['pg']);
    const h = harness({
      '/work/svc/instrumentation.mjs': driverPreload,
      '/work/svc/package.json': `${JSON.stringify(
        {
          name: 'svc',
          version: '0.1.0',
          type: 'module',
          dependencies: { pg: '^8.0.0' },
        },
        null,
        2,
      )}\n`,
      '/work/svc/setu.config.ts':
        "import { createRestAppFromConfig } from '@setu-ts/rest-starter';\nexport default createRestAppFromConfig({});\n",
    });
    const added = await h.run(['add', 'telemetry', '--dir', '/work/svc']);
    expect(added, h.errors.join('\n')).toBe(0);
    // The CLI-written driver preload is recognised: no "changed" report, and
    // it is left byte-identical.
    expect(h.logs.join('\n')).not.toContain('changed since the CLI wrote it');
    expect(h.fs.read('/work/svc/instrumentation.mjs')).toBe(driverPreload);
  });
});
