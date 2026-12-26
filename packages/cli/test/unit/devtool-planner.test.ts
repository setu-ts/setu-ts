import { generateSecret } from '../../src/templates/secret.ts';
import { describe, expect, it } from 'vitest';

import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runNewCommand } from '../../src/commands/new.ts';
import { runAppCommand } from '../../src/commands/app.ts';
import { runDevtoolCommand } from '../../src/commands/devtool.ts';
import {
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
  type WorkspaceMember,
} from '../../src/workspace/manifest.ts';
import { LEGACY_DENO_RUN_ALL } from '../../src/workspace/runtime-profile.ts';
import { VERSION } from '../../src/version.ts';
import { devtoolRuntimeRefusal, devtoolDevRunner } from '../../src/devtool/planner.ts';

describe('devtool runtime support', () => {
  for (const [runtime, supported] of [
    ['deno', true],
    ['node', true],
    ['bun', false],
    ['cloudflare-workers', false],
  ] as const) {
    for (const context of ['enable', 'scaffold'] as const) {
      it(`${context}: ${runtime} ${supported ? 'supported' : 'refused'}`, () => {
        const refusal = devtoolRuntimeRefusal(runtime, context);
        if (supported) expect(refusal).toBeUndefined();
        else expect(refusal).toContain('Deno or Node');
      });
    }
  }
  it('renders the runner belonging to the target profile', () => {
    expect(devtoolDevRunner('node').path).toBe('scripts/dev.mjs');
    expect(devtoolDevRunner('deno').path).toBe('scripts/dev.ts');
  });
});

/** The emitted config module a current CLI writes — the signature `enable` accepts. */
const CONFIG = `import { createApplication, type KernelDiagnosticsOptions } from '@setu-ts/kernel';
import type { IApplication, IPlugin } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';

export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
): IApplication {
  const app = createApplication({
    plugins: [RuntimePlugin(), ...(devtool?.plugins ?? [])],
    ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}),
  });
  return app;
}
`;

interface Harness {
  readonly fs: FakeFs;
  readonly out: ReturnType<typeof createRecorder>;
  readonly err: ReturnType<typeof createRecorder>;
  runNew(argv: readonly string[], cwd?: string): Promise<number>;
  runApp(argv: readonly string[]): Promise<number>;
  runDevtool(argv: readonly string[], cwd?: string): Promise<number>;
}

function harnessOver(fs: FakeFs): Harness {
  const out = createRecorder();
  const err = createRecorder();
  const deps = { fs, log: out.sink, error: err.sink };
  return {
    fs,
    out,
    err,
    runNew: (argv, cwd = '/ws') =>
      runNewCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        ...deps,
        cwd,
      }),
    runApp: (argv) => runAppCommand(parseArgs(argv), { ...deps, dir: '/ws' }),
    runDevtool: (argv, cwd = '/ws') =>
      runDevtoolCommand(parseArgs(argv), { warnAboutAncestorManifest: () => {}, ...deps, cwd }),
  };
}

/**
 * Builds an in-memory workspace with one member scaffolded as `generate app`
 * would leave it: a manifest, a root `deno.json` carrying the pre-M98c dev
 * task, and the member's own project files.
 */
function workspaceHarness(members: readonly WorkspaceMember[], withMemberFiles = true): Harness {
  const seed: Record<string, string> = {
    [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members,
    }),
    '/ws/deno.json': `${JSON.stringify(
      { workspace: ['./apps/*'], tasks: { dev: LEGACY_DENO_RUN_ALL } },
      null,
      2,
    )}\n`,
  };
  if (withMemberFiles) {
    seed['/ws/apps/orders/deno.json'] = `${JSON.stringify(
      { tasks: { start: 'deno run --allow-net --allow-env main.ts', test: 'deno test -A' } },
      null,
      2,
    )}\n`;
    seed['/ws/apps/orders/setu.config.ts'] = CONFIG;
  }
  return harnessOver(createFakeFs(seed));
}

