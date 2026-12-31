import { describe, expect, it } from 'vitest';

import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runDevtoolCommand } from '../../src/commands/devtool.ts';
import { devtoolCheckTask } from '../../src/devtool/planner.ts';
import {
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
} from '../../src/workspace/manifest.ts';
import { LEGACY_DENO_RUN_ALL, workspaceProfile } from '../../src/workspace/runtime-profile.ts';
import { VERSION } from '../../src/version.ts';

const CONFIG =
  "import { createApplication } from '@setu-ts/kernel';\n" +
  'export function createApp(\n' +
  '  _env?: Readonly<Record<string, unknown>>,\n' +
  '  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },\n' +
  '): IApplication {\n  return createApplication({ plugins: [...(devtool?.plugins ?? [])], ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}) });\n}\n';

const MEMBER_DENO_JSON = JSON.stringify({
  // Insertion order pinned on purpose: a merge that sorted the tasks map
  // (copying the `withDependency` precedent verbatim) would reorder a file
  // the CLI itself wrote and put every later regeneration at odds with it.
  tasks: {
    start: 'deno run --allow-net --allow-env main.ts',
    test: 'deno test -A',
    'db:push': 'deno run -A tools/push.ts',
  },
  imports: { '@setu-ts/common': `npm:@setu-ts/common@^${VERSION}` },
  fmt: { lineWidth: 100 },
});

function harness(rootDev: string) {
  const fs = createFakeFs({
    [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: [{ name: 'orders', port: 3000 }],
    }),
    '/ws/deno.json': `${JSON.stringify(
      { workspace: ['./apps/*'], fmt: { lineWidth: 100 }, tasks: { dev: rootDev } },
      null,
      2,
    )}\n`,
    '/ws/apps/orders/deno.json': MEMBER_DENO_JSON,
    '/ws/apps/orders/setu.config.ts': CONFIG,
  });
  const log = createRecorder();
  const err = createRecorder();
  return {
    fs,
    log,
    err,
    run: (argv: readonly string[]) =>
      runDevtoolCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: log.sink,
        error: err.sink,
      }),
  };
}

