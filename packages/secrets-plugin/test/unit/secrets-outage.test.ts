import { describe, expect, it } from 'vitest';

import { CAPABILITIES, SecretNotFoundError } from '@setu-ts/common';
import type { ISecretManager } from '@setu-ts/common';

import { SecretProviderUnavailableError } from '../../src/errors.ts';
import type { SecretProvider } from '../../src/interfaces/index.ts';
import { SecretsPlugin } from '../../src/plugin/secrets-plugin.ts';
import { RotationLedger, SecretsService } from '../../src/services/secrets-service.ts';
import type { SecretsServiceOptions } from '../../src/services/secrets-service.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

/** A promise the test resolves or rejects by hand. */
interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function defer<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A provider whose every read and write waits for the test to settle it. */
class GatedProvider implements SecretProvider {
  readonly getCalls: { name: string; deferred: Deferred<string | null> }[] = [];
  readonly setCalls: { name: string; value: string; deferred: Deferred<void> }[] = [];

  connect(): Promise<void> {
    return Promise.resolve();
  }
  disconnect(): Promise<void> {
    return Promise.resolve();
  }
  isReady(): boolean {
    return true;
  }
  get(name: string): Promise<string | null> {
    const deferred = defer<string | null>();
    this.getCalls.push({ name, deferred });
    return deferred.promise;
  }
  set(name: string, value: string): Promise<void> {
    const deferred = defer<void>();
    this.setCalls.push({ name, value, deferred });
    return deferred.promise;
  }
}

type Mode = 'value' | 'outage' | 'failure' | 'missing' | 'notFoundError';

/** A provider that serves a store, or fails in the mode the test sets. */
class SwitchableProvider implements SecretProvider {
  readonly store = new Map<string, string>();
  getCalls = 0;
  setCalls = 0;
  mode: Mode = 'value';

  connect(): Promise<void> {
    return Promise.resolve();
  }
  disconnect(): Promise<void> {
    return Promise.resolve();
  }
  isReady(): boolean {
    return true;
  }
  get(name: string): Promise<string | null> {
    this.getCalls++;
    switch (this.mode) {
      case 'value':
        return Promise.resolve(this.store.get(name) ?? null);
      case 'missing':
        return Promise.resolve(null);
      case 'notFoundError':
        return Promise.reject(new SecretNotFoundError(name));
      case 'outage':
        return Promise.reject(
          new SecretProviderUnavailableError('SwitchableProvider', new Error('provider down')),
        );
      case 'failure':
        return Promise.reject(new Error('boom'));
    }
  }
  set(name: string, value: string): Promise<void> {
    this.setCalls++;
    this.store.set(name, value);
    return Promise.resolve();
  }
}

function outage(): SecretProviderUnavailableError {
  return new SecretProviderUnavailableError('GatedProvider', new Error('provider down'));
}

interface SwitchableHarness {
  readonly provider: SwitchableProvider;
  readonly service: SecretsService;
  readonly stale: string[];
  setNow(now: number): void;
}

function switchableHarness(options: SecretsServiceOptions = {}): SwitchableHarness {
  let now = 0;
  const stale: string[] = [];
  const provider = new SwitchableProvider();
  const service = new SecretsService(provider, {
    cacheTtlSeconds: 60,
    clock: () => now,
    onStale: (name: string): void => {
      stale.push(name);
    },
    ...options,
  });
  return {
    provider,
    service,
    stale,
    setNow: (value: number): void => {
      now = value;
    },
  };
}

async function primeSwitchable(
  harness: SwitchableHarness,
  name = 'k',
  value = 'old',
): Promise<void> {
  harness.provider.store.set(name, value);
  expect(await harness.service.get(name)).toBe(value);
}

interface GatedHarness {
  readonly provider: GatedProvider;
  readonly service: SecretsService;
  readonly stale: string[];
  setNow(now: number): void;
}

