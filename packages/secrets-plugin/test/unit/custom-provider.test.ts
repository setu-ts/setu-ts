import { describe, expect, it } from 'vitest';
import { CAPABILITIES, SecretNotFoundError } from '@setu-ts/common';
import type { ISecretManager } from '@setu-ts/common';

import { createProvider, SecretsPlugin } from '../../src/plugin/secrets-plugin.ts';
import { ReadOnlySecretProviderError, SecretProviderUnavailableError } from '../../src/errors.ts';
import type { SecretProvider } from '../../src/interfaces/index.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

/** A store whose methods read `this`, so a detached call would fail. */
class MemoryStore implements SecretProvider {
  readonly store = new Map<string, string>();
  readonly calls: string[] = [];
  #ready = false;

  connect(): Promise<void> {
    this.calls.push('connect');
    this.#ready = true;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.calls.push('disconnect');
    this.#ready = false;
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.#ready;
  }

  isHealthy(): Promise<boolean> {
    return Promise.resolve(this.#ready && this.calls.includes('connect'));
  }

  get(name: string): Promise<string | null> {
    this.calls.push(`get:${name}`);
    return Promise.resolve(this.store.get(name) ?? null);
  }

  set(name: string, value: string): Promise<void> {
    this.calls.push(`set:${name}`);
    this.store.set(name, value);
    return Promise.resolve();
  }
}

function serviceOf(registered: Map<string, unknown>): ISecretManager {
  return registered.get(CAPABILITIES.SECRETS) as ISecretManager;
}

describe('custom provider construction', () => {
  it('accepts a complete instance', () => {
    expect(() =>
      SecretsPlugin({ provider: 'custom', options: { instance: new MemoryStore() } }),
    ).not.toThrow();
  });

  it('refuses a missing instance, naming it', () => {
    expect(() => SecretsPlugin({ provider: 'custom' } as never)).toThrow(TypeError);
    expect(() => SecretsPlugin({ provider: 'custom' } as never)).toThrow(/options\.instance/);
    expect(() =>
      SecretsPlugin({
        provider: 'custom',
        options: {} as unknown as { instance: SecretProvider },
      }),
    ).toThrow(/options\.instance/);
    expect(() =>
      SecretsPlugin({
        provider: 'custom',
        options: { instance: undefined } as unknown as { instance: SecretProvider },
      }),
    ).toThrow(/options\.instance/);
  });

  it('refuses an instance without the five methods, naming each missing one', () => {
    expect(() =>
      SecretsPlugin({
        provider: 'custom',
        options: { instance: {} as SecretProvider },
      }),
    ).toThrow(/'connect'.*'disconnect'.*'isReady'.*'get'.*'set'/);
    expect(() =>
      SecretsPlugin({
        provider: 'custom',
        options: {
          instance: {
            connect: () => Promise.resolve(),
            get: () => Promise.resolve(null),
          } as unknown as SecretProvider,
        },
      }),
    ).toThrow(/'disconnect'.*'isReady'.*'set'/);
    expect(() =>
      SecretsPlugin({
        provider: 'custom',
        options: {
          instance: {
            connect: 'not-a-function',
            disconnect: () => Promise.resolve(),
            isReady: () => true,
            get: () => Promise.resolve(null),
            set: () => Promise.resolve(),
          } as unknown as SecretProvider,
        },
      }),
    ).toThrow(/'connect'/);
  });

  it('accepts an instance without the optional isHealthy', () => {
    const instance: SecretProvider = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
    };
    expect(() => SecretsPlugin({ provider: 'custom', options: { instance } })).not.toThrow();
  });

  it('createProvider returns the instance itself', () => {
    const instance = new MemoryStore();
    expect(createProvider('custom', { instance }, {})).toBe(instance);
  });
});

