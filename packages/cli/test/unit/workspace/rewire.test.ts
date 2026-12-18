import { describe, expect, it } from 'vitest';
import { createFakeFs, type FakeFs } from '../../fixtures/fake-fs.ts';
import { runCli } from '../../../src/cli.ts';
import { readWorkspaceManifest } from '../../../src/workspace/manifest.ts';
import { planTransportChange } from '../../../src/workspace/rewire.ts';
import { TELEMETRY_PRELOAD_CONTENTS } from '../../../src/templates/telemetry-preload.ts';

const ROOT = '/w/ws';

/** A scaffolded workspace driven through the real CLI. */
interface Workspace {
  readonly fs: FakeFs;
  /** Runs the CLI from a directory (the root by default); returns code and output. */
  run(
    args: readonly string[],
    cwd?: string,
  ): Promise<{ readonly code: number; readonly out: string; readonly err: string }>;
  read(path: string): string;
  write(path: string, contents: string): Promise<void>;
}

/**
 * Scaffolds a workspace and its members through `setu new` and `generate app`.
 *
 * @param options - The runtime, the broker, and each member as `[name, template, rpc?]`
 * @returns The workspace
 */
async function workspace(
  options: {
    readonly runtime?: 'deno' | 'node';
    readonly broker?: string;
    readonly members?: readonly (readonly [string, string, ('grpc' | 'http')?])[];
  } = {},
): Promise<Workspace> {
  const fs = createFakeFs();
  const run: Workspace['run'] = async (args, cwd = ROOT) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, {
      fs,
      cwd,
      now: () => 0,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const created = await run(
    [
      'new',
      'ws',
      '--workspace',
      '--runtime',
      options.runtime ?? 'deno',
      ...(options.broker === undefined ? [] : ['--broker', options.broker]),
    ],
    '/w',
  );
  expect(created.code, created.err).toBe(0);
  for (const [name, template, rpc] of options.members ?? [['orders', 'microservice']]) {
    const added = await run([
      'g',
      'app',
      name,
      '--template',
      template,
      ...(rpc === undefined ? [] : ['--rpc', rpc]),
    ]);
    expect(added.code, added.err).toBe(0);
  }
  return {
    fs,
    run,
    read: (path) => fs.read(`${ROOT}/${path}`),
    write: (path, contents) => fs.writeFile(`${ROOT}/${path}`, new TextEncoder().encode(contents)),
  };
}

describe('setu workspace broker', () => {
  it.each(['microservice', 'full-stack'])(
    'refuses a %s config missing runtimeOptions and names the call to add',
    async (template) => {
      const ws = await workspace({ members: [['orders', template]] });
      await ws.write(
        'apps/orders/setu.config.ts',
        ws.read('apps/orders/setu.config.ts').replace(/runtimeOptions\(\)/g, '{}'),
      );
      const before = ws.fs.projectWrites.length;
      const result = await ws.run(['workspace', 'broker', 'nats']);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        template === 'full-stack'
          ? 'runtime: runtimeOptions(),'
          : 'RuntimePlugin({ ...runtimeOptions(), <its existing options> }),',
      );
      expect(ws.fs.projectWrites).toHaveLength(before);
    },
  );
  it('rewrites every CLI-owned file and merges the clients the broker needs', async () => {
    const ws = await workspace({
      members: [
        ['orders', 'microservice'],
        ['web', 'full-stack'],
      ],
    });
    const config = ws.read('apps/orders/setu.config.ts');
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code, result.err).toBe(0);
    // Class 1: CLI-owned, rewritten.
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain("broker: 'redis-streams'");
    expect(ws.read('apps/web/src/transport/index.ts')).toContain("config.get<string>('REDIS_URL'");
    expect(JSON.parse(ws.read('setu.workspace.json'))).toMatchObject({ broker: 'redis' });
    expect(ws.read('docker/compose.yaml')).toContain('image: redis:7');
    expect(ws.read('README.md')).toContain('share the **redis** broker');
    // Class 2: merged, never removed.
    expect(JSON.parse(ws.read('apps/orders/deno.json')).imports).toMatchObject({
      ioredis: expect.stringContaining('npm:ioredis@'),
    });
    // Class 4: the developer's config is untouched.
    expect(ws.read('apps/orders/setu.config.ts')).toBe(config);
    expect(result.out).toContain('Run `deno install` at the workspace root.');
  });

  it('merges npm dependencies on an npm workspace', async () => {
    const ws = await workspace({ runtime: 'node' });
    expect((await ws.run(['workspace', 'broker', 'nats'])).code).toBe(0);
    expect(JSON.parse(ws.read('apps/orders/package.json')).dependencies).toMatchObject({
      nats: expect.any(String),
    });
  });

  it('replaces only the README section between its markers', async () => {
    const ws = await workspace();
    const readme = ws.read('README.md');
    await ws.write('README.md', `# Mine\n\nMy notes.\n${readme}\nMy footer.\n`);
    expect((await ws.run(['workspace', 'broker', 'kafka'])).code).toBe(0);
    const after = ws.read('README.md');
    expect(after).toContain('# Mine\n\nMy notes.');
    expect(after).toContain('My footer.');
    expect(after).toContain('share the **kafka** broker');
    expect(after).not.toContain('share the **memory** broker');
  });

  it('leaves a README without markers alone and prints the section', async () => {
    const ws = await workspace();
    await ws.write('README.md', '# My own README\n');
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code).toBe(0);
    expect(ws.read('README.md')).toBe('# My own README\n');
    expect(result.out).toContain(
      'README.md has no `<!-- setu:transport -->` … `<!-- /setu:transport -->` markers around a transport section, so it was left as it is.',
    );
    expect(result.out).toContain('share the **redis** broker');
  });

  // A no-op on each field the change compares.
  it('changes nothing when the broker, endpoint and client are already recorded', async () => {
    const ws = await workspace({ broker: 'redis' });
    const before = ws.fs.projectWrites.length;
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('already uses the redis broker; nothing changed');
    expect(ws.fs.projectWrites.length).toBe(before);
    // A different endpoint or client IS a change.
    expect(
      (await ws.run(['workspace', 'broker', 'redis', '--broker-url', 'redis://shared:6379'])).code,
    ).toBe(0);
    // …and repeating it is not: the manifest is compared by content, not key order.
    const again = await ws.run([
      'workspace',
      'broker',
      'redis',
      '--broker-url',
      'redis://shared:6379',
    ]);
    expect(again.out).toContain('already uses the redis broker; nothing changed');
    await ws.run(['workspace', 'rpc', 'orders', 'grpc']);
    expect(
      (await ws.run(['workspace', 'broker', 'redis', '--broker-url', 'redis://shared:6379'])).out,
    ).toContain('nothing changed');
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain('redis://shared:6379');
    expect(
      (await ws.run(['workspace', 'broker', 'redis', '--redis-client', 'node-redis'])).code,
    ).toBe(0);
    expect(JSON.parse(ws.read('setu.workspace.json'))).toMatchObject({ redisClient: 'node-redis' });
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain("from '../node-redis.ts'");
    // Class 3: create-only — the helper the module imports.
    expect(ws.read('apps/orders/src/node-redis.ts')).toContain('nodeRedisClient');
  });

  it('drops the Redis client when the workspace leaves Redis, and says what it left', async () => {
    const ws = await workspace({ broker: 'redis' });
    expect(
      (await ws.run(['workspace', 'broker', 'redis', '--redis-client', 'node-redis'])).code,
    ).toBe(0);
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code).toBe(0);
    expect(JSON.parse(ws.read('setu.workspace.json')).redisClient).toBeUndefined();
    expect(result.out).toContain(
      'apps/orders: its transport module no longer uses redis; left in its manifest',
    );
    expect(result.out).toContain('src/node-redis.ts is no longer imported');
  });

  // The note is per member and per shape: a REST member never had the broker's
  // client, so it is never told it no longer needs one.
  it("lists only packages a member's module used to need", async () => {
    const ws = await workspace({
      broker: 'redis',
      members: [
        ['orders', 'microservice'],
        ['api', 'rest'],
      ],
    });
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('apps/orders: its transport module no longer uses ioredis');
    expect(result.out).not.toContain('apps/api: its transport module');
    // Leaving gRPC names the toolchain it leaves behind.
    expect((await ws.run(['workspace', 'rpc', 'orders', 'grpc'])).code).toBe(0);
    const http = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(http.out).toContain('@setu-ts/grpc-plugin');
    expect(http.out).toContain('apps/orders: the proto toolchain files were left in place.');
  });

  it('names the backing files of the previous broker it leaves behind', async () => {
    const ws = await workspace({ broker: 'service-bus' });
    const result = await ws.run(['workspace', 'broker', 'memory']);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      'docker/servicebus-config.json belonged to the service-bus broker',
    );
  });

  it('prints the plan and writes nothing under --dry-run', async () => {
    const ws = await workspace();
    const before = ws.fs.projectWrites.length;
    const result = await ws.run(['workspace', 'broker', 'redis', '--dry-run']);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`would update ${ROOT}/apps/orders/src/transport/index.ts`);
    expect(result.out).toContain(`would update ${ROOT}/setu.workspace.json`);
    expect(ws.fs.projectWrites.length).toBe(before);
  });

  // The classifier decides every dry-run line from the bytes the real run
  // writes, so a byte-identical file is `unchanged`, never a promised update.
  // A change to the same broker exits earlier with "nothing changed"; the
  // byte-identical plan is covered by `ports --reallocate` in
  // workspace-command.test.ts.
  it('classifies each planned file from the bytes the real run writes', async () => {
    const ws = await workspace({ broker: 'redis' });
    const result = await ws.run(['workspace', 'broker', 'nats', '--dry-run']);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`would update ${ROOT}/apps/orders/src/transport/index.ts`);
    expect(result.out).toContain(`would update ${ROOT}/setu.workspace.json`);
    // Container files the transport does not touch are reported as the no-ops they are.
    expect(result.out).toContain(`unchanged ${ROOT}/docker/Dockerfile`);
  });

  for (const [label, args, expected] of [
    ['an unknown broker', ['carrier-pigeon'], 'Unknown broker "carrier-pigeon"'],
    ['a call style', ['grpc'], 'workspace rpc <member> grpc'],
    ['no broker at all', [], 'Usage: setu workspace broker <name>'],
    [
      '--redis-client off Redis',
      ['nats', '--redis-client', 'node-redis'],
      'applies only to `workspace broker redis`',
    ],
    [
      'an unknown --redis-client',
      ['redis', '--redis-client', 'hiredis'],
      'Unknown --redis-client "hiredis"',
    ],
    ['--broker-url on memory', ['memory', '--broker-url', 'x'], 'runs inside each member'],
    [
      '--broker-url on a cloud broker',
      ['pubsub', '--broker-url', 'x'],
      'read from PUBSUB_PROJECT_ID',
    ],
  ] as const) {
    it(`refuses ${label} with a usage error`, async () => {
      const ws = await workspace();
      const result = await ws.run(['workspace', 'broker', ...args]);
      expect(result.code).toBe(2);
      expect(result.err).toContain(expected);
    });
  }

  it('refuses outside a workspace', async () => {
    const fs = createFakeFs();
    const errors: string[] = [];
    expect(
      await runCli(['workspace', 'broker', 'redis'], {
        fs,
        cwd: '/nowhere',
        now: () => 0,
        log: () => {},
        error: (line) => errors.push(line),
      }),
    ).toBe(1);
    expect(errors.join('\n')).toContain('not a Setu workspace');
  });
});