function gatedHarness(options: SecretsServiceOptions = {}): GatedHarness {
  let now = 0;
  const stale: string[] = [];
  const provider = new GatedProvider();
  const service = new SecretsService(provider, {
    cacheTtlSeconds: 60,
    clock: () => now,
    onStale: (name: string): void => {
      stale.push(name);
    },
    ...options,
  });
  return {
    provider,
    service,
    stale,
    setNow: (value: number): void => {
      now = value;
    },
  };
}

async function primeGated(harness: GatedHarness, name = 'k', value = 'old'): Promise<void> {
  const pending = harness.service.get(name);
  const call = harness.provider.getCalls[harness.provider.getCalls.length - 1];
  call.deferred.resolve(value);
  expect(await pending).toBe(value);
}

describe('shared provider reads', () => {
  it('200 concurrent get and has calls for one name cause one provider call', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, { cacheTtlSeconds: 60, clock: () => 0 });

    const gets = Array.from({ length: 100 }, () => service.get('k'));
    const hass = Array.from({ length: 100 }, () => service.has('k'));
    expect(provider.getCalls).toHaveLength(1);

    provider.getCalls[0].deferred.resolve('v');
    expect(await Promise.all(gets)).toEqual(Array.from({ length: 100 }, () => 'v'));
    expect(await Promise.all(hass)).toEqual(Array.from({ length: 100 }, () => true));
  });

  it('shareReads false reads for each caller', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, {
      cacheTtlSeconds: 60,
      clock: () => 0,
      shareReads: false,
    });

    const pending = [service.get('k'), service.get('k'), service.get('k')];
    expect(provider.getCalls).toHaveLength(3);
    for (const call of provider.getCalls) {
      call.deferred.resolve('v');
    }
    expect(await Promise.all(pending)).toEqual(['v', 'v', 'v']);
  });

  it('callers that joined before a rotation starts get the read answer', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, { cacheTtlSeconds: 60, clock: () => 0 });

    const first = service.get('k');
    const second = service.get('k');
    const rotating = service.rotate('k', 'new');
    expect(provider.getCalls).toHaveLength(1);

    provider.getCalls[0].deferred.resolve('old');
    expect(await first).toBe('old');
    expect(await second).toBe('old');

    provider.setCalls[0].deferred.resolve();
    await rotating;
  });

  it('a caller after a rotation starts does not join the running read', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, { cacheTtlSeconds: 60, clock: () => 0 });

    const first = service.get('k');
    const rotating = service.rotate('k', 'new');
    const second = service.get('k');
    expect(provider.getCalls).toHaveLength(2);

    provider.getCalls[0].deferred.resolve('old');
    expect(await first).toBe('old');
    provider.getCalls[1].deferred.resolve('old2');
    expect(await second).toBe('old2');

    provider.setCalls[0].deferred.resolve();
    await rotating;
  });

  it.each([
    ['without a cache', 0, 1, false],
    ['after two overlapping rotations', 60, 2, false],
    ['after a rotation that failed', 60, 1, true],
  ])('a caller after a rotation ends reads again, %s', async (_name, ttl, rotations, fails) => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, { cacheTtlSeconds: ttl, clock: () => 0 });
    const rotating = Array.from({ length: rotations }, () => service.rotate('k', 'new'));
    const during = service.get('k');
    for (const { deferred } of provider.setCalls) {
      if (fails) deferred.reject(new Error('write failed'));
      else deferred.resolve();
    }
    await Promise.allSettled(rotating);

    const after = service.get('k');
    expect(provider.getCalls).toHaveLength(2);
    provider.getCalls[0].deferred.resolve('old');
    provider.getCalls[1].deferred.resolve('new');
    expect([await during, await after]).toEqual(['old', 'new']);
  });

  it('keeps the value of the read that started last when reads are not shared', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, {
      cacheTtlSeconds: 60,
      clock: () => 0,
      shareReads: false,
    });
    const first = service.get('k');
    const second = service.get('k');
    provider.getCalls[1].deferred.resolve('new');
    expect(await second).toBe('new');
    provider.getCalls[0].deferred.resolve('old');
    expect(await first).toBe('old');
    expect(await service.get('k')).toBe('new');
    expect(provider.getCalls).toHaveLength(2);
  });

  it('a shared read that fails rejects every caller and the next call reads again', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, { cacheTtlSeconds: 60, clock: () => 0 });

    const first = service.get('k');
    const second = service.has('k');
    expect(provider.getCalls).toHaveLength(1);
    provider.getCalls[0].deferred.reject(new Error('boom'));
    await expect(first).rejects.toThrow('boom');
    await expect(second).rejects.toThrow('boom');

    const again = service.get('k');
    expect(provider.getCalls).toHaveLength(2);
    provider.getCalls[1].deferred.resolve('v');
    expect(await again).toBe('v');
  });
});

