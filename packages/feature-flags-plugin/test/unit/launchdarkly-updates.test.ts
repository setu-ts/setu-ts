/**
 * Tests for LaunchDarkly `update` handling and `stop()` flushing.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { ILogger } from '@setu-ts/common';
import type {
  ILaunchDarklyClient,
  ILaunchDarklyFlagsState,
  LaunchDarklyContext,
} from '../../src/providers/launchdarkly-module.ts';
import { LaunchDarklyProvider } from '../../src/providers/launchdarkly-provider.ts';

/** Lets pending background refills settle before asserting on the cache. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function lookupKeyOf(context: LaunchDarklyContext): string {
  return context.kind === 'multi' ? `${context.user.key}@${context.tenant.key}` : context.key;
}

/** A controllable client with snapshots that capture their values when built. */
class LocalLaunchDarklyClient implements ILaunchDarklyClient {
  values: Record<string, Record<string, unknown>> = {};
  initializedValue = true;
  failSnapshot = false;
  holdSnapshots = false;
  flushMode: 'resolve' | 'reject' | 'never' = 'resolve';
  flushGate: Deferred<unknown> | undefined;
  readonly listeners: Array<(update?: { readonly key?: string }) => void> = [];
  readonly snapshotCalls: string[] = [];
  readonly contexts: LaunchDarklyContext[] = [];
  readonly variations: Array<{ key: string; contextKey: string; defaultValue: boolean }> = [];
  closeCount = 0;
  flushCalls = 0;
  flush?: () => Promise<unknown>;
  readonly #held: Array<{ contextKey: string; deferred: Deferred<ILaunchDarklyFlagsState> }> = [];

  constructor(options: { readonly withFlush?: boolean } = {}) {
    if (options.withFlush !== false) {
      this.flush = (): Promise<unknown> => {
        this.flushCalls += 1;
        if (this.flushMode === 'reject') return Promise.reject(new Error('flush failed'));
        if (this.flushMode === 'never') return new Promise<unknown>(() => {});
        if (this.flushGate !== undefined) return this.flushGate.promise;
        return Promise.resolve();
      };
    }
  }

  initialized(): boolean {
    return this.initializedValue;
  }

  waitForInitialization(): Promise<unknown> {
    return Promise.resolve(this);
  }

  boolVariation(
    key: string,
    context: LaunchDarklyContext,
    defaultValue: boolean,
  ): Promise<boolean> {
    const contextKey = lookupKeyOf(context);
    this.variations.push({ key, contextKey, defaultValue });
    this.contexts.push(context);
    const value = this.#valueFor(contextKey, key);
    return Promise.resolve(typeof value === 'boolean' ? value : defaultValue);
  }