describe('setu workspace rpc', () => {
  it('switches one member to grpc and back, with the toolchain created once', async () => {
    const ws = await workspace({
      members: [
        ['orders', 'microservice'],
        ['billing', 'microservice'],
      ],
    });
    expect((await ws.run(['workspace', 'rpc', 'orders', 'grpc'])).code).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain(
      'GrpcPlugin({ ...options.grpc })',
    );
    expect(ws.read('apps/billing/src/transport/index.ts')).not.toContain('GrpcPlugin');
    expect(JSON.parse(ws.read('apps/orders/deno.json'))).toMatchObject({
      imports: {
        '@setu-ts/grpc-plugin': expect.any(String),
        '@connectrpc/connect': expect.any(String),
      },
      tasks: { 'proto:gen': expect.any(String) },
    });
    expect(ws.read('apps/orders/buf.gen.yaml')).toBeDefined();
    // Class 3: an edited toolchain file survives a second switch.
    await ws.write('apps/orders/buf.gen.yaml', '# mine\n');
    expect((await ws.run(['workspace', 'rpc', 'orders', 'http'])).code).toBe(0);
    expect((await ws.run(['workspace', 'rpc', 'orders', 'grpc'])).code).toBe(0);
    expect(ws.read('apps/orders/buf.gen.yaml')).toBe('# mine\n');
  });

  it('gives a member that depends on a gRPC member its client, and takes it away again (M139b §3.12)', async () => {
    const ws = await workspace({ members: [['billing', 'microservice', 'grpc']] });
    const orders = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'microservice',
      '--depends-on',
      'billing',
    ]);
    expect(orders.code, orders.err).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain(
      [
        '  return [',
        '    GrpcPlugin({',
        '      ...options.grpc,',
        '      serve: false,',
        '      clients: { billing: {}, ...options.grpc?.clients },',
        '    }),',
        '  ];',
      ].join('\n'),
    );
    expect(JSON.parse(ws.read('apps/orders/deno.json'))).toMatchObject({
      imports: {
        '@setu-ts/grpc-plugin': expect.any(String),
        '@connectrpc/connect': expect.any(String),
        '@connectrpc/connect-node': expect.any(String),
        '@bufbuild/protobuf': expect.any(String),
      },
    });
    // The caller gets no proto toolchain: it serves nothing.
    expect(() => ws.read('apps/orders/buf.gen.yaml')).toThrow();

    // billing stops serving gRPC: its caller's module loses the client with it.
    expect((await ws.run(['workspace', 'rpc', 'billing', 'http'])).code).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain('  return [];');
    expect((await ws.run(['workspace', 'rpc', 'billing', 'grpc'])).code).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain('      serve: false,');
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain(
      '      clients: { billing: {}, ...options.grpc?.clients },',
    );
  });

  it("refuses to take a caller's gRPC client away while its code still uses it (M139b review)", async () => {
    const ws = await workspace({ members: [['billing', 'microservice', 'grpc']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'microservice',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    await ws.write(
      'apps/orders/src/clients/billing.client.ts',
      "import { grpcClient } from '@setu-ts/grpc-plugin';\nexport const make = grpcClient;\n",
    );
    const refused = await ws.run(['workspace', 'rpc', 'billing', 'http']);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('apps/orders/src/clients/billing.client.ts');
    expect(refused.err).toContain('once billing stops serving gRPC');
    // Nothing was written: orders still registers the client.
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain(
      '      clients: { billing: {}, ...options.grpc?.clients },',
    );

    const forced = await ws.run(['workspace', 'rpc', 'billing', 'http', '--force']);
    expect(forced.code, forced.err).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain('  return [];');
  });

  it('lets a caller that serves gRPC keep its own services, but not its client calls (M139b review)', async () => {
    const ws = await workspace({ members: [['billing', 'microservice', 'grpc']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'microservice',
      '--depends-on',
      'billing',
      '--rpc',
      'grpc',
    ]);
    expect(added.code, added.err).toBe(0);
    // orders' own gRPC service: it imports the plugin and resolves it, and keeps both.
    await ws.write(
      'apps/orders/src/grpc/orders.service.ts',
      "import { CAPABILITIES } from '@setu-ts/common';\nimport type { GrpcPluginOptions } from '@setu-ts/grpc-plugin';\nexport const token = CAPABILITIES.GRPC;\nexport type O = GrpcPluginOptions;\n",
    );
    await ws.write(
      'apps/orders/src/clients/billing.client.ts',
      "import { grpcClient } from '@setu-ts/grpc-plugin';\nexport const make = grpcClient;\n",
    );
    const refused = await ws.run(['workspace', 'rpc', 'billing', 'http']);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('apps/orders/src/clients/billing.client.ts');
    expect(refused.err).toContain('calls billing over gRPC, which it will no longer serve');
    expect(refused.err).not.toContain('orders.service.ts');

    await ws.write('apps/orders/src/clients/billing.client.ts', 'export const make = null;\n');
    const changed = await ws.run(['workspace', 'rpc', 'billing', 'http']);
    expect(changed.code, changed.err).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain('GrpcPlugin(');
  });

  it('refuses to switch a member off gRPC while its config passes transportPlugins options, and --force goes ahead', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config.replace(
        '...transportPlugins()',
        '...transportPlugins({ grpc: { clientInterceptors: [log] } })',
      ),
    );
    const before = ws.fs.projectWrites.length;
    const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(refused.code).toBe(1);
    // The refusal names the config line, read from the config's own parse
    // tree, and asks for the ARGUMENT, not the whole line: deleting the line
    // would leave the config not reading its transport module at all.
    expect(refused.err).toContain('setu.config.ts');
    expect(refused.err).toContain(
      'passes options to transportPlugins(), which the regenerated module will no longer take',
    );
    expect(refused.err).toMatch(/setu\.config\.ts:\d+ — passes options/);
    expect(refused.err).toContain('remove the argument from the transportPlugins() call');
    // Nothing was written: the member still serves gRPC.
    expect(ws.fs.projectWrites.length).toBe(before);

    const forced = await ws.run(['workspace', 'rpc', 'orders', 'http', '--force']);
    expect(forced.code, forced.err).toBe(0);
    // The regenerated module takes no argument, as the refusal said.
    expect(ws.read('apps/orders/src/transport/index.ts')).not.toContain('GrpcPlugin');
  });

  it('refuses an argument that starts on the next line, and --force goes ahead', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config.replace(
        '...transportPlugins()',
        '...transportPlugins(\n        { grpc: { clientInterceptors: [log] } },\n      )',
      ),
    );
    const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/setu\.config\.ts:\d+ — passes options to transportPlugins\(\)/);
    const forced = await ws.run(['workspace', 'rpc', 'orders', 'http', '--force']);
    expect(forced.code, forced.err).toBe(0);
  });

  it('refuses an aliased transportPlugins binding that passes options', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          '  transportPlugins,\n} from',
          '  transportPlugins,\n  transportPlugins as tp,\n} from',
        )
        .replace(
          '...transportPlugins(),',
          '...transportPlugins(),\n      ...tp({ grpc: { clientInterceptors: [log] } }),',
        ),
    );
    const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/setu\.config\.ts:\d+ — passes options to transportPlugins\(\)/);
  });

  // The check fails closed: the specifier Bun resolves the module by may be
  // the .js, extensionless or directory form, and any use it cannot follow —
  // a const alias, a computed member, a dynamic import — refuses like an
  // argument would. Over-refusal is safe; --force carries the switch.
  for (const [label, specifier] of [
    ['a .js specifier', './src/transport/index.js'],
    ['a directory specifier', './src/transport'],
  ] as const) {
    it(`refuses ${label} of the transport module passing options`, async () => {
      const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
      const config = ws.read('apps/orders/setu.config.ts');
      await ws.write(
        'apps/orders/setu.config.ts',
        config
          .replace("from './src/transport/index.ts';", `from '${specifier}';`)
          .replace(
            '...transportPlugins(),',
            '...transportPlugins(),\n      ...transportPlugins({ grpc: { clientInterceptors: [log] } }),',
          ),
      );
      const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
      expect(refused.code, refused.err).toBe(1);
      expect(refused.err).toMatch(/setu\.config\.ts:\d+ — passes options to transportPlugins\(\)/);
    });
  }

  it('refuses a const alias of transportPlugins passing options', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          'export function createApp',
          'const tp = transportPlugins;\n\nexport function createApp',
        )
        .replace(
          '...transportPlugins(),',
          '...transportPlugins(),\n      ...tp({ grpc: { clientInterceptors: [log] } }),',
        ),
    );
    const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('could not be parsed to check whether its');
  });

  it('refuses a computed member access named transportPlugins passing options', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          "} from './src/transport/index.ts';",
          "} from './src/transport/index.ts';\nimport * as transport from './src/transport/index.ts';",
        )
        .replace(
          '...transportPlugins(),',
          '...transportPlugins(),\n      ...transport["transportPlugins"]({ grpc: { clientInterceptors: [log] } }),',
        ),
    );
    const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('could not be parsed to check whether its');
  });

  it('refuses a dynamic import of the transport module passing options', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          'export function createApp',
          "const { transportPlugins: dynamic } = await import('./src/transport/index.ts');\n\nexport function createApp",
        )
        .replace(
          '...transportPlugins(),',
          '...transportPlugins(),\n      ...dynamic({ grpc: { clientInterceptors: [log] } }),',
        ),
    );
    // The switch does not go ahead: the tolerant mask cannot classify
    // `import(`, so the missing-call guard refuses first, and the parse-tree
    // fact itself reads `unknown` for the shape (pinned in the config-ast
    // tests). Both guards fail closed.
    const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(refused.code).toBe(1);
  });

  it('refuses a src file that mentions transportPlugins, and --force goes ahead', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    // The config itself is clean; the plugins are composed in src instead.
    await ws.write(
      'apps/orders/src/plugins.ts',
      "import { transportPlugins } from '../transport/index.ts';\nexport const extra = transportPlugins({ grpc: { clientInterceptors: [log] } });\n",
    );
    const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(
      /apps\/orders\/src\/plugins\.ts:\d+ — mentions transportPlugins\(\)/,
    );
    const forced = await ws.run(['workspace', 'rpc', 'orders', 'http', '--force']);
    expect(forced.code, forced.err).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).not.toContain('GrpcPlugin');
  });

  it('does not refuse transportPlugins named inside a string or a comment', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      `${config}\n// mentions transportPlugins({ grpc: { clientInterceptors: [log] } }) in prose\nconst note = 'transportPlugins({ grpc: { clientInterceptors: [log] } })';\n`,
    );
    const changed = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(changed.code, changed.err).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).not.toContain('GrpcPlugin');
  });

  it('refuses a config it cannot parse, and --force goes ahead', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const config = ws.read('apps/orders/setu.config.ts');
    // The calls are all there; the syntax error is elsewhere, so the tolerant
    // masks still see the module read and only the parser fails.
    await ws.write('apps/orders/setu.config.ts', `${config}\nconst broken = {;\n`);
    const refused = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('could not be parsed to check whether its');
    expect(refused.err).toContain('transportPlugins() call passes options');
    const forced = await ws.run(['workspace', 'rpc', 'orders', 'http', '--force']);
    expect(forced.code, forced.err).toBe(0);
  });

  it("refuses to empty a caller's last gRPC target while its config passes transportPlugins options (M139b review)", async () => {
    const ws = await workspace({ members: [['billing', 'microservice', 'grpc']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'microservice',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config.replace(
        '...transportPlugins()',
        '...transportPlugins({ grpc: { clients: { billing: { interceptors: [log] } } } })',
      ),
    );
    const refused = await ws.run(['workspace', 'rpc', 'billing', 'http']);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(
      /apps\/orders\/setu\.config\.ts:\d+ — passes options to transportPlugins\(\)/,
    );

    const forced = await ws.run(['workspace', 'rpc', 'billing', 'http', '--force']);
    expect(forced.code, forced.err).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain('  return [];');
  });

  it('does not refuse a transportPlugins() call with no argument', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    // The scaffolded config passes no argument: `...transportPlugins()`.
    expect(ws.read('apps/orders/setu.config.ts')).toContain('...transportPlugins()');
    const changed = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(changed.code, changed.err).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).not.toContain('GrpcPlugin');
  });

  it('does not refuse a caller that still serves gRPC when its config passes transportPlugins options (M139b review)', async () => {
    const ws = await workspace({ members: [['billing', 'microservice', 'grpc']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'microservice',
      '--depends-on',
      'billing',
      '--rpc',
      'grpc',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config.replace(
        '...transportPlugins()',
        '...transportPlugins({ grpc: { clients: { billing: { interceptors: [log] } } } })',
      ),
    );
    // orders keeps serving gRPC: its module keeps the `GrpcPlugin` call and
    // the parameter, so the config's options still type-check.
    const changed = await ws.run(['workspace', 'rpc', 'billing', 'http']);
    expect(changed.code, changed.err).toBe(0);
    expect(changed.err).not.toContain('passes options to transportPlugins()');
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain('GrpcPlugin(');
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain(
      'options: TransportOptions = {}',
    );
  });

  it('changes nothing when the member already has the style', async () => {
    const ws = await workspace();
    const result = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('orders is already http; nothing changed');
  });

  for (const [runtime, broker] of [
    ['node', 'redis'],
    ['deno', 'redis'],
    ['node', 'rabbitmq'],
  ] as const) {
    it(`gives a full-stack member the queue package on a ${broker} switch (V12-60, ${runtime})`, async () => {
      const ws = await workspace({ runtime, members: [['web', 'full-stack']] });
      const manifest = runtime === 'node' ? 'apps/web/package.json' : 'apps/web/deno.json';
      const member = `${ROOT}/apps/web`;
      // On the memory broker the member has no queue package, so `setu g job` refuses.
      expect((await ws.run(['g', 'job', 'sync'], member)).code).not.toBe(0);

      const switched = await ws.run(['workspace', 'broker', broker]);
      expect(switched.code, switched.err).toBe(0);
      expect(ws.read(manifest)).toContain('@setu-ts/queue-plugin');
      // No seam is pre-created: a barrel the config does not read yet would fail
      // the member's own gate before any job exists (review of c333e06d0).
      expect(() => ws.fs.read(`${member}/src/jobs/index.ts`)).toThrow();
      expect((await ws.run(['check'], member)).code).toBe(0);
      // The config stays the developer's: the planner names the lines instead.
      expect(switched.out).toContain('setu.E006');
      expect(switched.out).toContain('processors: [...QUEUE_PROCESSORS]');
      expect(ws.read('apps/web/setu.config.ts')).not.toContain('QUEUE_PROCESSORS');

      const job = await ws.run(['g', 'job', 'sync'], member);
      expect(job.code, job.err).toBe(0);
      expect(ws.fs.read(`${member}/src/jobs/index.ts`)).toContain('sync');
      // Exactly what the note said: E006 until the config takes the two lines.
      const unwired = await ws.run(['check'], member);
      expect(unwired.code).not.toBe(0);
      expect(unwired.err + unwired.out).toContain('setu.E006');
      const config = ws.read('apps/web/setu.config.ts');
      await ws.write(
        'apps/web/setu.config.ts',
        `import { QUEUE_PROCESSORS } from './src/jobs/index.ts';\n${config.replace(
          /queue: \{ /,
          'queue: { processors: [...QUEUE_PROCESSORS], ',
        )}`,
      );
      const wired = await ws.run(['check'], member);
      expect(wired.code, wired.err + wired.out).toBe(0);

      // Leaving the queue broker keeps the package without calling it unused.
      const back = await ws.run(['workspace', 'broker', 'memory']);
      expect(back.code, back.err).toBe(0);
      expect(back.out).not.toContain('@setu-ts/queue-plugin');
    });
  }

  it('does not repeat the processors note once the config reads them (V12-60)', async () => {
    const ws = await workspace({ runtime: 'node', members: [['web', 'full-stack']] });
    const config = ws.read('apps/web/setu.config.ts');
    await ws.write(
      'apps/web/setu.config.ts',
      `import { QUEUE_PROCESSORS } from './src/jobs/index.ts';\n${config.replace(
        'queue: { ...queueOptions(config) }',
        'queue: { processors: [...QUEUE_PROCESSORS], ...queueOptions(config) }',
      )}`,
    );
    const switched = await ws.run(['workspace', 'broker', 'redis']);
    expect(switched.code, switched.err).toBe(0);
    expect(switched.out).not.toContain('start its queue option with processors');
  });

  it('exempts the served gRPC packages from form CSRF on a full-stack member', async () => {
    const ws = await workspace({ members: [['web', 'full-stack']] });
    expect((await ws.run(['workspace', 'rpc', 'web', 'grpc'])).code).toBe(0);
    const csrf = ws.read('apps/web/src/transport/index.ts');
    expect(csrf).toContain("new RegExp('^/web\\\\.v1\\\\.[A-Za-z_]\\\\w*/[A-Za-z_]\\\\w*$')");
    expect(csrf).not.toContain("new RegExp('^/grpc(?:/|$)')");
  });

  for (const [label, args, expected] of [
    ['an unknown member', ['nope', 'grpc'], 'No workspace member "nope". Members: orders.'],
    ['an unknown style', ['orders', 'rest'], 'Unknown RPC style "rest"'],
    ['a missing style', ['orders'], 'Usage: setu workspace rpc <member> <http|grpc>'],
  ] as const) {
    it(`refuses ${label} with a usage error`, async () => {
      const ws = await workspace();
      const result = await ws.run(['workspace', 'rpc', ...args]);
      expect(result.code).toBe(2);
      expect(result.err).toContain(expected);
    });
  }

  it('prints its usage under --help', async () => {
    const ws = await workspace();
    expect((await ws.run(['workspace', 'rpc', '--help'])).out).toContain('workspace rpc <member>');
    expect((await ws.run(['workspace', 'broker', '--help'])).out).toContain(
      'workspace broker <name>',
    );
  });
});

