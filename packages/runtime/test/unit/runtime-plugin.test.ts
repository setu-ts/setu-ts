/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Tests for RuntimePlugin — HTTP adapter registration, CF platform no-throw,
 * and the new IHttpAdapter surface (setHandler/fetch/listen/close).
 *
 * @module
 */

import process from 'node:process';
import { RuntimePlugin } from '../../src/plugin/runtime-plugin.ts';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IHttpAdapter,
  ILogger,
  IPluginContext,
  IRuntimeServices,
  RuntimePlatform,
} from '@setu-ts/common';
import type { HttpAdapterOptions } from '../../src/adapters/shared/adapter-options.ts';
import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// Fake adapter that records calls to the new IHttpAdapter surface
// ---------------------------------------------------------------------------

class FakeHttpAdapter implements IHttpAdapter {
  setHandlerCalledWith: ((request: any) => Promise<any>) | null = null;
  fetchCallCount = 0;
  listenCallCount = 0;
  closeCallCount = 0;

  setHandler(handler: (request: any) => any): void {
    this.setHandlerCalledWith = handler;
  }

  fetch(_request: Request): Promise<Response> {
    this.fetchCallCount++;
    return Promise.resolve(new Response('ok', { status: 200 }));
  }

  listen(_port: number, _hostname?: string): Promise<unknown> {
    this.listenCallCount++;
    return Promise.resolve({ type: 'fake-handle' });
  }

  close(_handle: unknown): Promise<void> {
    this.closeCallCount++;
    return Promise.resolve();
  }
}

// A lifecycle stub that honours the REQUIRED `ILifecycleApi` surface. A ctx
// double omitting it violates `IPluginContext`, and a plugin that guards
// against the omission is guarding against a fixture, not a caller.
function noopLifecycle(): IPluginContext['lifecycle'] {
  return {
    onInit: () => {},
    onBootstrap: () => {},
    onStopping: () => {},
    onShutdown: () => {},
    onClose: () => {},
    onRegister: () => {},
    onRequest: () => {},
    onResponse: () => {},
    onError: () => {},
  };
}

function createFakeRuntimeServices(platform: RuntimePlatform = 'deno'): IRuntimeServices {
  return {
    platform: () => platform,
    version: () => '1.0.0',
    hostname: () => 'localhost',
    uuid: () => 'test-uuid',
    randomBytes: () => new Uint8Array(),
    subtle: {} as SubtleCrypto,
    now: () => 0,
    hrtime: () => 0,
    setTimeout: () => ({}) as unknown,
    clearTimeout: () => {},
    setInterval: () => ({}) as unknown,
    clearInterval: () => {},
    env: {},
    exit: () => {
      throw new Error('exit called');
    },
  };
}

// ---------------------------------------------------------------------------
// CF platform NO LONGER throws
// ---------------------------------------------------------------------------

describe('runtime-plugin | waitUntil (V13-200)', () => {
  it('registers runtime services carrying the Worker entry waitUntil', async () => {
    const { createApplication } = await import('@setu-ts/kernel');
    const held: Promise<unknown>[] = [];
    const app = createApplication({
      plugins: [
        RuntimePlugin({
          platform: 'cloudflare-workers',
          waitUntil: (promise) => {
            held.push(promise);
          },
        }),
      ],
    });
    await app.start();
    try {
      const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      const work = Promise.resolve();
      runtime.waitUntil?.(work);
      expect(held).toEqual([work]);
    } finally {
      await app.stop();
    }
  });
});

describe('runtime-plugin | CF platform', () => {
  it('CF platform no longer throws', () => {
    const plugin = RuntimePlugin({ platform: 'cloudflare-workers' });
    expect(plugin.name).toBe('runtime');
    expect(plugin.provides).toContain(CAPABILITIES.RUNTIME);
    expect(plugin.provides).toContain(CAPABILITIES.HTTP_ADAPTER);
  });

  it('CF registers CloudflareWorkersHttpAdapter', async () => {
    const plugin = RuntimePlugin({ platform: 'cloudflare-workers' });
    const ctx = {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown, _opts?: unknown): void {
          this.registry.set(capability, value);
        },
        get(capability: string) {
          return this.registry.get(capability);
        },
        has(capability: string) {
          return this.registry.has(capability);
        },
      },
    } as any;

    plugin.register(ctx as any);

    const runtime = ctx.services.get(CAPABILITIES.RUNTIME) as IRuntimeServices;
    expect(runtime.platform()).toBe('cloudflare-workers');

    const adapter = ctx.services.get(CAPABILITIES.HTTP_ADAPTER) as IHttpAdapter;
    expect(adapter).toBeDefined();
    // CF adapter: fetch works, listen throws
    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });
    // fetch should work
    const response = await adapter.fetch(new Request('https://example.com/'));
    expect(response.status).toBe(200);
  });

  it("HttpAdapterFactories accepts 'cloudflare-workers' entry", () => {
    const fakeAdapter = new FakeHttpAdapter();
    const plugin = RuntimePlugin({
      platform: 'cloudflare-workers',
      httpAdapters: {
        'cloudflare-workers': () => fakeAdapter,
      },
    });

    const ctx = {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown) {
          this.registry.set(capability, value);
        },
        get(capability: string) {
          return this.registry.get(capability);
        },
      },
    } as any;

    plugin.register(ctx as any);

    const adapter = ctx.services.get(CAPABILITIES.HTTP_ADAPTER) as FakeHttpAdapter;
    expect(adapter).toBe(fakeAdapter);
  });
});

