import {
  denoBinary,
  run as runProcess,
  spawnProcess,
  tempDir,
} from '../../../../test/node-helpers.ts';
import * as nodeFs from 'node:fs/promises';
/**
 * The workspace gate: scaffolds a monorepo, adds two members, type-checks both,
 * and then BOOTS them — one member resolving and calling the other through the
 * discovery capability.
 *
 * The boot is the milestone's bar, not decoration. The map the CLI generates and
 * the port each member binds are the same datum by construction, and the only
 * thing that can prove it is a request that arrives: a member whose `main.ts`
 * carried a literal port would type-check, scaffold cleanly, and answer nothing
 * at the address its sibling dials.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import type { IFileSystem } from '@setu-ts/common';
import { runCli } from '../../src/cli.ts';
import {
  bootAndProbe,
  denoCheck,
  unusedPort,
  unusedPortRange,
  useWorkspacePackages,
  withGeneratedServer,
} from '../fixtures/generated-project.ts';
import { WORKSPACE_MANIFEST } from '../../src/workspace/manifest.ts';
import { DISCOVERY_MODULE } from '../../src/workspace/discovery-module.ts';
import { npmInstall, runIn, startOverlay } from '../fixtures/node-project.ts';

const runtime = createNodeRuntimeServices();
const fs: IFileSystem = runtime.fs!;

/**
 * The probe `orders` runs: resolve `billing` through the discovery capability
 * and call it.
 *
 * It reads the capability from the service registry rather than the generated
 * source, so a map that compiles but reaches the plugin as `{}` fails here.
 */
const RESOLVE_PROBE = `import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceDiscovery } from '@setu-ts/common';
import { createApp } from './setu.config.ts';

const app = await createApp();
await app.start();

const discovery = app.services.get<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY);
const instances = await discovery.resolve('billing');
const url = await discovery.resolveUrl('billing', '/');

const out: Record<string, unknown> = {
  instances: instances.map((i) => ({ host: i.host, port: i.port })),
  url,
  self: await discovery.resolve('orders'),
};

// The call that proves the generated map and the sibling's binding agree.
let status = 0;
let body = '';
for (let attempt = 0; attempt < 40 && status === 0; attempt += 1) {
  try {
    const response = await fetch(url ?? '');
    status = response.status;
    body = await response.text();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
out['status'] = status;
out['body'] = body;

console.log('__PROBE_RESULT__' + JSON.stringify(out));
await app.stop();
Deno.exit(0);
`;