describe('refusing a member that does not read the module', () => {
  for (const [template, line] of [
    ['microservice', 'MessagingPlugin(messagingOptions()),'],
    ['full-stack', 'messaging: messagingOptions(config),'],
  ] as const) {
    it(`writes nothing and names the lines on a ${template} member`, async () => {
      const ws = await workspace({ members: [['svc', template]] });
      const config = ws.read('apps/svc/setu.config.ts');
      // The shape a config made before M138 has: a literal, no module call.
      await ws.write(
        'apps/svc/setu.config.ts',
        config.replace('messagingOptions(config)', '{}').replace('messagingOptions()', ''),
      );
      const before = ws.fs.projectWrites.length;
      const result = await ws.run(['workspace', 'broker', 'redis']);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        'apps/svc/setu.config.ts does not read its CLI-owned transport module',
      );
      expect(result.err).toContain(line);
      expect(result.err).toContain('Nothing was written.');
      expect(ws.fs.projectWrites.length).toBe(before);
      expect(JSON.parse(ws.read('setu.workspace.json')).broker).toBe('memory');
    });
  }

  it('treats an unreadable config as missing every call, and --force does not bypass it', async () => {
    const ws = await workspace();
    await ws.write('apps/orders/setu.config.ts', 'const text = `${x}`;\n');
    const result = await ws.run(['workspace', 'broker', 'redis', '--force']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('...transportPlugins(),');
  });

  it('decides through the strict lexer, which a template literal stops (M139d audit F2)', async () => {
    const ws = await workspace();
    // The module IS called; only the read-only check's tolerant mask could see
    // that past the template literal, and an automatic edit must not rely on it.
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write('apps/orders/setu.config.ts', `${config}\nconst label = \`orders\`;\n`);
    const before = ws.fs.projectWrites.length;
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Nothing was written.');
    expect(ws.fs.projectWrites.length).toBe(before);
  });

  it('refuses a member manifest that is not plain JSON, writing nothing', async () => {
    const ws = await workspace();
    const manifest = ws.read('apps/orders/deno.json');
    await ws.write('apps/orders/deno.json', `// mine\n${manifest}`);
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('apps/orders/deno.json is not plain JSON');
    expect(result.err).toContain('"imports": { "ioredis":');
    expect(JSON.parse(ws.read('setu.workspace.json')).broker).toBe('memory');
  });

  it('merges into a Deno member whose manifest is deno.jsonc', async () => {
    const ws = await workspace();
    const manifest = ws.read('apps/orders/deno.json');
    await ws.fs.rm(`${ROOT}/apps/orders/deno.json`);
    await ws.write('apps/orders/deno.jsonc', manifest);
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(ws.read('apps/orders/deno.jsonc')).imports).toMatchObject({
      ioredis: expect.stringContaining('npm:ioredis@'),
    });
    expect(ws.fs.has(`${ROOT}/apps/orders/deno.json`)).toBe(false);
  });

  it('refuses a deno.jsonc manifest with comments, naming that file', async () => {
    const ws = await workspace();
    const manifest = ws.read('apps/orders/deno.json');
    await ws.fs.rm(`${ROOT}/apps/orders/deno.json`);
    await ws.write('apps/orders/deno.jsonc', `// mine\n${manifest}`);
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('apps/orders/deno.jsonc is not plain JSON');
    expect(result.err).not.toContain('cannot be read');
    expect(JSON.parse(ws.read('setu.workspace.json')).broker).toBe('memory');
  });
});