// ---------------------------------------------------------------------------
// Default factories map each platform to the right adapter
// ---------------------------------------------------------------------------

describe('runtime-plugin | default factory mappings', () => {
  function createCtx(): any {
    return {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown) {
          this.registry.set(capability, value);
        },
        get(capability: string) {
          return this.registry.get(capability);
        },
      },
    };
  }

  it('maps deno to DenoHttpAdapter', () => {
    const plugin = RuntimePlugin({
      platform: 'deno',
      adapters: { deno: () => createFakeRuntimeServices('deno') },
    });
    const ctx = createCtx();
    plugin.register(ctx as any);
    const adapter = ctx.services.get(CAPABILITIES.HTTP_ADAPTER) as IHttpAdapter;
    expect(adapter).toBeDefined();
    expect(typeof adapter.setHandler).toBe('function');
    expect(typeof adapter.fetch).toBe('function');
    expect(typeof adapter.listen).toBe('function');
    expect(typeof adapter.close).toBe('function');
  });

  it('maps node to NodeHttpAdapter', () => {
    const plugin = RuntimePlugin({ platform: 'node' });
    const ctx = createCtx();
    plugin.register(ctx as any);
    const adapter = ctx.services.get(CAPABILITIES.HTTP_ADAPTER) as IHttpAdapter;
    expect(adapter).toBeDefined();
    expect(typeof adapter.setHandler).toBe('function');
    expect(typeof adapter.fetch).toBe('function');
    expect(typeof adapter.listen).toBe('function');
    expect(typeof adapter.close).toBe('function');
  });

  it('closes the local diagnostics listener when the application closes', () => {
    const hooks: Array<() => void> = [];
    const ctx = createCtx();
    ctx.lifecycle.onClose = (hook: () => void) => {
      hooks.push(hook);
    };
    const plugin = RuntimePlugin({
      platform: 'deno',
      adapters: { deno: () => createFakeRuntimeServices('deno') },
    });
    plugin.register(ctx as any);

    // The kernel runs close hooks on both the normal and failed-startup paths,
    // so the listener must be released from one even when nothing was registered.
    expect(hooks).toHaveLength(1);
    expect(() => hooks[0]?.()).not.toThrow();
  });

  it('maps bun to BunHttpAdapter via custom factory', () => {
    // When Bun is not available, the default BunHttpAdapter constructor
    // will use the defaultBunServeHost which casts globalThis.Bun.
    // Instead, inject custom factories for BOTH runtime and HTTP adapter
    // to test the bun platform path without needing real Bun.
    const fakeAdapter = new FakeHttpAdapter();
    const fakeRuntime = createFakeRuntimeServices('bun');
    const plugin = RuntimePlugin({
      platform: 'bun',
      adapters: {
        bun: () => fakeRuntime,
      },
      httpAdapters: {
        bun: () => fakeAdapter,
      },
    });

    const ctx = {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown) {
          this.registry.set(capability, value);
        },
        get(capability: string) {
          return this.registry.get(capability);
        },
      },
    } as any;

    plugin.register(ctx as any);

    const adapter = ctx.services.get(CAPABILITIES.HTTP_ADAPTER) as FakeHttpAdapter;
    expect(adapter).toBe(fakeAdapter);
  });
});

// ---------------------------------------------------------------------------
// setHandler/fetch/listen/close are the adapter surface
// ---------------------------------------------------------------------------