function standaloneHarness(): Harness {
  return harnessOver(
    createFakeFs({
      '/ws/shop/deno.json': `${JSON.stringify(
        { tasks: { start: 'deno run --allow-net --allow-env main.ts', test: 'deno test -A' } },
        null,
        2,
      )}\n`,
      '/ws/shop/setu.config.ts': CONFIG,
    }),
  );
}

describe('the one devtool planner', () => {
  it('emits byte-identical files from `generate app --devtool` and `devtool enable`', async () => {
    // Same member, same inputs: the flag path and the standalone command must
    // not be able to drift.
    const member: WorkspaceMember = { name: 'orders', port: 3000 };

    // The flag path CREATES the member; the workspace it runs in is empty and
    // carries none of the member's files.
    const created = workspaceHarness([], false);
    const createdCode = await created.runApp(['app', 'orders', '--devtool']);
    expect(createdCode, created.err.text()).toBe(0);
    const viaFlag = created.fs.read('/ws/apps/orders/main.dev.ts');
    const flagTasks = JSON.parse(created.fs.read('/ws/apps/orders/deno.json')) as {
      tasks: Record<string, string>;
    };

    const enabled = workspaceHarness([member]);
    const enabledCode = await enabled.runDevtool(['enable', 'orders']);
    expect(enabledCode, enabled.err.text()).toBe(0);
    const viaCommand = enabled.fs.read('/ws/apps/orders/main.dev.ts');
    const commandTasks = JSON.parse(enabled.fs.read('/ws/apps/orders/deno.json')) as {
      tasks: Record<string, string>;
    };

    expect(viaCommand).toBe(viaFlag);
    expect(commandTasks.tasks['dev']).toBe(flagTasks.tasks['dev']);
    expect(commandTasks.tasks['check']).toBe(flagTasks.tasks['check']);
    // The port each records is the same datum the launcher reads.
    const manifest = JSON.parse(enabled.fs.read('/ws/setu.workspace.json')) as {
      members: WorkspaceMember[];
    };
    expect(manifest.members[0].devtoolPort).toBe(4000);
  });

  // M138 §3.1: `devtool enable` re-serializes the manifest it read, so a
  // version-1 file must be written back as version 2 with its broker kept.
  it('writes a version-1 manifest back as version 2 when enabling', async () => {
    const h = workspaceHarness([{ name: 'orders', port: 3000 }]);
    await h.fs.writeFile(
      `/ws/${WORKSPACE_MANIFEST}`,
      new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          runtime: 'deno',
          basePort: 3000,
          transport: 'rabbitmq',
          members: [{ name: 'orders', port: 3000 }],
        }),
      ),
    );
    expect(await h.runDevtool(['enable', 'orders']), h.err.text()).toBe(0);
    const written = JSON.parse(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`)) as Record<string, unknown>;
    expect(written).toMatchObject({ version: 2, broker: 'rabbitmq' });
    expect('transport' in written).toBe(false);
  });

  it('emits byte-identical files from `new --devtool` and `devtool enable` standalone', async () => {
    // The flag path CREATES the project; the enable leg meets the same files
    // already on disk.
    const created = harnessOver(createFakeFs());
    const createdCode = await created.runNew(
      ['shop', '--runtime', 'deno', '--devtool', '--devtool-port', '4919'],
      '/ws',
    );
    expect(createdCode, created.err.text()).toBe(0);
    const viaFlag = created.fs.read('/ws/shop/main.dev.ts');
    const flagTasks = JSON.parse(created.fs.read('/ws/shop/deno.json')) as {
      tasks: Record<string, string>;
    };

    const enabled = standaloneHarness();
    const enabledCode = await enabled.runDevtool(['enable', '--devtool-port', '4919'], '/ws/shop');
    expect(enabledCode, enabled.err.text()).toBe(0);
    const viaCommand = enabled.fs.read('/ws/shop/main.dev.ts');
    const commandTasks = JSON.parse(enabled.fs.read('/ws/shop/deno.json')) as {
      tasks: Record<string, string>;
    };

    expect(viaCommand).toBe(viaFlag);
    expect(commandTasks.tasks['dev']).toBe(flagTasks.tasks['dev']);
    expect(commandTasks.tasks['check']).toBe(flagTasks.tasks['check']);
  });

  // A re-enable plans nothing (the planners keep only files that would change),
  // so the dry run promises no write at all — classified output included.
  // The planner-level pre-filtering means no byte-identical entry ever reaches
  // the classifier here, so this pins the visible contract rather than the
  // classifier's verdict.
  it('plans nothing for an already-enabled project under --dry-run', async () => {
    const h = standaloneHarness();
    expect(await h.runDevtool(['enable', '--devtool-port', '4919'], '/ws/shop'), h.err.text()).toBe(
      0,
    );
    const writes = h.fs.projectWrites.length;
    const beforeDryRun = h.out.text().length;
    expect(
      await h.runDevtool(['enable', '--devtool-port', '4919', '--dry-run'], '/ws/shop'),
      h.err.text(),
    ).toBe(0);
    const out = h.out.text().slice(beforeDryRun);
    expect(out).not.toContain('would update');
    expect(out).not.toContain('would create');
    expect(h.fs.projectWrites).toHaveLength(writes);
  });

  // A file whose bytes WOULD change is classified as an update, and nothing is
  // written: the plan speaks for the real run without performing it.
  it('reports a plan that changes bytes as would update under --dry-run', async () => {
    const h = standaloneHarness();
    expect(await h.runDevtool(['enable', '--devtool-port', '4919'], '/ws/shop'), h.err.text()).toBe(
      0,
    );
    // Removing the devtool import makes the plan hold the manifest with the
    // import restored: bytes that differ from disk.
    const manifest = JSON.parse(h.fs.read('/ws/shop/deno.json')) as {
      imports?: Record<string, string>;
    };
    for (const key of Object.keys(manifest.imports ?? {})) {
      if (key.includes('diagnostics-plugin')) delete manifest.imports?.[key];
    }
    await h.fs.writeFile(
      '/ws/shop/deno.json',
      new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
    );
    const writes = h.fs.projectWrites.length;
    const beforeDryRun = h.out.text().length;
    expect(
      await h.runDevtool(['enable', '--devtool-port', '4919', '--dry-run'], '/ws/shop'),
      h.err.text(),
    ).toBe(0);
    const out = h.out.text().slice(beforeDryRun);
    expect(out).toContain('would update /ws/shop/deno.json');
    expect(h.fs.projectWrites).toHaveLength(writes);
  });

  // PR #415 review: a configuration the CLI declines to edit gets the binding its
  // manual lines read, before those lines.
  it('prints the sources import and declaration beside a manual line on `enable`', async () => {
    const h = harnessOver(
      createFakeFs({
        '/ws/shop/deno.json': `${JSON.stringify({
          tasks: { start: 'deno run --allow-net --allow-env main.ts', test: 'deno test -A' },
          imports: { '@setu-ts/cache-plugin': `npm:@setu-ts/cache-plugin@^${VERSION}` },
        })}\n`,
        '/ws/shop/setu.config.ts': CONFIG + 'const banner = `unclassified`;\n',
      }),
    );
    expect(await h.runDevtool(['enable', '--devtool-port', '4919'], '/ws/shop'), h.err.text()).toBe(
      0,
    );
    const out = h.out.text();
    expect(out).toContain(
      "In setu.config.ts: Add the import: import { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';",
    );
    expect(out.indexOf('devtool === undefined ? {} : DEVTOOL_SOURCES;')).toBeLessThan(
      out.indexOf('Configure the development source in setu.config.ts: CachePlugin('),
    );
  });
});