describe('refusing a switch that would orphan wiring', () => {
  it('refuses leaving Redis while code still reads REDIS_URL, and --force goes ahead', async () => {
    const ws = await workspace({ broker: 'redis' });
    await ws.write('apps/orders/src/cache.ts', "export const url = Deno.env.get('REDIS_URL');\n");
    const refused = await ws.run(['workspace', 'broker', 'nats']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('apps/orders/src/cache.ts:1 — reads REDIS_URL');
    expect(JSON.parse(ws.read('setu.workspace.json')).broker).toBe('redis');
    const forced = await ws.run(['workspace', 'broker', 'nats', '--force']);
    expect(forced.code).toBe(0);
    expect(forced.err).toContain('warning: apps/orders/src/cache.ts:1');
    expect(JSON.parse(ws.read('setu.workspace.json')).broker).toBe('nats');
  });

  // Only an absent `src/` is an empty scan: a walk or read that fails leaves the
  // scan incomplete, which is refused like a hit unless `--force`.
  for (const [label, broken] of [
    [
      'src/ cannot be walked',
      (fs: FakeFs, path: string) => path.endsWith('/apps/orders/src') && fs,
    ],
    [
      'a source file cannot be read',
      (fs: FakeFs, path: string) => path.endsWith('/apps/orders/src/cache.ts') && fs,
    ],
  ] as const) {
    it(`refuses an incomplete scan when ${label}, and --force goes ahead`, async () => {
      const ws = await workspace({ broker: 'redis' });
      await ws.write('apps/orders/src/cache.ts', 'export {};\n');
      const read = await readWorkspaceManifest(ws.fs, ROOT);
      if (!read.ok) throw new Error('expected a manifest');
      const denied = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      const fs: FakeFs = {
        ...ws.fs,
        readdir: (path) => (broken(ws.fs, path) ? Promise.reject(denied) : ws.fs.readdir(path)),
        readFile: (path) =>
          label.startsWith('a source') && broken(ws.fs, path)
            ? Promise.reject(denied)
            : ws.fs.readFile(path),
      };
      const change = { kind: 'broker', broker: 'nats' } as const;
      const refused = await planTransportChange(fs, ROOT, read.manifest, change);
      expect(refused.ok).toBe(false);
      expect(!refused.ok && refused.messages.join('\n')).toContain(
        'could not be scanned, so what it uses is unknown',
      );
      const forced = await planTransportChange(fs, ROOT, read.manifest, change, { force: true });
      expect(forced.ok && forced.warnings.join('\n')).toContain('could not be scanned');
    });
  }

  it('treats a member with no src/ as an empty scan', async () => {
    const ws = await workspace({ broker: 'redis' });
    const read = await readWorkspaceManifest(ws.fs, ROOT);
    if (!read.ok) throw new Error('expected a manifest');
    const missing = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const fs: FakeFs = {
      ...ws.fs,
      readdir: (path) =>
        path.endsWith('/apps/orders/src') ? Promise.reject(missing) : ws.fs.readdir(path),
    };
    expect(
      (await planTransportChange(fs, ROOT, read.manifest, { kind: 'broker', broker: 'nats' })).ok,
    ).toBe(true);
  });

  it('ignores the pattern in a comment of a file it can read', async () => {
    const ws = await workspace({ broker: 'redis' });
    await ws.write('apps/orders/src/notes.ts', '// we used to read REDIS_URL here\nexport {};\n');
    expect((await ws.run(['workspace', 'broker', 'nats'])).code).toBe(0);
  });

  it('scans a file it cannot classify as raw text, so it refuses rather than skips', async () => {
    const ws = await workspace({ broker: 'redis' });
    await ws.write('apps/orders/src/odd.ts', '// REDIS_URL\nexport const t = `${1}`;\n');
    expect((await ws.run(['workspace', 'broker', 'nats'])).code).toBe(1);
  });

  for (const [label, contents] of [
    [
      'resolves the gRPC capability',
      "import { CAPABILITIES } from '@setu-ts/common';\nexport const k = CAPABILITIES.GRPC;\n",
    ],
    ['imports the gRPC plugin', "export { GrpcPlugin } from '@setu-ts/grpc-plugin';\n"],
    ['imports generated descriptors', "export * from './gen/orders/v1/orders_pb.ts';\n"],
  ] as const) {
    it(`refuses leaving grpc while code ${label}`, async () => {
      const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
      await ws.write('apps/orders/src/rpc.ts', contents);
      const result = await ws.run(['workspace', 'rpc', 'orders', 'http']);
      expect(result.code).toBe(1);
      expect(result.err).toContain('apps/orders/src/rpc.ts:');
    });
  }

  // A file name comes from the developer's tree, and the output sinks leave a line
  // feed alone: unescaped, a newline in a name would print a forged line of its own.
  it('escapes a control character in a reported file name', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    await ws.write('apps/orders/src/x\nsetu: FORGED.ts', 'export const k = CAPABILITIES.GRPC;\n');
    const result = await ws.run(['workspace', 'rpc', 'orders', 'http']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('apps/orders/src/x\\u000asetu: FORGED.ts:1');
    expect(result.err.split('\n').some((line) => line.startsWith('setu: FORGED'))).toBe(false);
  });

  it('ignores the generated descriptors themselves, and never refuses a switch TO grpc', async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    await ws.write(
      'apps/orders/src/gen/orders/v1/orders_pb.ts',
      "import { x } from './gen/y.ts';\n",
    );
    expect((await ws.run(['workspace', 'rpc', 'orders', 'http'])).code).toBe(0);
    await ws.write('apps/orders/src/rpc.ts', 'export const k = CAPABILITIES.GRPC;\n');
    expect((await ws.run(['workspace', 'rpc', 'orders', 'grpc'])).code).toBe(0);
  });
});

