/**
 * Tests for `LaunchDarklyProvider` — the synchronous/asynchronous bridge.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import {
  LaunchDarklyProvider,
  toLaunchDarklyContext,
} from '../../src/providers/launchdarkly-provider.ts';
import { LaunchDarklyModuleError } from '../../src/providers/launchdarkly-module.ts';
import type { ILogger } from '@setu-ts/common';
import { FakeLaunchDarklyClient, FakeLaunchDarklyModule } from '../fixtures/fake-launchdarkly.ts';

/** Lets pending background refills settle before asserting on the cache. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('toLaunchDarklyContext', () => {
  it('maps a userId to a keyed user context', () => {
    expect(toLaunchDarklyContext({ userId: 'u1' })).toEqual({ kind: 'user', key: 'u1' });
    // An attribute named `__proto__` stays an own property of the context.
    const proto = toLaunchDarklyContext({
      userId: 'u1',
      attributes: { ['__proto__']: 'cohort-a' },
    });
    expect(Object.hasOwn(proto, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(proto, '__proto__')?.value).toBe('cohort-a');
  });

  it('produces an anonymous context when no userId is supplied', () => {
    expect(toLaunchDarklyContext()).toEqual({
      kind: 'user',
      key: '__anonymous__',
      anonymous: true,
    });
    expect(toLaunchDarklyContext({})).toEqual({
      kind: 'user',
      key: '__anonymous__',
      anonymous: true,
    });
  });

  it('carries targeting attributes through so LaunchDarkly rules can read them', () => {
    expect(toLaunchDarklyContext({ userId: 'u1', attributes: { plan: 'pro', seats: 5 } })).toEqual({
      kind: 'user',
      key: 'u1',
      plan: 'pro',
      seats: 5,
    });
  });
});

describe('LaunchDarklyProvider', () => {
  it('stays unhealthy after a startup snapshot timeout until a successful refill', async () => {
    const client = new FakeLaunchDarklyClient();
    const read = client.allFlagsState.bind(client);
    let hung = true;
    client.allFlagsState = (context) => (hung ? new Promise(() => {}) : read(context));
    const provider = new LaunchDarklyProvider({ client, initTimeoutSeconds: 0.025 });
    await provider.start();
    expect(provider.status()).toMatchObject({
      healthy: false,
      detail: expect.stringContaining('no answer'),
    });
    hung = false;
    provider.isEnabled('beta');
    await flush();
    expect(provider.status()).toEqual({ healthy: true });
    await provider.stop();
  });
  it('reports an invalid startup snapshot as unhealthy until a valid refill', async () => {
    const client = new FakeLaunchDarklyClient({ invalidSnapshot: true });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    expect(provider.status()).toEqual({
      healthy: false,
      detail: 'LaunchDarkly returned an invalid flag snapshot',
    });
    const fixed = new FakeLaunchDarklyClient();
    client.allFlagsState = fixed.allFlagsState.bind(fixed);
    provider.isEnabled('beta');
    await flush();
    expect(provider.status()).toEqual({ healthy: true });
    await provider.stop();
  });
  it('lets no refill from before stop() write into a later start', async () => {
    const client = new FakeLaunchDarklyClient();
    const read = client.allFlagsState.bind(client);
    const provider = new LaunchDarklyProvider({ client, initTimeoutSeconds: 0.025 });
    await provider.start();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    client.allFlagsState = async (context) => {
      await held;
      return read(context);
    };
    provider.isEnabled('beta', { userId: 'u1' });
    await provider.stop();
    client.allFlagsState = () => new Promise(() => {});
    await provider.start();
    expect(provider.status().healthy).toBe(false);
    release();
    await flush();
    // The earlier start's refill answered valid, but it must not clear the
    // later start's failure or seed its cache.
    expect(provider.status().healthy).toBe(false);
    await provider.stop();
  });
  it('reports a startup snapshot rejection with no text form', async () => {
    const client = new FakeLaunchDarklyClient();
    client.allFlagsState = () => Promise.reject(Object.create(null) as unknown);
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    expect(provider.status()).toEqual({ healthy: false, detail: 'a value with no text form' });
    await provider.stop();
  });
  it('reports its own provider type', () => {
    const provider = new LaunchDarklyProvider({ client: new FakeLaunchDarklyClient() });
    expect(provider.type).toBe('launchdarkly');
  });

  it('builds a client from an injected module and forwards sdkKey and ldOptions', async () => {
    const client = new FakeLaunchDarklyClient();
    const module = new FakeLaunchDarklyModule(client);
    const provider = new LaunchDarklyProvider({
      sdkKey: 'sdk-key-1',
      module,
      ldOptions: { stream: false },
    });

    await provider.start();

    expect(module.initCalls).toEqual([{ sdkKey: 'sdk-key-1', options: { stream: false } }]);
    await provider.stop();
  });

  it('throws when neither a client nor an sdkKey is configured', async () => {
    const provider = new LaunchDarklyProvider({
      module: new FakeLaunchDarklyModule(new FakeLaunchDarklyClient()),
    });
    await expect(provider.start()).rejects.toThrow('requires options.sdkKey');
  });

  it('refuses an empty sdkKey at construction', () => {
    // An empty key is not clean text; it is refused before a client is built.
    const module = new FakeLaunchDarklyModule(new FakeLaunchDarklyClient());
    expect(() => new LaunchDarklyProvider({ sdkKey: '', module })).toThrow(TypeError);
    expect(() => new LaunchDarklyProvider({ sdkKey: '', module })).toThrow(
      "'options.sdkKey' must be a non-empty string with clean edges",
    );
  });

  it('surfaces a module adaptation failure', async () => {
    const provider = new LaunchDarklyProvider({ sdkKey: 'k', module: { nope: true } });
    await expect(provider.start()).rejects.toThrow(LaunchDarklyModuleError);
  });

  it('prewarms the anonymous snapshot during start', async () => {
    const client = new FakeLaunchDarklyClient({ values: { __anonymous__: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client });

    await provider.start();

    expect(client.snapshotCalls).toEqual(['__anonymous__']);
    // Prewarmed, so this is a real LaunchDarkly answer rather than the fallback.
    expect(provider.isEnabled('beta')).toBe(true);
    await provider.stop();
  });

  it('returns the fallback for a cold context and refills in the background', async () => {
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();

    // First read for u1: no snapshot yet, so the configured fallback is served.
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);

    await flush();

    // Second read: answered from the real snapshot the background refill loaded.
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('honors a non-default fallbackValue on a cold context', async () => {
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: false } } });
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();

    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await flush();
    // Once the snapshot lands the real value wins over the fallback.
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    await provider.stop();
  });

  it('coalesces concurrent refills for the same context into one SDK call', async () => {
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();

    // A hot loop over an uncached user must not launch one SDK call per read.
    provider.isEnabled('beta', { userId: 'u1' });
    provider.isEnabled('beta', { userId: 'u1' });
    provider.isEnabled('other', { userId: 'u1' });
    await flush();

    const u1Calls = client.snapshotCalls.filter((key) => key === 'u1');
    expect(u1Calls.length).toBe(1);
    await provider.stop();
  });

  it('treats an unknown flag as off', async () => {
    const client = new FakeLaunchDarklyClient({ values: { __anonymous__: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    expect(provider.isEnabled('never-defined')).toBe(false);
    await provider.stop();
  });

  it('treats a non-boolean variation as off', async () => {
    const client = new FakeLaunchDarklyClient({
      values: { __anonymous__: { theme: 'dark', limit: 5 } },
    });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    expect(provider.isEnabled('theme')).toBe(false);
    expect(provider.isEnabled('limit')).toBe(false);
    await provider.stop();
  });

  it('clears every cached snapshot when the SDK reports a flag update', async () => {
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();

    provider.isEnabled('beta', { userId: 'u1' });
    await flush();
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);

    client.emitUpdate();

    // Cache dropped: back to a cold read that serves the fallback and refills.
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    await flush();
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('does not cache an invalid snapshot', async () => {
    const client = new FakeLaunchDarklyClient({
      invalidSnapshot: true,
      values: { u1: { beta: true } },
    });
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();

    provider.isEnabled('beta', { userId: 'u1' });
    await flush();
    // An invalid snapshot would pin every flag to null; it must not be stored.
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    await provider.stop();
  });

  it('survives a failing snapshot fetch and keeps serving the fallback', async () => {
    const client = new FakeLaunchDarklyClient({ failSnapshot: true });
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();
    await flush();
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('logs a refill failure through the injected logger', async () => {
    const warnings: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
    const logger: ILogger = {
      level: 'info',
      fatal: (): void => {},
      error: (): void => {},
      warn: (message: string, metadata?: Record<string, unknown>): void => {
        warnings.push(metadata === undefined ? { message } : { message, metadata });
      },
      info: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      child: (): ILogger => logger,
    };
    const client = new FakeLaunchDarklyClient({ failSnapshot: true });
    const provider = new LaunchDarklyProvider({ client }, logger);

    await provider.start();
    await flush();

    const failure = warnings.find((w) => w.message.includes('snapshot refresh failed'));
    expect(failure).toBeDefined();
    expect(failure?.metadata?.error).toBe('snapshot unavailable');
    await provider.stop();
  });

  it('logs an initialization timeout through the injected logger', async () => {
    const warnings: string[] = [];
    const logger: ILogger = {
      level: 'info',
      fatal: (): void => {},
      error: (): void => {},
      warn: (message: string): void => {
        warnings.push(message);
      },
      info: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      child: (): ILogger => logger,
    };
    const client = new FakeLaunchDarklyClient({ failInitialization: true });
    const provider = new LaunchDarklyProvider({ client }, logger);

    await provider.start();

    expect(warnings.some((m) => m.includes('did not initialize'))).toBe(true);
    await provider.stop();
  });

  describe('isEnabledAsync', () => {
    it('awaits boolVariation and is correct on a cold context', async () => {
      const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
      const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
      await provider.start();

      // No warm-up: the async path has no cold-context caveat.
      expect(await provider.isEnabledAsync('beta', { userId: 'u1' })).toBe(true);
      expect(client.variations).toEqual([{ key: 'beta', contextKey: 'u1', defaultValue: false }]);
      await provider.stop();
    });

    it('passes the configured fallbackValue as the SDK default before initialization', async () => {
      const client = new FakeLaunchDarklyClient({ neverInitializes: true });
      const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
      await provider.start();

      expect(await provider.isEnabledAsync('unknown', { userId: 'u2' })).toBe(true);
      expect(client.variations[0]?.defaultValue).toBe(true);
      await provider.stop();
    });

    it('warms the synchronous path for the same context', async () => {
      const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
      const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
      await provider.start();

      await provider.isEnabledAsync('beta', { userId: 'u1' });
      await flush();

      expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
      await provider.stop();
    });

    it('returns the fallback when the provider was never started', async () => {
      const provider = new LaunchDarklyProvider({
        client: new FakeLaunchDarklyClient(),
        fallbackValue: true,
      });
      expect(await provider.isEnabledAsync('beta')).toBe(true);
    });
  });

  describe('lifecycle and status', () => {
    it('reports unhealthy before start', () => {
      const provider = new LaunchDarklyProvider({ client: new FakeLaunchDarklyClient() });
      expect(provider.status()).toEqual({
        healthy: false,
        detail: 'launchdarkly client not started',
      });
    });

    it('reports healthy once the client is initialized', async () => {
      const provider = new LaunchDarklyProvider({ client: new FakeLaunchDarklyClient() });
      await provider.start();
      expect(provider.status()).toEqual({ healthy: true });
      await provider.stop();
    });

    it('tolerates an initialization timeout and reports it through status', async () => {
      const client = new FakeLaunchDarklyClient({
        failInitialization: true,
        neverInitializes: true,
      });
      const provider = new LaunchDarklyProvider({ client });

      // A briefly unreachable flag backend must not refuse application startup.
      await provider.start();

      const status = provider.status();
      expect(status.healthy).toBe(false);
      expect(status.detail).toContain('initialization timed out');
      await provider.stop();
    });

    it('reports a generic detail when the client simply has not connected yet', async () => {
      const client = new FakeLaunchDarklyClient({ neverInitializes: true });
      const provider = new LaunchDarklyProvider({ client });
      await provider.start();
      expect(provider.status().detail).toContain('has not completed initialization');
      await provider.stop();
    });

    it('is idempotent on start and closes the client on stop', async () => {
      const client = new FakeLaunchDarklyClient();
      const module = new FakeLaunchDarklyModule(client);
      const provider = new LaunchDarklyProvider({ sdkKey: 'k', module });

      await provider.start();
      await provider.start();
      expect(module.initCalls.length).toBe(1);

      await provider.stop();
      expect(client.closeCount).toBe(1);
      expect(provider.status().healthy).toBe(false);
    });

    it('drops cached snapshots on stop', async () => {
      const client = new FakeLaunchDarklyClient({ values: { __anonymous__: { beta: true } } });
      const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
      await provider.start();
      expect(provider.isEnabled('beta')).toBe(true);

      await provider.stop();
      // No client and no cache: the fallback is all that remains.
      expect(provider.isEnabled('beta')).toBe(false);
    });
  });
});

describe('LaunchDarklyProvider start() rollback', () => {
  it('does not mark itself started when the client cannot be built', async () => {
    const client = new FakeLaunchDarklyClient({ values: { __anonymous__: { beta: true } } });
    const module = new FakeLaunchDarklyModule(client);
    // First attempt fails: no sdkKey and no injected client.
    const provider = new LaunchDarklyProvider({ module });
    await expect(provider.start()).rejects.toThrow('requires options.sdkKey');

    // A retry must actually retry rather than resolve silently and leave every
    // evaluation stuck on the fallback forever.
    const fixed = new LaunchDarklyProvider({ sdkKey: 'k', module });
    await fixed.start();
    expect(fixed.status().healthy).toBe(true);
    expect(fixed.isEnabled('beta')).toBe(true);
    await fixed.stop();
  });

  it('a second start() after a failure still builds the client', async () => {
    const client = new FakeLaunchDarklyClient({ values: { __anonymous__: { beta: true } } });
    let failNext = true;
    const provider = new LaunchDarklyProvider({
      sdkKey: 'k',
      module: {
        init: (): typeof client => {
          if (failNext) {
            failNext = false;
            throw new Error('transient SDK failure');
          }
          return client;
        },
      },
    });

    await expect(provider.start()).rejects.toThrow('transient SDK failure');
    // Previously this resolved with no client and wedged the provider.
    await provider.start();
    expect(provider.status().healthy).toBe(true);
    expect(provider.isEnabled('beta')).toBe(true);
    await provider.stop();
  });
});

describe('context hardening (D1–D4)', () => {
  it('drops reserved context attribute names — the base fields win through every path', async () => {
    const client = new FakeLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();

    // Direct construction: the reserved name is gone, the base fields stand.
    for (const name of ['key', 'kind', 'anonymous', '_meta']) {
      expect(toLaunchDarklyContext({ userId: 'mallory', attributes: { [name]: 'alice' } })).toEqual(
        { kind: 'user', key: 'mallory' },
      );
    }

    // isEnabledAsync: the SDK never sees the reserved attribute either.
    for (const name of ['key', 'kind', 'anonymous', '_meta']) {
      await provider.isEnabledAsync('beta', { userId: 'mallory', attributes: { [name]: 'alice' } });
    }
    // isEnabled (refill path): the refill builds the same context.
    for (const name of ['key', 'kind', 'anonymous', '_meta']) {
      provider.isEnabled('beta', { userId: 'mallory', attributes: { [name]: 'alice' } });
    }
    await flush();

    const contextsBeforeNamePassThrough = client.contexts.filter(
      (context) => context.kind === 'user' && context.key === 'mallory',
    );
    expect(contextsBeforeNamePassThrough.length).toBeGreaterThan(0);
    for (const context of contextsBeforeNamePassThrough) {
      expect(context).toEqual({ kind: 'user', key: 'mallory' });
    }

    // `name` is an ordinary attribute and passes through.
    expect(toLaunchDarklyContext({ userId: 'mallory', attributes: { name: 'alice' } })).toEqual({
      kind: 'user',
      key: 'mallory',
      name: 'alice',
    });
    await provider.isEnabledAsync('beta', {
      userId: 'mallory',
      attributes: { name: 'alice' },
    });
    expect(
      client.contexts.some(
        (context) =>
          context.kind === 'user' &&
          context.key === 'mallory' &&
          'name' in context &&
          (context as { name?: string }).name === 'alice',
      ),
    ).toBe(true);
    await provider.stop();
  });

  it('logs the drop warn once per reserved name, never with a value', async () => {
    const warnings: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
    const logger: ILogger = {
      level: 'info',
      fatal: (): void => {},
      error: (): void => {},
      warn: (message: string, metadata?: Record<string, unknown>): void => {
        warnings.push(metadata === undefined ? { message } : { message, metadata });
      },
      info: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      child: (): ILogger => logger,
    };
    const client = new FakeLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client }, logger);
    await provider.start();

    for (const name of ['key', 'kind', 'anonymous', '_meta']) {
      await provider.isEnabledAsync('beta', { userId: 'mallory', attributes: { [name]: 'alice' } });
    }
    // Repeat: the dedup set keeps it at one warn per name.
    await provider.isEnabledAsync('beta', { userId: 'mallory', attributes: { key: 'alice' } });

    const dropWarns = warnings.filter((w) =>
      w.message.includes('dropped a reserved context attribute'),
    );
    expect(dropWarns.length).toBe(4);
    for (const name of ['key', 'kind', 'anonymous', '_meta']) {
      const warns = dropWarns.filter((w) => w.metadata?.attribute === name);
      expect(warns.length).toBe(1);
      expect(warns[0]?.metadata).toEqual({ attribute: name });
      expect(JSON.stringify(warns[0]?.metadata)).not.toContain('alice');
    }
    await provider.stop();
  });

  it('keeps evaluating when the logger throws on the drop warn', async () => {
    const logger: ILogger = {
      level: 'info',
      fatal: (): void => {},
      error: (): void => {},
      warn: (): never => {
        throw new Error('logger down');
      },
      info: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      child: (): ILogger => logger,
    };
    const client = new FakeLaunchDarklyClient({ values: { mallory: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client }, logger);
    await provider.start();
    expect(() =>
      provider.isEnabled('beta', { userId: 'mallory', attributes: { key: 'alice' } }),
    ).not.toThrow();
    await expect(
      provider.isEnabledAsync('beta', { userId: 'mallory', attributes: { kind: 'x' } }),
    ).resolves.toBe(true);
    await provider.stop();
  });

  it('survives a throwing logger on the start and refill warnings', async () => {
    const throwingLogger: ILogger = {
      level: 'info',
      fatal: (): void => {},
      error: (): void => {},
      warn: (): never => {
        throw new Error('logger down');
      },
      info: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      child: (): ILogger => throwingLogger,
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const failing = new LaunchDarklyProvider(
        { client: new FakeLaunchDarklyClient({ failInitialization: true, failSnapshot: true }) },
        throwingLogger,
      );
      await expect(failing.start()).resolves.toBeUndefined();
      // A sync read schedules a background refill that fails and warns.
      expect(failing.isEnabled('beta', { userId: 'someone' })).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await failing.stop();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it("gives mallory-after-alice a plain sync answer that is not alice's value", async () => {
    const client = new FakeLaunchDarklyClient({ values: { alice: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();

    expect(
      await provider.isEnabledAsync('beta', { userId: 'mallory', attributes: { key: 'alice' } }),
    ).toBe(false);
    await flush();

    // The sync read for the plain mallory context is answered from mallory's
    // own snapshot, never alice's.
    expect(provider.isEnabled('beta', { userId: 'mallory' })).toBe(false);
    await provider.stop();
  });

  it('builds the cache key and the context sent from one read of the attributes', async () => {
    const client = new FakeLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    const before = client.contexts.length;

    // A getter that answers differently on every read: the key and the
    // context must both come from the first read, or a snapshot fetched for
    // one value set is cached under the key of another.
    let reads = 0;
    const attributes = {};
    Object.defineProperty(attributes, 'plan', {
      enumerable: true,
      get: () => (reads++ === 0 ? 'free' : 'pro'),
    });

    expect(provider.isEnabled('beta', { userId: 'u1', attributes })).toBe(false);
    await flush();

    expect(reads).toBe(1);
    const sent = client.contexts.slice(before);
    expect(sent).toEqual([{ kind: 'user', key: 'u1', plan: 'free' }]);
    // The snapshot is cached under the key of the context that was sent.
    expect(provider.isEnabled('beta', { userId: 'u1', attributes: { plan: 'free' } })).toBe(false);
    await flush();
    expect(client.contexts.length - before).toBe(1);
    await provider.stop();
  });

  it('keys the snapshot cache per tenant — two snapshots for one user', async () => {
    const client = new FakeLaunchDarklyClient({
      values: { 'u1@acme': { beta: true }, 'u1@other': { beta: false } },
    });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();

    expect(await provider.isEnabledAsync('beta', { userId: 'u1', tenantId: 'acme' })).toBe(true);
    expect(await provider.isEnabledAsync('beta', { userId: 'u1', tenantId: 'other' })).toBe(false);
    await flush();

    expect(provider.isEnabled('beta', { userId: 'u1', tenantId: 'acme' })).toBe(true);
    expect(provider.isEnabled('beta', { userId: 'u1', tenantId: 'other' })).toBe(false);

    const tenantRefills = client.snapshotCalls.filter((key) => key.includes('@'));
    expect(tenantRefills.length).toBe(2);
    await provider.stop();
  });

  it('keys the snapshot cache per attribute set — two snapshots for one user', async () => {
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client });
    const set = vi.spyOn(Map.prototype, 'set');
    try {
      await provider.start();
      await provider.isEnabledAsync('beta', { userId: 'u1', attributes: { a: '1' } });
      await provider.isEnabledAsync('beta', { userId: 'u1', attributes: { b: '2' } });
      await flush();
      const snapshots = set.mock.contexts.find(
        (map): map is Map<unknown, unknown> =>
          map instanceof Map && [...map.keys()].some((k) => String(k).includes('"u1"')),
      );
      expect(snapshots).toBeDefined();
      // prewarmed anonymous snapshot + one entry per attribute set
      expect(snapshots?.size).toBe(3);
    } finally {
      set.mockRestore();
      await provider.stop();
    }
  });

  it('keeps NaN, Infinity and the string "null" apart in the cache key', async () => {
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client });
    const set = vi.spyOn(Map.prototype, 'set');
    try {
      await provider.start();
      await provider.isEnabledAsync('beta', { userId: 'u1', attributes: { a: Number.NaN } });
      await provider.isEnabledAsync('beta', {
        userId: 'u1',
        attributes: { a: Number.POSITIVE_INFINITY },
      });
      await provider.isEnabledAsync('beta', { userId: 'u1', attributes: { a: 'null' } });
      await flush();
      const snapshots = set.mock.contexts.find(
        (map): map is Map<unknown, unknown> =>
          map instanceof Map && [...map.keys()].some((k) => String(k).includes('"a"')),
      );
      expect(snapshots).toBeDefined();
      const keys = [...(snapshots as Map<string, unknown>).keys()].map(String);
      const attributeKeys = keys.filter((k) => k.includes('"a"'));
      expect(attributeKeys.length).toBe(3);
      expect(new Set(keys).size).toBe(4); // prewarmed anonymous snapshot + three distinct
    } finally {
      set.mockRestore();
      await provider.stop();
    }
  });

  it('gives a real userId of "__anonymous__" its own snapshot', async () => {
    const client = new FakeLaunchDarklyClient({ values: { __anonymous__: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();
    const before = client.snapshotCalls.length;

    // Cold for this context — the prewarmed anonymous snapshot does not serve it.
    expect(provider.isEnabled('beta', { userId: '__anonymous__' })).toBe(false);
    await flush();
    expect(client.snapshotCalls.length).toBe(before + 1);
    expect(provider.isEnabled('beta', { userId: '__anonymous__' })).toBe(true);
    await provider.stop();
  });

  it('treats an empty userId or tenantId as absent', async () => {
    const client = new FakeLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();

    expect(toLaunchDarklyContext({ userId: '' })).toEqual(toLaunchDarklyContext());
    expect(toLaunchDarklyContext({ tenantId: '' })).toEqual(toLaunchDarklyContext());
    expect(toLaunchDarklyContext({ userId: 'u1', tenantId: '' })).toEqual({
      kind: 'user',
      key: 'u1',
    });

    await provider.isEnabledAsync('beta', { userId: '' });
    await provider.isEnabledAsync('beta', { tenantId: '' });

    // Every context the client received carries the anonymous user context.
    expect(client.contexts.length).toBeGreaterThan(0);
    for (const context of client.contexts) {
      expect(context).toEqual({ kind: 'user', key: '__anonymous__', anonymous: true });
    }
    await provider.stop();
  });

  it('serves the prewarmed anonymous snapshot without a new refill', async () => {
    const client = new FakeLaunchDarklyClient({ values: { __anonymous__: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    const before = client.snapshotCalls.length;

    expect(provider.isEnabled('beta')).toBe(true);
    expect(client.snapshotCalls.length).toBe(before);
    await provider.stop();
  });

  it('discards a refill that resolves after an update event, then refills on the next read', async () => {
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();

    const read = client.allFlagsState.bind(client);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    client.allFlagsState = async (context) => {
      await held;
      return read(context);
    };

    // Cold read — the refill is scheduled and held.
    provider.isEnabled('beta', { userId: 'u1' });
    // A kill switch flips mid-refill — the epoch bump keeps the stale write out.
    client.emitUpdate();
    release();
    await flush();

    // The stale refill wrote nothing: the read is cold again.
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    await flush();

    // The next read schedules a new refill, which lands.
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('never writes a sentinel attribute value to any log line', async () => {
    const sentinel = 'sentinel-value-9f3e-alice';
    const calls: unknown[][] = [];
    const logger: ILogger = {
      level: 'info',
      fatal: (): void => {},
      error: (): void => {},
      warn: (message: string, metadata?: Record<string, unknown>): void => {
        calls.push(metadata === undefined ? [message] : [message, metadata]);
      },
      info: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      child: (): ILogger => logger,
    };
    const client = new FakeLaunchDarklyClient({ failSnapshot: true });
    const provider = new LaunchDarklyProvider({ client }, logger);
    await provider.start();

    await provider.isEnabledAsync('beta', {
      userId: 'mallory',
      attributes: { secret: sentinel },
    });
    await flush();

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(JSON.stringify(call)).not.toContain(sentinel);
    }
    await provider.stop();
  });

  it('schedules no refill from isEnabledAsync once the context has a snapshot', async () => {
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();

    await provider.isEnabledAsync('beta', { userId: 'u1' });
    await flush();
    const before = client.snapshotCalls.length;

    await provider.isEnabledAsync('beta', { userId: 'u1' });
    await flush();
    expect(client.snapshotCalls.length).toBe(before);
    await provider.stop();
  });

  it('sends a multi-context for user+tenant, an anonymous user for tenant-only, and a user-only user', async () => {
    const client = new FakeLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();

    expect(toLaunchDarklyContext({ userId: 'dave', tenantId: 'acme' })).toEqual({
      kind: 'multi',
      user: { key: 'dave' },
      tenant: { key: 'acme' },
    });
    expect(
      toLaunchDarklyContext({ userId: 'dave', tenantId: 'acme', attributes: { plan: 'pro' } }),
    ).toEqual({
      kind: 'multi',
      user: { key: 'dave', plan: 'pro' },
      tenant: { key: 'acme' },
    });
    expect(toLaunchDarklyContext({ tenantId: 'acme' })).toEqual({
      kind: 'multi',
      user: { key: '__anonymous__', anonymous: true },
      tenant: { key: 'acme' },
    });
    expect(toLaunchDarklyContext({ userId: 'alice' })).toEqual({ kind: 'user', key: 'alice' });

    // Through the evaluation path, the SDK receives the multi-context.
    await provider.isEnabledAsync('beta', { userId: 'dave', tenantId: 'acme' });
    expect(
      client.contexts.some(
        (context) =>
          context.kind === 'multi' && context.user.key === 'dave' && context.tenant.key === 'acme',
      ),
    ).toBe(true);
    await provider.stop();
  });
});

describe('security-audit fixes (F1–F4)', () => {
  /** A logger that records every warning, in order. */
  function recordingLogger(): {
    logger: ILogger;
    warnings: Array<{ message: string; metadata?: Record<string, unknown> }>;
  } {
    const warnings: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
    const logger: ILogger = {
      level: 'info',
      fatal: (): void => {},
      error: (): void => {},
      warn: (message: string, metadata?: Record<string, unknown>): void => {
        warnings.push(metadata === undefined ? { message } : { message, metadata });
      },
      info: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      child: (): ILogger => logger,
    };
    return { logger, warnings };
  }

  it('drops an attribute whose value is not a string, number or boolean', () => {
    expect(
      toLaunchDarklyContext({
        userId: 'u',
        attributes: { tier: 'gold', groups: ['a', 'b'] as never, meta: { x: 1 } as never },
      }),
    ).toEqual({ kind: 'user', key: 'u', tier: 'gold' });
  });

  it('drops an unsupported attribute value from the SDK context and warns once per name', async () => {
    const { logger, warnings } = recordingLogger();
    const client = new FakeLaunchDarklyClient({ values: { u1: { beta: true } } });
    const provider = new LaunchDarklyProvider({ client }, logger);
    await provider.start();

    // Two values that differ only as arrays: both are unsupported, so the kept
    // set (and the cache key) is identical.
    expect(
      provider.isEnabled('beta', { userId: 'u1', attributes: { groups: ['beta', 'x'] as never } }),
    ).toBe(false);
    await flush();
    provider.isEnabled('beta', { userId: 'u1', attributes: { groups: ['beta,x'] as never } });
    await flush();

    const groupWarns = warnings.filter((w) => w.metadata?.attribute === 'groups');
    expect(groupWarns.length).toBe(1);
    expect(groupWarns[0]?.message).toBe(
      'launchdarkly: dropped a context attribute whose value is not a string, number or boolean',
    );
    for (const context of client.contexts) {
      expect(Object.hasOwn(context, 'groups')).toBe(false);
    }
    await provider.stop();
  });

  it('logs the unsupported-value warn once per name, never with a value', async () => {
    const { logger, warnings } = recordingLogger();
    const client = new FakeLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client }, logger);
    await provider.start();

    const attributes = { meta: { secret: 'alice' } as never };
    await provider.isEnabledAsync('beta', { userId: 'mallory', attributes });
    // Repeat: the dedup set keeps it at one warn per name.
    await provider.isEnabledAsync('beta', { userId: 'mallory', attributes });

    const unsupportedWarns = warnings.filter((w) =>
      w.message.includes('not a string, number or boolean'),
    );
    expect(unsupportedWarns.length).toBe(1);
    expect(unsupportedWarns[0]?.metadata).toEqual({ attribute: 'meta' });
    expect(JSON.stringify(unsupportedWarns[0]?.metadata)).not.toContain('alice');
    await provider.stop();
  });

  it('caps background refills in flight at maxCachedContexts', async () => {
    const client = new FakeLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client }, undefined, 3);
    await provider.start();

    let calls = 0;
    client.allFlagsState = () => {
      calls += 1;
      return new Promise(() => {});
    };

    // Ten distinct cold users, but a client that never settles must not grow
    // the pending refill set past the snapshot cap.
    for (let i = 0; i < 10; i++) {
      provider.isEnabled('beta', { userId: `u${i}` });
    }
    await flush();

    expect(calls).toBe(3);
    await provider.stop();
  });

  it('schedules a new refill once a pending one settles', async () => {
    const client = new FakeLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client }, undefined, 2);
    await provider.start();

    const read = client.allFlagsState.bind(client);
    const pending: Array<() => void> = [];
    client.allFlagsState = (context) =>
      new Promise((resolve) => {
        pending.push(() => resolve(read(context)));
      });

    // Fill the in-flight cap: two distinct cold users.
    provider.isEnabled('beta', { userId: 'u0' });
    provider.isEnabled('beta', { userId: 'u1' });
    await flush();
    expect(pending.length).toBe(2);

    // The third is refused while the cap is full.
    provider.isEnabled('beta', { userId: 'u2' });
    await flush();
    expect(pending.length).toBe(2);

    // Let one settle: a slot frees and a new context schedules again.
    pending[0]?.();
    await flush();
    provider.isEnabled('beta', { userId: 'u3' });
    await flush();
    expect(pending.length).toBe(3);
    await provider.stop();
  });

  it('caps the unsupported-attribute warns at 100 names plus one summary', async () => {
    const { logger, warnings } = recordingLogger();
    const provider = new LaunchDarklyProvider({ client: new FakeLaunchDarklyClient() }, logger);

    const warnFor = (i: number): void => {
      provider.isEnabled('beta', { userId: 'u', attributes: { [`attr${i}`]: ['x'] as never } });
    };
    for (let i = 0; i < 150; i++) warnFor(i);

    const perName = warnings.filter((w) =>
      w.message.includes(
        'dropped a context attribute whose value is not a string, number or boolean',
      ),
    );
    expect(perName.length).toBe(100);
    const summary = warnings.filter((w) =>
      w.message.includes(
        'further context attributes whose value is not a string, number or boolean',
      ),
    );
    expect(summary.length).toBe(1);
    expect(summary[0]?.metadata).toEqual({ limit: 100 });

    // A further 50 distinct names add no warning at all.
    const before = warnings.length;
    for (let i = 150; i < 200; i++) warnFor(i);
    expect(warnings.length).toBe(before);
    await provider.stop();
  });

  it('warns about an unsupported name again after stop() and start()', async () => {
    const { logger, warnings } = recordingLogger();
    const provider = new LaunchDarklyProvider({ client: new FakeLaunchDarklyClient() }, logger);
    const attributes = { reused: ['x'] as never };
    const reusedWarns = (): number =>
      warnings.filter((w) => w.metadata?.attribute === 'reused').length;

    await provider.start();
    provider.isEnabled('beta', { userId: 'u', attributes });
    expect(reusedWarns()).toBe(1);

    await provider.stop();
    await provider.start();
    provider.isEnabled('beta', { userId: 'u', attributes });

    // stop() cleared the warned set, so the fresh lifecycle warns by name again.
    expect(reusedWarns()).toBe(2);
    await provider.stop();
  });
});
