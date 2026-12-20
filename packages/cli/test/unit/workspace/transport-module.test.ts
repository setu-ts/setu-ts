import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  renderTransportModule,
  TRANSPORT_MODULE,
  TRANSPORT_SPECIFIER,
  transportModuleShape,
  type TransportModuleInput,
} from '../../../src/workspace/transport-module.ts';
import { BROKERS, brokerSpec, type BrokerName } from '../../../src/workspace/transport.ts';
import { rpcSpec } from '../../../src/workspace/rpc.ts';
import { workspaceProfile } from '../../../src/workspace/runtime-profile.ts';

/**
 * Builds a module input with defaults for everything a case does not name.
 *
 * @param overrides - The fields the case sets
 * @returns The input
 */
function input(
  overrides: Partial<Omit<TransportModuleInput, 'broker' | 'rpc'>> & {
    readonly broker?: BrokerName;
    readonly rpc?: 'http' | 'grpc';
    readonly nodeRedis?: boolean;
  } = {},
): TransportModuleInput {
  const { broker = 'memory', rpc = 'http', nodeRedis = false, ...rest } = overrides;
  return {
    broker: brokerSpec(broker, nodeRedis ? 'node-redis' : 'ioredis'),
    rpc: rpcSpec(rpc),
    host: 'plugin-list',
    profile: workspaceProfile('deno'),
    messaging: true,
    queue: true,
    member: 'orders',
    ...rest,
  };
}

/**
 * Extracts the literals the rendered csrf exclusions carry, as source text,
 * in source order. The JSDoc above the function mentions the shape as prose;
 * this reads only the function's own body.
 *
 * @param module - A rendered transport module's source
 * @returns The literals' source text
 */
/**
 * The rendered exclusions as the patterns the generated module builds: each literal's
 * string escapes are undone the way the JavaScript parser undoes them.
 */
function renderedExclusions(member = 'orders'): readonly RegExp[] {
  const module = renderTransportModule(input({ host: 'app-factory', rpc: 'grpc', member }));
  return exclusionsOf(module).map((literal) => new RegExp(literal.replaceAll('\\\\', '\\')));
}

function exclusionsOf(module: string): readonly string[] {
  const start = module.indexOf('export function csrfExclusions');
  if (start === -1) return [];
  const end = module.indexOf('}', start);
  const body = module.slice(start, end);
  return [...body.matchAll(/new RegExp\('((?:[^'\\]|\\.)*)'/g)].map((match) => match[1]!);
}