// M138 §3.7: one renderer behind every entry point. Each produces the module the
// planner would for the same manifest and packages, on a NON-default workspace.
describe('every entry point renders the same module', () => {
  it('generate app, workspace broker/rpc, sync and add agree byte for byte', async () => {
    const ws = await workspace({
      broker: 'rabbitmq',
      members: [
        ['orders', 'microservice', 'grpc'],
        ['api', 'rest'],
      ],
    });
    const generated = ws.read('apps/orders/src/transport/index.ts');

    await ws.write('apps/orders/src/transport/index.ts', '// drift\n');
    expect((await ws.run(['sync'], `${ROOT}/apps/orders`)).code).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toBe(generated);

    await ws.write('apps/orders/src/transport/index.ts', '// drift\n');
    expect((await ws.run(['sync'])).code).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toBe(generated);

    expect((await ws.run(['workspace', 'rpc', 'orders', 'http'])).code).toBe(0);
    expect((await ws.run(['workspace', 'rpc', 'orders', 'grpc'])).code).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toBe(generated);

    expect((await ws.run(['workspace', 'broker', 'redis'])).code).toBe(0);
    expect((await ws.run(['workspace', 'broker', 'rabbitmq'])).code).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toBe(generated);

    // `generate app` regenerates every OTHER member's module too.
    await ws.write('apps/orders/src/transport/index.ts', '// drift\n');
    expect((await ws.run(['g', 'app', 'billing', '--template', 'rest'])).code).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toBe(generated);

    // `add grpc` in a member is `workspace rpc <member> grpc`.
    const api = ws.read('apps/api/src/transport/index.ts');
    expect((await ws.run(['add', 'grpc'], `${ROOT}/apps/api`)).code).toBe(0);
    expect(
      JSON.parse(ws.read('setu.workspace.json')).members.find(
        (m: { name: string }) => m.name === 'api',
      ).rpc,
    ).toBe('grpc');
    expect(ws.read('apps/api/src/transport/index.ts')).not.toBe(api);

    // `add messaging` and `add queue` regenerate the module with the new export.
    expect((await ws.run(['add', 'messaging'], `${ROOT}/apps/api`)).code).toBe(0);
    expect((await ws.run(['add', 'queue'], `${ROOT}/apps/api`)).code).toBe(0);
    const withBus = ws.read('apps/api/src/transport/index.ts');
    expect(withBus).toContain("broker: 'rabbitmq'");
    expect(withBus).toContain("adapter: 'rabbitmq'");
    await ws.write('apps/api/src/transport/index.ts', '// drift\n');
    expect((await ws.run(['sync'], `${ROOT}/apps/api`)).code).toBe(0);
    expect(ws.read('apps/api/src/transport/index.ts')).toBe(withBus);
  });

  // `setu add grpc` in a member runs every flag refusal `setu add` runs before it
  // hands off, so a transport flag is refused rather than silently ignored.
  for (const extra of [
    ['--broker', 'redis'],
    ['--queue', 'redis'],
    ['--redis-client', 'node-redis'],
    ['--store', 'redis'],
  ]) {
    it(`refuses setu add grpc ${extra.join(' ')} in a member, writing nothing`, async () => {
      const ws = await workspace();
      const before = ws.fs.projectWrites.length;
      const result = await ws.run(['add', 'grpc', ...extra], `${ROOT}/apps/orders`);
      expect(result.code).toBe(2);
      expect(ws.fs.projectWrites.length).toBe(before);
      expect(JSON.parse(ws.read('setu.workspace.json')).members[0].rpc).toBeUndefined();
    });
  }

  // Adding the plugin is a request for it: on a member already on gRPC, `setu add
  // grpc` restores what that choice needs rather than stopping as a no-op.
  it("restores a gRPC member's plugin and toolchain on setu add grpc", async () => {
    const ws = await workspace({ members: [['orders', 'microservice', 'grpc']] });
    const manifest = JSON.parse(ws.read('apps/orders/deno.json'));
    delete manifest.imports['@setu-ts/grpc-plugin'];
    await ws.write('apps/orders/deno.json', JSON.stringify(manifest, null, 2));
    await ws.fs.rm(`${ROOT}/apps/orders/buf.gen.yaml`);
    const result = await ws.run(['add', 'grpc'], `${ROOT}/apps/orders`);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain(
      'orders already serves grpc; its transport module and packages are up to date',
    );
    expect(
      JSON.parse(ws.read('apps/orders/deno.json')).imports['@setu-ts/grpc-plugin'],
    ).toBeDefined();
    expect(ws.read('apps/orders/buf.gen.yaml')).toBeDefined();
    // `setu workspace rpc` keeps the no-op: it changes a choice, it does not repair one.
    expect((await ws.run(['workspace', 'rpc', 'orders', 'grpc'])).out).toContain('nothing changed');
  });

  it('plans without a command, returning the manifest it would write', async () => {
    const ws = await workspace();
    const read = await readWorkspaceManifest(ws.fs, ROOT);
    if (!read.ok) throw new Error('expected a manifest');
    const plan = await planTransportChange(ws.fs, ROOT, read.manifest, {
      kind: 'broker',
      broker: 'nats',
    });
    expect(plan.ok && plan.manifest.broker).toBe('nats');
    expect(plan.ok && plan.files.map((file) => file.path)).toContain(
      'apps/orders/src/transport/index.ts',
    );
  });

  // V13-121: the preload is createOnly, never managed — the managed map must
  // leave it as it is, or an existing file would be overwritten.
  it('leaves a member preload createOnly, not managed', async () => {
    const ws = await workspace({ runtime: 'node' });
    const read = await readWorkspaceManifest(ws.fs, ROOT);
    if (!read.ok) throw new Error('expected a manifest');
    const plan = await planTransportChange(ws.fs, ROOT, read.manifest, {
      kind: 'broker',
      broker: 'nats',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const preload = plan.files.find((file) => file.path === 'apps/orders/instrumentation.mjs');
    expect(preload).toBeDefined();
    expect(preload?.createOnly).toBe(true);
    expect(preload?.managed).toBeUndefined();
  });

  // An existing preload with different contents is left byte for byte.
  it('leaves an existing preload byte for byte', async () => {
    const ws = await workspace({ runtime: 'node' });
    await ws.write('apps/orders/instrumentation.mjs', '// mine\n');
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code).toBe(0);
    expect(ws.read('apps/orders/instrumentation.mjs')).toBe('// mine\n');
    expect(result.out).not.toContain('the Dockerfile starts Node with it');
  });

  // The one line appears when the preload is created — the switch can regenerate it.
  it('prints the one line when the preload is created', async () => {
    const ws = await workspace({ runtime: 'node' });
    await ws.fs.rm(`${ROOT}/apps/orders/instrumentation.mjs`);
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(ws.read('apps/orders/instrumentation.mjs')).toBe(TELEMETRY_PRELOAD_CONTENTS);
    expect(result.out).toContain(
      'Wrote apps/orders/instrumentation.mjs: the Dockerfile starts Node with it.',
    );
  });

  // A dry run lists the absent preload under "would create".
  it('lists the preload under "would create" on a dry run', async () => {
    const ws = await workspace({ runtime: 'node' });
    await ws.fs.rm(`${ROOT}/apps/orders/instrumentation.mjs`);
    const result = await ws.run(['workspace', 'broker', 'nats', '--dry-run']);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('would create');
    expect(result.out).toContain('apps/orders/instrumentation.mjs');
    // Listed, not written.
    expect(ws.fs.has(`${ROOT}/apps/orders/instrumentation.mjs`)).toBe(false);
  });

  // An RPC switch never writes the preload, so an existing one is untouched.
  it('leaves an existing preload byte for byte through an RPC switch', async () => {
    const ws = await workspace({ runtime: 'node' });
    await ws.write('apps/orders/instrumentation.mjs', '// mine\n');
    expect((await ws.run(['workspace', 'rpc', 'orders', 'grpc'])).code).toBe(0);
    expect(ws.read('apps/orders/instrumentation.mjs')).toBe('// mine\n');
  });
});

// M138 §3.10: a workspace made by 0.11.0 has a version-1 manifest and members
// whose configs hold literal broker options.
describe('a workspace made by 0.11.0', () => {
  it('gains members without a refusal, and switches once its configs read the module', async () => {
    const ws = await workspace({ broker: 'redis' });
    const literal = ws
      .read('apps/orders/setu.config.ts')
      .replace(
        'MessagingPlugin(messagingOptions())',
        "MessagingPlugin({ broker: 'redis-streams', url: 'redis://127.0.0.1:6379' })",
      )
      .replace(/\nimport \{[^}]*\} from '\.\/src\/transport\/index\.ts';/, '')
      .replace(', ...queueOptions()', '')
      .replace('      ...transportPlugins(),\n', '')
      .replace('...runtimeOptions(), ', '');
    await ws.write('apps/orders/setu.config.ts', literal);
    await ws.fs.rm(`${ROOT}/apps/orders/src/transport/index.ts`);
    const manifest = JSON.parse(ws.read('setu.workspace.json'));
    const { broker: _broker, ...rest } = manifest;
    await ws.write(
      'setu.workspace.json',
      JSON.stringify({ ...rest, version: 1, transport: 'redis' }),
    );

    expect((await ws.run(['g', 'app', 'billing', '--template', 'rest'])).code).toBe(0);
    expect(JSON.parse(ws.read('setu.workspace.json')).version).toBe(2);
    // The old member gained its module, but its config still reads literals.
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain('redis-streams');

    const refused = await ws.run(['workspace', 'broker', 'nats']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(
      "import { runtimeOptions, messagingOptions, queueOptions, transportPlugins } from './src/transport/index.ts';",
    );

    await ws.write(
      'apps/orders/setu.config.ts',
      ws
        .read('apps/orders/setu.config.ts')
        .replace(
          "import { MessagingPlugin } from '@setu-ts/messaging-plugin';",
          "import { MessagingPlugin } from '@setu-ts/messaging-plugin';\nimport { runtimeOptions, messagingOptions, queueOptions, transportPlugins } from './src/transport/index.ts';",
        )
        .replace(
          "MessagingPlugin({ broker: 'redis-streams', url: 'redis://127.0.0.1:6379' })",
          'MessagingPlugin(messagingOptions())',
        )
        .replace(
          'RuntimePlugin({ maxBodyBytes:',
          'RuntimePlugin({ ...runtimeOptions(), maxBodyBytes:',
        )
        .replace(
          'processors: [...QUEUE_PROCESSORS] }',
          'processors: [...QUEUE_PROCESSORS], ...queueOptions() }',
        )
        .replace(
          '      ...GENERATED_PLUGINS,',
          '      ...transportPlugins(),\n      ...GENERATED_PLUGINS,',
        ),
    );
    const switched = await ws.run(['workspace', 'broker', 'nats']);
    expect(switched.code, switched.err).toBe(0);
    expect(ws.read('apps/orders/src/transport/index.ts')).toContain("broker: 'nats'");
  });
});

it.each([
  ['broker', ['workspace', 'broker', 'redis', '--dry-run']],
  ['rpc', ['workspace', 'rpc', 'orders', 'grpc', '--dry-run']],
] as const)('prints unknown deploy warnings once for workspace %s', async (_name, args) => {
  const ws = await workspace();
  const manifest = JSON.parse(ws.read('setu.workspace.json')) as {
    members: { deploy?: Record<string, unknown> }[];
  };
  manifest.members[0]!.deploy = { replias: 3 };
  await ws.write('setu.workspace.json', JSON.stringify(manifest));
  const result = await ws.run(args);
  expect(result.code, result.err).toBe(0);
  const warning = 'warning: member "orders" has unknown deploy key "replias"';
  expect(result.err.split(warning)).toHaveLength(2);
});

// §3.14: `workspace broker nats` warns about topics the NATS stream will
// refuse. A warning, never a refusal: a text scan cannot type its receiver.
describe('the NATS warning (§3.14)', () => {
  it('warns about a literal topic outside app. in a messaging file, and the switch goes ahead', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { MessagingPlugin } from '@setu-ts/messaging-plugin';\n" +
        'export function publishOrders(broker: { publish(topic: string): Promise<unknown> }) {\n' +
        "  return broker.publish('orders.created');\n" +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toContain(
      'warning: apps/orders/src/topics.ts:3 publishes "orders.created", which the NATS stream (subjects app.>) refuses; rename it under app.',
    );
    // The switch goes ahead past the warning.
    expect(JSON.parse(ws.read('setu.workspace.json')).broker).toBe('nats');
  });

  it('does not warn about a literal topic inside app.', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { MessagingPlugin } from '@setu-ts/messaging-plugin';\n" +
        'export function publishOrders(broker: { publish(topic: string): Promise<unknown> }) {\n' +
        "  return broker.publish('app.orders.created');\n" +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('publishes');
  });

  it('does not scan a file that imports neither the plugin nor CAPABILITIES.MESSAGING', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import type { IEventBus } from '@setu-ts/common';\n" +
        'export function subscribe(events: IEventBus) {\n' +
        "  events.subscribe('orders.created', () => {});\n" +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    // No diagnostic for this file and topic, whatever its verb would be.
    expect(result.err).not.toContain('src/topics.ts');
    expect(result.err).not.toContain('orders.created');
  });

  it('does not read a topic held in a constant or built at run time', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { MessagingPlugin } from '@setu-ts/messaging-plugin';\n" +
        "const TOPIC = 'orders.created';\n" +
        'export function publishOrders(\n' +
        '  broker: { publish(topic: string): Promise<unknown> },\n' +
        '  topic: string,\n' +
        ') {\n' +
        '  void broker.publish(TOPIC);\n' +
        '  return broker.publish(topic);\n' +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('publishes');
    expect(result.err).not.toContain('orders.created');
  });

  it('reads a template literal without substitutions, and skips one with them', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { MessagingPlugin } from '@setu-ts/messaging-plugin';\n" +
        'export function publishOrders(\n' +
        '  broker: { publish(topic: string): Promise<unknown> },\n' +
        '  id: string,\n' +
        ') {\n' +
        '  void broker.publish(`orders.static`);\n' +
        '  return broker.publish(`orders.${id}`);\n' +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toContain('publishes "orders.static"');
    expect(result.err).not.toContain('orders.${id}');
  });

  it('does not scan a topic in a comment', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { MessagingPlugin } from '@setu-ts/messaging-plugin';\n" +
        "// broker.publish('orders.created') — the old topic, commented out\n" +
        'export function publishOrders() {\n' +
        '  return;\n' +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('publishes');
  });

  it('scans a file that references CAPABILITIES.MESSAGING', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { CAPABILITIES } from '@setu-ts/common';\n" +
        'export const capability = CAPABILITIES.MESSAGING;\n' +
        'export function publishOrders(broker: { publish(topic: string): Promise<unknown> }) {\n' +
        "  return broker.publish('orders.created');\n" +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toContain(
      'warning: apps/orders/src/topics.ts:4 publishes "orders.created", which the NATS stream (subjects app.>) refuses; rename it under app.',
    );
  });

  it.each([
    ['publish', 'publishes'],
    ['request', 'requests'],
    ['respond', 'responds on'],
    ['subscribe', 'subscribes to'],
  ] as const)('names the .%s call with "%s"', async (method, verb) => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { MessagingPlugin } from '@setu-ts/messaging-plugin';\n" +
        `export function calls(broker: { ${method}(topic: string): Promise<unknown> }) {\n` +
        `  return broker.${method}('orders.created');\n` +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toContain(
      `apps/orders/src/topics.ts:3 ${verb} "orders.created", which the NATS stream`,
    );
  });

  it('reads the topic: property of a defineIntegrationEvent options object', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { defineIntegrationEvent } from '@setu-ts/messaging-plugin';\n" +
        'export const orderPlaced = defineIntegrationEvent<{ orderId: string }>({\n' +
        "  type: 'orders.placed',\n" +
        '  version: 1,\n' +
        "  topic: 'orders.created',\n" +
        '  parse: (value) => value as { orderId: string },\n' +
        '});\n',
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toContain(
      'warning: apps/orders/src/topics.ts:5 declares for "orders.created", which the NATS stream (subjects app.>) refuses; rename it under app.',
    );
  });

  it('does not warn about a literal topic outside app. when the target is not NATS', async () => {
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import { MessagingPlugin } from '@setu-ts/messaging-plugin';\n" +
        'export function publishOrders(broker: { publish(topic: string): Promise<unknown> }) {\n' +
        "  return broker.publish('orders.created');\n" +
        '}\n',
    );
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('publishes');
  });

  it('prints the NATS note after every switch to NATS, once', async () => {
    const ws = await workspace({
      members: [
        ['orders', 'microservice'],
        ['billing', 'microservice'],
      ],
    });
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err).toBe(0);
    const note = result.out.split('Every topic published through NATS must start with `app.`');
    expect(note.length - 1).toBe(1);
  });

  it('does not print the NATS note on a switch to another broker', async () => {
    const ws = await workspace();
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code, result.err).toBe(0);
    expect(result.out).not.toContain('Every topic published through NATS must start with `app.`');
  });
});