  allFlagsState(context: LaunchDarklyContext): Promise<ILaunchDarklyFlagsState> {
    const contextKey = lookupKeyOf(context);
    this.snapshotCalls.push(contextKey);
    this.contexts.push(context);
    if (this.failSnapshot) return Promise.reject(new Error('snapshot unavailable'));
    if (this.holdSnapshots) {
      const deferred = createDeferred<ILaunchDarklyFlagsState>();
      this.#held.push({ contextKey, deferred });
      return deferred.promise;
    }
    return Promise.resolve(this.#stateFor(contextKey));
  }

  on(event: string, listener: (update?: { readonly key?: string }) => void): void {
    if (event === 'update') this.listeners.push(listener);
  }

  emitUpdate(update?: { readonly key?: string }): void {
    for (const listener of this.listeners) listener(update);
  }

  close(): void {
    this.closeCount += 1;
  }

  releaseHeldSnapshotAt(index: number): void {
    const entry = this.#held.splice(index, 1)[0];
    if (entry !== undefined) entry.deferred.resolve(this.#stateFor(entry.contextKey));
  }

  releaseHeldSnapshots(): void {
    while (this.#held.length > 0) this.releaseHeldSnapshotAt(0);
  }

  #stateFor(contextKey: string): ILaunchDarklyFlagsState {
    const captured: Record<string, unknown> = {
      ...(this.values['*'] ?? {}),
      ...(this.values[contextKey] ?? {}),
    };
    return {
      valid: true,
      getFlagValue: (flag: string): unknown => (flag in captured ? captured[flag] : null),
    };
  }

  #valueFor(contextKey: string, flag: string): unknown {
    const perContext = this.values[contextKey];
    if (perContext !== undefined && flag in perContext) return perContext[flag];
    const wildcard = this.values['*'];
    if (wildcard !== undefined && flag in wildcard) return wildcard[flag];
    return undefined;
  }
}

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

describe('keyed update events', () => {
  it('registers an update listener that receives the changed flag key', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: false, other: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();
    expect(client.listeners.length).toBe(1);
    provider.isEnabled('other', { userId: 'u1' });
    await settle();
    client.emitUpdate({ key: 'beta' });
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    expect(provider.isEnabled('other', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('keeps snapshots for other flags when a keyed update names one flag', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: false, other: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();
    provider.isEnabled('other', { userId: 'u1' });
    await settle();
    const callsBefore = client.snapshotCalls.length;
    client.emitUpdate({ key: 'beta' });
    expect(provider.isEnabled('other', { userId: 'u1' })).toBe(true);
    expect(client.snapshotCalls.length).toBe(callsBefore);
    await provider.stop();
  });

  it('falls back and refills only for the flag a keyed update names', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: false, other: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();
    provider.isEnabled('beta', { userId: 'u1' });
    await settle();
    client.values = { u1: { beta: true, other: true } };
    client.emitUpdate({ key: 'beta' });
    const callsBefore = client.snapshotCalls.length;
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    expect(client.snapshotCalls.length).toBe(callsBefore + 1);
    expect(provider.isEnabled('other', { userId: 'u1' })).toBe(true);
    await settle();
    client.values = { u1: { beta: false, other: true } };
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('records a change per flag, not per context', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: false, other: true }, u2: { beta: false, other: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();
    provider.isEnabled('beta', { userId: 'u1' });
    provider.isEnabled('beta', { userId: 'u2' });
    await settle();
    client.emitUpdate({ key: 'beta' });
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    expect(provider.isEnabled('beta', { userId: 'u2' })).toBe(true);
    expect(provider.isEnabled('other', { userId: 'u1' })).toBe(true);
    expect(provider.isEnabled('other', { userId: 'u2' })).toBe(true);
    await provider.stop();
  });

  it('clears the change record on stop so a fresh start answers from its snapshot', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { __anonymous__: { beta: false } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();
    client.emitUpdate({ key: 'beta' });
    expect(provider.isEnabled('beta')).toBe(true);
    await provider.stop();
    await provider.start();
    expect(provider.isEnabled('beta')).toBe(false);
    await provider.stop();
  });
});

describe('unkeyed update events', () => {
  it('clears every snapshot when an update has no usable key', async () => {
    const variants: Array<{ readonly key?: string } | undefined> = [
      undefined,
      {},
      { key: '' },
      { key: 42 as unknown as string },
    ];
    for (const variant of variants) {
      const client = new LocalLaunchDarklyClient();
      client.values = { u1: { beta: false, other: false } };
      const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
      await provider.start();
      provider.isEnabled('beta', { userId: 'u1' });
      await settle();
      client.emitUpdate(variant);
      expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
      expect(provider.isEnabled('other', { userId: 'u1' })).toBe(true);
      await provider.stop();
    }
  });

  it('discards a refill that started before a keyless update', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();
    client.holdSnapshots = true;
    provider.isEnabled('beta', { userId: 'u1' });
    client.emitUpdate();
    client.releaseHeldSnapshots();
    await settle();
    client.holdSnapshots = false;
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    await settle();
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });
});

describe('refills racing keyed updates', () => {
  it('stores a refill started before a keyed update for the other flags', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: true, other: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();
    client.holdSnapshots = true;
    provider.isEnabled('beta', { userId: 'u1' });
    client.emitUpdate({ key: 'beta' });
    client.releaseHeldSnapshots();
    await settle();
    client.holdSnapshots = false;
    const callsBefore = client.snapshotCalls.length;
    expect(provider.isEnabled('other', { userId: 'u1' })).toBe(true);
    expect(client.snapshotCalls.length).toBe(callsBefore);
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    await settle();
    // The refill the stale read scheduled landed with beta true.
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    client.values = { u1: { beta: false, other: true } };
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('stores a refill started before a keyed update for another flag', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: true, other: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();
    client.holdSnapshots = true;
    provider.isEnabled('beta', { userId: 'u1' });
    client.emitUpdate({ key: 'gamma' });
    client.releaseHeldSnapshots();
    await settle();
    client.holdSnapshots = false;
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    expect(provider.isEnabled('other', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('marks every flag changed during one refill stale', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: true, other: true, third: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();
    client.holdSnapshots = true;
    provider.isEnabled('beta', { userId: 'u1' });
    client.emitUpdate({ key: 'beta' });
    client.emitUpdate({ key: 'other' });
    client.releaseHeldSnapshots();
    await settle();
    client.holdSnapshots = false;
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    expect(provider.isEnabled('other', { userId: 'u1' })).toBe(false);
    expect(provider.isEnabled('third', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });

  it('keeps the newer snapshot when an older refill lands after a restart', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { __anonymous__: { beta: false } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    client.holdSnapshots = true;
    const firstStart = provider.start();
    await settle();
    await provider.stop();
    client.values = { __anonymous__: { beta: true } };
    const secondStart = provider.start();
    await settle();
    client.releaseHeldSnapshotAt(1);
    await secondStart;
    expect(provider.isEnabled('beta')).toBe(true);
    client.values = { __anonymous__: { beta: false } };
    client.releaseHeldSnapshotAt(0);
    await firstStart;
    await settle();
    expect(provider.isEnabled('beta')).toBe(true);
    client.holdSnapshots = false;
    await provider.stop();
  });

  it('does not let a refill held across stop seed the next start', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();
    client.holdSnapshots = true;
    provider.isEnabled('beta', { userId: 'u1' });
    await provider.stop();
    client.releaseHeldSnapshots();
    await settle();
    client.holdSnapshots = false;
    await provider.start();
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    await settle();
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(true);
    await provider.stop();
  });
});

describe('isEnabledAsync default', () => {
  it('defaults an unknown flag to false once initialized, even with fallbackValue true', async () => {
    const client = new LocalLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();
    expect(await provider.isEnabledAsync('unknown', { userId: 'u1' })).toBe(false);
    expect(client.variations[0]?.defaultValue).toBe(false);
    await provider.stop();
  });

  it('uses fallbackValue as the default while not initialized', async () => {
    const client = new LocalLaunchDarklyClient();
    client.initializedValue = false;
    const provider = new LaunchDarklyProvider({ client, fallbackValue: true });
    await provider.start();
    expect(await provider.isEnabledAsync('unknown', { userId: 'u1' })).toBe(true);
    expect(client.variations[0]?.defaultValue).toBe(true);
    await provider.stop();
  });
});

class ThisFlushClient implements ILaunchDarklyClient {
  flushCalls = 0;
  initialized(): boolean {
    return true;
  }
  waitForInitialization(): Promise<unknown> {
    return Promise.resolve(this);
  }
  boolVariation(): Promise<boolean> {
    return Promise.resolve(false);
  }
  allFlagsState(): Promise<ILaunchDarklyFlagsState> {
    return Promise.resolve({ valid: true, getFlagValue: () => null });
  }
  on(): void {}
  flush(): Promise<unknown> {
    this.flushCalls += 1;
    return Promise.resolve();
  }
  close(): void {}
}

describe('stop flush', () => {
  it('flushes a client built by the module, with its this', async () => {
    const client = new ThisFlushClient();
    const provider = new LaunchDarklyProvider({
      sdkKey: 'test-key-1',
      module: { init: () => client },
    });
    await provider.start();
    await provider.stop();
    expect(client.flushCalls).toBe(1);
  });

  it('stops again after a restart while the first flush still runs', async () => {
    const first = new LocalLaunchDarklyClient();
    first.flushGate = createDeferred<unknown>();
    const second = new LocalLaunchDarklyClient();
    const clients = [first, second];
    const provider = new LaunchDarklyProvider({
      sdkKey: 'test-key-1',
      module: { init: () => clients.shift() },
    });
    await provider.start();
    const stopping = provider.stop();
    await provider.start();
    await provider.stop();
    expect([first.closeCount, second.closeCount]).toEqual([0, 1]);
    first.flushGate.resolve(undefined);
    await stopping;
    expect([first.closeCount, second.closeCount]).toEqual([1, 1]);
  });

  it('ignores an update from the client a stop still flushes', async () => {
    const first = new LocalLaunchDarklyClient();
    first.flushGate = createDeferred<unknown>();
    const second = new LocalLaunchDarklyClient();
    second.values = { __anonymous__: { beta: true } };
    const clients = [first, second];
    const provider = new LaunchDarklyProvider({
      sdkKey: 'test-key-1',
      module: { init: () => clients.shift() },
    });
    await provider.start();
    const stopping = provider.stop();
    await provider.start();
    expect(provider.isEnabled('beta')).toBe(true);
    first.emitUpdate({ key: 'beta' });
    expect(provider.isEnabled('beta')).toBe(true);
    first.emitUpdate();
    expect(provider.isEnabled('beta')).toBe(true);
    first.flushGate.resolve(undefined);
    await stopping;
    await provider.stop();
  });

  it('keeps an injected client open that a restart uses again', async () => {
    const client = new LocalLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    client.flushGate = createDeferred<unknown>();
    const stopping = provider.stop();
    await provider.start();
    client.flushGate.resolve(undefined);
    await stopping;
    expect(client.closeCount).toBe(0);
    expect(provider.status().healthy).toBe(true);
    await provider.stop();
    expect(client.closeCount).toBe(1);
  });

  it('waits for flush before close', async () => {
    const client = new LocalLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    client.flushGate = createDeferred<unknown>();
    const stopping = provider.stop();
    await settle();
    expect(client.flushCalls).toBe(1);
    expect(client.closeCount).toBe(0);
    client.flushGate.resolve(undefined);
    await stopping;
    expect(client.closeCount).toBe(1);
  });

  it('closes after a failing flush and warns once', async () => {
    const { logger, warnings } = recordingLogger();
    const client = new LocalLaunchDarklyClient();
    client.flushMode = 'reject';
    const provider = new LaunchDarklyProvider({ client }, logger);
    await provider.start();
    await provider.stop();
    expect(client.closeCount).toBe(1);
    expect(warnings.filter((w) => w.message.includes('flush before close')).length).toBe(1);
  });

  it('closes after a slow flush past the bound and warns once', async () => {
    const { logger, warnings } = recordingLogger();
    const client = new LocalLaunchDarklyClient();
    client.flushMode = 'never';
    const provider = new LaunchDarklyProvider({ client, initTimeoutSeconds: 0.025 }, logger);
    await provider.start();
    await provider.stop();
    expect(client.closeCount).toBe(1);
    expect(warnings.filter((w) => w.message.includes('flush before close')).length).toBe(1);
  });

  it('closes at once without a flush', async () => {
    const client = new LocalLaunchDarklyClient({ withFlush: false });
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    const stopping = provider.stop();
    expect(client.closeCount).toBe(1);
    await stopping;
  });

  it('answers the fallback during stop and ignores a second stop', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { u1: { beta: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();
    provider.isEnabled('beta', { userId: 'u1' });
    await settle();
    client.flushGate = createDeferred<unknown>();
    const stopping = provider.stop();
    expect(provider.isEnabled('beta', { userId: 'u1' })).toBe(false);
    expect(await provider.isEnabledAsync('beta', { userId: 'u1' })).toBe(false);
    client.flushGate.resolve(undefined);
    await stopping;
    await provider.stop();
    expect(client.closeCount).toBe(1);
    expect(client.flushCalls).toBe(1);
  });

  it('does nothing on a second stop after a completed stop', async () => {
    const client = new LocalLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    await provider.stop();
    await provider.stop();
    expect(client.closeCount).toBe(1);
    expect(client.flushCalls).toBe(1);
  });
});

describe('unchanged behaviour', () => {
  it('keeps snapshot cache keys per tenant after a keyed update', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = {
      'u1@acme': { beta: true, other: true },
      'u1@other': { beta: false, other: false },
    };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false });
    await provider.start();
    await provider.isEnabledAsync('beta', { userId: 'u1', tenantId: 'acme' });
    await provider.isEnabledAsync('beta', { userId: 'u1', tenantId: 'other' });
    await settle();
    client.emitUpdate({ key: 'beta' });
    expect(provider.isEnabled('other', { userId: 'u1', tenantId: 'acme' })).toBe(true);
    expect(provider.isEnabled('other', { userId: 'u1', tenantId: 'other' })).toBe(false);
    await provider.stop();
  });

  it('keeps dropping reserved context attributes', async () => {
    const client = new LocalLaunchDarklyClient();
    const provider = new LaunchDarklyProvider({ client });
    await provider.start();
    await provider.isEnabledAsync('beta', {
      userId: 'u1',
      attributes: { key: 'mallory', plan: 'pro' },
    });
    const sent = client.contexts.at(-1);
    expect(sent).toEqual({ kind: 'user', key: 'u1', plan: 'pro' });
    await provider.stop();
  });

  it('keeps evicting least recently used snapshots at the cap', async () => {
    const client = new LocalLaunchDarklyClient();
    client.values = { '*': { beta: true } };
    const provider = new LaunchDarklyProvider({ client, fallbackValue: false }, undefined, 2);
    await provider.start();
    provider.isEnabled('beta', { userId: 'a' });
    await settle();
    provider.isEnabled('beta', { userId: 'b' });
    await settle();
    expect(provider.isEnabled('beta', { userId: 'a' })).toBe(true);
    provider.isEnabled('beta', { userId: 'c' });
    await settle();
    expect(provider.isEnabled('beta', { userId: 'a' })).toBe(true);
    expect(provider.isEnabled('beta', { userId: 'b' })).toBe(false);
    await provider.stop();
  });

  it('keeps the refill failure log line', async () => {
    const { logger, warnings } = recordingLogger();
    const client = new LocalLaunchDarklyClient();
    client.failSnapshot = true;
    const provider = new LaunchDarklyProvider({ client }, logger);
    await provider.start();
    await settle();
    expect(warnings.some((w) => w.message === 'launchdarkly: snapshot refresh failed')).toBe(true);
    await provider.stop();
  });
});