describe('custom provider lifecycle and reads', () => {
  it('connects in register, disconnects on close, and serves reads and writes', async () => {
    const instance = new MemoryStore();
    instance.store.set('api/key', 'v1');
    const { ctx, registered, onCloseHandlers } = createFakeContext();
    expect(instance.isReady()).toBe(false);
    await SecretsPlugin({ provider: 'custom', options: { instance } }).register(ctx);
    expect(instance.isReady()).toBe(true);
    expect(instance.calls).toContain('connect');

    const service = serviceOf(registered);
    expect(await service.get('api/key')).toBe('v1');
    await service.rotate('api/key', 'v2');
    expect(instance.store.get('api/key')).toBe('v2');
    expect(await service.get('api/key')).toBe('v2');

    await onCloseHandlers[0]();
    expect(instance.calls).toContain('disconnect');
    expect(instance.isReady()).toBe(false);
  });

  it('closes the instance again when its start fails', async () => {
    const instance = new MemoryStore();
    const failure = new Error('start failed');
    instance.connect = () => Promise.reject(failure);
    const { ctx } = createFakeContext();
    await expect(
      SecretsPlugin({ provider: 'custom', options: { instance } }).register(ctx),
    ).rejects.toBe(failure);
    expect(instance.calls).toEqual(['disconnect']);
  });

  it('keeps methods bound to the instance through the plugin', async () => {
    const instance = new MemoryStore();
    instance.store.set('k', 'v');
    const { ctx, registered, healthIndicators } = createFakeContext();
    await SecretsPlugin({ provider: 'custom', options: { instance } }).register(ctx);
    expect(await serviceOf(registered).get('k')).toBe('v');
    const health = await healthIndicators.get(CAPABILITIES.SECRETS)!();
    expect(health).toEqual({ status: 'up', data: { provider: 'custom', reachable: true } });
  });

  it('reports absent secrets as null through the service', async () => {
    const { ctx, registered } = createFakeContext();
    await SecretsPlugin({
      provider: 'custom',
      options: { instance: new MemoryStore() },
    }).register(ctx);
    const service = serviceOf(registered);
    await expect(service.get('absent')).rejects.toBeInstanceOf(SecretNotFoundError);
    expect(await service.has('absent')).toBe(false);
  });

  it('reports reachable unknown when isHealthy is omitted', async () => {
    const instance: SecretProvider = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
    };
    const { ctx, healthIndicators } = createFakeContext();
    await SecretsPlugin({ provider: 'custom', options: { instance } }).register(ctx);
    const health = await healthIndicators.get(CAPABILITIES.SECRETS)!();
    expect(health).toEqual({ status: 'up', data: { provider: 'custom', reachable: 'unknown' } });
  });
});

describe('custom provider error discipline', () => {
  it('keeps the last value when get throws SecretProviderUnavailableError', async () => {
    let now = 0;
    let outage = false;
    let reads = 0;
    const instance: SecretProvider = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      get: (): Promise<string | null> => {
        reads += 1;
        return outage
          ? Promise.reject(new SecretProviderUnavailableError('CustomStore', new Error('down')))
          : Promise.resolve('stale-value');
      },
      set: () => Promise.resolve(),
    };
    const { ctx, registered } = createFakeContext();
    (ctx.runtime as { hrtime: () => number }).hrtime = () => now;
    await SecretsPlugin({
      provider: 'custom',
      options: { instance, cacheTtlSeconds: 1 },
    }).register(ctx);
    const service = serviceOf(registered);
    expect(await service.get('k')).toBe('stale-value');
    now = 1001;
    outage = true;
    expect(await service.get('k')).toBe('stale-value');
    const afterOutage = reads;
    expect(await service.get('k')).toBe('stale-value');
    expect(reads).toBe(afterOutage);
  });

  it('ends the cached value when get throws any other error', async () => {
    let now = 0;
    let mode: 'value' | 'boom' | 'fresh' = 'value';
    const instance: SecretProvider = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      get: (): Promise<string | null> => {
        if (mode === 'boom') return Promise.reject(new Error('boom'));
        return Promise.resolve(mode === 'fresh' ? 'fresh' : 'first');
      },
      set: () => Promise.resolve(),
    };
    const { ctx, registered } = createFakeContext();
    (ctx.runtime as { hrtime: () => number }).hrtime = () => now;
    await SecretsPlugin({
      provider: 'custom',
      options: { instance, cacheTtlSeconds: 1 },
    }).register(ctx);
    const service = serviceOf(registered);
    expect(await service.get('k')).toBe('first');
    now = 1001;
    mode = 'boom';
    await expect(service.get('k')).rejects.toThrow('boom');
    mode = 'fresh';
    expect(await service.get('k')).toBe('fresh');
  });

  it('surfaces ReadOnlySecretProviderError from set through rotate', async () => {
    const instance: SecretProvider = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      get: () => Promise.resolve('v'),
      set: () => Promise.reject(new ReadOnlySecretProviderError('MemoryStore')),
    };
    const { ctx, registered } = createFakeContext();
    await SecretsPlugin({ provider: 'custom', options: { instance } }).register(ctx);
    await expect(serviceOf(registered).rotate('k', 'next')).rejects.toBeInstanceOf(
      ReadOnlySecretProviderError,
    );
  });
});