describe('the devtool manifest merge', () => {
  for (const member of [false, true]) {
    it(`enables Node ${member ? 'member' : 'standalone'} with exact dry-run parity and an idempotent rerun`, async () => {
      const project = member ? '/ws/apps/a' : '/ws';
      const npm = JSON.stringify({
        private: true,
        scripts: { start: 'node dist/main.js', check: 'my-check', custom: 'mine' },
        dependencies: { '@setu-ts/common': `^${VERSION}` },
        devDependencies: { tsx: '^4.20.0' },
      });
      const root = '{"private":true,"workspaces":["apps/*"],"overrides":{"@setu-ts/common":"old"}}';
      const seed: Record<string, string> = {
        [`${project}/package.json`]: npm,
        [`${project}/setu.config.ts`]: CONFIG,
        ...(member
          ? {
              '/ws/package.json': root,
              '/ws/apps/a/.setu-member': '',
              '/ws/setu.workspace.json': renderWorkspaceManifest({
                version: 2,
                name: 'ws',
                runtime: 'node',
                basePort: 3000,
                broker: 'memory',
                members: [{ name: 'a', port: 3000 }],
              }),
            }
          : {}),
      };
      const fs = createFakeFs(seed);
      const log = createRecorder();
      const error = createRecorder();
      const args = ['enable', ...(member ? ['a'] : [])];
      const deps = {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: log.sink,
        error: error.sink,
      };
      expect(await runDevtoolCommand(parseArgs([...args, '--dry-run']), deps), error.text()).toBe(
        0,
      );
      expect(fs.projectWrites).toEqual([]);
      const planned = log.lines
        .filter((line) => /^would (create|update) /.test(line))
        .map((line) => line.replace(/^would (create|update) /, ''));
      expect(await runDevtoolCommand(parseArgs(args), deps), error.text()).toBe(0);
      expect([...fs.projectWrites].sort()).toEqual(planned.sort());
      const manifest = JSON.parse(fs.read(`${project}/package.json`));
      expect(manifest.scripts).toEqual({
        start: 'node dist/main.js',
        check: 'my-check',
        custom: 'mine',
        dev: 'tsx --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local main.dev.ts',
      });
      expect(manifest.devDependencies).toEqual({
        tsx: '^4.20.0',
        '@setu-ts/diagnostics-plugin': `^${VERSION}`,
      });
      expect(log.text()).toContain('npm install');
      if (member) {
        expect(fs.read('/ws/package.json')).toBe(root);
        expect(fs.projectWrites).not.toContain('/ws/package.json');
        expect(fs.read('/ws/scripts/dev.mjs')).toContain('SETU_DEVTOOL_SESSION_KEY');
      }
      const before = fs.projectWrites.length;
      expect(await runDevtoolCommand(parseArgs(args), deps), error.text()).toBe(0);
      expect(fs.projectWrites).toHaveLength(before);
      expect(log.lines.at(-1)).toContain('already enabled');
    });
  }

  it('names the detected package manager on the install line of a pnpm Node project', async () => {
    const fs = createFakeFs({
      '/ws/package.json': JSON.stringify({
        private: true,
        scripts: { start: 'node dist/main.js' },
        dependencies: { '@setu-ts/common': `^${VERSION}` },
        devDependencies: { tsx: '^4.20.0' },
      }),
      '/ws/setu.config.ts': CONFIG,
      '/ws/pnpm-lock.yaml': '',
    });
    const log = createRecorder();
    const err = createRecorder();
    expect(
      await runDevtoolCommand(parseArgs(['enable']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: log.sink,
        error: err.sink,
      }),
      err.text(),
    ).toBe(0);
    expect(log.text()).toContain('  pnpm install');
  });

  for (const standalone of [false, true]) {
    it(`replaces the exact scaffold check predecessor (${standalone ? 'standalone' : 'member'}) and refuses a foreign check`, async () => {
      const legacy = `deno run -A --no-lock npm:@setu-ts/cli@${VERSION} check`;
      for (const check of [
        `deno check main.ts setu.config.ts && ${legacy}`,
        `deno check main.ts setu.config.ts main.dev.ts && ${legacy}`,
        'deno check main.ts setu.config.ts && deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check',
        'my-check',
      ]) {
        const foreign = check === 'my-check';
        const h = harness(LEGACY_DENO_RUN_ALL);
        const path = standalone ? '/ws/deno.json' : '/ws/apps/orders/deno.json';
        if (standalone) {
          await h.fs.rm('/ws/setu.workspace.json');
          await h.fs.writeFile('/ws/setu.config.ts', new TextEncoder().encode(CONFIG));
        }
        await h.fs.writeFile(
          path,
          new TextEncoder().encode(
            JSON.stringify({
              tasks: {
                start: 'deno run --allow-net --allow-env main.ts',
                check,
              },
              imports: {
                '@setu-ts/common': `npm:@setu-ts/common@^${VERSION}`,
                '@setu-ts/cli': check.includes('--no-lock')
                  ? `npm:@setu-ts/cli@^${VERSION}`
                  : `npm:@setu-ts/cli@${VERSION}`,
              },
            }),
          ),
        );
        const writes = h.fs.projectWrites.length;
        expect(await h.run(standalone ? ['enable'] : ['enable', 'orders']), h.err.text()).toBe(
          foreign ? 1 : 0,
        );
        if (foreign) {
          expect(h.err.text()).toContain('Refusing to replace the existing "check" task');
          expect(h.fs.projectWrites).toHaveLength(writes);
        } else {
          const manifest = JSON.parse(h.fs.read(path)) as {
            tasks: Record<string, string>;
            imports: Record<string, string>;
          };
          expect(manifest.tasks['check']).toBe(
            'deno check main.ts setu.config.ts main.dev.ts && deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check',
          );
          expect(manifest.imports).toMatchObject({
            '@setu-ts/cli': `npm:@setu-ts/cli@${VERSION}`,
            'npm:@setu-ts/cli': `npm:@setu-ts/cli@${VERSION}`,
          });
        }
      }
    });
  }
  it('preserves every unrelated key and task, including a developer-owned one', async () => {
    const h = harness(LEGACY_DENO_RUN_ALL);
    expect(await h.run(['enable', 'orders'])).toBe(0);

    const member = JSON.parse(h.fs.read('/ws/apps/orders/deno.json')) as {
      tasks: Record<string, string>;
      imports: Record<string, string>;
      fmt: Record<string, unknown>;
    };
    expect(member.imports).toEqual({
      '@setu-ts/common': `npm:@setu-ts/common@^${VERSION}`,
      '@setu-ts/cli': `npm:@setu-ts/cli@${VERSION}`,
      'npm:@setu-ts/cli': `npm:@setu-ts/cli@${VERSION}`,
      '@setu-ts/diagnostics-plugin': `npm:@setu-ts/diagnostics-plugin@^${VERSION}`,
    });
    expect(member.fmt).toEqual({ lineWidth: 100 });
    expect(member.tasks['db:push']).toBe('deno run -A tools/push.ts');
    expect(member.tasks['start']).toBe('deno run --allow-net --allow-env main.ts');
    expect(member.tasks['test']).toBe('deno test -A');

    const root = JSON.parse(h.fs.read('/ws/deno.json')) as {
      fmt: Record<string, unknown>;
      tasks: Record<string, string>;
      imports?: unknown;
    };
    expect(root.fmt).toEqual({ lineWidth: 100 });
    expect(root.tasks['dev']).toBe(workspaceProfile('deno').runAll);
    // The root carries no development entry of its own, so its widening is a
    // TASKS-only merge: a file that declared no imports map must not grow one.
    expect(root.imports).toBeUndefined();
  });

  it('adds the diagnostics-plugin pin to a member with no imports map at all', async () => {
    const h = harness(LEGACY_DENO_RUN_ALL);
    h.fs.writeFile(
      '/ws/apps/orders/deno.json',
      new TextEncoder().encode(
        JSON.stringify({ tasks: { start: 'deno run --allow-net --allow-env main.ts' } }) + '\n',
      ),
    );
    expect(await h.run(['enable', 'orders'])).toBe(0);
    const member = JSON.parse(h.fs.read('/ws/apps/orders/deno.json')) as {
      imports: Record<string, string>;
    };
    expect(member.imports).toEqual({
      '@setu-ts/cli': `npm:@setu-ts/cli@${VERSION}`,
      'npm:@setu-ts/cli': `npm:@setu-ts/cli@${VERSION}`,
      '@setu-ts/diagnostics-plugin': `npm:@setu-ts/diagnostics-plugin@^${VERSION}`,
    });
  });

  it('refuses a member import pin the developer rewrote, naming both values', async () => {
    const h = harness(LEGACY_DENO_RUN_ALL);
    h.fs.writeFile(
      '/ws/apps/orders/deno.json',
      new TextEncoder().encode(
        JSON.stringify({
          tasks: { start: 'deno run --allow-net --allow-env main.ts' },
          imports: { '@setu-ts/diagnostics-plugin': 'npm:@setu-ts/diagnostics-plugin@^0.6.0' },
        }) + '\n',
      ),
    );
    // The reseed above is itself a write; drop it so the assertion below
    // measures the command's own writes.
    (h.fs.projectWrites as string[]).length = 0;
    expect(await h.run(['enable', 'orders'])).toBe(1);
    expect(h.err.text()).toContain('Framework pins in');
    expect(h.err.text()).toContain('npm:@setu-ts/diagnostics-plugin@^0.6.0');
    expect(h.err.text()).toContain(`npm:@setu-ts/diagnostics-plugin@^${VERSION}`);
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses a conflicting npm executable alias before changing a member', async () => {
    const h = harness(LEGACY_DENO_RUN_ALL);
    const path = '/ws/apps/orders/deno.json';
    await h.fs.writeFile(
      path,
      new TextEncoder().encode(
        JSON.stringify({
          tasks: { start: 'deno run --allow-net main.ts' },
          imports: { 'npm:@setu-ts/cli': 'npm:@setu-ts/cli@0.0.1' },
        }),
      ),
    );
    const count = h.fs.projectWrites.length;
    expect(await h.run(['enable', 'orders'])).toBe(1);
    expect(h.err.text()).toContain('npm:@setu-ts/cli: npm:@setu-ts/cli@0.0.1');
    expect(h.err.text()).toContain(`expected npm:@setu-ts/cli@${VERSION}`);
    expect(h.fs.projectWrites).toHaveLength(count);
  });

  it('is a no-op for a member whose manifest already carries the pin and tasks', async () => {
    const h = harness(workspaceProfile('deno').runAll);
    const memberSource =
      JSON.stringify({
        tasks: {
          start: 'deno run --allow-net --allow-env main.ts',
          dev: 'deno run --allow-net --allow-env main.dev.ts',
          check: devtoolCheckTask(),
        },
        imports: {
          '@setu-ts/cli': `npm:@setu-ts/cli@${VERSION}`,
          'npm:@setu-ts/cli': `npm:@setu-ts/cli@${VERSION}`,
          '@setu-ts/diagnostics-plugin': `npm:@setu-ts/diagnostics-plugin@^${VERSION}`,
        },
      }) + '\n';
    h.fs.writeFile('/ws/apps/orders/deno.json', new TextEncoder().encode(memberSource));
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['enable', 'orders'])).toBe(0);
    expect(h.fs.read('/ws/apps/orders/deno.json')).toBe(memberSource);
    expect(h.fs.projectWrites.slice(writes)).not.toContain('/ws/apps/orders/deno.json');
  });

  it('keeps the emitted task order instead of sorting it', async () => {
    const h = harness(LEGACY_DENO_RUN_ALL);
    expect(await h.run(['enable', 'orders'])).toBe(0);
    const member = JSON.parse(h.fs.read('/ws/apps/orders/deno.json')) as {
      tasks: Record<string, string>;
    };
    // start, test, the developer's own task, THEN the devtool's additions —
    // insertion order, not the sorted order `withDependency` produces.
    expect(Object.keys(member.tasks)).toEqual(['start', 'test', 'db:push', 'dev', 'check']);
  });

  it('is a no-op on the second run, not an error', async () => {
    const h = harness(LEGACY_DENO_RUN_ALL);
    expect(await h.run(['enable', 'orders'])).toBe(0);
    const afterFirst = h.fs.read('/ws/apps/orders/deno.json');
    const rootAfterFirst = h.fs.read('/ws/deno.json');
    const manifestAfterFirst = h.fs.read(`/ws/${WORKSPACE_MANIFEST}`);
    (h.fs.projectWrites as string[]).length = 0;

    expect(await h.run(['enable', 'orders'])).toBe(0);
    expect(h.fs.read('/ws/apps/orders/deno.json')).toBe(afterFirst);
    expect(h.fs.read('/ws/deno.json')).toBe(rootAfterFirst);
    expect(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`)).toBe(manifestAfterFirst);
    expect(h.log.text()).toContain('Enabled the devtool');
  });

  it('widens the root dev grant in place with --allow-net byte-identical', async () => {
    const h = harness(LEGACY_DENO_RUN_ALL);
    expect(await h.run(['enable', 'orders'])).toBe(0);
    const root = JSON.parse(h.fs.read('/ws/deno.json')) as { tasks: Record<string, string> };
    const dev = root.tasks['dev'];
    expect(dev).toBe(workspaceProfile('deno').runAll);
    // The network grant is untouched by the widening: the env grant is added
    // BESIDE it, never instead of it.
    expect(dev).toContain('--allow-read --allow-run --allow-net ');
    expect(dev).not.toContain('--allow-net=');
  });

  it('records the devtool port on an explicit --devtool-port', async () => {
    const h = harness(LEGACY_DENO_RUN_ALL);
    expect(await h.run(['enable', 'orders', '--devtool-port', '5500'])).toBe(0);
    const manifest = JSON.parse(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`)) as {
      members: { devtoolPort?: number }[];
    };
    expect(manifest.members[0].devtoolPort).toBe(5500);
    // The same number is what the generated entry binds.
    expect(h.fs.read('/ws/apps/orders/main.dev.ts')).toContain('port: 5500,');
  });
});