describe('workspace scaffolding — end to end', () => {
  let root: string;
  let out: string[];
  let err: string[];
  let base: number;

  const run = (argv: readonly string[]) =>
    runCli(argv, {
      fs,
      cwd: root,
      now: () => runtime.now(),
      log: (m) => out.push(m),
      error: (m) => err.push(m),
    });

  beforeEach(async () => {
    root = await tempDir({ prefix: 'setu-ws-' });
    out = [];
    err = [];
    // Every member's port, not just the first: see unusedPortRange.
    base = await unusedPortRange(4);
  });

  afterEach(async () => {
    await nodeFs.rm(root, { recursive: true });
  });

  /**
   * Creates the workspace and adds `orders` and `billing` as microservice
   * members.
   *
   * @returns The workspace root directory
   */
  async function twoMembers(): Promise<string> {
    expect(
      await run(['new', '--runtime', 'deno', 'acme', '--workspace', '--port', String(base)]),
    ).toBe(0);
    const ws = `${root}/acme`;
    expect(await run(['g', 'app', 'orders', '--template', 'microservice', '--dir', ws])).toBe(0);
    expect(await run(['g', 'app', 'billing', '--template', 'microservice', '--dir', ws])).toBe(0);
    return ws;
  }

  it.skipIf(!process.env['REDIS_URL'])(
    'adds Redis cache, scheduler and backplane to a real workspace member, then exits a failed e2e (M119c)',
    async () => {
      expect(
        await run(['new', 'redis-ws', '--workspace', '--runtime', 'node', '--broker', 'redis']),
      ).toBe(0);
      const ws = `${root}/redis-ws`;
      expect(await run(['g', 'app', 'orders', '--template', 'microservice', '--dir', ws])).toBe(0);
      const project = `${ws}/apps/orders`;
      // The original workspace already owns ioredis for messaging. Remove its pin
      // so the subsequent cache add must supply the optional driver itself.
      const manifestPath = `${project}/package.json`;
      const manifest = JSON.parse(await nodeFs.readFile(manifestPath, 'utf8')) as {
        dependencies: Record<string, string>;
      };
      delete manifest.dependencies['ioredis'];
      await nodeFs.writeFile(manifestPath, JSON.stringify(manifest));
      for (const plugin of ['cache', 'scheduler', 'realtime-backplane']) {
        expect(await run(['add', plugin, '--dir', project])).toBe(0);
        if (plugin === 'cache') {
          const added = JSON.parse(await nodeFs.readFile(manifestPath, 'utf8')) as {
            dependencies: Record<string, string>;
          };
          expect(added.dependencies['ioredis']).toBe('5.x');
        }
      }
      const config = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');
      for (const arm of ["store: 'redis'", "storage: 'redis'", "transport: 'redis'"])
        expect(config).toContain(arm);
      const overlay = await startOverlay();
      try {
        const installed = await npmInstall(ws, overlay);
        expect(installed.code, installed.output).toBe(0);
        const checked = await runIn(project, 'npm', ['run', 'check']);
        expect(checked.code, checked.output).toBe(0);
        await nodeFs.writeFile(
          `${project}/redis-probe.ts`,
          `
import assert from 'node:assert/strict';
import { CAPABILITIES } from '@setu-ts/common';
import type { ICacheStore } from '@setu-ts/common';
import { createApp } from './setu.config.ts';
const apps = [await createApp(), await createApp()];
await apps[0].start();
await apps[1].start();
const key = 'm119c-' + crypto.randomUUID();
try {
  const health = await apps[0].inject({ method: 'GET', url: 'http://127.0.0.1/health' });
  assert.equal(health.statusCode, 200, health.body ?? '');
  const writer = apps[0].services.get<ICacheStore>(CAPABILITIES.CACHE);
  const reader = apps[1].services.get<ICacheStore>(CAPABILITIES.CACHE);
  await writer.set(key, { shared: true }, 60);
  assert.deepEqual(await reader.get(key), { shared: true });
  await writer.delete(key);
} finally { await apps[1].stop(); await apps[0].stop(); }
`,
        );
        const booted = await runIn(project, `${ws}/node_modules/.bin/tsx`, ['redis-probe.ts']);
        expect(booted.code, booted.output).toBe(0);
        // The same generated test passes with Redis up and fails with it down.
        const healthy = await runIn(project, 'npm', ['run', 'test:e2e']);
        expect(healthy.code, healthy.output).toBe(0);
        const closedPort = await unusedPort();
        const started = performance.now();
        const failed = await runProcess('timeout', {
          args: ['--kill-after=2s', '30s', 'npm', 'run', 'test:e2e'],
          cwd: project,
          env: { REDIS_URL: `redis://127.0.0.1:${closedPort}` },
        });
        expect(failed.code).not.toBe(0);
        expect(failed.code).not.toBe(124);
        expect(new TextDecoder().decode(failed.stdout)).toContain('fail');
        expect(performance.now() - started).toBeLessThan(30_000);
      } finally {
        await overlay.close();
      }
    },
    900_000,
  );

  it('builds and serves a custom-scoped workspace library through SSR, and ignores node_modules', async () => {
    expect(
      await run(['new', '--runtime', 'deno', 'shop', '--workspace', '--port', String(base)]),
    ).toBe(0);
    const ws = `${root}/shop`;
    // Exercise the upgrade of a root created before node_modules was ignored.
    await nodeFs.writeFile(`${ws}/.gitignore`, 'coverage/\n');
    expect(await run(['g', 'app', 'web', '--template', 'full-stack', '--dir', ws])).toBe(0);
    expect(await run(['g', 'library', 'shared', '--scope', 'custom', '--dir', ws])).toBe(0);
    const project = `${ws}/apps/web`;
    await useWorkspacePackages(project);
    await nodeFs.writeFile(
      `${project}/app/lib/workspace.server.ts`,
      "export { shared } from '@custom/shared';\n",
    );
    const routePath = `${project}/app/routes/_app/_index.tsx`;
    const route = await nodeFs.readFile(routePath, 'utf8');
    await nodeFs.writeFile(
      routePath,
      "import { shared } from '~/lib/workspace.server.ts';\n" +
        route.replace("session.get<string>('userEmail') ?? null", "shared('served-from-library')"),
    );

    const build = async () => {
      const result = await runProcess(denoBinary(), {
        args: ['task', 'build'],
        cwd: project,
        stdout: 'piped',
        stderr: 'piped',
      });
      return {
        code: result.code,
        output: new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr),
      };
    };
    // The server bundle loads the library from the workspace at runtime rather
    // than freezing a copy of it at build time. Before M111d the generated
    // externals rule was the only way Vite could resolve the library at all, and
    // a control removing it failed the build. A Deno workspace now links its
    // members into node_modules (`nodeModulesDir: "auto"`), so Vite resolves the
    // library and externalizes it by its node_modules default with or without
    // the rule (measured) — no control can tell those two apart any more.
    const serverBundle = async () =>
      await nodeFs.readFile(`${project}/build/server/index.js`, 'utf8');
    const built = await build();
    expect(built.code, built.output).toBe(0);
    expect(await serverBundle()).toMatch(/from ["']@custom\/shared["']/);
    await withGeneratedServer(
      project,
      async (origin) => {
        const response = await fetch(origin);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('shared: served-from-library');
      },
      base,
    );
    const git = async (args: string[]) =>
      await runProcess('git', {
        args,
        cwd: ws,
        stdout: 'piped',
        stderr: 'piped',
      });
    expect((await git(['init'])).code).toBe(0);
    const status = await git(['status', '--porcelain', '--untracked-files=all']);
    expect(status.code).toBe(0);
    expect(new TextDecoder().decode(status.stdout)).not.toContain('node_modules/');
  }, 900_000);

  it('is formatted and lints clean, like a scaffolded project', async () => {
    // M63 established this bar for `setu new <name>` and `scaffold-runs-e2e`
    // gates it there — but only there, so a workspace could be, and was, emitted
    // failing both while every gate stayed green. The offenders were CLI-owned
    // files the developer never wrote: the generated `scripts/dev.ts` (two empty
    // `catch` blocks, and lines past the width its own `fmt` config sets) and a
    // root README paragraph hand-wrapped to the wrong column.
    const ws = await twoMembers();

    for (const argv of [['fmt', '--check'], ['lint']]) {
      const { code, stdout, stderr } = await runProcess(denoBinary(), {
        args: argv,
        cwd: ws,
        stdout: 'piped',
        stderr: 'piped',
      });
      const decoder = new TextDecoder();
      expect(code, `${argv.join(' ')}: ${decoder.decode(stdout)}${decoder.decode(stderr)}`).toBe(0);
    }
  });

  // X2-4: a brand-new `--transport rabbitmq` workspace failed its own formatter
  // on FIVE files before anything was edited, while the identical scaffold on the
  // default `--transport http` was clean — so the defect was in the transport
  // renderer, and the gate above could not see it because it only ever used the
  // default. `setu generate command-handler` had the same defect independently.
  it('is formatted and lints clean with a BROKER transport, and after generating', async () => {
    expect(
      await run(['new', '--runtime', 'deno', 'acme', '--workspace', '--broker', 'rabbitmq']),
    ).toBe(0);
    const ws = `${root}/acme`;
    expect(await run(['g', 'app', 'orders', '--template', 'microservice', '--dir', ws])).toBe(0);

    /** Runs one Deno subcommand in the workspace and returns its outcome. */
    const check = async (argv: readonly string[]) => {
      const { code, stdout, stderr } = await runProcess(denoBinary(), {
        args: [...argv],
        cwd: ws,
        stdout: 'piped',
        stderr: 'piped',
      });
      const decoder = new TextDecoder();
      return { code, output: `${decoder.decode(stdout)}${decoder.decode(stderr)}` };
    };

    const scaffolded = await check(['fmt', '--check']);
    expect(scaffolded.code, scaffolded.output).toBe(0);

    // The generate half: the CQRS barrel rendered its array on one long line.
    expect(await run(['g', 'command-handler', 'place-order', '--dir', `${ws}/apps/orders`])).toBe(
      0,
    );
    const generated = await check(['fmt', '--check']);
    expect(generated.code, generated.output).toBe(0);

    const linted = await check(['lint']);
    expect(linted.code, linted.output).toBe(0);
  });

  // A member generated with --devtool wraps each plugin's options in a spread,
  // and the queue call's wrapped form overflows the width the project formats
  // at — the raw interpolation wrote it in a form `deno fmt` rewrites. The call
  // is laid out by the one renderer the devtool splice uses, at the list's own
  // indentation, so the member passes its workspace's own format check.
  it('passes deno fmt --check on a member generated with --devtool, for nats and redis', async () => {
    for (const broker of ['nats', 'redis'] as const) {
      const name = `devtool-${broker}`;
      expect(await run(['new', name, '--workspace', '--runtime', 'deno', '--broker', broker])).toBe(
        0,
      );
      const ws = `${root}/${name}`;
      expect(
        await run(['g', 'app', 'billing', '--template', 'microservice', '--devtool', '--dir', ws]),
      ).toBe(0);
      const { code, stdout, stderr } = await runProcess(denoBinary(), {
        args: ['fmt', '--check'],
        cwd: ws,
        stdout: 'piped',
        stderr: 'piped',
      });
      const decoder = new TextDecoder();
      expect(code, `${broker}: ${decoder.decode(stdout)}${decoder.decode(stderr)}`).toBe(0);
    }
  });

  // M138: a switch regenerates CLI-owned files only, so a workspace that was
  // formatted, linted and type-checked before `setu workspace broker` and
  // `setu workspace rpc` must still be after both — on the module, the configs
  // and the merged member manifests alike.
  it(
    'stays formatted, linted and type-checked across a broker and RPC switch',
    { timeout: 600_000 },
    async () => {
      expect(
        await run([
          'new',
          '--runtime',
          'deno',
          'acme',
          '--workspace',
          '--broker',
          'rabbitmq',
          '--port',
          String(base),
        ]),
      ).toBe(0);
      const ws = `${root}/acme`;
      expect(
        await run([
          'g',
          'app',
          'orders',
          '--template',
          'microservice',
          '--rpc',
          'grpc',
          '--dir',
          ws,
        ]),
      ).toBe(0);
      expect(await run(['g', 'app', 'api', '--template', 'rest', '--dir', ws])).toBe(0);

      const deno = async (argv: readonly string[]) => {
        const { code, stdout, stderr } = await runProcess(denoBinary(), {
          args: [...argv],
          cwd: ws,
          stdout: 'piped',
          stderr: 'piped',
        });
        const decoder = new TextDecoder();
        return { code, output: `${decoder.decode(stdout)}${decoder.decode(stderr)}` };
      };
      for (const argv of [['fmt', '--check'], ['lint']]) {
        const result = await deno(argv);
        expect(result.code, result.output).toBe(0);
      }

      expect(await run(['workspace', 'broker', 'redis', '--dir', ws]), err.join('\n')).toBe(0);
      expect(await run(['workspace', 'rpc', 'orders', 'http', '--dir', ws]), err.join('\n')).toBe(
        0,
      );
      expect(await run(['workspace', 'rpc', 'api', 'grpc', '--dir', ws]), err.join('\n')).toBe(0);

      for (const argv of [['fmt', '--check'], ['lint']]) {
        const result = await deno(argv);
        expect(result.code, result.output).toBe(0);
      }
      expect(await nodeFs.readFile(`${ws}/docker/compose.yaml`, 'utf8')).toContain(
        'image: redis:7',
      );
      const orders = await nodeFs.readFile(`${ws}/apps/orders/src/transport/index.ts`, 'utf8');
      expect(orders).toContain("broker: 'redis-streams'");
      expect(orders).not.toContain('GrpcPlugin');
      expect(await nodeFs.readFile(`${ws}/apps/api/src/transport/index.ts`, 'utf8')).toContain(
        'GrpcPlugin({ ...options.grpc })',
      );

      const sources: string[] = [];
      for (const member of ['orders', 'api']) {
        const project = `${ws}/apps/${member}`;
        await useWorkspacePackages(project);
        sources.push(
          `${project}/main.ts`,
          `${project}/setu.config.ts`,
          `${project}/src/transport/index.ts`,
        );
      }
      const checked = await deno(['check', '--node-modules-dir=none', ...sources]);
      expect(checked.output).not.toContain('SyntaxError');
      expect(checked.code, checked.output).toBe(0);
    },
  );

  // The gate the one above could not be. It generated exactly ONE artifact, of the
  // one family that had been fixed — and a barrel only overflows once it lists
  // enough names, so a single-artifact check can never see the defect it exists
  // for. Measured with three artifacts per family: the plugins barrel rendered a
  // 123-column declaration and the CQRS, events and middleware barrels rendered
  // 103-112-column IMPORT lines, so a project failed its own `deno fmt --check`
  // on three files the CLI had just written. X2-4 exactly, in the milestone that
  // claimed to have removed it as a class.
  //
  // Three is the smallest count that overflows a typical declaration, and every
  // family is swept because the width was a per-caller guess: six of the eight
  // call sites never overrode the default.
  it('stays formatted after generating THREE artifacts of every family', async () => {
    expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'microservice'])).toBe(0);
    const project = `${root}/shop`;

    const families = [
      'plugin',
      'service',
      'metric',
      'health-indicator',
      'command-handler',
      'query-handler',
      'event-handler',
      'middleware',
      'route',
    ] as const;

    // Names long enough to be ordinary rather than adversarial — the defect does
    // not need a hostile name, only a real one.
    for (const name of ['payment-gateway', 'user-directory', 'order-archive']) {
      for (const family of families) {
        expect(await run(['g', family, name, '--dir', project]), `${family} ${name}`).toBe(0);
      }
    }

    // The gated families too. `ws-route` and `sse` emitted lines past the width
    // on every name and survived because this sweep never installed the plugins
    // that unlock them. Each name is prefixed with its family: `ws-route` and
    // `plugin` share `src/plugins/`, and `sse` and `route` share a registrar name.
    for (const pkg of ['websocket', 'sse', 'auth', 'database']) {
      expect(await run(['add', pkg, '--dir', project]), pkg).toBe(0);
    }
    for (const name of ['payment-gateway', 'user-directory', 'order-archive']) {
      for (const family of ['ws-route', 'sse', 'guard', 'job', 'migration']) {
        const artifact = `${family}-${name}`;
        expect(await run(['g', family, artifact, '--dir', project]), artifact).toBe(0);
      }
    }

    const formatted = await runProcess(denoBinary(), {
      args: ['fmt', '--check'],
      cwd: project,
      stdout: 'piped',
      stderr: 'piped',
    });
    const decoder = new TextDecoder();
    expect(
      formatted.code,
      `${decoder.decode(formatted.stdout)}${decoder.decode(formatted.stderr)}`,
    ).toBe(0);

    // Belt and braces on the property itself, so a future `fmt` default that
    // tolerated a long line could not silently retire this check.
    for (const family of ['plugins', 'services', 'metrics', 'health', 'cqrs', 'events']) {
      const barrel = await nodeFs
        .readFile(`${project}/src/${family}/index.ts`, 'utf8')
        .catch(() => '');
      for (const line of barrel.split('\n')) {
        expect(line.length, `${family}/index.ts: ${line}`).toBeLessThanOrEqual(100);
      }
    }
  });

  it('creates a root whose files exist on disk', async () => {
    expect(await run(['new', '--runtime', 'deno', 'acme', '--workspace'])).toBe(0);
    for (const name of ['deno.json', WORKSPACE_MANIFEST, 'README.md', '.gitignore']) {
      expect((await nodeFs.stat(`${root}/acme/${name}`)).isFile()).toBe(true);
    }
  });

  it('records both members with distinct ports', async () => {
    const ws = await twoMembers();
    const manifest = JSON.parse(await nodeFs.readFile(`${ws}/${WORKSPACE_MANIFEST}`, 'utf8')) as {
      members: { name: string; port: number }[];
    };
    // `healthProbes` records what the Kubernetes renderer cannot otherwise know:
    // both were generated with `--template microservice`, which reaches
    // HealthPlugin, so both get httpGet probes rather than tcpSocket (X2-7). Each member also records
    // its own inspector port from the development range, basePort + 2000 (M131c X87-6).
    expect(manifest.members).toEqual([
      {
        name: 'orders',
        port: base,
        inspectPort: base + 2000,
        healthProbes: true,
        metricsEndpoint: true,
      },
      {
        name: 'billing',
        port: base + 1,
        inspectPort: base + 2001,
        healthProbes: true,
        metricsEndpoint: true,
      },
    ]);
  });

  it('refuses to add a member while the manifest names a deleted member', async () => {
    const ws = await twoMembers();
    await nodeFs.rm(`${ws}/apps/billing`, { recursive: true });
    const manifestBefore = await nodeFs.readFile(`${ws}/${WORKSPACE_MANIFEST}`, 'utf8');

    expect(await run(['g', 'app', 'shipping', '--template', 'microservice', '--dir', ws])).toBe(1);
    await expect(nodeFs.stat(`${ws}/apps/billing`)).rejects.toThrow();
    await expect(nodeFs.stat(`${ws}/apps/shipping`)).rejects.toThrow();
    expect(await nodeFs.readFile(`${ws}/${WORKSPACE_MANIFEST}`, 'utf8')).toBe(manifestBefore);
    expect(err.join('\n')).toContain('billing');
    expect(err.join('\n')).toContain('Remove');
  });

  it('gives each member the other address', async () => {
    const ws = await twoMembers();
    const orders = await nodeFs.readFile(`${ws}/apps/orders/${DISCOVERY_MODULE}`, 'utf8');
    const billing = await nodeFs.readFile(`${ws}/apps/billing/${DISCOVERY_MODULE}`, 'utf8');
    expect(orders).toContain("host: process.env.BILLING_HOST || '127.0.0.1'");
    expect(orders).toContain(`port: ${base + 1},`);
    expect(billing).toContain("host: process.env.ORDERS_HOST || '127.0.0.1'");
    expect(billing).toContain(`port: ${base},`);
  });

  it('reallocates occupied ports across the manifest and every generated artifact', async () => {
    const ws = await twoMembers();
    const code = await runCli(['workspace', 'ports', '--reallocate', '--dir', ws], {
      fs,
      cwd: root,
      now: () => runtime.now(),
      log: (message) => out.push(message),
      error: (message) => err.push(message),
      // The first and third candidates are occupied by unrelated local work;
      // the planner must preserve member order while finding the next two.
      portAvailable: (port) => Promise.resolve(port !== base && port !== base + 2),
    });

    expect(code).toBe(0);
    const manifest = await nodeFs.readFile(`${ws}/${WORKSPACE_MANIFEST}`, 'utf8');
    expect(manifest).toContain(`"port": ${base + 1}`);
    expect(manifest).toContain(`"port": ${base + 3}`);
    expect(await nodeFs.readFile(`${ws}/apps/orders/${DISCOVERY_MODULE}`, 'utf8')).toContain(
      `port: ${base + 3}`,
    );
    expect(await nodeFs.readFile(`${ws}/docker/compose.yaml`, 'utf8')).toContain(`${base + 1}:`);
    expect(await nodeFs.readFile(`${ws}/k8s/members.yaml`, 'utf8')).toContain(
      `containerPort: ${base + 3}`,
    );
  });

  it('gives every member the start task the root dev task runs', async () => {
    const ws = await twoMembers();
    const root = JSON.parse(await nodeFs.readFile(`${ws}/deno.json`, 'utf8')) as {
      tasks?: Record<string, string>;
    };
    // The scoped `--allow-env` is how the runner reads the three credential
    // variables it forwards; `--allow-net` stays UNSCOPED, because an
    // allowlist governs outbound as well as bind on Deno. The names themselves
    // are pinned by unit/dev-runner-grant.test.ts.
    expect(root.tasks?.['dev']).toBe(
      'deno run --allow-read --allow-run --allow-net ' +
        '--allow-env=SETU_DEVTOOL_SESSION_ID,SETU_DEVTOOL_SESSION_KEY,SETU_DEVTOOL_MEMBER ' +
        'scripts/dev.ts',
    );
    for (const member of ['orders', 'billing']) {
      const manifest = JSON.parse(
        await nodeFs.readFile(`${ws}/apps/${member}/deno.json`, 'utf8'),
      ) as { tasks?: Record<string, string> };
      expect(manifest.tasks?.['start']).toContain('main.ts');
    }
  });

  // M95a: the generated Dockerfile was the one artifact no gate built — the
  // repository's own was exercised by check:deploy, the GENERATED one by
  // nobody, and the flag that keeps a read-only root filesystem from crashing
  // the start lives in its emitted text. Read, not run: the image-level proof
  // is `check:deploy --generated`, which needs Docker; this one needs nothing.
  it('emits a Dockerfile whose start survives the generated read-only posture', async () => {
    const ws = await twoMembers();
    const dockerfilePath = `${ws}/docker/Dockerfile`;
    expect(await nodeFs.readFile(dockerfilePath, 'utf8')).toContain('"run", "--frozen"');

    // The file is emitted `managed`, so regeneration re-renders it — an
    // existing workspace picks the change up on its next `generate app` with
    // no migration step.
    expect(await run(['g', 'app', 'shipping', '--template', 'microservice', '--dir', ws])).toBe(0);
    expect(await nodeFs.readFile(dockerfilePath, 'utf8')).toContain('"run", "--frozen"');
  });

  it('does not start a dependent until its prerequisite answers /ready', async () => {
    expect(
      await run(['new', '--runtime', 'deno', 'acme', '--workspace', '--port', String(base)]),
    ).toBe(0);
    const ws = `${root}/acme`;
    expect(await run(['g', 'app', 'orders', '--template', 'microservice', '--dir', ws])).toBe(0);
    expect(
      await run([
        'g',
        'app',
        'billing',
        '--template',
        'microservice',
        '--depends-on',
        'orders',
        '--dir',
        ws,
      ]),
    ).toBe(0);
    for (const member of ['orders', 'billing']) await useWorkspacePackages(`${ws}/apps/${member}`);

    // Initialize npm dependencies before timing service ordering. A cold local
    // node_modules tree can otherwise exhaust the readiness window before boot.
    const installed = await runProcess(denoBinary(), {
      args: ['install'],
      cwd: ws,
      stdout: 'piped',
      stderr: 'piped',
    });
    expect(
      installed.code,
      new TextDecoder().decode(installed.stdout) + new TextDecoder().decode(installed.stderr),
    ).toBe(0);

    const ordersMain = `${ws}/apps/orders/main.ts`;
    const original = await nodeFs.readFile(ordersMain, 'utf8');
    await nodeFs.writeFile(
      ordersMain,
      original.replace(
        'const app = await createApp();',
        'await new Promise((resolve) => setTimeout(resolve, 800));\nconst app = await createApp();',
      ),
    );

    const dev = spawnProcess(denoBinary(), {
      args: ['task', 'dev'],
      cwd: ws,
      stdout: 'piped',
      stderr: 'piped',
    });
    const stdout = new Response(dev.stdout).text();
    const stderr = new Response(dev.stderr).text();
    try {
      await new Promise((resolve) => setTimeout(resolve, 250));
      await expect(fetch(`http://127.0.0.1:${base + 1}/ready`)).rejects.toThrow();

      let ready = false;
      for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
        try {
          ready = (await fetch(`http://127.0.0.1:${base + 1}/ready`)).ok;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      if (!ready) {
        try {
          dev.kill('SIGTERM');
        } catch {
          // The runner already exited; the captured output below explains why.
        }
        await dev.status;
        throw new Error(
          `Workspace dev runner did not start billing:\n${await stdout}\n${await stderr}`,
        );
      }
    } finally {
      try {
        dev.kill('SIGTERM');
      } catch {
        // A startup failure already terminated the runner; its captured streams
        // below still need releasing so Deno's resource sanitizer can finish.
      }
      await dev.status;
      await stdout;
      await stderr;
    }
  });

  // Two things at once, and the second is what makes it a workspace test rather
  // than a type check. A member's `args` string, its generated map, and its
  // config's local import are rendered source nothing else validates — and the
  // check is run from the workspace ROOT with NO `--config`, while every
  // framework pin lives in the MEMBER manifests. It can only resolve if Deno
  // discovered the root's glob and applied each member's own config to the files
  // inside it.
  it('type-checks both members from the workspace root, through the glob', async () => {
    const ws = await twoMembers();
    const sources: string[] = [];
    for (const member of ['orders', 'billing']) {
      const project = `${ws}/apps/${member}`;
      await useWorkspacePackages(project);
      sources.push(
        `${project}/main.ts`,
        `${project}/setu.config.ts`,
        `${project}/${DISCOVERY_MODULE}`,
      );
    }

    const command = () =>
      runProcess(denoBinary(), {
        args: ['check', '--node-modules-dir=none', ...sources],
        cwd: ws,
        stdout: 'piped',
        stderr: 'piped',
      });
    const { code, stderr } = await command();
    const text = new TextDecoder().decode(stderr);
    expect(text).not.toContain('SyntaxError');
    expect(code).toBe(0);
  });

  // The styled member: `generate app` honours `--style` in a workspace, and the
  // member composes the microservice recipe with the decorator and DI pair while
  // the workspace transport overlay rewrites its broker and queue wirings. The
  // check runs from the root through the glob, so the composed config must
  // resolve every `@setu-ts/*` pin from the member's own manifest.
  it('type-checks a class-based member in a broker workspace, from the root', async () => {
    expect(
      await run([
        'new',
        '--runtime',
        'deno',
        'acme',
        '--workspace',
        '--broker',
        'rabbitmq',
        '--port',
        String(base),
      ]),
    ).toBe(0);
    const ws = `${root}/acme`;
    expect(
      await run([
        'g',
        'app',
        'orders',
        '--template',
        'microservice',
        '--style',
        'class-based',
        '--dir',
        ws,
      ]),
    ).toBe(0);

    const project = `${ws}/apps/orders`;
    await useWorkspacePackages(project);

    // The member is the styled host: it registers the decorator and DI pair.
    const config = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');
    expect(config).toContain('DecoratorPlugin');
    expect(config).toContain('DiPlugin');
    // The broker reached the styled member through its transport module (M138).
    expect(config).toContain('MessagingPlugin(messagingOptions())');
    expect(await nodeFs.readFile(`${project}/src/transport/index.ts`, 'utf8')).toContain(
      'rabbitmq',
    );

    const sources = [
      `${project}/main.ts`,
      `${project}/setu.config.ts`,
      `${project}/${DISCOVERY_MODULE}`,
    ];
    const command = () =>
      runProcess(denoBinary(), {
        args: ['check', '--node-modules-dir=none', ...sources],
        cwd: ws,
        stdout: 'piped',
        stderr: 'piped',
      });
    const { code, stderr } = await command();
    const text = new TextDecoder().decode(stderr);
    expect(text).not.toContain('SyntaxError');
    expect(code, text).toBe(0);

    const formatted = await runProcess(denoBinary(), {
      args: ['fmt', '--check'],
      cwd: ws,
      stdout: 'piped',
      stderr: 'piped',
    });
    const decoder = new TextDecoder();
    expect(
      formatted.code,
      decoder.decode(formatted.stdout) + decoder.decode(formatted.stderr),
    ).toBe(0);
  });

  // The FIRST member's map is `{}`, and an empty object literal reaching a
  // `Readonly<Record<string, readonly StaticServiceDefinition[]>>` parameter is
  // exactly the shape no unit test can check — the two-member case above never
  // exercises it, because by then both maps have an entry.
  it('type-checks a lone member, whose map is empty', async () => {
    expect(
      await run(['new', '--runtime', 'deno', 'solo', '--workspace', '--port', String(base)]),
    ).toBe(0);
    const ws = `${root}/solo`;
    expect(await run(['g', 'app', 'orders', '--template', 'microservice', '--dir', ws])).toBe(0);

    const project = `${ws}/apps/orders`;
    expect(await nodeFs.readFile(`${project}/${DISCOVERY_MODULE}`, 'utf8')).toContain(
      'export const SERVICE_ENDPOINTS = {};',
    );

    await useWorkspacePackages(project);
    const { code, stderr } = await denoCheck(project, [
      `${project}/main.ts`,
      `${project}/setu.config.ts`,
    ]);
    expect(stderr).not.toContain('SyntaxError');
    expect(code, stderr).toBe(0);
  });

  // A frontend member was refused outright until its one real blocker was
  // measured: its Vite build needs `node_modules`, and Deno accepts
  // `nodeModulesDir` only in the workspace ROOT. With the root declaring it, a
  // real `react-router build` works inside a member. denoCheck now builds the
  // frontend before checking main.ts, whose production entry imports that build.
  // The install and frontend build have the same budget as the full-stack
  // scaffold check task; no server boot timeout is increased.
  it(
    'adds a full-stack member and enables node_modules at the root',
    { timeout: 900_000 },
    async () => {
      expect(
        await run(['new', '--runtime', 'deno', 'shop', '--workspace', '--port', String(base)]),
      ).toBe(0);
      const ws = `${root}/shop`;
      expect(await run(['g', 'app', 'web', '--template', 'full-stack', '--dir', ws])).toBe(0);

      const rootManifest = JSON.parse(await nodeFs.readFile(`${ws}/deno.json`, 'utf8')) as {
        nodeModulesDir?: string;
        workspace?: string[];
        tasks?: Record<string, string>;
      };
      expect(rootManifest.nodeModulesDir).toBe('auto');
      // The merge keeps what the root already declared: a regenerated root would
      // drop the globs that make it a workspace at all.
      expect(rootManifest.workspace).toEqual(['./apps/*', './libs/*']);
      expect(rootManifest.tasks?.['dev']).toBe(
        'deno run --allow-read --allow-run --allow-net ' +
          '--allow-env=SETU_DEVTOOL_SESSION_ID,SETU_DEVTOOL_SESSION_KEY,SETU_DEVTOOL_MEMBER ' +
          'scripts/dev.ts',
      );

      // The route whose absence made `/` a blank 200 in every scaffolded
      // full-stack project. Asserted as a file because proving it functionally
      // needs the real build.
      const project = `${ws}/apps/web`;
      expect((await nodeFs.stat(`${project}/app/routes/_app/_index.tsx`)).isFile()).toBe(true);

      await useWorkspacePackages(project);
      const { code, stderr } = await denoCheck(project, [
        `${project}/main.ts`,
        `${project}/setu.config.ts`,
        `${project}/app/lib/load-context.ts`,
      ]);
      expect(stderr).not.toContain('SyntaxError');
      expect(code, stderr).toBe(0);
    },
  );

  it('type-checks a full-stack grpc member', { timeout: 900_000 }, async () => {
    expect(await run(['new', '--runtime', 'deno', 'shop', '--workspace'])).toBe(0);
    const ws = `${root}/shop`;
    expect(
      await run(['g', 'app', 'web', '--template', 'full-stack', '--rpc', 'grpc', '--dir', ws]),
    ).toBe(0);

    const project = `${ws}/apps/web`;
    const config = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');
    expect(config).toContain('for (const plugin of transportPlugins()) app.register(plugin);');
    expect(config).toContain("csrf: { signInPage: '/login', exclude: [...csrfExclusions()] },");
    const module = await nodeFs.readFile(`${project}/src/transport/index.ts`, 'utf8');
    expect(module).toContain(
      "import { GrpcPlugin, type GrpcPluginOptions } from '@setu-ts/grpc-plugin';",
    );
    expect(module).toContain("new RegExp('^/web\\\\.v1\\\\.[A-Za-z_]\\\\w*/[A-Za-z_]\\\\w*$')");

    await useWorkspacePackages(project);
    const { code, stderr } = await denoCheck(project, [
      `${project}/main.ts`,
      `${project}/setu.config.ts`,
      `${project}/app/lib/load-context.ts`,
    ]);
    expect(stderr).not.toContain('SyntaxError');
    expect(code, stderr).toBe(0);

    // M138: switching the member to HTTP and the workspace to Redis regenerates
    // its module, and the starter-composed config still type-checks against it.
    expect(await run(['workspace', 'rpc', 'web', 'http', '--dir', ws]), err.join('\n')).toBe(0);
    expect(await run(['workspace', 'broker', 'redis', '--dir', ws]), err.join('\n')).toBe(0);
    await useWorkspacePackages(project);
    const switched = await denoCheck(project, [
      `${project}/main.ts`,
      `${project}/setu.config.ts`,
      `${project}/app/lib/load-context.ts`,
    ]);
    expect(switched.stderr).not.toContain('SyntaxError');
    expect(switched.code, switched.stderr).toBe(0);
  });

  // The whole claim of a library member is that it needs NO wiring: a Deno
  // workspace resolves a member by its declared name, so a sibling importing
  // `@acme/shared` resolves with no entry in its own import map and none in the
  // root's. Nothing but a real type-check of a member that imports one can prove
  // that — a unit test can only assert the manifest fields.
  it('lets a member import a generated library by name, with no import map entry', async () => {
    const ws = await twoMembers();
    expect(await run(['g', 'library', 'shared', '--dir', ws])).toBe(0);

    const project = `${ws}/apps/orders`;
    // The member's own manifest is NOT touched by the library command, which is
    // exactly what makes this test meaningful.
    const before = await nodeFs.readFile(`${project}/deno.json`, 'utf8');
    expect(before).not.toContain('@acme/shared');

    // A module in the member that imports the library and uses its export.
    await nodeFs.writeFile(
      `${project}/src/uses-library.ts`,
      `import { shared } from '@acme/shared';\n\n` +
        `export const describeIt = (): string => shared('orders');\n`,
    );

    await useWorkspacePackages(project);
    const { code, stderr } = await denoCheck(project, [`${project}/src/uses-library.ts`]);
    expect(stderr).not.toContain('Relative import path');
    expect(code).toBe(0);
  });

  // A member is a project like any other: `setu generate` reads ITS manifest,
  // so functional module output has to work inside one too.
  it('generates a functional module inside a member', async () => {
    const ws = await twoMembers();
    expect(
      await run(['g', 'module', 'invoice', '--dir', `${ws}/apps/billing`, '--adopt-controllers']),
    ).toBe(0);
    expect(
      (await nodeFs.stat(`${ws}/apps/billing/src/modules/invoice/invoice.controller.ts`)).isFile(),
    ).toBe(true);
  });

  it('resolves and calls a sibling through the discovery capability', async () => {
    const ws = await twoMembers();
    for (const member of ['orders', 'billing']) {
      await useWorkspacePackages(`${ws}/apps/${member}`);
    }

    // `billing` is a real server on the port the CLI allocated it, started
    // through its own generated entry — so the port under test is the one the
    // member actually binds, not one this test chose.
    const server = spawnProcess(denoBinary(), {
      args: ['run', '-A', '--node-modules-dir=none', 'main.ts'],
      cwd: `${ws}/apps/billing`,
      stdout: 'piped',
      stderr: 'piped',
    });

    // ONE teardown path, idempotent, reached from both the failure and the
    // success route. It returns what the sibling printed, so a failure can name
    // it.
    //
    // Two defects this replaces, both observed in a full sequential run on
    // 2026-09-19. `kill()` on an already-terminated child THROWS, and a throw
    // from a `finally` replaces the in-flight exception — so when `billing`
    // exited on its own, the reported failure was `TypeError: Child process has
    // already terminated` and the assertion failure that actually mattered was
    // discarded. `workspace-mesh-e2e.test.ts` already carries this guard at its
    // three spawn sites; this was the instance that missed it. And `billing`'s
    // streams were piped and then cancelled unread, so even with the guard a
    // dead sibling surfaced only as a non-200 from the probe, naming neither the
    // peer nor the reason. Reading both to completion also releases the
    // subprocess resource, which is what the cancels were there for.
    let drained: { out: string; err: string } | null = null;
    const shutdown = async (): Promise<{ out: string; err: string }> => {
      if (drained !== null) return drained;
      try {
        server.kill();
      } catch {
        // Already exited; its status and streams still need draining.
      }
      await server.status;
      const [out, err] = await Promise.all([
        new Response(server.stdout).text(),
        new Response(server.stderr).text(),
      ]);
      drained = { out, err };
      return drained;
    };

    try {
      const result = await bootAndProbe(`${ws}/apps/orders`, RESOLVE_PROBE);

      expect(result['instances']).toEqual([{ host: '127.0.0.1', port: base + 1 }]);
      expect(result['url']).toBe(`http://127.0.0.1:${base + 1}/`);
      // The map excludes the member itself, so its own name resolves to nothing.
      expect(result['self']).toEqual([]);
      // The request arrived: the generated map and the sibling's binding agree.
      expect(result['status']).toBe(200);
      expect(String(result['body'])).toContain('Hello, World!');
    } catch (error) {
      // The shutdown is itself guarded, because a throw from here would replace
      // this assertion failure with a teardown error — which is the exact defect
      // this whole teardown was rewritten to remove, and it would have been
      // reintroduced inside the fix for it. `new Response(stream).text()` throws
      // on an already-disturbed stream, so the path is reachable.
      let sibling = "  (sibling 'billing' output unavailable — its teardown failed)";
      try {
        const { out, err } = await shutdown();
        sibling =
          `--- sibling 'billing' (expected on port ${base + 1}) stdout ---\n${out}\n` +
          `--- sibling 'billing' stderr ---\n${err}`;
      } catch (teardown) {
        sibling += `\n  teardown: ${(teardown as Error).message}`;
      }
      throw new Error(`${(error as Error).message}\n\n${sibling}`, { cause: error });
    } finally {
      await shutdown();
    }
  });
});
