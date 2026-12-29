import { describe, expect, it } from 'vitest';
import { workspaceProfile } from '../../../src/workspace/runtime-profile.ts';
import { resolveHost } from '../../../src/templates/project-files.ts';
import { getTemplate } from '../../../src/templates/registry.ts';
import { MINIMAL_HOST } from '../../../src/templates/minimal.ts';
import { withWorkspaceMember } from '../../../src/workspace/member-host.ts';
import { BROKERS, brokerSpec } from '../../../src/workspace/transport.ts';
import { TRANSPORT_MODULE, TRANSPORT_SPECIFIER } from '../../../src/workspace/transport-module.ts';
import { rpcSpec } from '../../../src/workspace/rpc.ts';
import {
  DISCOVERY_OPTIONS_EXPORT,
  DISCOVERY_SPECIFIER,
} from '../../../src/workspace/discovery-module.ts';

/** The default transport, which contributes nothing — so those assertions stay about discovery. */
const HTTP = brokerSpec('memory');
const HTTP_RPC = rpcSpec('http');

/**
 * Resolves a template by name, failing the test when it is missing.
 *
 * @param name - The template name
 * @returns Its resolved host
 */
function hostOf(name: string) {
  const template = getTemplate(name);
  expect(template).toBeDefined();
  return resolveHost(template ?? MINIMAL_HOST, 'deno');
}