// §3.6: a member whose gRPC targets need a discovery nothing registers is told
// the lines to add — and after they are added, the switch goes ahead.
describe('a gRPC caller member — the discovery it needs', () => {
  async function callerWithDiscovery(importLines: string, discoveryCall: string) {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';",
          `import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\n${importLines}\nimport { discoveryOptions } from './src/discovery/services.ts';`,
        )
        .replace(
          '      ...transportPlugins(),',
          `      ${discoveryCall}\n      ...transportPlugins(),`,
        ),
    );
    return ws;
  }

  it('gives a generated rest member the discovery wiring, the import and the package', async () => {
    const ws = await workspace({ members: [['billing', 'microservice', 'grpc']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    expect(config).toContain(
      "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
    );
    expect(config).toContain("import { discoveryOptions } from './src/discovery/services.ts';");
    expect(config).toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
    expect(JSON.parse(ws.read('apps/orders/deno.json')).imports).toMatchObject({
      '@setu-ts/service-discovery-plugin': expect.any(String),
    });
  });

  it('refuses a rest member whose config does not register the discovery, naming the lines to add', async () => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    expect(ws.read('apps/orders/setu.config.ts')).not.toContain('ServiceDiscoveryPlugin');
    const before = ws.fs.projectWrites.length;
    const refused = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('apps/orders/setu.config.ts');
    expect(refused.err).toContain('does not register the discovery');
    expect(refused.err).toContain(
      "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
    );
    expect(refused.err).toContain(
      "import { discoveryOptions } from './src/discovery/services.ts';",
    );
    expect(refused.err).toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
    expect(refused.err).toContain('Nothing was written.');
    // Nothing at all is written, and billing stays http.
    expect(ws.fs.projectWrites).toHaveLength(before);
    expect(
      JSON.parse(ws.read('setu.workspace.json')).members.find(
        (m: { name: string }) => m.name === 'billing',
      ).rpc,
    ).toBeUndefined();
  });

  // The same signal, for a harmless reason: a rest member with no gRPC targets
  // has nothing to register, and the switch is not held up over it.
  it('does not refuse a member with no gRPC targets', async () => {
    const ws = await workspace({ members: [['orders', 'rest']] });
    const before = ws.fs.projectWrites.length;
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('does not register the discovery');
    expect(ws.fs.projectWrites.length).toBeGreaterThan(before);
  });

  it('lets the same rest member through once it hand-wires the discovery', async () => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';",
          "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\nimport { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';\nimport { discoveryOptions } from './src/discovery/services.ts';",
        )
        .replace(
          '      ...transportPlugins(),',
          '      ServiceDiscoveryPlugin(discoveryOptions()),\n      ...transportPlugins(),',
        ),
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code, result.err).toBe(0);
    expect(
      JSON.parse(ws.read('setu.workspace.json')).members.find(
        (m: { name: string }) => m.name === 'billing',
      ).rpc,
    ).toBe('grpc');
    // The class-2 merge gives the caller the discovery package its config imports.
    expect(JSON.parse(ws.read('apps/orders/deno.json')).imports).toMatchObject({
      '@setu-ts/service-discovery-plugin': expect.any(String),
    });
  });

  it('accepts an aliased ServiceDiscoveryPlugin registration', async () => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';",
          "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\nimport { ServiceDiscoveryPlugin as Discovery } from '@setu-ts/service-discovery-plugin';\nimport { discoveryOptions } from './src/discovery/services.ts';",
        )
        .replace(
          '      ...transportPlugins(),',
          '      Discovery(discoveryOptions()),\n      ...transportPlugins(),',
        ),
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('does not register the discovery');
  });

  it.each([
    [
      'a plain registration after another package import',
      "import { DiscoveryUnavailableError } from '@setu-ts/service-discovery-plugin';\nimport { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
      'ServiceDiscoveryPlugin(discoveryOptions()),',
    ],
    [
      'a dollar-prefixed alias',
      "import { ServiceDiscoveryPlugin as $Discovery } from '@setu-ts/service-discovery-plugin';",
      '$Discovery(discoveryOptions()),',
    ],
    [
      'a namespace import',
      "import * as sd from '@setu-ts/service-discovery-plugin';",
      'sd.ServiceDiscoveryPlugin(discoveryOptions()),',
    ],
    [
      'a plain named import',
      "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
      'ServiceDiscoveryPlugin(discoveryOptions()),',
    ],
  ] as const)('accepts discovery registered through %s', async (_label, importLine, call) => {
    const ws = await callerWithDiscovery(importLine, call);
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('does not register the discovery');
  });

  it.each([
    [
      'only createDefaultDiscoveryHttp is called',
      "import { ServiceDiscoveryPlugin, createDefaultDiscoveryHttp } from '@setu-ts/service-discovery-plugin';",
      'SomePlugin({ http: createDefaultDiscoveryHttp() }),',
      false,
    ],
    [
      'only a StaticProvider is constructed',
      "import { StaticProvider } from '@setu-ts/service-discovery-plugin';",
      'SomePlugin({ p: new StaticProvider(x) }),',
      true,
    ],
    [
      'only a DiscoveryUnavailableError is constructed',
      "import { DiscoveryUnavailableError } from '@setu-ts/service-discovery-plugin';",
      'SomePlugin({ error: new DiscoveryUnavailableError() }),',
      true,
    ],
    [
      'the same symbol comes from another package',
      "import { ServiceDiscoveryPlugin } from '@setu-ts/common';",
      'ServiceDiscoveryPlugin(discoveryOptions()),',
      // The name is already bound, so a second import would not compile: the refusal says
      // to import it from the plugin package in its place (asserted below).
      false,
    ],
    [
      'a same-named local function is called without the package import',
      '',
      'ServiceDiscoveryPlugin(discoveryOptions()),',
      true,
    ],
    [
      'a namespace lookalike is called',
      "import * as sd from '@setu-ts/service-discovery-plugin';",
      'sdXServiceDiscoveryPlugin(discoveryOptions()),',
      // The namespace import is the plugin's import: the suggested call goes through it.
      false,
    ],
    [
      'the registration appears only in a comment',
      "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
      '// ServiceDiscoveryPlugin(discoveryOptions()),',
      false,
    ],
  ] as const)('refuses discovery when %s', async (_label, importLine, call, suggestsImport) => {
    const ws = await callerWithDiscovery(importLine, call);
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('does not register the discovery');
    const importSuggestion =
      "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';";
    expect(result.err.includes(importSuggestion)).toBe(suggestsImport);
    if (importLine.includes("'@setu-ts/common'")) {
      expect(result.err).toContain(
        "ServiceDiscoveryPlugin is already imported from '@setu-ts/common'; import it from '@setu-ts/service-discovery-plugin' in its place",
      );
    }
  });

  it.each([
    ['an unterminated comment', '\n/* never closed\n', 'an unterminated literal or comment'],
    [
      'an import() of a variable',
      "\nconst name = './x.ts';\nexport const loaded = import(name);\n",
      'an import() whose argument is not a string',
    ],
    // The scanner names the construct it stopped at, and its line.
    ['a template literal', '\nexport const label = `orders`;\n', /template literal at line \d+/],
    [
      'a computed member access',
      '\nexport const arg = process.argv[2];\n',
      /computed member access at line \d+/,
    ],
  ] as const)(
    'refuses a discovery config it cannot read (%s) with the reason, not lines',
    async (_label, tail, reason) => {
      const ws = await callerWithDiscovery(
        "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
        'ServiceDiscoveryPlugin(discoveryOptions()),',
      );
      const path = 'apps/orders/setu.config.ts';
      await ws.write(path, `${ws.read(path)}${tail}`);
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        'apps/orders/setu.config.ts cannot be read to check its transport and discovery wiring (',
      );
      if (typeof reason === 'string') expect(result.err).toContain(`(${reason})`);
      else expect(result.err).toMatch(reason);
      expect(result.err).toContain(
        'Make sure it registers discovery exactly once, through `ServiceDiscoveryPlugin(…)` (with `discoveryOptions()` or a provider of its own)',
      );
      // It no longer promises that a re-run will pass, and offers no line that would register
      // the plugin a second time.
      expect(result.err).not.toContain('then run this again');
      expect(result.err).not.toContain('  ServiceDiscoveryPlugin(discoveryOptions()),');
    },
  );

  it.each([
    ['LF', '\n', 'line 3'],
    ['CR only', '\r', 'line 3'],
    ['a U+2028 line separator', '\u2028', 'line 3'],
  ] as const)(
    'reports the exact line of the construct with %s line endings',
    async (_label, eol, line) => {
      const ws = await callerWithDiscovery(
        "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
        'ServiceDiscoveryPlugin(discoveryOptions()),',
      );
      const path = 'apps/orders/setu.config.ts';
      // The construct sits on the third line, after two comment lines, whatever terminates them.
      await ws.write(
        path,
        ['// one', '// two', 'export const arg = process.argv[2];', ws.read(path)].join(eol),
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      // The scanner stops at the first construct it cannot read on line 3 (U+2028 is itself
      // one); the line, counted over every terminator, is what this pins.
      expect(result.err).toMatch(new RegExp(`\\([^)]* at ${line}\\)`));
    },
  );

  it('accepts the plugin imported by name from a project module that re-exports it', async () => {
    const ws = await callerWithDiscovery(
      "import { ServiceDiscoveryPlugin } from './src/plugins/discovery.ts';",
      'ServiceDiscoveryPlugin(discoveryOptions()),',
    );
    await ws.write(
      'apps/orders/src/plugins/discovery.ts',
      "export { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';\n",
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('does not register the discovery');
  });

  // The discovery check follows the config's import graph (esbuild, as `setu build` reads a member).
  describe('the config import graph', () => {
    it('accepts a registration in a project module the config spreads in', async () => {
      const ws = await callerWithDiscovery(
        "import { platformPlugins } from './src/platform.ts';",
        '...platformPlugins,',
      );
      await ws.write(
        'apps/orders/src/platform.ts',
        "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';\n" +
          "import { discoveryOptions } from './discovery/services.ts';\n" +
          'export const platformPlugins = [ServiceDiscoveryPlugin(discoveryOptions())];\n',
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code, result.err).toBe(0);
      expect(result.err).not.toContain('does not register the discovery');
    });

    it('accepts a registration reached through a namespace import, two modules deep', async () => {
      const ws = await callerWithDiscovery(
        "import * as platform from './src/platform/index.ts';",
        '...platform.plugins,',
      );
      await ws.write(
        'apps/orders/src/platform/index.ts',
        "export { platformPlugins as plugins } from './discovery.ts';\n",
      );
      await ws.write(
        'apps/orders/src/platform/discovery.ts',
        "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';\n" +
          "import { discoveryOptions } from '../discovery/services.ts';\n" +
          'export const platformPlugins = [ServiceDiscoveryPlugin(discoveryOptions())];\n',
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code, result.err).toBe(0);
    });

    it('refuses with no lines to paste when an import cannot be resolved', async () => {
      const ws = await callerWithDiscovery(
        "import { platformPlugins } from './src/missing.ts';",
        '...platformPlugins,',
      );
      const before = ws.fs.projectWrites.length;
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        'apps/orders/setu.config.ts registers no ServiceDiscoveryPlugin that this check can see',
      );
      expect(result.err).toContain('./src/missing.ts (imported by');
      expect(result.err).toContain(
        'do not add a second one: the app throws at startup on a duplicate plugin',
      );
      expect(result.err).not.toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
      expect(ws.fs.projectWrites).toHaveLength(before);
    });

    it('accepts a direct registration even beside an import it cannot resolve', async () => {
      const ws = await callerWithDiscovery(
        "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';\n" +
          "import { extras } from './src/missing.ts';",
        'ServiceDiscoveryPlugin(discoveryOptions()),\n      ...extras,',
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code, result.err).toBe(0);
    });

    it('accepts a registration in a module a hand-written scanner gives up on', async () => {
      const ws = await callerWithDiscovery(
        "import { platformPlugins } from './src/platform.ts';",
        '...platformPlugins,',
      );
      await ws.write(
        'apps/orders/src/platform.ts',
        "import { z } from 'zod';\n" +
          "import { ServiceDiscoveryPlugin as Discovery } from '@setu-ts/service-discovery-plugin';\n" +
          "import { discoveryOptions } from './discovery/services.ts';\n" +
          'const tag = `orders-${z.string().parse("a")}`;\n' +
          'export const platformPlugins = [Discovery(discoveryOptions()), tag];\n',
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code, result.err).toBe(0);
    });

    it('accepts an aliased re-export called in the config', async () => {
      const ws = await callerWithDiscovery(
        "import { Discovery } from './src/platform.ts';",
        'Discovery(discoveryOptions()),',
      );
      await ws.write(
        'apps/orders/src/platform.ts',
        "export { ServiceDiscoveryPlugin as Discovery } from '@setu-ts/service-discovery-plugin';\n",
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code, result.err).toBe(0);
    });

    it('does not count a registration only an unused helper holds', async () => {
      const ws = await callerWithDiscovery(
        "import { legacy } from './src/legacy.ts';\nvoid legacy;",
        '',
      );
      await ws.write(
        'apps/orders/src/legacy.ts',
        "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';\n" +
          'export function legacy() { return ServiceDiscoveryPlugin(); }\n',
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      expect(result.err).toContain('does not register the discovery');
    });

    it('refuses with no lines to paste when a workspace library may hold the registration', async () => {
      const ws = await callerWithDiscovery(
        "import { platformPlugins } from './src/platform.ts';",
        '...platformPlugins,',
      );
      await ws.write(
        'apps/orders/src/platform.ts',
        "export { platformPlugins } from '@acme/platform';\n",
      );
      await ws.write('libs/platform/package.json', '{"name":"@acme/platform"}');
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      expect(result.err).toContain('@acme/platform (a package or alias, not read)');
      expect(result.err).not.toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
    });

    it('refuses with no lines to paste when an undeclared alias may hold the registration', async () => {
      const ws = await callerWithDiscovery(
        "import { platformPlugins } from './src/platform.ts';",
        '...platformPlugins,',
      );
      await ws.write(
        'apps/orders/src/platform.ts',
        "export { platformPlugins } from '@app/platform';\n",
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      expect(result.err).toContain('@app/platform (a package or alias, not read)');
      expect(result.err).toContain('If none of them registers it, register discovery once');
      expect(result.err).not.toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
    });

    it('refuses with no lines to paste when an import-map alias for project code may hold it', async () => {
      const ws = await callerWithDiscovery(
        "import { platformPlugins } from './src/platform.ts';",
        '...platformPlugins,',
      );
      await ws.write(
        'apps/orders/src/platform.ts',
        "export { platformPlugins } from 'app/registry.ts';\n",
      );
      const manifest = JSON.parse(ws.read('apps/orders/deno.json')) as {
        imports?: Record<string, string>;
      };
      await ws.write(
        'apps/orders/deno.json',
        JSON.stringify({ ...manifest, imports: { ...manifest.imports, 'app/': './src/' } }),
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      expect(result.err).toContain('app/registry.ts (a package or alias, not read)');
      expect(result.err).not.toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
    });

    it('never suggests the bare import for a plugin the config imports through npm:', async () => {
      const ws = await callerWithDiscovery(
        "import { ServiceDiscoveryPlugin } from 'npm:@setu-ts/service-discovery-plugin@0.13.0';\nvoid ServiceDiscoveryPlugin;",
        '',
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      // The config reader refuses the `npm:` import itself: no lines to paste.
      expect(result.err).toContain('cannot be read to check its transport and discovery wiring');
      expect(result.err).not.toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
      expect(result.err).not.toContain(
        "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
      );
    });

    it('refuses with no lines to paste when a starter that can register it is imported', async () => {
      const ws = await callerWithDiscovery(
        "import { platformPlugins } from './src/platform.ts';",
        '...platformPlugins,',
      );
      await ws.write(
        'apps/orders/src/platform.ts',
        "import { buildRestPlugins } from '@setu-ts/rest-starter';\n" +
          "import { discoveryOptions } from './discovery/services.ts';\n" +
          'export const platformPlugins = buildRestPlugins({ serviceDiscovery: discoveryOptions() });\n',
      );
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        '@setu-ts/rest-starter (a package that can register it, not read)',
      );
      expect(result.err).not.toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
      // The way out: the registration moved where the check can see it.
      expect(result.err).toContain(
        "for a starter's `serviceDiscovery` option, drop the option and register ServiceDiscoveryPlugin(discoveryOptions()) in the plugin list",
      );
    });

    it('still names the lines to add when no module in the graph registers it', async () => {
      const ws = await callerWithDiscovery(
        "import { platformPlugins } from './src/platform.ts';",
        '...platformPlugins,',
      );
      await ws.write('apps/orders/src/platform.ts', 'export const platformPlugins = [];\n');
      const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
      expect(result.code).toBe(1);
      expect(result.err).toContain('does not register the discovery');
      expect(result.err).toContain('ServiceDiscoveryPlugin(discoveryOptions()),');
    });
  });

  it('accepts the plugin called through a namespace import of a project module', async () => {
    const ws = await callerWithDiscovery(
      "import * as plugins from './src/plugins/discovery.ts';",
      'plugins.ServiceDiscoveryPlugin(discoveryOptions()),',
    );
    await ws.write(
      'apps/orders/src/plugins/discovery.ts',
      "export { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';\n",
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('does not register the discovery');
  });

  it('names the import to change when discoveryOptions comes from another path', async () => {
    const ws = await callerWithDiscovery(
      "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
      '',
    );
    const path = 'apps/orders/setu.config.ts';
    await ws.write(
      path,
      ws
        .read(path)
        .replace(
          "import { discoveryOptions } from './src/discovery/services.ts';",
          "import { discoveryOptions } from './src/discovery/services.js';",
        ),
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      "discoveryOptions is already imported from './src/discovery/services.js'; import it from './src/discovery/services.ts' in its place",
    );
    expect(result.err).not.toContain(
      "import { discoveryOptions } from './src/discovery/services.ts';",
    );
  });

  it('names the type-only import to change rather than suggesting a second import', async () => {
    const ws = await callerWithDiscovery(
      "import type { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
      '',
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      "drop `type` from the existing import of ServiceDiscoveryPlugin from '@setu-ts/service-discovery-plugin'",
    );
    expect(result.err).not.toContain(
      "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
    );
  });

  it('suggests the call under the names the config already imports them by', async () => {
    const ws = await callerWithDiscovery(
      "import { ServiceDiscoveryPlugin as Discovery } from '@setu-ts/service-discovery-plugin';",
      '',
    );
    const path = 'apps/orders/setu.config.ts';
    await ws.write(
      path,
      ws
        .read(path)
        .replace(
          "import { discoveryOptions } from './src/discovery/services.ts';",
          "import { discoveryOptions as opts } from './src/discovery/services.ts';",
        ),
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('  Discovery(opts()),');
    // Both are imported already, under their aliases: no import line is suggested.
    expect(result.err).not.toContain('import { ServiceDiscoveryPlugin } from');
    expect(result.err).not.toContain('import { discoveryOptions } from');
  });

  it.each([
    [
      'a default plus named alias import',
      "import Def, { ServiceDiscoveryPlugin as Discovery } from '@setu-ts/service-discovery-plugin';",
      'Discovery(discoveryOptions()),',
    ],
  ])('accepts discovery registered through %s', async (_label, importLine, call) => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';",
          `import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\n${importLine}\nimport { discoveryOptions } from './src/discovery/services.ts';`,
        )
        .replace('      ...transportPlugins(),', `      ${call}\n      ...transportPlugins(),`),
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('does not register the discovery');
  });

  it('does not mistake an unused namespace import for a discovery registration', async () => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config.replace(
        "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';",
        "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\nimport * as sd from '@setu-ts/service-discovery-plugin';",
      ),
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('does not register the discovery');
    // The namespace already imports the plugin, so the call is suggested through it and
    // no second import line is.
    expect(result.err).toContain('  sd.ServiceDiscoveryPlugin(discoveryOptions()),');
    expect(result.err).not.toContain(
      "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
    );
  });

  it.each([
    'import { type ServiceDiscoveryPlugin }',
    'import type { ServiceDiscoveryPlugin }',
    'import { type ServiceDiscoveryPlugin as Discovery }',
    'import type { ServiceDiscoveryPlugin as Discovery }',
  ])('does not count %s as a value import', async (importClause) => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config.replace(
        "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';",
        `import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\n${importClause} from '@setu-ts/service-discovery-plugin';`,
      ),
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('does not register the discovery');
    // Under its own name a type import blocks a second import of it ("Duplicate identifier"),
    // so the refusal says to drop `type`; under an alias the plain import line compiles.
    expect(result.err).toContain(
      importClause.includes(' as ')
        ? "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';"
        : "drop `type` from the existing import of ServiceDiscoveryPlugin from '@setu-ts/service-discovery-plugin'",
    );
  });

  it('accepts a member that registers its own consul discovery without discoveryOptions', async () => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'orders',
      '--template',
      'rest',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/orders/setu.config.ts');
    await ws.write(
      'apps/orders/setu.config.ts',
      config
        .replace(
          "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';",
          "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\nimport { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';",
        )
        .replace(
          '      ...transportPlugins(),',
          "      ServiceDiscoveryPlugin({ provider: 'consul' }),\n      ...transportPlugins(),",
        ),
    );
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code, result.err).toBe(0);
    expect(result.err).not.toContain('does not register the discovery');
    expect(result.err).not.toContain('import { discoveryOptions }');
  });

  it('refuses a full-stack member whose config lacks the starter discovery option, and accepts the restored one', async () => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'web',
      '--template',
      'full-stack',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const config = ws.read('apps/web/setu.config.ts');
    expect(config).toContain('serviceDiscovery: discoveryOptions(),');
    await ws.write(
      'apps/web/setu.config.ts',
      config.replace('        serviceDiscovery: discoveryOptions(),\n', ''),
    );
    const before = ws.fs.projectWrites.length;
    const refused = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('apps/web/setu.config.ts');
    expect(refused.err).toContain('does not register the discovery');
    expect(refused.err).toContain('serviceDiscovery: discoveryOptions(),');
    // The full-stack form: the starter owns the plugin, so no import line names it.
    expect(refused.err).not.toContain('import { ServiceDiscoveryPlugin }');
    // The map import is already in the config, so it is not reprinted.
    expect(refused.err).not.toContain('import { discoveryOptions }');
    expect(ws.fs.projectWrites).toHaveLength(before);
    // Hand-wire it back: the switch proceeds and the manifest gains the package.
    const restored = ws
      .read('apps/web/setu.config.ts')
      .replace(
        '        queue: { ...queueOptions(config) },',
        '        queue: { ...queueOptions(config) },\n        serviceDiscovery: discoveryOptions(),',
      );
    await ws.write('apps/web/setu.config.ts', restored);
    const result = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(ws.read('apps/web/deno.json')).imports).toMatchObject({
      '@setu-ts/service-discovery-plugin': expect.any(String),
    });
  });

  it('names the starter option, not the plugin, when a full-stack config cannot be read', async () => {
    const ws = await workspace({ members: [['billing', 'microservice']] });
    const added = await ws.run([
      'g',
      'app',
      'web',
      '--template',
      'full-stack',
      '--depends-on',
      'billing',
    ]);
    expect(added.code, added.err).toBe(0);
    const path = 'apps/web/setu.config.ts';
    await ws.write(path, `${ws.read(path)}\nexport const label = \`web\`;\n`);
    const refused = await ws.run(['workspace', 'rpc', 'billing', 'grpc']);
    expect(refused.code).toBe(1);
    // The starter turns the option into the plugin; registering the plugin as well would
    // register it twice.
    expect(refused.err).toContain(
      'Make sure it registers discovery exactly once, through the `serviceDiscovery` option (`discoveryOptions()` or a provider of its own)',
    );
    expect(refused.err).not.toContain('ServiceDiscoveryPlugin(discoveryOptions())');
  });
});

