import { VERSION } from '../../src/version.ts';
import { runCli } from '../../src/cli.ts';
import { describe, expect, it, vi } from 'vitest';
import * as templates from '../../src/templates/registry.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';

it('records generated secrets only for the template that generates them', async () => {
  const h = harness([], 3000, 'memory', undefined, 'node');
  await h.fs.writeFile(
    '/ws/README.md',
    new TextEncoder().encode(
      'custom intro\n<!-- setu:transport -->\nold transport\n<!-- /setu:transport -->\ncustom footer',
    ),
  );
  expect(await h.run(['app', 'web', '--template', 'full-stack']), h.err.text()).toBe(0);
  expect(await h.run(['app', 'api', '--template', 'rest']), h.err.text()).toBe(0);
  const members = JSON.parse(h.fs.read('/ws/setu.workspace.json')).members;
  expect(members[0].generatedSecrets).toEqual(['SESSION_SECRET']);
  expect(members[1].generatedSecrets).toBeUndefined();
  expect(h.fs.read('/ws/docker/compose.yaml')).toContain('WEB_SESSION_SECRET:?');
  const readme = h.fs.read('/ws/README.md');
  expect(readme).toContain('export WEB_SESSION_SECRET="$(openssl rand -hex 32)"');
  expect(readme).toContain('custom intro');
  expect(readme).toContain('custom footer');
  const operator = h.fs.read('/ws/k8s/secrets/web/.env');
  // The secret line, then the template-declared empty keys with comments above
  // each, in template order (§3.15).
  const secretLine = operator.split('\n').find((line) => line.startsWith('SESSION_SECRET='));
  expect(secretLine).toMatch(/^SESSION_SECRET=[a-f0-9]{64}$/);
  expect(operator).toMatch(/# [^\n]+\nTRUSTED_PROXIES=\n/);
  expect(operator).toMatch(/# [^\n]+\nTRUST_FORWARDED_HOST=\n/);
  expect(operator).toContain('TRUSTED_PROXIES=\n');
  expect(operator).toContain('TRUST_FORWARDED_HOST=\n');
  const value = secretLine!.split('=')[1]!;
  expect(h.out.text().includes(value) || h.err.text().includes(value)).toBe(false);
  expect(h.fs.read('/ws/apps/web/.env').includes(value)).toBe(false);
  expect(h.fs.has('/ws/k8s/secrets/api/.env')).toBe(false);
});

it.each([false, true])(
  'preserves an existing operator key when adding a member (dry run %s)',
  async (dry) => {
    const h = harness([], 3000, 'memory', undefined, 'node');
    const path = '/ws/k8s/secrets/web/.env';
    const before = '# keep\nSESSION_SECRET=operator-owned\n';
    await h.fs.writeFile(path, new TextEncoder().encode(before));
    const writes = h.fs.projectWrites.length;
    expect(
      await h.run(['app', 'web', '--template', 'full-stack', ...(dry ? ['--dry-run'] : [])]),
      h.err.text(),
    ).toBe(0);
    const kept = before.split('\n').filter((line) => line !== '');
    if (dry) {
      expect(h.fs.read(path) === before).toBe(true);
      expect(h.fs.projectWrites).toHaveLength(writes);
    } else {
      // The existing key is byte for byte; the missing declared empty keys are
      // appended below it (§3.15).
      const declared = (FULL_STACK_TEMPLATE.manifest?.envVariables ?? []).filter(
        (variable) => variable.generated !== 'secret' && variable.develop === '',
      );
      const expected =
        before +
        declared.map((variable) => `# ${variable.description}\n${variable.name}=\n`).join('');
      expect(h.fs.read(path) === expected).toBe(true);
      for (const line of kept) expect(h.fs.read(path)).toContain(line);
      // The existing value is never printed.
      expect(h.out.text().includes('operator-owned')).toBe(false);
      expect(h.out.text()).toContain('Operator secrets for web:');
    }
  },
);

it('refuses an operator path through a link before writing the member', async () => {
  const h = harness([], 3000, 'memory', undefined, 'node');
  const original = h.fs.realPath!.bind(h.fs);
  h.fs.realPath = (path) =>
    path.startsWith('/ws/k8s')
      ? Promise.resolve(path.replace('/ws/k8s', '/outside'))
      : original(path);
  const writes = h.fs.projectWrites.length;
  expect(await h.run(['app', 'web', '--template', 'full-stack'])).toBe(1);
  expect(h.err.text()).toContain('link');
  expect(h.fs.projectWrites).toHaveLength(writes);
});

it('L3 refuses Workers workspace members without allocating ports or printing edit notes', async () => {
  const h = harness([], 3000, 'memory', undefined, 'cloudflare-workers');
  const before = h.fs.read('/ws/setu.workspace.json');
  const writes = h.fs.projectWrites.length;
  expect(await h.run(['app', 'worker', '--template', 'full-stack'])).toBe(1);
  expect(h.fs.read('/ws/setu.workspace.json')).toBe(before);
  expect(h.fs.projectWrites).toHaveLength(writes);
  expect(h.out.text() + h.err.text()).not.toMatch(/start:debug|development port lines/);
});

it('L5 allocates Vite from the resolved template dev entry rather than its flag spelling', async () => {
  const original = templates.getTemplate;
  const mock = vi
    .spyOn(templates, 'getTemplate')
    .mockImplementation((name) => (name === 'web-alias' ? FULL_STACK_TEMPLATE : original(name)));
  try {
    const h = harness([], 3000, 'memory', undefined, 'node');
    expect(await h.run(['app', 'web', '--template', 'web-alias']), h.err.text()).toBe(0);
    expect(JSON.parse(h.fs.read('/ws/setu.workspace.json')).members[0]).toMatchObject({
      inspectPort: 5000,
      vitePort: 5001,
    });
    expect(h.fs.read('/ws/apps/web/src/discovery/services.ts')).toContain(
      'export const VITE_PORT = 5001;',
    );
  } finally {
    mock.mockRestore();
  }
});
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runAppCommand } from '../../src/commands/app.ts';
import {
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
  type WorkspaceMember,
} from '../../src/workspace/manifest.ts';
import { DISCOVERY_MODULE } from '../../src/workspace/discovery-module.ts';
import { ROOT_MANIFEST } from '../../src/workspace/root-manifest.ts';
import {
  workspaceProfile,
  type WorkspaceRuntimeProfile,
} from '../../src/workspace/runtime-profile.ts';
import type { BrokerName } from '../../src/workspace/transport.ts';
import type { TargetRuntime } from '../../src/constants.ts';
import type { PortProbe } from '../../src/workspace/port-probe.ts';
import { TELEMETRY_PRELOAD_CONTENTS } from '../../src/templates/telemetry-preload.ts';

it('X87-2 X87-6 allocates distinct inspector and Vite ports for generated members', async () => {
  const h = harness([], 3000, 'memory', undefined, 'node');
  expect(await h.run(['app', 'one', '--template', 'full-stack']), h.err.text()).toBe(0);
  expect(await h.run(['app', 'two', '--template', 'full-stack']), h.err.text()).toBe(0);
  const manifest = JSON.parse(h.fs.read('/ws/setu.workspace.json'));
  expect(
    manifest.members.map((member: { inspectPort: number; vitePort: number }) => [
      member.inspectPort,
      member.vitePort,
    ]),
  ).toEqual([
    [5000, 5001],
    [5002, 5003],
  ]);
  expect(h.fs.read('/ws/apps/two/dev.ts')).toContain('const port = SERVICE_PORT;');
  expect(h.fs.read('/ws/apps/two/src/discovery/services.ts')).toContain(
    'export const VITE_PORT = 5003;',
  );
  expect(JSON.parse(h.fs.read('/ws/apps/two/package.json')).scripts['start:debug']).toContain(
    '--inspect=127.0.0.1:5002',
  );
});

describe('Node workspace devtool scaffold', () => {
  it('writes only the member npm manifest and uses the Node runner and dev script', async () => {
    const h = harness([], 3000, 'memory', undefined, 'node');
    const rootBefore = h.fs.read('/ws/package.json');
    expect(await h.run(['app', 'a', '--devtool']), h.err.text()).toBe(0);
    const member = JSON.parse(h.fs.read('/ws/apps/a/package.json'));
    expect(member.scripts.dev).toBe(
      'tsx --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local main.dev.ts',
    );
    expect(member.devDependencies['@setu-ts/diagnostics-plugin']).toBeDefined();
    expect(member.dependencies['@setu-ts/diagnostics-plugin']).toBeUndefined();
    expect(h.fs.read('/ws/package.json')).toBe(rootBefore);
    expect(h.fs.projectWrites).not.toContain('/ws/package.json');
    expect(h.fs.read('/ws/scripts/dev.mjs')).toContain('SETU_DEVTOOL_MEMBER');
    expect(h.fs.read('/ws/apps/a/main.dev.ts')).toContain('npx @setu-ts/cli@');
    expect(h.out.text()).toContain('cd apps/a && npm run start:dev');
    expect(h.out.text()).toContain(
      'With the devtool, from the workspace root: SETU_DEVTOOL_MEMBER=a npm run dev',
    );
  });
});

interface Harness {
  readonly fs: FakeFs;
  readonly out: ReturnType<typeof createRecorder>;
  readonly err: ReturnType<typeof createRecorder>;
  run(argv: readonly string[]): Promise<number>;
  dispatch(argv: readonly string[]): Promise<number>;
}

/**
 * The script block a root manifest of this shape declares.
 *
 * Deno spells it `tasks` and npm spells it `scripts`, and the existing tests
 * assert the Deno one survives a one-key merge.
 *
 * @param profile - The workspace's runtime profile
 * @returns The block to spread into the seeded root
 */
function tasksFor(profile: WorkspaceRuntimeProfile): Record<string, unknown> {
  const dev = { dev: profile.runAll };
  return profile.manifestKind === 'deno' ? { tasks: dev } : { scripts: dev, private: true };
}

/**
 * Builds a harness over a workspace holding the given members.
 *
 * The argv it takes starts at the `app` verb, exactly as `generate` hands it
 * over, so `positionals[1]` is the member name.
 *
 * @param members - Members already in the workspace, or `undefined` for no
 * workspace at all
 * @param basePort - The workspace's base port
 * @param transport - The workspace's transport
 * @param root - The root manifest contents, when the default will not do
 * @param runtime - The workspace's runtime, which decides the root's filename
 * @returns The harness
 */
function harness(
  members?: readonly WorkspaceMember[],
  basePort = 3000,
  transport: BrokerName = 'memory',
  root?: string,
  runtime: TargetRuntime = 'deno',
  portAvailable?: PortProbe,
): Harness {
  const seed: Record<string, string> = {};
  if (members !== undefined) {
    seed[`/ws/${WORKSPACE_MANIFEST}`] = renderWorkspaceManifest({
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime,
      basePort,
      broker: transport,
      members,
    });
    // A real workspace root has this, and leaving it out made a refusal pass for
    // the wrong reason: the full-stack case was asserted to fail on
    // `nodeModulesDir`, and with no root manifest to read it failed because the
    // file was missing rather than because of anything the template needed.
    //
    // Its FILENAME comes from the profile for the same reason: an npm workspace's
    // root is `package.json`, and seeding a `deno.json` there would reproduce that
    // same wrong-reason pass in the other direction.
    const profile = workspaceProfile(runtime);
    seed[`/ws/${profile.rootManifestFile}`] =
      root ??
      `${JSON.stringify(
        { [profile.globKey]: [profile.memberGlob('apps')], ...tasksFor(profile) },
        null,
        2,
      )}\n`;
    for (const member of members) {
      seed[`/ws/apps/${member.name}/.setu-member`] = '';
    }
  }
  const fs = createFakeFs(seed);
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    dispatch: (argv) =>
      runCli(['g', ...argv], { fs, cwd: '/ws', now: () => 0, log: out.sink, error: err.sink }),
    run: (argv) =>
      runAppCommand(parseArgs(argv), {
        fs,
        dir: '/ws',
        log: out.sink,
        error: err.sink,
        ...(portAvailable === undefined ? {} : { portAvailable }),
      }),
  };
}

