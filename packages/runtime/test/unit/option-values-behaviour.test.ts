/**
 * The runtime's option rules at the real surface: each exported adapter with a
 * recording host, `RuntimePlugin` with a recording registry, and the exported
 * service factories. Every rule has a control that shows the accepted shape
 * still works as before.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IHttpAdapter,
  IPluginContext,
  IRuntimeServices,
  ServerHandle,
  WebSocketUpgradeRouter,
} from '@setu-ts/common';

import { RuntimePlugin } from '../../src/plugin/runtime-plugin.ts';
import type { HttpAdapterOptions } from '../../src/adapters/shared/adapter-options.ts';
import { BunHttpAdapter } from '../../src/adapters/bun/bun-http-adapter.ts';
import type { BunServeHost } from '../../src/adapters/bun/bun-http-adapter.ts';
import { DenoHttpAdapter } from '../../src/adapters/deno/deno-http-adapter.ts';
import type { DenoServeHost } from '../../src/adapters/deno/deno-http-adapter.ts';
import { NodeHttpAdapter } from '../../src/adapters/node/node-http-adapter.ts';
import type { NodeServeHost } from '../../src/adapters/node/node-http-adapter.ts';
import { CloudflareWorkersHttpAdapter } from '../../src/adapters/workers/cf-http-adapter.ts';
import { createRuntimeServices } from '../../src/adapters/shared/runtime-services-factory.ts';
import { createCloudflareRuntimeServices } from '../../src/adapters/workers/cf-runtime.ts';
import { createWebWorkerHost } from '../../src/adapters/shared/web-worker-host.ts';
import { defineWorkerTask } from '../../src/worker/define-worker-task.ts';

/** A serve host that records every `serve` call and answers an inert server. */
function recordingHost(): {
  readonly host: NodeServeHost & DenoServeHost & BunServeHost;
  readonly served: Record<string, unknown>[];
} {
  const served: Record<string, unknown>[] = [];
  return {
    served,
    host: {
      serve: ((options: Record<string, unknown>) => {
        served.push(options);
        return { close() {}, stop() {}, shutdown: async () => {} };
      }) as unknown as NodeServeHost['serve'] & DenoServeHost['serve'] & BunServeHost['serve'],
    },
  };
}

/** An adapter that serves through an injected host. */
type ServingAdapter = IHttpAdapter & {
  listen(port: number, hostname?: string): Promise<ServerHandle>;
};

/** The three adapters that serve through an injected host, each with what its host saw. */
function servingAdapters(): readonly [string, ServingAdapter, Record<string, unknown>[]][] {
  const node = recordingHost();
  const deno = recordingHost();
  const bun = recordingHost();
  return [
    ['node', new NodeHttpAdapter(node.host), node.served],
    ['deno', new DenoHttpAdapter(deno.host), deno.served],
    ['bun', new BunHttpAdapter(bun.host), bun.served],
  ];
}

/** Registers a plugin against a registry-backed ctx, returning the registry. */
function registryAfter(plugin: ReturnType<typeof RuntimePlugin>): Map<string, unknown> {
  const registry = new Map<string, unknown>();
  const ctx = {
    lifecycle: {
      onRegister: () => {},
      onInit: () => {},
      onBootstrap: () => {},
      onRequest: () => {},
      onResponse: () => {},
      onError: () => {},
      onStopping: () => {},
      onShutdown: () => {},
      onClose: () => {},
    },
    services: {
      register: (capability: string, value: unknown): void => {
        void registry.set(capability, value);
      },
      get: (capability: string): unknown => registry.get(capability),
      has: (capability: string): boolean => registry.has(capability),
    },
  } as unknown as IPluginContext;
  plugin.register(ctx);
  return registry;
}