describe('an adopted member is told what to add, not that setu sync must write it', () => {
  const ADOPTED_PROJECT: Readonly<Record<string, string>> = {
    '/work/svc/deno.json': '{ "tasks": { "start": "deno run main.ts" } }\n',
    '/work/svc/setu.config.ts': 'export function createApp() {}\n',
    '/work/svc/main.ts':
      "import { createApp } from './setu.config.ts';\n" +
      '\nconst app = await createApp();\n\n' +
      'await app.start({ port: 3000 });\n',
    '/work/svc/README.md': '# svc\n',
  };

  /** Adopts the project and returns a runner for the workspace at /work/svc. */
  async function adoptedWorkspace() {
    const fs = createFakeFs(ADOPTED_PROJECT);
    const run = async (args: readonly string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(args, {
        fs,
        cwd: '/work/svc',
        now: () => 0,
        log: (line) => out.push(line),
        error: (line) => err.push(line),
      });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };
    const adopted = await run(['adopt', '--name', 'web']);
    expect(adopted.code, adopted.err).toBe(0);
    return { fs, run };
  }

  it('refuses without mentioning setu sync, and the module is already there', async () => {
    const { fs, run } = await adoptedWorkspace();
    expect(fs.has('/work/svc/apps/web/src/transport/index.ts')).toBe(true);
    const before = fs.projectWrites.length;
    const result = await run(['workspace', 'broker', 'redis']);
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      'apps/web/setu.config.ts does not read its CLI-owned transport module',
    );
    expect(result.err).not.toContain('setu sync');
    expect(result.err).toContain(
      "import { runtimeOptions, transportPlugins } from './src/transport/index.ts';",
    );
    expect(fs.projectWrites.length).toBe(before);
  });

  it('keeps the setu sync clause for a member with no module', async () => {
    const ws = await workspace();
    await ws.write('apps/orders/setu.config.ts', 'const text = `${x}`;\n');
    await ws.fs.rm(`${ROOT}/apps/orders/src/transport/index.ts`);
    const result = await ws.run(['workspace', 'broker', 'redis']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('setu sync');
  });

  it('works after the printed lines are added, and rpc follows', async () => {
    const { fs, run } = await adoptedWorkspace();
    const config = fs.read('/work/svc/apps/web/setu.config.ts');
    expect(config).toBe('export function createApp() {}\n');
    await fs.writeFile(
      '/work/svc/apps/web/setu.config.ts',
      new TextEncoder().encode(
        "import { runtimeOptions, transportPlugins } from './src/transport/index.ts';\n" +
          '\n' +
          'export function createApp() {\n' +
          "  return { plugins: [...transportPlugins(), { name: 'runtime', args: runtimeOptions() }] };\n" +
          '}\n',
      ),
    );

    const brokered = await run(['workspace', 'broker', 'redis']);
    expect(brokered.code, brokered.err).toBe(0);
    expect(JSON.parse(fs.read('/work/svc/setu.workspace.json')).broker).toBe('redis');

    const rpced = await run(['workspace', 'rpc', 'web', 'grpc']);
    expect(rpced.code, rpced.err).toBe(0);
    expect(JSON.parse(fs.read('/work/svc/setu.workspace.json')).members[0].rpc).toBe('grpc');
    expect(fs.read('/work/svc/apps/web/src/transport/index.ts')).toContain('GrpcPlugin');
  });
});