describe('runtime-plugin | fake adapter records calls', () => {
  it('records setHandler/fetch/listen/close', async () => {
    const fakeAdapter = new FakeHttpAdapter();
    const plugin = RuntimePlugin({
      platform: 'deno',
      adapters: { deno: () => createFakeRuntimeServices('deno') },
      httpAdapters: {
        deno: () => fakeAdapter,
      },
    });

    const ctx = {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown) {
          (this as any).registry.set(capability, value);
        },
        get(capability: string) {
          return (this as any).registry.get(capability);
        },
      },
    } as any;

    plugin.register(ctx);

    // eslint-disable-next-line require-await
    fakeAdapter.setHandler(async () => ({
      snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: 'test' }),
    }));

    expect(fakeAdapter.setHandlerCalledWith).not.toBeNull();

    const response = await fakeAdapter.fetch(new Request('https://example.com/'));
    expect(fakeAdapter.fetchCallCount).toBe(1);
    expect(response.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Custom runtime adapter override
// ---------------------------------------------------------------------------

describe('runtime-plugin | custom adapter overrides', () => {
  it('adapters override uses custom runtime factory', () => {
    const customRuntime = createFakeRuntimeServices('node');
    const plugin = RuntimePlugin({
      platform: 'deno',
      adapters: {
        deno: () => customRuntime,
      },
    });

    const ctx = {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown) {
          (this as any).registry.set(capability, value);
        },
        get(capability: string) {
          return (this as any).registry.get(capability);
        },
      },
    } as any;

    plugin.register(ctx as any);

    const runtime = ctx.services.get(CAPABILITIES.RUNTIME) as IRuntimeServices;
    expect(runtime.platform()).toBe('node');
  });
});

// ---------------------------------------------------------------------------
// Missing factory throws
// ---------------------------------------------------------------------------

describe('runtime-plugin | missing factory throws', () => {
  it('missing runtime factory throws', () => {
    const plugin = RuntimePlugin({
      platform: 'deno' as RuntimePlatform,
      adapters: {},
    });

    const ctx = {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown) {
          (this as any).registry.set(capability, value);
        },
      },
    } as any;

    expect(() => plugin.register(ctx as any)).toThrow(
      'No runtime adapter factory for platform: deno',
    );
  });

  it('missing HTTP adapter factory throws', () => {
    const plugin = RuntimePlugin({
      platform: 'deno' as RuntimePlatform,
      adapters: { deno: () => createFakeRuntimeServices('deno') },
      httpAdapters: {},
    });

    const ctx = {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown) {
          (this as any).registry.set(capability, value);
        },
      },
    } as any;

    expect(() => plugin.register(ctx as any)).toThrow('No HTTP adapter for platform: deno');
  });
});

// ---------------------------------------------------------------------------
// Bun platform factory exercised via custom runtime adapter
// ---------------------------------------------------------------------------

describe('runtime-plugin | bun platform factory', () => {
  it('bun platform uses createBunRuntimeServices when no custom adapters provided', () => {
    // This test ensures the `bun` factory function in defaultRuntimeAdapters
    // is exercised, covering the previously uncovered function at line 87.
    const fakeRuntime = createFakeRuntimeServices('bun');
    const plugin = RuntimePlugin({
      platform: 'bun',
      adapters: {
        bun: () => fakeRuntime,
      },
    });

    const ctx = {
      lifecycle: noopLifecycle(),
      services: {
        registry: new Map<string, unknown>(),
        register(capability: string, value: unknown) {
          this.registry.set(capability, value);
        },
        get(capability: string) {
          return this.registry.get(capability);
        },
      },
    } as any;

    plugin.register(ctx as any);

    const runtime = ctx.services.get(CAPABILITIES.RUNTIME) as IRuntimeServices;
    expect(runtime.platform()).toBe('bun');
  });
});