describe('withWorkspaceMember', () => {
  it('points the discovery wiring at the generated map', () => {
    const member = withWorkspaceMember(hostOf('microservice'), HTTP, HTTP_RPC, 'orders');
    const wiring = member.plugins.find((p) => p.pkg === 'service-discovery-plugin');
    expect(wiring?.args).toBe(`${DISCOVERY_OPTIONS_EXPORT}()`);
  });

  it('brings the map identifier into scope exactly once', () => {
    const member = withWorkspaceMember(hostOf('microservice'), HTTP, HTTP_RPC, 'orders');
    const imports = member.localImports.filter((entry) => entry.from === DISCOVERY_SPECIFIER);
    expect(imports).toEqual([{ symbols: [DISCOVERY_OPTIONS_EXPORT], from: DISCOVERY_SPECIFIER }]);
  });

  it('keeps the template own local imports', () => {
    const base = hostOf('microservice');
    const member = withWorkspaceMember(base, HTTP, HTTP_RPC, 'orders');
    for (const entry of base.localImports) {
      expect(member.localImports).toContainEqual(entry);
    }
  });

  it('leaves every other wiring untouched', () => {
    const base = hostOf('microservice');
    const member = withWorkspaceMember(base, HTTP, HTTP_RPC, 'orders');
    // Discovery, runtime, messaging and queue are the wirings the overlay owns.
    const owned = new Set([
      'runtime',
      'service-discovery-plugin',
      'messaging-plugin',
      'queue-plugin',
    ]);
    const others = member.plugins.filter((p) => !owned.has(p.pkg));
    expect(others).toEqual(base.plugins.filter((p) => !owned.has(p.pkg)));
  });

  // Being REACHABLE by siblings and CONSUMING their map are separate
  // properties. A member without the plugin still appears in every other
  // member's map; adding the import here would put an identifier in its config
  // that no wiring reads.
  it("spreads runtimeOptions() before a template's own RuntimePlugin options, adding none", () => {
    const runtimeArgs = (base: ReturnType<typeof hostOf>): string | undefined =>
      withWorkspaceMember(base, HTTP, HTTP_RPC, 'orders').plugins.find((p) => p.pkg === 'runtime')
        ?.args;
    // rest carries the 1 MiB body cap; it is kept, after the spread.
    expect(runtimeArgs(hostOf('rest'))).toBe('{ ...runtimeOptions(), maxBodyBytes: 1_048_576 }');
    // A RuntimePlugin with no options gains only the call, never an unchosen cap.
    const bare = {
      ...hostOf('rest'),
      plugins: hostOf('rest').plugins.map((p) =>
        p.pkg === 'runtime' ? { pkg: p.pkg, symbol: p.symbol } : p,
      ),
    };
    expect(runtimeArgs(bare)).toBe('runtimeOptions()');
  });

  it('adds no discovery wiring to a member without the discovery plugin', () => {
    for (const base of [hostOf('rest'), resolveHost(MINIMAL_HOST, 'deno')]) {
      const member = withWorkspaceMember(base, HTTP, HTTP_RPC, 'orders');
      expect(member.plugins.filter((p) => p.pkg !== 'runtime')).toEqual(
        base.plugins.filter((p) => p.pkg !== 'runtime'),
      );
      expect(member.localImports.some((entry) => entry.from === DISCOVERY_SPECIFIER)).toBe(false);
    }
  });

  it('gives a member with gRPC targets the discovery wiring its caller needs', () => {
    const member = withWorkspaceMember(
      hostOf('rest'),
      HTTP,
      HTTP_RPC,
      'orders',
      workspaceProfile('deno'),
      undefined,
      ['billing'],
    );
    const wiring = member.plugins.find((p) => p.pkg === 'service-discovery-plugin');
    expect(wiring?.symbol).toBe('ServiceDiscoveryPlugin');
    expect(wiring?.args).toBe(`${DISCOVERY_OPTIONS_EXPORT}()`);
    // Placed after the template's own wirings, the same slot the microservice
    // puts it in, so it renders between the template's set and transportPlugins().
    expect(member.plugins.at(-1)?.pkg).toBe('service-discovery-plugin');
    const imports = member.localImports.filter((entry) => entry.from === DISCOVERY_SPECIFIER);
    expect(imports).toEqual([{ symbols: [DISCOVERY_OPTIONS_EXPORT], from: DISCOVERY_SPECIFIER }]);
  });

  it('gives a member that calls an HTTP member the same wiring, and one that calls none nothing', () => {
    for (const template of ['rest', 'class-based']) {
      const wired = (calls: boolean) =>
        withWorkspaceMember(
          hostOf(template),
          HTTP,
          HTTP_RPC,
          'orders',
          workspaceProfile('node'),
          undefined,
          [],
          calls,
        );
      const caller = wired(true);
      expect(caller.plugins.at(-1)).toMatchObject({
        pkg: 'service-discovery-plugin',
        args: `${DISCOVERY_OPTIONS_EXPORT}()`,
      });
      expect(wired(false).plugins.some((wiring) => wiring.pkg === 'service-discovery-plugin')).toBe(
        false,
      );
    }
  });

  it('gives a class-based member with gRPC targets the same discovery wiring', () => {
    const member = withWorkspaceMember(
      hostOf('class-based'),
      HTTP,
      HTTP_RPC,
      'orders',
      workspaceProfile('deno'),
      undefined,
      ['billing'],
    );
    const wiring = member.plugins.find((p) => p.pkg === 'service-discovery-plugin');
    expect(wiring?.args).toBe(`${DISCOVERY_OPTIONS_EXPORT}()`);
    const imports = member.localImports.filter((entry) => entry.from === DISCOVERY_SPECIFIER);
    expect(imports).toEqual([{ symbols: [DISCOVERY_OPTIONS_EXPORT], from: DISCOVERY_SPECIFIER }]);
  });

  // The discovery wiring a microservice already registers is REWRITTEN to the
  // generated map, never appended a second time.
  it('keeps a microservice member with gRPC targets at one discovery wiring', () => {
    const member = withWorkspaceMember(
      hostOf('microservice'),
      HTTP,
      HTTP_RPC,
      'orders',
      workspaceProfile('deno'),
      undefined,
      ['billing'],
    );
    const wirings = member.plugins.filter((p) => p.pkg === 'service-discovery-plugin');
    expect(wirings).toHaveLength(1);
    expect(wirings[0]?.args).toBe(`${DISCOVERY_OPTIONS_EXPORT}()`);
    const imports = member.localImports.filter((entry) => entry.from === DISCOVERY_SPECIFIER);
    expect(imports).toHaveLength(1);
  });

  // A full-stack member gets its discovery through the starter's option, never
  // an inline wiring — the starter owns that, the plugin list is empty.
  it('gives a full-stack member with gRPC targets the starter-owned option', () => {
    const member = withWorkspaceMember(
      hostOf('full-stack'),
      HTTP,
      HTTP_RPC,
      'storefront',
      workspaceProfile('deno'),
      undefined,
      ['billing'],
    );
    expect(member.plugins).toEqual([]);
    expect(member.appFactoryContext.discoveryOptions).toBe(DISCOVERY_OPTIONS_EXPORT);
    expect(member.appFactory?.args?.({ runtime: 'deno', ...member.appFactoryContext })).toContain(
      `serviceDiscovery: ${DISCOVERY_OPTIONS_EXPORT}()`,
    );
    const imports = member.localImports.filter((entry) => entry.from === DISCOVERY_SPECIFIER);
    expect(imports).toEqual([{ symbols: [DISCOVERY_OPTIONS_EXPORT], from: DISCOVERY_SPECIFIER }]);
  });

  it('passes the generated map through the full-stack starter factory', () => {
    const member = withWorkspaceMember(hostOf('full-stack'), HTTP, HTTP_RPC, 'storefront');

    expect(member.plugins).toEqual([]);
    expect(member.appFactoryContext.discoveryOptions).toBe(DISCOVERY_OPTIONS_EXPORT);
    expect(member.appFactoryContext.runtimeOptions).toBe('runtimeOptions()');
    expect(member.localImports).toContainEqual({
      symbols: [DISCOVERY_OPTIONS_EXPORT],
      from: DISCOVERY_SPECIFIER,
    });
    expect(
      member.appFactory?.args?.({
        runtime: 'deno',
        ...member.appFactoryContext,
      }),
    ).toContain(`serviceDiscovery: ${DISCOVERY_OPTIONS_EXPORT}()`);
    expect(member.appFactory?.args?.({ runtime: 'deno', ...member.appFactoryContext })).toContain(
      'runtime: runtimeOptions(),',
    );
  });
});