describe('runAppCommand', () => {
  it('dry-run collision refuses without writing', async () => {
    const h = harness([]);
    await h.fs.writeFile('/ws/apps/widget/main.ts', new TextEncoder().encode('mine'));
    const writes = [...h.fs.projectWrites];
    expect(await h.run(['app', 'widget', '--dry-run'])).toBe(1);
    expect(h.err.text()).toContain('WOULD REFUSE: /ws/apps/widget/main.ts already exists');
    // A refused run writes nothing, so the plan promises no write at all.
    expect(h.out.text()).not.toContain('would create');
    expect(h.out.text()).not.toContain('would update');
    expect(h.fs.projectWrites).toEqual(writes);
  });

  // The plan is classified from the FORMATTED bytes the real run writes, so the
  // dry run's create/update set equals the real run's outcomes exactly (V13-156).
  it("the dry run's plan equals what the real run changes on disk", async () => {
    const normalize = (line: string): string =>
      line.replace(/^would /, '').replace(/^(created|updated)/, (verb) => verb.slice(0, -1));
    const dry = harness([], 3000, 'memory', undefined, 'node');
    expect(await dry.run(['app', 'billing', '--dry-run']), dry.err.text()).toBe(0);
    const plan = dry.out
      .text()
      .split('\n')
      .filter((line) => /^(would (create|update)|unchanged) /.test(line))
      .map(normalize)
      .sort();
    expect(plan.length, dry.out.text()).toBeGreaterThan(0);
    const real = harness([], 3000, 'memory', undefined, 'node');
    expect(await real.run(['app', 'billing']), real.err.text()).toBe(0);
    const done = real.out
      .text()
      .split('\n')
      .filter((line) => /^(created|updated|unchanged) /.test(line))
      .map(normalize)
      .sort();
    expect(done.length, real.out.text()).toBeGreaterThan(0);
    expect(plan).toEqual(done);
    // The same check against the FILESYSTEM, independent of the run's own
    // reporting: every path the real run wrote — deduplicated, split into
    // creates and updates by whether the path existed before the run — equals
    // the dry run's promised paths. The dry run writes nothing, so its
    // filesystem IS the state the real run started from.
    const wrote = [...new Set(real.fs.projectWrites)].sort();
    const fsCreates = wrote.filter((path) => !dry.fs.has(path)).sort();
    const fsUpdates = wrote.filter((path) => dry.fs.has(path)).sort();
    const planCreates = dry.out
      .text()
      .split('\n')
      .filter((line) => /^would create /.test(line))
      .map((line) => line.slice('would create '.length))
      .sort();
    const planUpdates = dry.out
      .text()
      .split('\n')
      .filter((line) => /^would update /.test(line))
      .map((line) => line.slice('would update '.length))
      .sort();
    expect(fsCreates.length, dry.out.text()).toBeGreaterThan(0);
    expect(fsCreates).toEqual(planCreates);
    expect(fsUpdates).toEqual(planUpdates);
  });

  it('classifies the formatted bytes, so a planted formatted file is unchanged', async () => {
    const first = harness([], 3000, 'memory', undefined, 'node');
    expect(await first.run(['app', 'billing']), first.err.text()).toBe(0);
    // The real run wrote prettier-formatted container files; a Compose file
    // that already matches those bytes is a no-op, which the classifier must
    // see — the unformatted render differs from the formatted bytes on disk.
    const formatted = first.fs.read('/ws/docker/compose.yaml');
    const dry = harness([], 3000, 'memory', undefined, 'node');
    await dry.fs.writeFile('/ws/docker/compose.yaml', new TextEncoder().encode(formatted));
    const writes = dry.fs.projectWrites.length;
    expect(await dry.run(['app', 'billing', '--dry-run']), dry.err.text()).toBe(0);
    expect(dry.out.text()).toContain('unchanged /ws/docker/compose.yaml');
    expect(dry.out.text()).not.toContain('would update /ws/docker/compose.yaml');
    expect(dry.fs.projectWrites).toHaveLength(writes);
  });
  describe('usage', () => {
    it('prints its own usage under --help and exits 0', async () => {
      const h = harness([]);
      expect(await h.run(['app', '--help'])).toBe(0);
      expect(h.out.text()).toContain('generate app <name>');
      expect(h.out.text()).toContain('--template');
      expect(h.out.text()).toContain('--dotenv');
    });

    // Plan §3.2: BOTH help renderers annotate the alias — `generate app --help`
    // listed `class-based` as a bare peer of `rest`.
    it('annotates the class-based alias in its usage', async () => {
      const h = harness([]);
      expect(await h.run(['app', '--help'])).toBe(0);
      expect(h.out.text()).toContain(
        'class-based is an alias of --template rest --style class-based',
      );
    });

    it('refuses a missing name with a usage error', async () => {
      const h = harness([]);
      expect(await h.run(['app'])).toBe(2);
      expect(h.err.text()).toContain('generate app <name>');
    });

    it('refuses a non-ASCII member name with the accent-free suggestion', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'café'])).toBe(2);
      expect(h.err.text()).toContain(' `é` is not ASCII; try `cafe`.');
      expect(h.fs.writes).toEqual([]);
    });

    it('refuses a name that cannot form an identifier', async () => {
      const h = harness([]);
      expect(await h.run(['app', '2fa'])).toBe(2);
      expect(h.err.text()).toContain('must not start with a digit');
      expect(h.fs.writes).toEqual([]);
    });

    it.each(['orders-pods', 'a'.repeat(59)])(
      'refuses a member name that would collide with or overrun its pods Service: %s',
      async (name) => {
        const h = harness([]);
        expect(await h.run(['app', name])).toBe(2);
        expect(h.err.text()).toContain('-pods');
        expect(h.err.text()).toContain('58 characters');
        expect(h.fs.writes).toEqual([]);
      },
    );

    it('accepts an innocent 58-character member name', async () => {
      const h = harness([]);
      const name = 'a'.repeat(58);
      expect(await h.run(['app', name]), h.err.text()).toBe(0);
      expect(JSON.parse(h.fs.read('/ws/setu.workspace.json')).members[0].name).toBe(name);
    });

    // A member name is joined into `apps/<kebab>`, so a name carrying a path
    // separator would scaffold outside the workspace's apps/ directory. The
    // shared guard rejects it before anything is planned.
    for (const name of ['..', '.', '../sibling', '../../..', 'a/b']) {
      it(`refuses the traversal member name ${JSON.stringify(name)}`, async () => {
        const h = harness([]);
        expect(await h.run(['app', name])).toBe(2);
        expect(h.err.text()).toContain('path separator');
        expect(h.fs.writes).toEqual([]);
      });
    }

    // The member refusal quotes the name as typed, so a CRLF inside it must
    // render as an escape rather than forging a standalone output line.
    it('renders a CRLF in a refused member name as an escape', async () => {
      const h = harness([]);
      expect(await h.run(['app', '../sib\r\nINJECTED'])).toBe(2);
      expect(h.err.lines).toHaveLength(1);
      expect(h.err.lines[0]).not.toContain('\r');
      expect(h.err.lines[0]).not.toContain('\n');
    });

    // A member's runtime is the WORKSPACE's: they share one root manifest and one
    // lockfile, so a Node member inside a Deno workspace is not a member at all.
    // The flag is refused when it DISAGREES rather than whenever it is non-Deno,
    // because a Node workspace's members are Node projects.
    it('refuses a runtime the workspace does not use', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--runtime', 'node'])).toBe(1);
      expect(h.err.text()).toContain('This is a deno workspace');
      expect(h.err.text()).toContain('--workspace --runtime node');
      expect(h.fs.writes).toEqual([]);
    });

    it('accepts an explicit --runtime deno', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--runtime', 'deno'])).toBe(0);
    });

    it('V13-225 suggests a standalone Worker, not a workspace member, for cloudflare-workers', async () => {
      const h = harness([], 3000, 'memory', undefined, 'node');
      expect(await h.run(['app', 'orders', '--runtime', 'cloudflare-workers'])).toBe(1);
      expect(h.err.text()).toContain('new <name> --runtime cloudflare-workers');
      expect(h.err.text()).toContain('A Worker is its own deployment, not a workspace member.');
      expect(h.err.text()).not.toContain('--workspace --runtime cloudflare-workers');
      expect(h.fs.writes).toEqual([]);
      // The suggested command, run through the real dispatcher on a fresh
      // in-memory filesystem, is not refused for runtime reasons.
      const err = createRecorder();
      const fs = createFakeFs({});
      expect(
        await runCli(['new', 'orders', '--runtime', 'cloudflare-workers'], {
          fs,
          cwd: '/ws',
          now: () => 0,
          log: () => {},
          error: err.sink,
        }),
        err.text(),
      ).toBe(0);
    });

    it('V13-225 still suggests the workspace form for a workspace runtime (negative)', async () => {
      const h = harness([], 3000, 'memory', undefined, 'node');
      expect(await h.run(['app', 'orders', '--runtime', 'bun'])).toBe(1);
      expect(h.err.text()).toContain('--workspace --runtime bun');
      expect(h.err.text()).not.toContain('A Worker is its own deployment');
    });

    for (const transport of ['redis', 'rabbitmq', 'nats', 'kafka'] as const) {
      it(`renders a full-stack member on ${transport}`, async () => {
        const h = harness([], 3000, transport);
        expect(await h.run(['app', 'shop', '--template', 'full-stack'])).toBe(0);
        // The config calls the CLI-owned module; the module carries the options.
        const config = h.fs.read('/ws/apps/shop/setu.config.ts');
        expect(config).toContain('messaging: messagingOptions(config),');
        expect(config).toContain(
          ['redis', 'rabbitmq'].includes(transport)
            ? 'queue: { processors: [...QUEUE_PROCESSORS], ...queueOptions(config) },'
            : 'queue: { ...queueOptions(config) },',
        );
        const module = h.fs.read('/ws/apps/shop/src/transport/index.ts');
        expect(module).toContain('config.get<string>(');
        expect(module.includes('adapter:')).toBe(['redis', 'rabbitmq'].includes(transport));
        expect(h.err.text()).not.toContain('talking to nobody');
      });
    }

    it('accepts a starter-composed template on a grpc member', async () => {
      const h = harness([], 3000, 'memory');
      expect(await h.run(['app', 'web', '--template', 'full-stack', '--rpc', 'grpc'])).toBe(0);

      const config = h.fs.read('/ws/apps/web/setu.config.ts');
      expect(config).toContain('const app = await createFullStackAppFromConfig(');
      expect(config).toContain('for (const plugin of transportPlugins()) app.register(plugin);');
      expect(config).toContain("csrf: { signInPage: '/login', exclude: [...csrfExclusions()] },");
      const module = h.fs.read('/ws/apps/web/src/transport/index.ts');
      expect(module).toContain(
        "import { GrpcPlugin, type GrpcPluginOptions } from '@setu-ts/grpc-plugin';",
      );
      expect(module).toContain("new RegExp('^/web\\\\.v1\\\\.[A-Za-z_]\\\\w*/[A-Za-z_]\\\\w*$')");
      expect(h.fs.projectWrites).toContain('/ws/apps/web/setu.config.ts');
    });

    // `--transport` is the pre-M138 flag: refused with the two that replaced it.
    for (const flag of ['--transport', '--transport-url']) {
      it(`refuses ${flag}, naming --rpc and the workspace broker command`, async () => {
        const h = harness([]);
        expect(await h.run(['app', 'orders', flag, 'redis'])).toBe(2);
        expect(h.err.text()).toContain(`${flag} no longer exists`);
        expect(h.err.text()).toContain('--rpc (http | grpc)');
        expect(h.err.text()).toContain('workspace broker <name>');
        expect(h.fs.writes).toEqual([]);
      });
    }

    // The broker is a workspace-wide choice: members can only talk over a bus
    // they share, so a per-member flag would make a workspace whose services
    // cannot reach each other expressible in one flag.
    it('refuses --broker-url, naming the workspace broker command', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--broker-url', 'redis://x'])).toBe(2);
      expect(h.err.text()).toContain('workspace-wide choice');
      expect(h.err.text()).toContain('workspace broker <name> --broker-url <value>');
      expect(h.fs.writes).toEqual([]);
    });

    // The standalone broker flags configure ONE project; a member inherits
    // whatever the workspace already recorded.
    for (const flag of ['--broker', '--queue']) {
      it(`refuses ${flag} on a member, naming the workspace broker command`, async () => {
        const h = harness([]);
        expect(await h.run(['app', 'orders', flag, 'redis'])).toBe(2);
        expect(h.err.text()).toContain("inherits the workspace's broker");
        expect(h.err.text()).toContain('workspace broker <name>');
        expect(h.fs.writes).toEqual([]);
      });
    }

    // Its suggestion must be a command the CLI accepts: --redis-client needs a Redis arm.
    it('refuses --redis-client on a member, suggesting the Redis broker command', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--redis-client', 'node-redis'])).toBe(2);
      expect(h.err.text()).toContain('workspace-wide choice');
      expect(h.err.text()).toContain('workspace broker redis --redis-client <value>');
      expect(h.fs.writes).toEqual([]);
    });

    it('records --rpc grpc on the member and leaves an http member unmarked', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--rpc', 'grpc'])).toBe(0);
      expect(await h.run(['app', 'billing', '--rpc', 'http'])).toBe(0);
      const members = JSON.parse(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`)).members;
      expect(members[0].rpc).toBe('grpc');
      expect('rpc' in members[1]).toBe(false);
      expect(h.fs.read('/ws/apps/billing/setu.config.ts')).not.toContain('GrpcPlugin');
    });

    for (const [value, expected] of [
      ['tcp', 'There is no raw tcp transport'],
      ['rest', 'Unknown --rpc "rest". Expected one of: http, grpc.'],
    ] as const) {
      it(`refuses --rpc ${value}`, async () => {
        const h = harness([]);
        expect(await h.run(['app', 'orders', '--rpc', value])).toBe(2);
        expect(h.err.text()).toContain(expected);
        expect(h.fs.writes).toEqual([]);
      });
    }

    it('refuses a bare --rpc', async () => {
      const h = harness([]);
      expect(await h.dispatch(['app', 'orders', '--rpc'])).toBe(2);
      expect(h.err.text()).toContain('Option --rpc needs a value');
      const direct = harness([]);
      expect(await direct.run(['app', 'orders', '--rpc'])).toBe(2);
      expect(direct.err.text()).toContain('--rpc needs a value:');
    });

    it('refuses an unknown template through the shared selector', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--template', 'nope'])).toBe(2);
      expect(h.err.text()).toContain('Unknown template "nope"');
    });

    it('refuses the retired independent DI switch through the shared selector', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--di'])).toBe(2);
      expect(h.err.text()).toContain('--style class-based');
      expect(h.fs.writes).toEqual([]);
    });

    // Through the same reader `setu new --workspace --port` uses, so a value the
    // one flag site rejects can never be accepted by the other.
    it('refuses a member port no service can bind', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--port', '99999'])).toBe(2);
      expect(h.err.text()).toContain('Invalid --port "99999"');
      expect(h.fs.writes).toEqual([]);
    });

    // `parseArgs` records a valued flag as boolean `true` when the next token is
    // flag-shaped or absent, so a negative number reads as "no value" rather
    // than as the number the user typed.
    it('refuses --port with no value', async () => {
      const h = harness([]);
      expect(await h.dispatch(['app', 'orders', '--port'])).toBe(2);
      expect(h.err.text()).toContain('Option --port needs a value');
      expect(h.fs.writes).toEqual([]);
      const direct = harness([]);
      expect(await direct.run(['app', 'orders', '--port'])).toBe(2);
      expect(direct.fs.writes).toEqual([]);
    });
  });

  // A frontend member is the one case that needs a field only the workspace ROOT
  // may declare, so it is also the one case where this command edits a file it
  // did not just create.
  // Bun shares npm's manifest SHAPE and none of its commands, so a next step
  // branching on the shape told a Bun developer to run `npm start` in the same
  // breath as `bun install`. Asserted on the command this actually PRINTS —
  // testing the profile's renderer alone leaves this line free to drift back.
  it('names each toolchain own commands in the next step it prints', async () => {
    const expected = {
      deno: 'deno install && cd apps/orders && deno task start:dev',
      node: 'npm install && cd apps/orders && npm run start:dev',
      bun: 'bun install && cd apps/orders && bun run start:dev',
    } as const;

    for (const [runtime, line] of Object.entries(expected)) {
      const h = harness([], 3000, 'memory', undefined, runtime as TargetRuntime);
      expect(await h.run(['app', 'orders'])).toBe(0);
      expect(h.out.text()).toContain(line);
    }
  });

  describe('a member with a frontend build', () => {
    /**
     * Reads a workspace root manifest out of the fake filesystem.
     *
     * @param h - The harness
     * @returns The parsed root manifest
     */
    function rootOf(h: Harness): Record<string, unknown> {
      return JSON.parse(h.fs.read(`/ws/${ROOT_MANIFEST}`)) as Record<string, unknown>;
    }

    it('adds nodeModulesDir to the workspace root', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'web', '--template', 'full-stack'])).toBe(0);
      const root = rootOf(h);
      expect(root['nodeModulesDir']).toBe('auto');
      // Everything else the root held survives: this is a one-key merge, not a
      // regeneration, so a task the developer added is not discarded.
      expect(root['workspace']).toEqual(['./apps/*']);
      expect(root['tasks']).toEqual({
        // Scoped to the three devtool names the runner forwards (M98c).
        dev:
          'deno run --allow-read --allow-run --allow-net ' +
          '--allow-env=SETU_DEVTOOL_SESSION_ID,SETU_DEVTOOL_SESSION_KEY,SETU_DEVTOOL_MEMBER ' +
          'scripts/dev.ts',
      });
    });

    // Every OTHER member must leave the root alone. Declaring it up front would
    // make an ordinary member's first `deno check` materialise every npm package
    // the framework lazily imports — the AWS SDK, the Kafka and Redis clients —
    // into node_modules, none of which it uses.
    it('leaves the root untouched for a member with no frontend build', async () => {
      const h = harness([]);
      const before = h.fs.read(`/ws/${ROOT_MANIFEST}`);
      expect(await h.run(['app', 'orders', '--template', 'microservice'])).toBe(0);
      expect(h.fs.read(`/ws/${ROOT_MANIFEST}`)).toBe(before);
      expect(rootOf(h)['nodeModulesDir']).toBeUndefined();
    });

    it('writes the root once, not again on a second frontend member', async () => {
      const first = harness([]);
      expect(await first.run(['app', 'web', '--template', 'full-stack'])).toBe(0);
      const updated = first.fs.read(`/ws/${ROOT_MANIFEST}`);

      const second = harness(
        JSON.parse(first.fs.read(`/ws/${WORKSPACE_MANIFEST}`)).members as WorkspaceMember[],
        3000,
        'memory',
        updated,
      );
      expect(await second.run(['app', 'admin', '--template', 'full-stack'])).toBe(0);
      expect(second.fs.projectWrites).not.toContain(`/ws/${ROOT_MANIFEST}`);
    });

    // `none` is a deliberate choice to keep every dependency in Deno's global
    // cache. Overwriting it would reverse a decision without saying so.
    it('refuses a root that answers nodeModulesDir differently', async () => {
      const h = harness(
        [],
        3000,
        'memory',
        `${JSON.stringify({ workspace: ['./apps/*'], nodeModulesDir: 'none' })}\n`,
      );
      expect(await h.run(['app', 'web', '--template', 'full-stack'])).toBe(1);
      expect(h.err.text()).toContain('"none"');
      expect(h.fs.writes).toEqual([]);
    });

    it('refuses a root it cannot parse rather than rewriting it', async () => {
      const h = harness([], 3000, 'memory', '{ "workspace": ["./apps/*"], // a comment\n}');
      expect(await h.run(['app', 'web', '--template', 'full-stack'])).toBe(1);
      expect(h.err.text()).toContain('Add that field by hand');
      expect(h.fs.writes).toEqual([]);
    });

    // `nodeModulesDir` is a DENO setting that turns on the real node_modules
    // directory npm and Bun have by construction, so an npm workspace has nothing
    // to enable. Ungated, the absent deno.json landed in the unparseable-root
    // branch and every full-stack member was refused with advice that would have
    // changed nothing if followed.
    it('needs no root edit on npm, where node_modules already exists', async () => {
      for (const runtime of ['node', 'bun'] as const) {
        const h = harness([], 3000, 'memory', undefined, runtime);
        expect(await h.run(['app', 'web', '--template', 'full-stack'])).toBe(0);
        expect(h.err.text()).toBe('');
        expect(h.fs.has('/ws/apps/web/setu.config.ts')).toBe(true);
        // …and the Deno-only field is not smuggled into the npm root either.
        const root = JSON.parse(h.fs.read('/ws/package.json')) as Record<string, unknown>;
        expect(root['nodeModulesDir']).toBeUndefined();
      }
    });
  });

  describe('--port', () => {
    it('binds the requested port instead of the allocated one', async () => {
      const h = harness([{ name: 'orders', port: 3000 }]);
      expect(await h.run(['app', 'billing', '--port', '4444'])).toBe(0);

      const manifest = JSON.parse(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`)) as {
        members: { name: string; port: number }[];
      };
      expect(manifest.members).toEqual([
        { name: 'orders', port: 3000 },
        {
          name: 'billing',
          port: 4444,
          inspectPort: 5000,
          healthProbes: false,
          metricsEndpoint: false,
        },
      ]);
      // The chosen port has to reach BOTH sides of the one datum: what this
      // member binds, and what its sibling dials.
      expect(h.fs.read(`/ws/apps/billing/${DISCOVERY_MODULE}`)).toContain(
        'export const SERVICE_PORT = 4444;',
      );
      expect(h.fs.read(`/ws/apps/orders/${DISCOVERY_MODULE}`)).toContain('port: 4444,');
    });

    // Two members on one port cannot both start, and every sibling's map names
    // both — so one name resolves to the other service. The collision is between
    // a flag and a file, so this command is the only place that can see it.
    it('refuses a port another member already binds, naming that member', async () => {
      const h = harness([{ name: 'orders', port: 3000 }]);
      expect(await h.run(['app', 'billing', '--port', '3000'])).toBe(1);
      expect(h.err.text()).toContain('already bound by the member "orders"');
      expect(h.fs.writes).toEqual([]);
    });

    // Allocation is derived from the HIGHEST port in use, so a hand-picked port
    // above the base moves the ceiling rather than being skipped over — the next
    // member cannot land on it.
    it('allocates above a hand-picked port for the next member', async () => {
      const h = harness([{ name: 'orders', port: 3000 }]);
      expect(await h.run(['app', 'billing', '--port', '4444'])).toBe(0);

      const next = harness(
        JSON.parse(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`)).members as WorkspaceMember[],
      );
      expect(await next.run(['app', 'shipping'])).toBe(0);
      const manifest = JSON.parse(next.fs.read(`/ws/${WORKSPACE_MANIFEST}`)) as {
        members: { name: string; port: number }[];
      };
      expect(manifest.members.at(-1)).toEqual({
        name: 'shipping',
        port: 4445,
        inspectPort: 5001,
        healthProbes: false,
        metricsEndpoint: false,
      });
    });

    it('skips ports another local process already holds', async () => {
      const h = harness([], 3000, 'memory', undefined, 'deno', (port) =>
        Promise.resolve(port !== 3000),
      );
      expect(await h.run(['app', 'billing'])).toBe(0);
      expect(h.fs.read(`/ws/apps/billing/${DISCOVERY_MODULE}`)).toContain(
        'export const SERVICE_PORT = 3001;',
      );
    });

    it('refuses an explicitly requested port another local process holds', async () => {
      const h = harness([], 3000, 'memory', undefined, 'deno', () => Promise.resolve(false));
      expect(await h.run(['app', 'billing', '--port', '3000'])).toBe(1);
      expect(h.err.text()).toContain('already in use');
      expect(h.fs.writes).toEqual([]);
    });

    // The escape hatch from the exhausted-range refusal the workspace gate
    // covers: an explicit port is never allocated, so a workspace based at the
    // top of the range can still take a member.
    it('takes a member even when allocation has no port left', async () => {
      const h = harness([{ name: 'orders', port: 65535 }], 65535);
      const source = JSON.parse(h.fs.read('/ws/setu.workspace.json'));
      await h.fs.writeFile(
        '/ws/setu.workspace.json',
        new TextEncoder().encode(JSON.stringify({ ...source, devBasePort: 5000 })),
      );
      expect(await h.run(['app', 'billing', '--port', '3000'])).toBe(0);
      expect(h.fs.read(`/ws/apps/billing/${DISCOVERY_MODULE}`)).toContain(
        'export const SERVICE_PORT = 3000;',
      );
    });
  });

  describe('the workspace gate', () => {
    it('refuses a manifest member whose directory was deleted', async () => {
      const h = harness([{ name: 'orders', port: 3000 }]);
      await h.fs.rm('/ws/apps/orders/.setu-member');
      expect(await h.run(['app', 'billing'])).toBe(1);
      expect(h.err.text()).toContain('Member "orders"');
      expect(h.err.text()).toContain('Remove its entry');
      expect(h.err.text()).toContain('restore the directory');
      expect(h.fs.writes).toEqual([]);
    });

    it('refuses outside a workspace, naming how to make one', async () => {
      const h = harness(undefined);
      expect(await h.run(['app', 'orders'])).toBe(1);
      expect(h.err.text()).toContain(WORKSPACE_MANIFEST);
      expect(h.err.text()).toContain('--workspace');
      expect(h.fs.writes).toEqual([]);
    });

    it('refuses a malformed manifest distinctly from an absent one', async () => {
      const fs = createFakeFs({ [`/ws/${WORKSPACE_MANIFEST}`]: '{ not json' });
      const err = createRecorder();
      const code = await runAppCommand(parseArgs(['app', 'orders']), {
        fs,
        dir: '/ws',
        log: createRecorder().sink,
        error: err.sink,
      });
      expect(code).toBe(1);
      expect(err.text()).toContain('not a readable workspace manifest');
    });

    it('refuses a manifest version it does not understand', async () => {
      const fs = createFakeFs({
        [`/ws/${WORKSPACE_MANIFEST}`]: '{"version":99,"basePort":3000,"members":[]}',
      });
      const err = createRecorder();
      const code = await runAppCommand(parseArgs(['app', 'orders']), {
        fs,
        dir: '/ws',
        log: createRecorder().sink,
        error: err.sink,
      });
      expect(code).toBe(1);
      expect(err.text()).toContain('declares version 99');
    });

    // The defect this closes: an out-of-range port was accepted and written
    // into the member's own `main.ts` binding AND into every sibling's map, so
    // `generate app` reported success while producing a workspace whose members
    // throw `Invalid port (out of range)` on start.
    it('refuses a member port no service can bind, naming the value', async () => {
      const fs = createFakeFs({
        [`/ws/${WORKSPACE_MANIFEST}`]:
          '{"version":1,"basePort":3000,"members":[{"name":"orders","port":99999}]}',
      });
      const err = createRecorder();
      const code = await runAppCommand(parseArgs(['app', 'billing']), {
        fs,
        dir: '/ws',
        log: createRecorder().sink,
        error: err.sink,
      });
      expect(code).toBe(1);
      expect(err.text()).toContain('99999');
      expect(err.text()).toContain('orders');
      expect(fs.writes).toEqual([]);
    });

    it('refuses a workspace with no port left to allocate', async () => {
      const h = harness([{ name: 'orders', port: 65535 }], 65535);
      expect(await h.run(['app', 'billing'])).toBe(1);
      expect(h.err.text()).toContain('no port left to allocate');
      expect(h.fs.writes).toEqual([]);
    });

    it('refuses a manifest naming a transport it does not know', async () => {
      const fs = createFakeFs({
        [`/ws/${WORKSPACE_MANIFEST}`]:
          '{"version":1,"basePort":3000,"transport":"carrier-pigeon","members":[]}',
      });
      const err = createRecorder();
      const code = await runAppCommand(parseArgs(['app', 'orders']), {
        fs,
        dir: '/ws',
        log: createRecorder().sink,
        error: err.sink,
      });
      expect(code).toBe(1);
      expect(err.text()).toContain('carrier-pigeon');
      expect(fs.writes).toEqual([]);
    });

    it('inherits the workspace transport for every member it adds', async () => {
      const h = harness([], 3000, 'redis');
      expect(await h.run(['app', 'orders', '--template', 'microservice'])).toBe(0);
      expect(h.fs.read('/ws/apps/orders/setu.config.ts')).toContain(
        'MessagingPlugin(messagingOptions()),',
      );
      const module = h.fs.read('/ws/apps/orders/src/transport/index.ts');
      expect(module).toContain("broker: 'redis-streams'");
      // Read from the environment with the local address as the fallback, so the
      // same generated module works on the host and inside the Compose stack.
      expect(module).toContain('process.env.REDIS_URL');
      expect(module).toContain('redis://127.0.0.1:6379');
    });

    it('registers the gRPC plugin in a member generated with --rpc grpc', async () => {
      const h = harness([], 3000, 'memory');
      expect(await h.run(['app', 'orders', '--template', 'microservice', '--rpc', 'grpc'])).toBe(0);
      expect(h.fs.read('/ws/apps/orders/setu.config.ts')).toContain('...transportPlugins(),');
      const module = h.fs.read('/ws/apps/orders/src/transport/index.ts');
      expect(module).toContain(
        "import { GrpcPlugin, type GrpcPluginOptions } from '@setu-ts/grpc-plugin';",
      );
      expect(module).toContain('GrpcPlugin({ ...options.grpc })');
      // …and declares it, or the member imports a package it does not have.
      expect(h.fs.read('/ws/apps/orders/deno.json')).toContain('@setu-ts/grpc-plugin');
    });

    it('refuses a duplicate member, naming the directory it already has', async () => {
      const h = harness([{ name: 'orders', port: 3000 }]);
      expect(await h.run(['app', 'orders'])).toBe(1);
      expect(h.err.text()).toContain('apps/orders');
      expect(h.fs.writes).toEqual([]);
    });
  });

  describe('the first member', () => {
    it('creates the member project under apps/', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders'])).toBe(0);
      for (const file of ['deno.json', 'main.ts', 'setu.config.ts', 'README.md']) {
        expect(h.fs.has(`/ws/apps/orders/${file}`)).toBe(true);
      }
    });

    it('binds the allocated port through the generated module, not a literal', async () => {
      const h = harness([]);
      await h.run(['app', 'orders']);
      const main = h.fs.read('/ws/apps/orders/main.ts');
      expect(main).toContain(`import { SERVICE_PORT } from './${DISCOVERY_MODULE}';`);
      expect(main).toContain('await app.start({ port: SERVICE_PORT, drainTimeoutMs: 10_000 });');
      expect(h.fs.read(`/ws/apps/orders/${DISCOVERY_MODULE}`)).toContain(
        'export const SERVICE_PORT = 3000;',
      );
    });

    it('records the member and its port in the workspace manifest', async () => {
      const h = harness([]);
      await h.run(['app', 'orders']);
      expect(JSON.parse(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`))).toEqual({
        version: WORKSPACE_VERSION,
        // Carried through unchanged: the name and runtime are the workspace's, and
        // adding a member must never rewrite them.
        name: 'ws',
        cliVersion: VERSION,
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        // `healthProbes`/`metricsEndpoint` record whether this member serves
        // /live, /ready and /metrics, which the Kubernetes renderer has no
        // other way to know (X2-7, X10-6). False here: no `--template`, so no
        // HealthPlugin and no MetricsPlugin.
        members: [
          {
            name: 'orders',
            port: 3000,
            inspectPort: 5000,
            healthProbes: false,
            metricsEndpoint: false,
          },
        ],
      });
    });

    it('allocates from the workspace base port', async () => {
      const h = harness([], 4100);
      await h.run(['app', 'orders']);
      expect(h.fs.read(`/ws/apps/orders/${DISCOVERY_MODULE}`)).toContain(
        'export const SERVICE_PORT = 4100;',
      );
    });

    it('reports the allocated port and how to run the member', async () => {
      const h = harness([]);
      await h.run(['app', 'orders']);
      expect(h.out.text()).toContain('Added orders on port 3000');
      expect(h.out.text()).toContain('cd apps/orders && deno task start:dev');
    });

    it('normalizes the member name', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'OrderItem'])).toBe(0);
      expect(h.fs.has('/ws/apps/order-item/main.ts')).toBe(true);
    });
  });

  describe('--depends-on', () => {
    it('records each existing prerequisite in the member manifest entry', async () => {
      const h = harness([
        { name: 'orders', port: 3000 },
        { name: 'billing', port: 3001 },
      ]);
      expect(
        await h.run(['app', 'shipping', '--depends-on', 'orders', '--depends-on', 'billing']),
      ).toBe(0);
      const manifest = JSON.parse(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`)) as {
        members: WorkspaceMember[];
      };
      expect(manifest.members.at(-1)).toEqual({
        name: 'shipping',
        port: 3002,
        inspectPort: 5000,
        dependsOn: ['orders', 'billing'],
        healthProbes: false,
        metricsEndpoint: false,
      });
    });

    it('refuses a missing or duplicate prerequisite without writes', async () => {
      const missing = harness([{ name: 'orders', port: 3000 }]);
      expect(await missing.run(['app', 'billing', '--depends-on', 'payments'])).toBe(1);
      expect(missing.err.text()).toContain('not an existing workspace member');
      expect(missing.fs.writes).toEqual([]);

      const duplicate = harness([{ name: 'orders', port: 3000 }]);
      expect(
        await duplicate.run(['app', 'billing', '--depends-on', 'orders', '--depends-on', 'orders']),
      ).toBe(2);
      expect(duplicate.err.text()).toContain('only once');
      expect(duplicate.fs.writes).toEqual([]);
    });
  });

  describe('--dotenv', () => {
    it('refuses a member whose template registers no ConfigPlugin', async () => {
      // The one refusal this path can produce. A Workers arm would be
      // unreachable: a workspace refuses `--runtime cloudflare-workers` at
      // creation, and `readWorkspaceManifest` refuses a manifest naming it, so
      // no member can have a runtime without a filesystem.
      const h = harness([{ name: 'orders', port: 3000 }]);
      expect(await h.run(['app', 'bare', '--dotenv', '.env'])).toBe(2);

      expect(h.err.text()).toContain('registers ConfigPlugin');
      expect(h.fs.writes).toEqual([]);
    });

    // The generated .dockerignore covers .env and .env.* names only, so a custom
    // name is recorded on the member and listed in the managed root file (M140a F9).
    it('lists a custom env-file the generated container rules do not cover', async () => {
      const custom = harness([{ name: 'orders', port: 3000 }]);
      expect(
        await custom.run(['app', 'billing', '--template', 'rest', '--dotenv', 'local.env']),
      ).toBe(0);
      expect(custom.fs.read('/ws/.dockerignore').split('\n')).toContain('apps/billing/local.env');
      expect(
        (
          JSON.parse(custom.fs.read('/ws/setu.workspace.json')) as {
            members: { name: string; envFilePaths?: string[] }[];
          }
        ).members.find((member) => member.name === 'billing')?.envFilePaths,
      ).toEqual(['local.env']);

      const covered = harness([{ name: 'orders', port: 3000 }]);
      expect(
        await covered.run(['app', 'billing', '--template', 'rest', '--dotenv', '.env.prod']),
      ).toBe(0);
      expect(covered.fs.read('/ws/.dockerignore')).not.toContain('apps/billing/');
      expect(covered.fs.read('/ws/setu.workspace.json')).not.toContain('envFilePaths');
    });
  });

  describe('a member with the discovery plugin', () => {
    it('wires the config at the generated map', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--template', 'microservice'])).toBe(0);
      const config = h.fs.read('/ws/apps/orders/setu.config.ts');
      expect(config).toContain(`import { discoveryOptions } from './${DISCOVERY_MODULE}';`);
      expect(config).toContain(`ServiceDiscoveryPlugin(discoveryOptions())`);
      expect(config).not.toContain('services: {}');
      expect(h.fs.has('/ws/apps/orders/.env')).toBe(true);
      expect(h.fs.has('/ws/apps/orders/.env.example')).toBe(true);
    });

    it('leaves a member without that plugin unwired to the map', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'web', '--template', 'rest'])).toBe(0);
      expect(h.fs.read('/ws/apps/web/setu.config.ts')).not.toContain('discoveryOptions');
      // It still carries the module, because `main.ts` reads the port from it.
      expect(h.fs.has(`/ws/apps/web/${DISCOVERY_MODULE}`)).toBe(true);
    });

    it('passes the generated map through the full-stack starter factory', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--template', 'microservice'])).toBe(0);
      expect(await h.run(['app', 'web', '--template', 'full-stack'])).toBe(0);
      const config = h.fs.read('/ws/apps/web/setu.config.ts');
      expect(config).toContain(`import { discoveryOptions } from './${DISCOVERY_MODULE}';`);
      expect(config).toContain('serviceDiscovery: discoveryOptions()');
    });

    it('rejects the retired independent DI flag', async () => {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--di'])).toBe(2);
      expect(h.err.text()).toContain('--style class-based');
    });
  });

  describe('a second member', () => {
    /**
     * Adds `billing` to a workspace that already holds `orders`.
     *
     * @returns The harness, after the second member is added
     */
    async function twoMembers(): Promise<Harness> {
      const h = harness([]);
      expect(await h.run(['app', 'orders', '--template', 'microservice'])).toBe(0);
      expect(await h.run(['app', 'billing', '--template', 'microservice'])).toBe(0);
      return h;
    }

    it('allocates the next port', async () => {
      const h = await twoMembers();
      expect(h.fs.read(`/ws/apps/billing/${DISCOVERY_MODULE}`)).toContain(
        'export const SERVICE_PORT = 3001;',
      );
    });

    // The whole point: adding a service registers it with its CALLERS. A
    // sibling that never learns the new name resolves it to `[]`.
    it('rewrites the first member map to name it', async () => {
      const h = await twoMembers();
      const orders = h.fs.read(`/ws/apps/orders/${DISCOVERY_MODULE}`);
      expect(orders).toContain("host: process.env.BILLING_HOST || '127.0.0.1'");
      expect(orders).toContain('port: 3001,');
      expect(orders).not.toContain(`'orders':`);
    });

    it('gives the new member the first one address', async () => {
      const h = await twoMembers();
      const billing = h.fs.read(`/ws/apps/billing/${DISCOVERY_MODULE}`);
      expect(billing).toContain("host: process.env.ORDERS_HOST || '127.0.0.1'");
      expect(billing).toContain('port: 3000,');
    });

    // The regenerated modules are `managed`, so rewriting them is not an
    // overwrite; without that flag the second member would be refused outright.
    it('rewrites an existing member module without refusing', async () => {
      const h = await twoMembers();
      expect(h.err.text()).not.toContain('Refusing to overwrite');
      expect(h.fs.projectWrites).toContain(`/ws/apps/orders/${DISCOVERY_MODULE}`);
    });

    it('records both members in the manifest', async () => {
      const h = await twoMembers();
      expect(JSON.parse(h.fs.read(`/ws/${WORKSPACE_MANIFEST}`))).toMatchObject({
        members: [
          { name: 'orders', port: 3000 },
          { name: 'billing', port: 3001 },
        ],
      });
    });
  });

  describe('safety', () => {
    it('writes nothing under --dry-run but prints the whole plan', async () => {
      const h = harness([{ name: 'orders', port: 3000 }]);
      expect(await h.run(['app', 'billing', '--dry-run'])).toBe(0);
      expect(h.fs.writes).toEqual([]);
      const plan = h.out.text();
      expect(plan).toContain('/ws/apps/billing/main.ts');
      expect(plan).toContain(`/ws/apps/orders/${DISCOVERY_MODULE}`);
      expect(plan).toContain(`/ws/${WORKSPACE_MANIFEST}`);
    });

    it('refuses when a member source file already exists', async () => {
      const h = harness([]);
      await h.fs.writeFile('/ws/apps/orders/main.ts', new TextEncoder().encode('mine'));
      expect(await h.run(['app', 'orders'])).toBe(1);
      expect(h.err.text()).toContain('Refusing to overwrite existing files');
      expect(h.fs.read('/ws/apps/orders/main.ts')).toBe('mine');
    });

    it('reports a write failure rather than throwing', async () => {
      const h = harness([]);
      const failing = {
        ...h.fs,
        writeFile: () => Promise.reject(new Error('disk full')),
      };
      const err = createRecorder();
      const code = await runAppCommand(parseArgs(['app', 'orders']), {
        fs: failing,
        dir: '/ws',
        log: createRecorder().sink,
        error: err.sink,
      });
      expect(code).toBe(1);
      expect(err.text()).toContain('disk full');
    });
  });

  // V13-121: a Node member always has the preload its Dockerfile copies.
  describe('the preload', () => {
    it('writes the preload and says why', async () => {
      const h = harness([], 3000, 'memory', undefined, 'node');
      expect(await h.run(['app', 'web', '--template', 'rest']), h.err.text()).toBe(0);
      expect(h.fs.read('/ws/apps/web/instrumentation.mjs')).toBe(TELEMETRY_PRELOAD_CONTENTS);
      expect(h.out.text()).toContain(
        'Wrote apps/web/instrumentation.mjs: the Dockerfile starts Node with it.',
      );
    });

    it('leaves an existing preload byte for byte and prints no line', async () => {
      const h = harness([], 3000, 'memory', undefined, 'node');
      await h.fs.writeFile(
        '/ws/apps/web/instrumentation.mjs',
        new TextEncoder().encode('// mine\n'),
      );
      expect(await h.run(['app', 'web', '--template', 'rest']), h.err.text()).toBe(0);
      expect(h.fs.read('/ws/apps/web/instrumentation.mjs')).toBe('// mine\n');
      expect(h.out.text()).not.toContain('the Dockerfile starts Node with it');
    });

    it('gives a Bun or Deno member no preload', async () => {
      for (const runtime of ['bun', 'deno'] as const) {
        const h = harness([], 3000, 'memory', undefined, runtime);
        expect(await h.run(['app', 'web', '--template', 'rest']), h.err.text()).toBe(0);
        expect(h.fs.has('/ws/apps/web/instrumentation.mjs')).toBe(false);
      }
    });
  });
});

it('warns about an unknown deploy key, once, before the member is added', async () => {
  // Seed the manifest as raw JSON: `replias` is a typo on purpose, and the
  // typed `WorkspaceMember` cannot carry it.
  const h = harness([{ name: 'orders', port: 3000 }], 3000, 'memory', undefined, 'node');
  const manifest = JSON.parse(h.fs.read('/ws/setu.workspace.json'));
  manifest.members[0].deploy = { replias: 2 };
  await h.fs.writeFile(
    '/ws/setu.workspace.json',
    new TextEncoder().encode(JSON.stringify(manifest, null, 2) + '\n'),
  );
  expect(await h.run(['app', 'web', '--template', 'rest']), h.err.text()).toBe(0);
  expect(h.err.text()).toContain(
    'warning: member "orders" has unknown deploy key "replias"; it is ignored and kept in setu.workspace.json until you fix or remove it',
  );
  expect(h.err.text().split('warning:').length - 1).toBe(1);
});

it('prints a cd hint relative to the caller for an absolute workspace path', async () => {
  const h = harness([], 3000, 'memory', undefined, 'node');
  expect(
    await runCli(['g', 'app', 'api', '--dir', '/ws'], {
      fs: h.fs,
      cwd: '/elsewhere',
      now: () => 0,
      log: h.out.sink,
      error: h.err.sink,
    }),
    h.err.text(),
  ).toBe(0);
  expect(h.out.lines).toContain('  Run `npm install` in ../ws first.');
  expect(h.out.lines).toContain('  cd ../ws/apps/api && npm run start:dev');
});