describe('the transport module', () => {
  it('lives at one CLI-owned path the config imports', () => {
    expect(TRANSPORT_MODULE).toBe('src/transport/index.ts');
    expect(TRANSPORT_SPECIFIER).toBe(`./${TRANSPORT_MODULE}`);
  });

  it('says the CLI owns it and names the commands that change it', () => {
    const module = renderTransportModule(input());
    expect(module).toContain('The CLI owns this file');
    expect(module).toContain('setu workspace broker <name>');
    expect(module).toContain('setu workspace rpc <member> <http|grpc>');
  });

  // Every broker × host kind × RPC style: the functions it exports match the
  // shape the config renderer reads, and nothing is read at import time.
  for (const broker of BROKERS) {
    for (const host of ['plugin-list', 'app-factory'] as const) {
      for (const rpc of ['http', 'grpc'] as const) {
        it(`renders ${broker} / ${host} / ${rpc} with exactly the shape's exports`, () => {
          const value = input({ broker, host, rpc });
          const module = renderTransportModule(value);
          const shape = transportModuleShape(value);
          expect(module).toContain("import type { RuntimeOptions } from '@setu-ts/runtime';");
          expect(module).toContain(
            `export function runtimeOptions(): RuntimeOptions {\n  return ${rpc === 'grpc' ? '{ http2: true }' : '{}'};\n}`,
          );
          // The TLS form is named only where it applies: a member that serves gRPC.
          expect(
            module.includes('RuntimePlugin({ http2: { key, cert } }) with discovery secure: true'),
          ).toBe(rpc === 'grpc');
          expect(module.includes('this member does not serve gRPC')).toBe(rpc !== 'grpc');
          expect(module.includes('export function messagingOptions(')).toBe(shape.messaging);
          expect(module.includes('export function queueOptions(')).toBe(shape.queue);
          expect(module.includes('export function csrfExclusions(')).toBe(shape.csrf);
          // The options parameter — and with it the `TransportOptions` export —
          // exists on EVERY member: the config's call keeps its shape across a
          // switch, and a `grpc` option on a member without gRPC throws at
          // start instead of failing that member's type-check.
          expect(module).toContain(
            'export function transportPlugins(options: TransportOptions = {}): readonly IPlugin[] {',
          );
          expect(module).toContain('export interface TransportOptions {');
          // No module-scope read: every environment or config access is inside
          // a function body, so importing the config for `setu commands` reads
          // nothing.
          const topLevel = module
            .split('\n')
            .filter((line) => !line.startsWith(' ') && !line.startsWith('}'));
          expect(topLevel.join('\n')).not.toMatch(/Deno\.env|process\.env|config\.get/);
          expect(module.includes("from '@setu-ts/grpc-plugin'")).toBe(rpc === 'grpc');
          // Typed through the starter on a factory host, which declares neither plugin.
          expect(module.includes("from '@setu-ts/messaging-plugin'")).toBe(host === 'plugin-list');
          expect(module.includes("from '@setu-ts/full-stack-starter'")).toBe(
            host === 'app-factory',
          );
          // Every line inside the 100-column budget the generated formatter uses.
          // A lone string literal (the Service Bus emulator default) is exempt: no
          // formatter breaks a string, and today's configs carry the same line.
          for (const line of module.split('\n')) {
            if (/^\s*'[^']*'[,)]*;?$/.test(line)) continue;
            expect(line.length).toBeLessThanOrEqual(100);
          }
        });
      }
    }
  }

  it('treats an empty config administration string as unset on an app-factory host', () => {
    const module = renderTransportModule(input({ broker: 'service-bus', host: 'app-factory' }));
    expect(module).toContain("...(config.get<string>('SERVICE_BUS_ADMIN_CONNECTION_STRING')\n");
    expect(module).not.toContain(
      "...(config.get<string>('SERVICE_BUS_ADMIN_CONNECTION_STRING') !==",
    );
  });

  it('returns the same options the standalone overlay passes, on a plugin-list host', () => {
    const module = renderTransportModule(input({ broker: 'redis' }));
    expect(module).toContain(
      "  return {\n    broker: 'redis-streams',\n    url: process.env.REDIS_URL || 'redis://127.0.0.1:6379',\n  };",
    );
    expect(module).toContain("    adapter: 'redis',");
    // One read on every runtime: the Deno and the Node module are byte-identical.
    expect(module).toBe(
      renderTransportModule(input({ broker: 'redis', profile: workspaceProfile('node') })),
    );
  });

  it('reads the environment the profile names on npm targets', () => {
    const module = renderTransportModule(
      input({ broker: 'rabbitmq', profile: workspaceProfile('node') }),
    );
    expect(module).toContain('process.env.RABBITMQ_URL');
    expect(module).not.toContain('Deno.env');
  });

  it('honors the workspace endpoint override as the fallback', () => {
    const module = renderTransportModule(
      input({ broker: 'redis', brokerUrl: 'redis://shared:6379' }),
    );
    expect(module).toContain("'redis://shared:6379'");
    expect(module).not.toContain('127.0.0.1');
  });

  it('reads config on an app-factory host and names an unused parameter _config', () => {
    const redis = renderTransportModule(input({ broker: 'redis', host: 'app-factory' }));
    expect(redis).toContain(
      'export function messagingOptions(config: IConfig): StarterMessagingOptions {',
    );
    expect(redis).toContain("config.get<string>('REDIS_URL') || 'redis://127.0.0.1:6379'");
    // NATS has no queue arm: the queue stays in memory and reads nothing.
    const nats = renderTransportModule(input({ broker: 'nats', host: 'app-factory' }));
    expect(nats).toContain('export function queueOptions(_config: IConfig): StarterQueueOptions {');
    expect(nats).toContain('in memory, since the queue has no nats arm');
    const memory = renderTransportModule(input({ host: 'app-factory' }));
    expect(memory).toContain('export function messagingOptions(_config: IConfig)');
    expect(memory).toContain('  return {};');
  });

  it('exports only what a plugin-list member registers', () => {
    const rest = renderTransportModule(input({ messaging: false, queue: false }));
    expect(rest).not.toContain('messagingOptions');
    expect(rest).not.toContain('queueOptions');
    expect(rest).not.toContain("from '@setu-ts/messaging-plugin'");
    const queueOnly = renderTransportModule(input({ messaging: false }));
    expect(queueOnly).toContain('export function queueOptions(): QueuePluginOptions {');
    expect(queueOnly).not.toContain('messagingOptions');
  });

  it('gives a factory host both option functions whatever its plugin list says', () => {
    expect(
      transportModuleShape(input({ host: 'app-factory', messaging: false, queue: false })),
    ).toEqual({
      messaging: true,
      queue: true,
      csrf: true,
    });
  });

  it('imports the project-local node-redis helper only where a client is built', () => {
    const module = renderTransportModule(input({ broker: 'redis', nodeRedis: true }));
    expect(module).toContain("import { nodeRedisClient } from '../node-redis.ts';");
    expect(module).toContain('client: nodeRedisClient(');
    const rest = renderTransportModule(
      input({ broker: 'redis', nodeRedis: true, messaging: false, queue: false }),
    );
    expect(rest).not.toContain('nodeRedisClient');
  });

  it('serves gRPC at the root — no basePath — and exempts what it serves only', () => {
    const grpc = renderTransportModule(input({ host: 'app-factory', rpc: 'grpc' }));
    expect(grpc).toContain('  return [GrpcPlugin({ ...options.grpc })];');
    expect(grpc).not.toContain('mounted under');
    const http = renderTransportModule(input({ host: 'app-factory' }));
    expect(http).not.toContain('GrpcPlugin(');
    expect(http).toContain('export function csrfExclusions(): readonly RegExp[] {\n  return [];');
  });

  it('omits serve and basePath from the config grpc option on serving and calling-only members', () => {
    for (const value of [
      input({ rpc: 'grpc' }),
      input({ host: 'app-factory', rpc: 'grpc' }),
      input({ grpcTargets: ['billing'] }),
      input({ host: 'app-factory', grpcTargets: ['billing'] }),
    ]) {
      const module = renderTransportModule(value);
      expect(module).toContain("readonly grpc?: Omit<GrpcPluginOptions, 'serve' | 'basePath'>;");
      expect(module.replace(/\s+/gu, ' ')).toMatch(
        /type\s+(?:\*\s+)?omits `serve` and `basePath`/iu,
      );
    }
  });

  it('refuses an own serve or basePath at start in the rendered gRPC module', () => {
    // Both gRPC shapes — serving and calling-only — carry the same guard:
    // `Object.hasOwn` re-checks the keys the option's type omits, because a
    // value typed `GrpcPluginOptions` still compiles against the parameter.
    // The message names the key and `setu.config.ts`, and says why: the
    // generated CSRF exemptions and callers assume the root path, and
    // `setu workspace rpc` owns serving.
    for (const value of [input({ rpc: 'grpc' }), input({ grpcTargets: ['billing'] })]) {
      const module = renderTransportModule(value);
      expect(module).toContain('if (Object.hasOwn(options.grpc, key)) {');
      expect(module).toContain(
        "'` in setu.config.ts is not accepted. The generated CSRF exemptions and ' +",
      );
      expect(module).toContain(
        "'callers assume the root path, and `setu workspace rpc` owns serving.',",
      );
    }
    // A member without gRPC keeps its own refusal, which already names the
    // file; it has no reserved-key guard, because there is no `grpc` to guard.
    expect(renderTransportModule(input())).not.toContain('Object.hasOwn');
  });

  it('sends a custom proto package exclusion to the config, which sync does not rewrite', () => {
    const grpc = renderTransportModule(input({ host: 'app-factory', rpc: 'grpc' }));
    expect(grpc).toContain('`setu sync` rewrites this file, so add its exclusion in this');
    expect(grpc).not.toContain('to the array below');
    // The example in the comment is a working exclusion: exact package, any service and method.
    const example = /exclude: \[\.\.\.csrfExclusions\(\), \/(.+)\/\]`/.exec(grpc)?.[1];
    expect(example).toBeDefined();
    const pattern = new RegExp(example!);
    expect(pattern.test('/acme.v1.Orders/Create')).toBe(true);
    expect(pattern.test('/acmexv1.Orders/Create')).toBe(false);
    expect(pattern.test('/acme.v1.Orders/Create/extra')).toBe(false);
  });
});

describe('the transport module — gRPC callers (M139b §3.12)', () => {
  it('registers the client only, serving nothing, for a member that calls gRPC members', () => {
    const module = renderTransportModule(input({ grpcTargets: ['billing', 'tax-rates'] }));
    expect(module).toContain(
      "import { GrpcPlugin, type GrpcPluginOptions } from '@setu-ts/grpc-plugin';",
    );
    expect(module).toContain(
      [
        '  return [',
        '    GrpcPlugin({',
        '      ...options.grpc,',
        '      serve: false,',
        "      clients: { billing: {}, 'tax-rates': {}, ...options.grpc?.clients },",
        '    }),',
        '  ];',
      ].join('\n'),
    );
    expect(module).toContain(
      " * The plugins this member's RPC style adds: `GrpcPlugin` for calling `billing`, `tax-rates` only — this member serves no gRPC.",
    );
  });

  it('adds the clients to a gRPC member that also calls, serving at the root', () => {
    const module = renderTransportModule(
      input({ host: 'app-factory', rpc: 'grpc', grpcTargets: ['billing'] }),
    );
    expect(module).toContain(
      '  return [GrpcPlugin({ ...options.grpc, clients: { billing: {}, ...options.grpc?.clients } })];',
    );
    expect(module).toContain(
      " * The plugins this member's RPC style adds: `GrpcPlugin`, serving at the root, with clients for `billing`.",
    );
    expect(module.replace(/\s+/gu, ' ')).toMatch(/type\s+(?:\*\s+)?omits `serve` and `basePath`/iu);
  });

  it('renders the CSRF exclusions for the served packages only', () => {
    const module = renderTransportModule(
      input({ host: 'app-factory', rpc: 'grpc', grpcTargets: ['billing'] }),
    );
    // One literal per served package: the member's own proto package, health
    // and reflection, with the dots in the package escaped.
    expect(module).toContain("new RegExp('^/orders\\\\.v1\\\\.[A-Za-z_]\\\\w*/[A-Za-z_]\\\\w*$')");
    expect(module).toContain("new RegExp('^/grpc\\\\.health\\\\.v1\\\\.Health/[A-Za-z_]\\\\w*$')");
    expect(module).toContain(
      "new RegExp('^/grpc\\\\.reflection\\\\.v1\\\\.ServerReflection/[A-Za-z_]\\\\w*$')",
    );
    expect(exclusionsOf(module)).toHaveLength(3);
  });

  it('a caller on an app-factory host exempts nothing from CSRF', () => {
    const module = renderTransportModule(input({ host: 'app-factory', grpcTargets: ['billing'] }));
    expect(module).toContain('export function csrfExclusions(): readonly RegExp[] {\n  return [];');
  });

  it('an empty target list renders as before', () => {
    expect(renderTransportModule(input({ grpcTargets: [] }))).toBe(renderTransportModule(input()));
  });
});

describe('the transport module — per-client gRPC options', () => {
  // The three shapes a `GrpcPlugin` call takes, each with the exact generated
  // statement it must render. The member's `grpc` options spread over the
  // generated keys and `clients` merges per target; `serve` — the one key
  // `setu workspace rpc` owns — is written AFTER the spread where the module
  // has one, so a cast in a config cannot override it, and a serving module
  // generates no `serve` key at all (serving is the plugin's default).
  const shapes = [
    {
      name: 'serving-only',
      input: () => input({ rpc: 'grpc' }),
      statement: '  return [GrpcPlugin({ ...options.grpc })];',
      hasServe: false,
    },
    {
      name: 'serving-with-targets',
      input: () => input({ rpc: 'grpc', grpcTargets: ['billing'] }),
      statement:
        '  return [GrpcPlugin({ ...options.grpc, clients: { billing: {}, ...options.grpc?.clients } })];',
      hasServe: false,
    },
    {
      name: 'calling-only',
      input: () => input({ grpcTargets: ['billing'] }),
      statement: [
        '  return [',
        '    GrpcPlugin({',
        '      ...options.grpc,',
        '      serve: false,',
        '      clients: { billing: {}, ...options.grpc?.clients },',
        '    }),',
        '  ];',
      ].join('\n'),
      hasServe: true,
    },
  ] as const;

  for (const host of ['plugin-list', 'app-factory'] as const) {
    for (const shape of shapes) {
      it(`renders the options signature for a ${shape.name} member on the ${host} host`, () => {
        const module = renderTransportModule({ ...shape.input(), host });
        expect(module).toContain('export interface TransportOptions {');
        expect(module).toContain(
          'export function transportPlugins(options: TransportOptions = {}): readonly IPlugin[] {',
        );
        expect(module).toContain(shape.statement);
        // The spread comes first; the generated `serve`, when there is one,
        // comes after it.
        const spread = module.indexOf('...options.grpc');
        expect(spread).toBeGreaterThan(-1);
        const serve = module.indexOf('serve: false');
        if (shape.hasServe) {
          expect(serve).toBeGreaterThan(spread);
        } else {
          // A serving module positively generates no `serve` key: the exact
          // statement above is the whole call.
          expect(serve).toBe(-1);
        }
      });
    }
  }

  it('breaks the call the way both formatters do when the one-line form overflows', () => {
    // Two targets: the one-line form is over the 100-column budget, so the
    // argument object breaks and the `clients` entries stay inline while the
    // `clients` line itself fits.
    const two = renderTransportModule(
      input({ rpc: 'grpc', grpcTargets: ['billing', 'tax-rates'] }),
    );
    expect(two).toContain(
      [
        '  return [',
        '    GrpcPlugin({',
        '      ...options.grpc,',
        "      clients: { billing: {}, 'tax-rates': {}, ...options.grpc?.clients },",
        '    }),',
        '  ];',
      ].join('\n'),
    );
    // Four targets: even the broken form's `clients` line overflows, so the
    // entries go one per line, the way `deno fmt` and Prettier break an object.
    const many = renderTransportModule(
      input({ grpcTargets: ['billing', 'tax-rates', 'inventory', 'shipping'] }),
    );
    expect(many).toContain(
      [
        '  return [',
        '    GrpcPlugin({',
        '      ...options.grpc,',
        '      serve: false,',
        '      clients: {',
        '        billing: {},',
        "        'tax-rates': {},",
        '        inventory: {},',
        '        shipping: {},',
        '        ...options.grpc?.clients,',
        '      },',
        '    }),',
        '  ];',
      ].join('\n'),
    );
  });

  // The neither-serves-nor-calls case keeps the exact text it had before the
  // D15: a member that neither serves nor calls gRPC keeps the SAME call shape
  // as a gRPC member — `transportPlugins(options: TransportOptions = {})` with
  // a `TransportOptions` export — so a config that passes `{ grpc: … }` still
  // compiles and is refused at start, not at the member's type-check. The
  // fixtures are the renders captured from THIS renderer, and byte-identity
  // between two renders is the CLI-ownership pin.
  it('renders the neither-serves-nor-calls module byte-identically, with the options shape', () => {
    for (const host of ['plugin-list', 'app-factory'] as const) {
      const module = renderTransportModule(input({ host }));
      const fixture = readFileSync(
        new URL(`../../fixtures/transport-module-http-${host}.txt`, import.meta.url),
        'utf8',
      );
      expect(module).toBe(fixture);
      expect(renderTransportModule(input({ host }))).toBe(module);
      expect(module).toContain('export interface TransportOptions {');
      expect(module).toContain(
        'export function transportPlugins(options: TransportOptions = {}): readonly IPlugin[] {',
      );
      expect(module).toContain('if (options.grpc !== undefined)');
      // Loose type, no plugin import, and no rendered `GrpcPlugin` call.
      expect(module).toContain('readonly grpc?: Readonly<Record<string, unknown>>;');
      expect(module).not.toContain("from '@setu-ts/grpc-plugin'");
      expect(module).not.toContain('GrpcPlugin(');
      expect(module).toContain('  return [];');
    }
  });
});

describe('the gRPC CSRF exclusions — OD2 A', () => {
  // The plan's shapes (OD2 A): the member's own proto package — `<member with
  // - replaced by _>.v1`, dots escaped — then the plugin's health and
  // reflection services, as patterns (the rendered literals double each
  // backslash). The render is asserted separately, so these patterns and the
  // generated literals cannot drift apart.
  it('exempts the member package, health and reflection at the root', () => {
    const exclusions = renderedExclusions();
    expect(exclusions).toHaveLength(3);
    expect(exclusions[0]!.test('/orders.v1.OrdersService/Create')).toBe(true);
    expect(exclusions[0]!.test('/orders.v1.OrdersService/CreateExtra')).toBe(true);
    expect(exclusions[1]!.test('/grpc.health.v1.Health/Check')).toBe(true);
    expect(exclusions[2]!.test('/grpc.reflection.v1.ServerReflection/ServerReflectionInfo')).toBe(
      true,
    );
    // The plugin serves reflection v1 only, so v1alpha is not exempt (security re-audit F4).
    expect(
      exclusions.some((exclusion) =>
        exclusion.test('/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo'),
      ),
    ).toBe(false);
  });

  it('uses the underscored proto package for an underscored member name', () => {
    const module = renderTransportModule(
      input({ host: 'app-factory', rpc: 'grpc', member: 'tax-rates' }),
    );
    expect(module).toContain(
      "new RegExp('^/tax_rates\\\\.v1\\\\.[A-Za-z_]\\\\w*/[A-Za-z_]\\\\w*$')",
    );
    const exclusion = new RegExp('^/tax_rates\\.v1\\.[A-Za-z_]\\w*/[A-Za-z_]\\w*$');
    expect(exclusion.test('/tax_rates.v1.TaxRateService/Get')).toBe(true);
    expect(exclusion.test('/tax-rates.v1.TaxRateService/Get')).toBe(false);
  });

  it('matches nothing else: ordinary routes, a later-added package, dotted page routes', () => {
    const renders = [
      '/health',
      '/api/orders',
      '/a.b/c',
      '/orders.v2.OrdersService/Create',
      '/orders.v1.NoMethod',
      // Each pattern stops at one method segment, so nothing after it is exempt and a
      // catch-all page action is not reached through an exempt prefix (security audit F1).
      '/grpc.health.v1.Health/Check/extra',
      '/grpc.health.v1.Health/',
      '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo/x',
      '/orders.v1.OrdersService/Create/x',
    ];
    const exclusions = renderedExclusions();
    for (const path of renders) {
      expect(
        exclusions.some((exclusion) => exclusion.test(path)),
        `${path} must not be exempt`,
      ).toBe(false);
    }
    const module = renderTransportModule(input({ host: 'app-factory', rpc: 'grpc' }));
    expect(module).toContain('A proto package the developer adds later is not exempt');
    // The comment states the accepted residual instead of claiming page routes never match.
    expect(module).not.toContain('A page route does not take that shape in practice');
    expect(module).toContain(
      'a POST to\n * an exempt-shaped path no procedure serves (`/<package>.v1.<Name>/<method>`)',
    );
    expect(module).toContain('`SameSite=Lax`');
  });
});