describe('withWorkspaceMember — the transport module', () => {
  /**
   * Applies a broker and RPC style to a template's member.
   *
   * @param template - The template name
   * @param broker - The workspace broker
   * @param rpc - The member's RPC style
   * @returns The member host and its rendered module
   */
  function memberOf(
    template: string,
    broker: Parameters<typeof brokerSpec>[0] = 'memory',
    rpc: 'http' | 'grpc' = 'http',
  ) {
    const member = withWorkspaceMember(
      hostOf(template),
      brokerSpec(broker),
      rpcSpec(rpc),
      'orders',
      workspaceProfile('deno'),
    );
    const module = member.files.find((file) => file.path === TRANSPORT_MODULE);
    return { member, module };
  }

  it('writes a CLI-owned module into every member', () => {
    for (const template of ['rest', 'microservice', 'class-based', 'full-stack']) {
      const { module } = memberOf(template);
      expect(module?.managed).toBe(true);
      expect(module?.contents).toContain(
        'export function transportPlugins(options: TransportOptions = {}): readonly IPlugin[]',
      );
    }
  });

  // The template already registers MessagingPlugin, and the kernel refuses a
  // duplicate plugin name at start() — so the config passes the module's options
  // to that one wiring rather than registering a second.
  it('points the template messaging and queue wirings at the module', () => {
    const { member } = memberOf('microservice', 'redis');
    const messaging = member.plugins.filter((p) => p.pkg === 'messaging-plugin');
    expect(messaging).toEqual([expect.objectContaining({ args: 'messagingOptions()' })]);
    // The jobs seam stays in front of the spread, so `setu check` sees it wired.
    expect(member.plugins.find((p) => p.pkg === 'queue-plugin')?.args).toBe(
      '{ processors: [...QUEUE_PROCESSORS], ...queueOptions() }',
    );
    expect(member.pluginSpreads[0]).toBe('...transportPlugins()');
    expect(member.localImports).toContainEqual({
      symbols: ['runtimeOptions', 'messagingOptions', 'queueOptions', 'transportPlugins'],
      from: TRANSPORT_SPECIFIER,
    });
  });

  // The config reads the module whatever the broker, so a later broker change
  // regenerates the module and leaves the config alone.
  it('renders the same config calls on every broker', () => {
    const configs = BROKERS.map((broker) => memberOf('microservice', broker).member.plugins);
    for (const plugins of configs) expect(plugins).toEqual(configs[0]);
  });

  it('declares the broker clients the module needs, and none for memory', () => {
    expect(memberOf('microservice', 'redis').member.extraDependencies).toMatchObject({
      ioredis: expect.any(String),
    });
    expect(memberOf('microservice', 'nats').member.extraDependencies).toMatchObject({
      '@nats-io/transport-node': expect.any(String),
      '@nats-io/jetstream': expect.any(String),
    });
    const base = hostOf('microservice').extraDependencies;
    expect(memberOf('microservice', 'memory').member.extraDependencies).toEqual(base);
    // A member with no messaging gets no broker client: nothing would load it.
    expect(memberOf('rest', 'redis').member.extraDependencies).toEqual(
      hostOf('rest').extraDependencies,
    );
  });

  it('carries the broker operational note into the member README', () => {
    expect(memberOf('microservice', 'nats').member.transportNotes?.[0]).toContain('app.');
    expect(memberOf('rest', 'nats').member.transportNotes).toBeUndefined();
  });

  it('writes the node-redis helper the module imports', () => {
    const member = withWorkspaceMember(
      hostOf('microservice'),
      brokerSpec('redis', 'node-redis'),
      HTTP_RPC,
      'orders',
      workspaceProfile('deno'),
    );
    expect(member.files.some((file) => file.path === 'src/node-redis.ts')).toBe(true);
    expect(member.extraDependencies).toMatchObject({ redis: expect.any(String) });
    expect(member.localImports.some((entry) => entry.from === './src/node-redis.ts')).toBe(false);
  });

  // A member whose template registers no messaging must not acquire a bus it
  // never asked for.
  it('adds no messaging wiring to a member whose template has none', () => {
    const base = hostOf('rest');
    const { member, module } = memberOf('rest', 'redis');
    expect(member.plugins.filter((p) => p.pkg !== 'runtime')).toEqual(
      base.plugins.filter((p) => p.pkg !== 'runtime'),
    );
    expect(module?.contents).not.toContain('messagingOptions');
  });

  it('registers the gRPC plugin, clients and toolchain for a grpc member only', () => {
    const grpc = memberOf('microservice', 'redis', 'grpc');
    expect(grpc.module?.contents).toContain('return [GrpcPlugin({ ...options.grpc })];');
    expect(grpc.member.extraFrameworkPackages).toEqual(['grpc-plugin']);
    expect(grpc.member.extraDependencies).toMatchObject({ '@connectrpc/connect': '^2.2.0' });
    expect(grpc.member.files.some((file) => file.path === 'buf.gen.yaml')).toBe(true);
    expect(grpc.member.extraTasks['proto:gen']).toBeDefined();
    // The config does not import the plugin: the module does.
    expect(grpc.member.plugins.some((p) => p.pkg === 'grpc-plugin')).toBe(false);

    const http = memberOf('microservice', 'redis');
    expect(http.member.extraFrameworkPackages).toEqual([]);
    expect(http.member.files.some((file) => file.path === 'buf.gen.yaml')).toBe(false);
  });

  it('gives a member that calls a gRPC member the plugin client and its packages, no toolchain', () => {
    const member = withWorkspaceMember(
      hostOf('microservice'),
      HTTP,
      HTTP_RPC,
      'orders',
      workspaceProfile('deno'),
      undefined,
      ['billing'],
    );
    const module = member.files.find((file) => file.path === TRANSPORT_MODULE);
    expect(module?.contents).toContain(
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
    expect(member.extraFrameworkPackages).toEqual(['grpc-plugin']);
    expect(member.extraDependencies).toMatchObject({
      '@connectrpc/connect': '^2.2.0',
      '@connectrpc/connect-node': '^2.2.0',
      '@bufbuild/protobuf': '^2.7.0',
    });
    expect(member.files.some((file) => file.path === 'buf.gen.yaml')).toBe(false);
  });

  it('gives an npm member the scripts and devDependencies half of the toolchain', () => {
    const member = withWorkspaceMember(
      resolveHost(getTemplate('microservice') ?? MINIMAL_HOST, 'node'),
      HTTP,
      rpcSpec('grpc'),
      'orders',
      workspaceProfile('node'),
    );
    expect(member.extraScripts['proto:gen']).toBeDefined();
    expect(Object.keys(member.extraDevDependencies).length).toBeGreaterThan(0);
    expect(member.extraTasks['proto:gen']).toBeUndefined();
  });

  it('passes the module calls through the full-stack starter factory', () => {
    const { member } = memberOf('full-stack', 'redis', 'grpc');
    expect(member.plugins).toEqual([]);
    expect(member.appFactoryContext).toMatchObject({
      messaging: 'messagingOptions(config)',
      queue: '{ processors: [...QUEUE_PROCESSORS], ...queueOptions(config) }',
      csrfExclude: 'csrfExclusions()',
    });
    expect(member.setupCalls[0]).toBe(
      'for (const plugin of transportPlugins()) app.register(plugin);',
    );
    const args = member.appFactory?.args?.({ runtime: 'deno', ...member.appFactoryContext }) ?? '';
    expect(args).toContain('messaging: messagingOptions(config),');
    expect(args).toContain("csrf: { signInPage: '/login', exclude: [...csrfExclusions()] },");
  });

  it('keeps the template own options when the queue has none', () => {
    const base = hostOf('microservice');
    const queue = base.plugins.find((p) => p.pkg === 'queue-plugin')!;
    const bare = withWorkspaceMember(
      { ...base, plugins: base.plugins.map((p) => (p === queue ? { ...p, args: '' } : p)) },
      HTTP,
      HTTP_RPC,
      'orders',
    );
    expect(bare.plugins.find((p) => p.pkg === 'queue-plugin')?.args).toBe('queueOptions()');
    const unset = withWorkspaceMember(
      {
        ...base,
        plugins: base.plugins.map((p) => {
          if (p !== queue) return p;
          const { args: _args, ...rest } = p;
          return rest;
        }),
      },
      HTTP,
      HTTP_RPC,
      'orders',
    );
    expect(unset.plugins.find((p) => p.pkg === 'queue-plugin')?.args).toBe('queueOptions()');
  });

  it('replaces a module the host already carried rather than writing it twice', () => {
    const first = memberOf('microservice').member;
    const again = withWorkspaceMember(first, HTTP, HTTP_RPC, 'orders', workspaceProfile('deno'));
    expect(again.files.filter((file) => file.path === TRANSPORT_MODULE)).toHaveLength(1);
  });

  // Appending a plugin a template already registers would trip the kernel's
  // duplicate-name check, so no combination may collide with any template.
  it('contributes no plugin any template already registers', () => {
    for (const template of ['rest', 'microservice', 'class-based']) {
      for (const broker of BROKERS) {
        for (const rpc of ['http', 'grpc'] as const) {
          const packages = memberOf(template, broker, rpc).member.plugins.map((p) => p.pkg);
          expect(new Set(packages).size).toBe(packages.length);
        }
      }
    }
  });
});