describe('stale serving on outage', () => {
  it('serves the expired value on outage, has true, and warns once per outage', async () => {
    const harness = switchableHarness();
    await primeSwitchable(harness);
    harness.setNow(61_000);
    harness.provider.mode = 'outage';

    expect(await harness.service.get('k')).toBe('old');
    expect(await harness.service.has('k')).toBe(true);
    expect(await harness.service.get('k')).toBe('old');
    expect(harness.provider.getCalls).toBe(2);
    expect(harness.stale).toEqual(['k']);
  });

  it('serves the expired value for an outage error of another copy of the package', async () => {
    const h = gatedHarness();
    await primeGated(h);
    h.setNow(61_000);
    const read = h.service.get('k');
    const foreign = new Error('unreachable');
    foreign.name = 'SecretProviderUnavailableError';
    h.provider.getCalls.at(-1)?.deferred.reject(foreign);
    expect(await read).toBe('old');
  });

  it('a non-outage failure deletes the entry and is reported as today', async () => {
    const harness = switchableHarness();
    await primeSwitchable(harness);
    harness.setNow(61_000);
    harness.provider.mode = 'failure';
    await expect(harness.service.get('k')).rejects.toThrow('boom');

    harness.provider.mode = 'outage';
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
  });

  it('a missing secret deletes the entry and is reported as today', async () => {
    const harness = switchableHarness();
    await primeSwitchable(harness);
    harness.setNow(61_000);
    harness.provider.mode = 'missing';
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretNotFoundError);
    expect(await harness.service.has('k')).toBe(false);

    harness.provider.mode = 'outage';
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
  });

  it('a provider-reported missing secret deletes the entry and has reports false', async () => {
    const harness = switchableHarness();
    await primeSwitchable(harness);
    harness.setNow(61_000);
    harness.provider.mode = 'notFoundError';
    expect(await harness.service.has('k')).toBe(false);
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretNotFoundError);

    harness.provider.mode = 'outage';
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
  });

  it('does not ask the provider again for ten seconds after a failed refresh', async () => {
    const harness = switchableHarness();
    await primeSwitchable(harness);
    harness.setNow(61_000);
    harness.provider.mode = 'outage';
    expect(await harness.service.get('k')).toBe('old');
    expect(harness.provider.getCalls).toBe(2);

    harness.setNow(66_000);
    expect(await harness.service.get('k')).toBe('old');
    expect(harness.provider.getCalls).toBe(2);

    harness.setNow(71_001);
    harness.provider.mode = 'value';
    harness.provider.store.set('k', 'fresh');
    expect(await harness.service.get('k')).toBe('fresh');
    expect(harness.provider.getCalls).toBe(3);
  });

  it('a successful read ends the outage and a later outage warns again', async () => {
    const harness = switchableHarness();
    await primeSwitchable(harness);
    harness.setNow(61_000);
    harness.provider.mode = 'outage';
    expect(await harness.service.get('k')).toBe('old');
    expect(harness.stale).toEqual(['k']);

    harness.setNow(71_001);
    harness.provider.mode = 'value';
    harness.provider.store.set('k', 'v2');
    expect(await harness.service.get('k')).toBe('v2');

    harness.setNow(71_001 + 61_000);
    harness.provider.mode = 'outage';
    expect(await harness.service.get('k')).toBe('v2');
    expect(harness.stale).toEqual(['k', 'k']);
  });

  it.each([
    [
      'throws',
      (): never => {
        throw new Error('sink');
      },
    ],
    ['rejects', () => Promise.reject(new Error('sink')) as never],
  ])('serves the value when the warning callback %s', async (_label, onStale) => {
    const harness = switchableHarness({ onStale });
    await primeSwitchable(harness);
    harness.setNow(61_000);
    harness.provider.mode = 'outage';
    expect(await harness.service.get('k')).toBe('old');
  });

  it('an outage with no entry is an error', async () => {
    const harness = switchableHarness();
    harness.provider.mode = 'outage';
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    await expect(harness.service.has('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    expect(harness.stale).toEqual([]);
  });

  it('an outage with cacheTtlSeconds 0 is an error', async () => {
    const harness = switchableHarness({ cacheTtlSeconds: 0 });
    harness.provider.store.set('k', 'v');
    expect(await harness.service.get('k')).toBe('v');
    harness.provider.mode = 'outage';
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    expect(harness.stale).toEqual([]);
  });

  it('staleOnOutage false makes outages errors with no waiting time', async () => {
    const harness = switchableHarness({ staleOnOutage: false });
    await primeSwitchable(harness);
    harness.setNow(61_000);
    harness.provider.mode = 'outage';
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    await expect(harness.service.has('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    expect(harness.stale).toEqual([]);
    const before = harness.provider.getCalls;
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    expect(harness.provider.getCalls).toBe(before + 1);
  });

  it.each(['yes', 0, 1, null, {}] as const)(
    'refuses a non-boolean staleOnOutage at construction (%j)',
    (value) => {
      expect(
        () =>
          new SecretsService(new SwitchableProvider(), {
            staleOnOutage: value as unknown as boolean,
          }),
      ).toThrow(TypeError);
      expect(() =>
        SecretsPlugin({ options: { staleOnOutage: value as unknown as boolean } }),
      ).toThrow('staleOnOutage');
    },
  );

  it('leaves no in-flight state behind after reads and rotations settle', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, { cacheTtlSeconds: 0, clock: () => 0 });

    for (let i = 0; i < 5; i++) {
      const name = `n${i}`;
      const getting = service.get(name);
      provider.getCalls[provider.getCalls.length - 1].deferred.resolve('v');
      expect(await getting).toBe('v');

      const rotating = service.rotate(name, 'new');
      provider.setCalls[provider.setCalls.length - 1].deferred.resolve();
      await rotating;

      const again = service.get(name);
      expect(provider.getCalls).toHaveLength(i * 2 + 2);
      provider.getCalls[provider.getCalls.length - 1].deferred.resolve('v');
      expect(await again).toBe('v');
    }
  });
});