describe('listen', () => {
  it('reads the port and hostname before any adapter serves', async () => {
    for (const [name, adapter, served] of servingAdapters()) {
      for (const port of [65_536, -1, 1.5, '80', NaN, null, undefined]) {
        await expect(
          adapter.listen(port as unknown as number),
          `${name} port ${String(port)}`,
        ).rejects.toThrow(/runtime: 'port'/);
      }
      for (const hostname of ['', ' host', 'host ', 42, null]) {
        await expect(
          adapter.listen(0, hostname as unknown as string),
          `${name} hostname ${String(hostname)}`,
        ).rejects.toThrow(/runtime: 'hostname'/);
      }
      expect(served, name).toEqual([]);
    }
  });

  it('serves on a port from 0 to 65535 and the hostname as given', async () => {
    for (const [name, adapter, served] of servingAdapters()) {
      await adapter.close(await adapter.listen(0, '127.0.0.1'));
      await adapter.close(await adapter.listen(65_535));
      expect(served, name).toMatchObject([{ port: 0, hostname: '127.0.0.1' }, { port: 65_535 }]);
    }
  });

  it('hands the checked port and hostname to the host, and no hostname when none was given', async () => {
    const { host, served } = recordingHost();
    const adapter = new DenoHttpAdapter(host);
    await adapter.close(await adapter.listen(0, '127.0.0.1'));
    await adapter.close(await adapter.listen(65_535));
    expect(served[0]).toMatchObject({ port: 0, hostname: '127.0.0.1' });
    expect(served[1]).toMatchObject({ port: 65_535 });
    expect(Object.hasOwn(served[1] ?? {}, 'hostname')).toBe(false);
  });

  it('refuses a bad port on the Workers adapter before its own refusal to listen', () => {
    const adapter = new CloudflareWorkersHttpAdapter();
    expect(() => adapter.listen(65_536)).toThrow(/runtime: 'port'/);
    expect(() => adapter.listen(80, null as unknown as string)).toThrow(/'hostname'/);
    // Control: a port in range still meets the platform's own refusal.
    expect(() => adapter.listen(80)).toThrow(/Cloudflare Workers has no listen\(port\) model/);
  });
});

describe('adapter options', () => {
  it('calls the reportError an adapter was given, as before', async () => {
    const { host } = recordingHost();
    const reports: Record<string, unknown>[] = [];
    const adapter = new DenoHttpAdapter(host, {
      reportError: (record) => void reports.push(record),
      http2: true,
    });
    await adapter.close(await adapter.listen(0));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ level: 'warn' });
    expect(String(reports[0]?.['msg'])).toContain('GOAWAY');
  });

  it('reads maxMessageBytes in the Bun adapter as a whole number of bytes from 0', () => {
    const { host } = recordingHost();
    const adapter = new BunHttpAdapter(host);
    const router = {} as WebSocketUpgradeRouter;
    for (const maxMessageBytes of [-1, 1.5, '1024', NaN, null]) {
      expect(() =>
        adapter.setUpgradeRouter(router, { maxMessageBytes: maxMessageBytes as number }),
      ).toThrow(/runtime: 'maxMessageBytes'/);
    }
    // Control: `0` (unlimited) and a bound are both accepted.
    adapter.setUpgradeRouter(router, { maxMessageBytes: 0 });
    adapter.setUpgradeRouter(router, { maxMessageBytes: 1024 });
    adapter.setUpgradeRouter(router);
  });
});