describe('a switch over a large member', () => {
  it('refuses on ~130,000 orphaned lines without overflowing the stack', async () => {
    // A spread push of this many hits throws RangeError: Maximum call stack size exceeded.
    const ws = await workspace({ broker: 'redis' });
    await ws.write(
      'apps/orders/src/cache.ts',
      "export const url = Deno.env.get('REDIS_URL');\n".repeat(130_000),
    );
    const refused = await ws.run(['workspace', 'broker', 'nats']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('apps/orders/src/cache.ts:130000 — reads REDIS_URL');
  }, 60_000);

  it('warns about ~130,000 NATS topics without overflowing the stack', async () => {
    // A spread push of this many warnings throws RangeError: Maximum call stack size exceeded.
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import '@setu-ts/messaging-plugin';\n" + "b.publish('x');\n".repeat(130_000),
    );
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(result.code, result.err.slice(0, 500)).toBe(0);
    expect(result.err).toContain('apps/orders/src/topics.ts:130001 publishes "x"');
  }, 60_000);

  it('numbers NATS warnings in linear time', async () => {
    // Slicing and splitting the file per match took ~11 s on 40,000 matches and
    // grows with the square: ~45 s on 80,000. The bound leaves a wide margin
    // either side, so a busy machine does not fail the linear code.
    const ws = await workspace();
    await ws.write(
      'apps/orders/src/topics.ts',
      "import '@setu-ts/messaging-plugin';\n" + "b.publish('x');\n".repeat(80_000),
    );
    const started = performance.now();
    const result = await ws.run(['workspace', 'broker', 'nats']);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(result.err).toContain('apps/orders/src/topics.ts:2 publishes "x"');
    expect(result.err).toContain('apps/orders/src/topics.ts:80001 publishes "x"');
  }, 120_000);

  it('numbers NATS warnings in linear time across files with the same text', async () => {
    // Line starts kept from one file and compared by value made every match in
    // an identical later file compare the whole text again: ~10 s for four files
    // of 100,000 lines, and ~4 times that at 200,000.
    const ws = await workspace();
    const text = "import '@setu-ts/messaging-plugin';\n" + "b.publish('x');\n".repeat(200_000);
    for (const name of ['a', 'b', 'c', 'd']) await ws.write(`apps/orders/src/${name}.ts`, text);
    const started = performance.now();
    const result = await ws.run(['workspace', 'broker', 'nats']);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(10_000);
    for (const name of ['a', 'b', 'c', 'd'])
      expect(result.err).toContain(`apps/orders/src/${name}.ts:200001 publishes "x"`);
  }, 120_000);
});