describe('outage against a rotation in flight', () => {
  it('read starts, rotation starts, read fails: stale value served, rotation then wins', async () => {
    const harness = gatedHarness();
    await primeGated(harness);
    harness.setNow(61_000);

    const getting = harness.service.get('k');
    const rotating = harness.service.rotate('k', 'new');
    harness.provider.getCalls[1].deferred.reject(outage());
    expect(await getting).toBe('old');
    expect(harness.stale).toEqual(['k']);

    harness.provider.setCalls[0].deferred.resolve();
    await rotating;
    const before = harness.provider.getCalls.length;
    expect(await harness.service.get('k')).toBe('new');
    expect(harness.provider.getCalls).toHaveLength(before);
  });

  it('read starts, rotation succeeds, read fails: the rotated value is served', async () => {
    const harness = gatedHarness();
    await primeGated(harness);
    harness.setNow(61_000);

    const getting = harness.service.get('k');
    const rotating = harness.service.rotate('k', 'new');
    harness.provider.setCalls[0].deferred.resolve();
    await rotating;
    harness.provider.getCalls[1].deferred.reject(outage());
    expect(await getting).toBe('new');
    expect(harness.stale).toEqual([]);

    harness.setNow(121_001);
    const again = harness.service.get('k');
    harness.provider.getCalls[2].deferred.reject(outage());
    expect(await again).toBe('new');
    expect(harness.stale).toEqual(['k']);
  });

  it('read starts, rotation fails, read fails: the outage is an error', async () => {
    const harness = gatedHarness();
    await primeGated(harness);
    harness.setNow(61_000);

    const getting = harness.service.get('k');
    const rotating = harness.service.rotate('k', 'new');
    harness.provider.setCalls[0].deferred.reject(new Error('write failed'));
    await expect(rotating).rejects.toThrow('write failed');
    harness.provider.getCalls[1].deferred.reject(outage());
    await expect(getting).rejects.toBeInstanceOf(SecretProviderUnavailableError);
  });

  it('rotation starts, read starts, rotation succeeds: the read returns the old value', async () => {
    const harness = gatedHarness();
    const rotating = harness.service.rotate('k', 'new');
    const getting = harness.service.get('k');
    harness.provider.setCalls[0].deferred.resolve();
    await rotating;
    harness.provider.getCalls[0].deferred.resolve('old');
    expect(await getting).toBe('old');

    const before = harness.provider.getCalls.length;
    expect(await harness.service.get('k')).toBe('new');
    expect(harness.provider.getCalls).toHaveLength(before);
  });

  it('two rotations overlapping a read leave the failed read as an error', async () => {
    const harness = gatedHarness();
    await primeGated(harness);
    harness.setNow(61_000);

    const getting = harness.service.get('k');
    const first = harness.service.rotate('k', 'A');
    const second = harness.service.rotate('k', 'B');
    harness.provider.setCalls[0].deferred.resolve();
    await first;
    harness.provider.setCalls[1].deferred.resolve();
    await second;
    harness.provider.getCalls[1].deferred.reject(outage());
    await expect(getting).rejects.toBeInstanceOf(SecretProviderUnavailableError);
  });

  it('a failed refresh does not delete an entry a rotation wrote', async () => {
    const harness = gatedHarness();
    await primeGated(harness);
    harness.setNow(61_000);

    const getting = harness.service.get('k');
    const rotating = harness.service.rotate('k', 'new');
    harness.provider.setCalls[0].deferred.resolve();
    await rotating;
    harness.provider.getCalls[1].deferred.reject(new Error('boom'));
    await expect(getting).rejects.toThrow('boom');

    const before = harness.provider.getCalls.length;
    expect(await harness.service.get('k')).toBe('new');
    expect(harness.provider.getCalls).toHaveLength(before);
  });
});