describe('RuntimePlugin', () => {
  it('refuses a platform that is not one of the four names, a waitUntil that is not a function, an env that is not an object, and a factory that is not a function', () => {
    expect(() => RuntimePlugin({ platform: 'nod' as never })).toThrow(
      "runtime: 'platform' must be one of 'node', 'deno', 'bun', 'cloudflare-workers'; received a string.",
    );
    expect(() => RuntimePlugin({ waitUntil: 'later' as never })).toThrow(
      "runtime: 'waitUntil' must be a function",
    );
    expect(() => RuntimePlugin({ env: 'x' as never })).toThrow(
      "runtime: 'env' must be an options object",
    );
    // The platform owns the binding names, so any key is accepted.
    expect(() => RuntimePlugin({ env: { ' a': 'x' } })).not.toThrow();
    expect(() => RuntimePlugin({ adapters: { node: 'x' } as never })).toThrow(
      "runtime: 'adapters.node' must be a function",
    );
    expect(() => RuntimePlugin({ httpAdapters: { bun: 1 } as never })).toThrow(
      "runtime: 'httpAdapters.bun' must be a function",
    );
    expect(() => RuntimePlugin({ http2: false as never })).toThrow(/runtime: http2 TLS options/);
    expect(() => RuntimePlugin({ maxBodyBytes: 1.5 })).toThrow(RangeError);
  });

  it('hands the checked options to the adapter it builds', () => {
    let received: HttpAdapterOptions | undefined;
    const plugin = RuntimePlugin({
      platform: 'node',
      maxBodyBytes: 10,
      http2: true,
      httpAdapters: {
        node: (options) => {
          received = options;
          return {} as IHttpAdapter;
        },
      },
    });
    const registry = registryAfter(plugin);
    expect(registry.get(CAPABILITIES.HTTP_ADAPTER)).toBeDefined();
    expect(received).toMatchObject({ maxBodyBytes: 10, http2: true });
    expect(typeof received?.reportError).toBe('function');
  });
});

describe('service factories', () => {
  it('read the platform, env, waitUntil and factories of createRuntimeServices', () => {
    const services = { platform: () => 'node' } as unknown as IRuntimeServices;
    expect(() => createRuntimeServices({ platform: 'nope' as never })).toThrow(/'platform'/);
    expect(() => createRuntimeServices({ env: null as never })).toThrow(/'env'/);
    expect(() => createRuntimeServices({ waitUntil: true as never })).toThrow(/'waitUntil'/);
    expect(() => createRuntimeServices({ adapters: { node: 'x' } as never })).toThrow(
      "'adapters.node'",
    );
    // Supplied factories do not hide a wrong value next to them.
    const adapters = { node: () => services };
    expect(() => createRuntimeServices({ adapters, env: null as never })).toThrow(/'env'/);
    expect(() => createRuntimeServices({ adapters, waitUntil: 1 as never })).toThrow(/'waitUntil'/);
    // Control: the checked values reach the built services.
    const built = createRuntimeServices({
      platform: 'node',
      adapters: { node: () => services },
      env: { VAR: 'x' },
      waitUntil: () => undefined,
    });
    expect(built).toBe(services);
  });

  it('read the env and waitUntil of createCloudflareRuntimeServices', () => {
    const runtime = createCloudflareRuntimeServices({
      env: { VAR: 'x', Binding: {} },
      waitUntil: () => undefined,
    });
    expect(runtime.env['VAR']).toBe('x');
    expect(typeof runtime.waitUntil).toBe('function');
    expect(() => createCloudflareRuntimeServices({ env: [] as never })).toThrow(/'env'/);
    expect(() => createCloudflareRuntimeServices({ waitUntil: 1 as never })).toThrow(/'waitUntil'/);
  });
});

describe('worker seams', () => {
  it('reads exitEventName as text, keeping it absent when left out', () => {
    expect(() => createWebWorkerHost({}, { exitEventName: '' })).toThrow(/'exitEventName'/);
    expect(createWebWorkerHost({}, { exitEventName: 'close' }).reportsExit?.()).toBe(true);
    expect(createWebWorkerHost({}).reportsExit?.()).toBe(false);
  });

  it('reads the task handler of defineWorkerTask as a function', () => {
    expect(() => defineWorkerTask(null as never)).toThrow("runtime: 'fn' must be a function");
    // Control: a function handler gets past the check and meets the worker check.
    expect(() => defineWorkerTask(() => 1)).toThrow(/must be called inside a worker/);
  });
});