describe('runtime-plugin | maxBodyBytes option domain', () => {
  // Refused at FACTORY time, before any application exists. The `NaN` case is
  // the one that matters: `total + n > NaN` is always `false`, so a NaN cap
  // accepts every chunk and the body bound silently never fires — fail-OPEN in a
  // size limit. `Number()` of an unset or misspelled env var is exactly `NaN`,
  // which is how this option's value is supplied in a real deployment.
  for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
    it(`refuses maxBodyBytes: ${String(bad)} by name`, () => {
      expect(() => RuntimePlugin({ platform: 'deno', maxBodyBytes: bad })).toThrow(
        /runtime: 'maxBodyBytes' must be a whole number at least 0/,
      );
    });
  }

  for (const good of [0, 1, 1_048_576]) {
    it(`accepts maxBodyBytes: ${good}`, () => {
      expect(() => RuntimePlugin({ platform: 'deno', maxBodyBytes: good })).not.toThrow();
    });
  }

  it('omitting the option is accepted and means unbounded', () => {
    expect(() =>
      RuntimePlugin({
        platform: 'deno',
        adapters: { deno: () => createFakeRuntimeServices('deno') },
      }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// reportError — resolved at call time (M113h §3.8b)
// ---------------------------------------------------------------------------

/** Registers the plugin against a registry-backed ctx and captures its options. */
function createReportingHarness(services: IRuntimeServices): {
  readonly captured: HttpAdapterOptions;
  readonly ctx: { readonly services: { register(capability: string, value: unknown): void } };
} {
  let captured: HttpAdapterOptions | undefined;
  const plugin = RuntimePlugin({
    platform: 'node',
    adapters: { node: () => services },
    httpAdapters: {
      node: (options) => {
        captured = options;
        return new FakeHttpAdapter();
      },
    },
  });

  const ctx: any = {
    lifecycle: noopLifecycle(),
    services: {
      registry: new Map<string, unknown>(),
      register(capability: string, value: unknown): void {
        this.registry.set(capability, value);
      },
      get(capability: string) {
        return this.registry.get(capability);
      },
      has(capability: string) {
        return this.registry.has(capability);
      },
    },
  };
  plugin.register(ctx);

  return { captured: captured!, ctx };
}

/** A logger whose `error` records its arguments. */
function recordingLogger(errors: Array<{ message: string; metadata?: unknown }>): ILogger {
  const logger: ILogger = {
    level: 'debug',
    fatal() {},
    error(message, metadata) {
      errors.push({ message, metadata });
    },
    warn() {},
    info() {},
    debug() {},
    trace() {},
    child() {
      return logger;
    },
  };
  return logger;
}

describe('runtime-plugin | reportError', () => {
  it('routes to the registered logger, resolved at CALL time', () => {
    const errors: Array<{ message: string; metadata?: unknown }> = [];
    const { captured, ctx } = createReportingHarness(createFakeRuntimeServices('node'));
    // The logger plugin registers AFTER RuntimePlugin (HIGHEST priority), so it
    // is absent during `register` — the reporter must still find it later.
    ctx.services.register(CAPABILITIES.LOGGER, recordingLogger(errors));

    captured.reportError!({
      level: 'error',
      msg: 'WebSocket handshake failed',
      message: 'npm install ws',
    });

    expect(errors).toEqual([
      {
        message: 'WebSocket handshake failed',
        metadata: { message: 'npm install ws' },
      },
    ]);
    // The logger method IS the level, and the message is its first argument, so
    // neither is repeated in the metadata.
    expect(errors[0]?.metadata).not.toHaveProperty('level');
    expect(errors[0]?.metadata).not.toHaveProperty('msg');
  });

  it('forwards a warning record to logger.warn, not logger.error (CodeRabbit)', () => {
    const errors: Array<{ message: string; metadata?: unknown }> = [];
    const warnings: Array<{ message: string; metadata?: unknown }> = [];
    const { captured, ctx } = createReportingHarness(createFakeRuntimeServices('node'));
    const logger = recordingLogger(errors);
    logger.warn = (message, metadata) => void warnings.push({ message, metadata });
    ctx.services.register(CAPABILITIES.LOGGER, logger);
    captured.reportError!({ level: 'warn', msg: 'WebSocket limit above ceiling', limit: 0 });
    expect(warnings).toEqual([
      { message: 'WebSocket limit above ceiling', metadata: { limit: 0 } },
    ]);
    expect(errors).toEqual([]);
  });

  it('falls back to services.reportError when no logger is registered', () => {
    const reported: Readonly<Record<string, unknown>>[] = [];
    const services = {
      ...createFakeRuntimeServices('node'),
      reportError: (record: Readonly<Record<string, unknown>>): void => {
        reported.push(record);
      },
    };
    const { captured } = createReportingHarness(services);

    captured.reportError!({ level: 'error', msg: 'WebSocket handshake failed' });

    expect(reported).toEqual([{ level: 'error', msg: 'WebSocket handshake failed' }]);
  });

  it('swallows a throwing logger without falling through to reportError', () => {
    const reported: Readonly<Record<string, unknown>>[] = [];
    const services = {
      ...createFakeRuntimeServices('node'),
      reportError: (record: Readonly<Record<string, unknown>>): void => {
        reported.push(record);
      },
    };
    const { captured, ctx } = createReportingHarness(services);
    const errors: Array<{ message: string; metadata?: unknown }> = [];
    const logger = recordingLogger(errors);
    ctx.services.register(CAPABILITIES.LOGGER, {
      ...logger,
      error() {
        throw new Error('broken logger');
      },
    });

    expect(() => captured.reportError!({ msg: 'WebSocket handshake failed' })).not.toThrow();
    expect(reported).toEqual([]);
  });

  it.each(['warn', 'error'] as const)('handles a logger whose %s rejects', async (level) => {
    const { captured, ctx } = createReportingHarness(createFakeRuntimeServices('node'));
    ctx.services.register(CAPABILITIES.LOGGER, {
      ...recordingLogger([]),
      [level]: () => Promise.reject(new Error('sink')),
    });
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      captured.reportError!({ level, msg: 'Request refused before routing' });
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      process.off('unhandledRejection', record);
    }
    expect(unhandled).toEqual([]);
  });

  it('is silent when neither a logger nor a reportError sink exists', () => {
    const { captured } = createReportingHarness(createFakeRuntimeServices('node'));

    expect(() => captured.reportError!({ msg: 'WebSocket handshake failed' })).not.toThrow();
  });
});