describe('plugin stale warning', () => {
  it('warns at warn with the printable name, never the value, and a throwing logger changes nothing', async () => {
    let now = 0;
    let outage = false;
    const client = {
      getSecretValue: (): Promise<string | null> =>
        outage
          ? Promise.reject(
              new SecretProviderUnavailableError('AwsSecretsManagerProvider', new Error('down')),
            )
          : Promise.resolve('stale-value'),
      putSecretValue: (): Promise<void> => Promise.resolve(),
    };
    const { ctx, registered, logs } = createFakeContext({}, true);
    (ctx.runtime as { hrtime: () => number }).hrtime = (): number => now;
    await SecretsPlugin({
      provider: 'aws-secrets-manager',
      options: { client, cacheTtlSeconds: 1 },
    }).register(ctx);
    const service = registered.get(CAPABILITIES.SECRETS) as ISecretManager;

    expect(await service.get('k')).toBe('stale-value');
    now = 1001;
    outage = true;
    expect(await service.get('k')).toBe('stale-value');
    const warning = logs.find((log) => log.message.includes('unreachable'));
    expect(warning?.message).toBe(
      "SecretsPlugin: the provider is unreachable; using the last value of 'k'.",
    );
    expect(JSON.stringify(warning)).not.toContain('stale-value');

    now = 11_002;
    outage = false;
    expect(await service.get('k')).toBe('stale-value');
    now = 12_003;
    outage = true;
    registered.set(CAPABILITIES.LOGGER, {
      debug: (): void => {},
      info: (): void => {},
      warn: (): void => {
        throw new Error('sink');
      },
      error: (): void => {},
      fatal: (): void => {},
      trace: (): void => {},
      child: (): unknown => ({}),
    });
    expect(await service.get('k')).toBe('stale-value');
  });

  it('plugin staleOnOutage false makes an outage an error', async () => {
    let now = 0;
    let outage = false;
    const client = {
      getSecretValue: (): Promise<string | null> =>
        outage
          ? Promise.reject(
              new SecretProviderUnavailableError('AwsSecretsManagerProvider', new Error('down')),
            )
          : Promise.resolve('v'),
      putSecretValue: (): Promise<void> => Promise.resolve(),
    };
    const { ctx, registered } = createFakeContext();
    (ctx.runtime as { hrtime: () => number }).hrtime = (): number => now;
    await SecretsPlugin({
      provider: 'aws-secrets-manager',
      options: { client, cacheTtlSeconds: 1, staleOnOutage: false },
    }).register(ctx);
    const service = registered.get(CAPABILITIES.SECRETS) as ISecretManager;

    expect(await service.get('k')).toBe('v');
    now = 1001;
    outage = true;
    await expect(service.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
  });

  it('plugin shares reads on a normal runtime and not on a request-bound one', async () => {
    async function build(requestBound: boolean): Promise<{
      service: ISecretManager;
      calls: number;
      settle(): void;
    }> {
      const pending: Deferred<string | null>[] = [];
      const client = {
        getSecretValue: (): Promise<string | null> => {
          const deferred = defer<string | null>();
          pending.push(deferred);
          return deferred.promise;
        },
        putSecretValue: (): Promise<void> => Promise.resolve(),
      };
      const { ctx, registered } = createFakeContext();
      (ctx.runtime as { platform: () => string }).platform = (): string =>
        requestBound ? 'cloudflare-workers' : 'node';
      await SecretsPlugin({
        provider: 'aws-secrets-manager',
        options: { client, cacheTtlSeconds: 0 },
      }).register(ctx);
      return {
        service: registered.get(CAPABILITIES.SECRETS) as ISecretManager,
        get calls(): number {
          return pending.length;
        },
        settle: (): void => {
          for (const deferred of pending) {
            deferred.resolve('v');
          }
        },
      };
    }

    const shared = await build(false);
    const sharedGets = [shared.service.get('k'), shared.service.get('k')];
    // The provider calls its client a few microtasks later.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shared.calls).toBe(1);
    shared.settle();
    expect(await Promise.all(sharedGets)).toEqual(['v', 'v']);

    const bound = await build(true);
    const boundGets = [bound.service.get('k'), bound.service.get('k')];
    // The provider calls its client a few microtasks later.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bound.calls).toBe(2);
    bound.settle();
    expect(await Promise.all(boundGets)).toEqual(['v', 'v']);
  });
});

describe('stays as before', () => {
  it('null from the provider is a SecretNotFoundError for get and false for has', async () => {
    const harness = switchableHarness();
    harness.provider.mode = 'missing';
    await expect(harness.service.get('k')).rejects.toBeInstanceOf(SecretNotFoundError);
    expect(await harness.service.has('k')).toBe(false);
  });

  it('cacheTtlSeconds 0 never caches', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, { cacheTtlSeconds: 0, clock: () => 0 });

    const first = service.get('k');
    provider.getCalls[0].deferred.resolve('first');
    expect(await first).toBe('first');
    const second = service.get('k');
    provider.getCalls[1].deferred.resolve('second');
    expect(await second).toBe('second');
    expect(provider.getCalls).toHaveLength(2);
  });

  it('RotationLedger still empties and still guards caching by rotation overlap', () => {
    const ledger = new RotationLedger();
    const read = ledger.beginRead('k');
    const rotation = ledger.beginRotation('k');
    expect(ledger.size).toBe(1);
    expect(read.mayCache()).toBe(false);
    expect(rotation.wasSole()).toBe(true);
    rotation.done();
    expect(ledger.size).toBe(1);
    read.done();
    expect(ledger.size).toBe(0);
  });
});
