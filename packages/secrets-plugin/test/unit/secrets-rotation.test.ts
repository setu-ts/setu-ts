/**
 * A read that overlaps a rotation does not put the older value back.
 *
 * A `get`/`has` caches what it read only when no rotation of the name started
 * or ended while it was reading; a `rotate` caches its value only when it was
 * the only rotation of the name running for its whole life. Every interleaving
 * below is forced with provider calls the test resolves by hand, never a timer.
 */
import { describe, expect, it } from 'vitest';

import { RotationLedger, SecretsService } from '../../src/services/secrets-service.ts';
import type { SecretProvider } from '../../src/interfaces/index.ts';

/** A promise the test resolves or rejects by hand. */
interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

/** Builds a deferred; the executor runs synchronously, so both handles are set. */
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

/** A service with a fixed clock so entries stay fresh for the whole test. */
function makeService(provider: GatedProvider): SecretsService {
  return new SecretsService(provider, { cacheTtlSeconds: 60, clock: () => 0 });
}

/**
 * Reads `name` and reports whether the cache served it. A cache miss issues a
 * provider read synchronously, which the test settles with `providerValue`.
 */
async function read(
  service: SecretsService,
  provider: GatedProvider,
  name: string,
  providerValue: string,
): Promise<{ value: string; fromCache: boolean }> {
  const before = provider.getCalls.length;
  const pending = service.get(name);
  const fromCache = provider.getCalls.length === before;
  if (!fromCache) {
    provider.getCalls[before].deferred.resolve(providerValue);
  }
  return { value: await pending, fromCache };
}

/** As {@linkcode read}, for `has`. */
async function hasRead(
  service: SecretsService,
  provider: GatedProvider,
  name: string,
  providerValue: string | null,
): Promise<{ present: boolean; fromCache: boolean }> {
  const before = provider.getCalls.length;
  const pending = service.has(name);
  const fromCache = provider.getCalls.length === before;
  if (!fromCache) {
    provider.getCalls[before].deferred.resolve(providerValue);
  }
  return { present: await pending, fromCache };
}

describe('SecretsService — a read overlapping a rotation', () => {
  it('get starting and finishing before the rotation caches, then the rotation refreshes', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const getting = service.get('k');
    provider.getCalls[0].deferred.resolve('old');
    expect(await getting).toBe('old');

    const rotating = service.rotate('k', 'new');
    provider.setCalls[0].deferred.resolve();
    await rotating;

    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'new', fromCache: true });
  });

  it('get after a finished rotation is served the rotated value from cache', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const rotating = service.rotate('k', 'new');
    provider.setCalls[0].deferred.resolve();
    await rotating;

    expect(await service.get('k')).toBe('new');
    expect(provider.getCalls).toHaveLength(0);
  });

  it('get finishing before a rotation that started during it does not cache the old value', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const getting = service.get('k');
    const rotating = service.rotate('k', 'new');
    provider.getCalls[0].deferred.resolve('old');
    expect(await getting).toBe('old');
    provider.setCalls[0].deferred.resolve();
    await rotating;

    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'new', fromCache: true });
  });

  it('get finishing after a rotation does not restore the old value over the new', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const getting = service.get('k');
    const rotating = service.rotate('k', 'new');
    provider.setCalls[0].deferred.resolve();
    await rotating;
    provider.getCalls[0].deferred.resolve('old');
    // The read still returns the value it read.
    expect(await getting).toBe('old');

    // The cache keeps the rotated value; the older read did not replace it.
    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'new', fromCache: true });
  });

  it('get starting during a rotation and finishing after it does not restore the old value', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const rotating = service.rotate('k', 'new');
    const getting = service.get('k');
    provider.setCalls[0].deferred.resolve();
    await rotating;
    provider.getCalls[0].deferred.resolve('old');
    expect(await getting).toBe('old');

    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'new', fromCache: true });
  });

  it('get starting and finishing during a rotation caches what it read', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const rotating = service.rotate('k', 'new');
    const getting = service.get('k');
    provider.getCalls[0].deferred.resolve('old');
    // No rotation started or ended while this read was in flight, so it caches.
    expect(await getting).toBe('old');
    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'old', fromCache: true });

    // The rotation then settles and refreshes the entry to its own value.
    provider.setCalls[0].deferred.resolve();
    await rotating;
    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'new', fromCache: true });
  });

  it('has finishing after a rotation does not restore the old value over the new', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const having = service.has('k');
    const rotating = service.rotate('k', 'new');
    provider.setCalls[0].deferred.resolve();
    await rotating;
    provider.getCalls[0].deferred.resolve('old');
    expect(await having).toBe(true);

    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'new', fromCache: true });
  });

  it('has starting and finishing during a rotation caches the present value', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const rotating = service.rotate('k', 'new');
    const having = service.has('k');
    provider.getCalls[0].deferred.resolve('old');
    expect(await having).toBe(true);
    expect(await hasRead(service, provider, 'k', 'unused')).toEqual({
      present: true,
      fromCache: true,
    });

    provider.setCalls[0].deferred.resolve();
    await rotating;
  });

  it('has of an absent secret during a rotation reports false and caches nothing', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const rotating = service.rotate('k', 'new');
    const having = service.has('k');
    provider.getCalls[0].deferred.resolve(null);
    expect(await having).toBe(false);
    provider.setCalls[0].deferred.resolve();
    await rotating;

    // The absent read cached nothing; the rotation's value is what is cached.
    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'new', fromCache: true });
  });

  it('a rotation of another name does not stop a read caching', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const getting = service.get('a');
    const rotating = service.rotate('b', 'B');
    provider.setCalls[0].deferred.resolve();
    await rotating;
    provider.getCalls[0].deferred.resolve('A');
    expect(await getting).toBe('A');

    expect(await read(service, provider, 'a', 'unused')).toEqual({ value: 'A', fromCache: true });
  });
});

describe('SecretsService — overlapping and failed rotations', () => {
  it('two rotations cache nothing when the first started finishes first', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const first = service.rotate('k', 'A');
    const second = service.rotate('k', 'B');
    expect(provider.setCalls.map((call) => call.value)).toEqual(['A', 'B']);
    provider.setCalls[0].deferred.resolve();
    await first;
    provider.setCalls[1].deferred.resolve();
    await second;

    // Neither rotation was sole, so the next read asks the provider.
    expect(await read(service, provider, 'k', 'current')).toEqual({
      value: 'current',
      fromCache: false,
    });
  });

  it('two rotations cache nothing when the second started finishes first', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const first = service.rotate('k', 'A');
    const second = service.rotate('k', 'B');
    provider.setCalls[1].deferred.resolve();
    await second;
    provider.setCalls[0].deferred.resolve();
    await first;

    expect(await read(service, provider, 'k', 'current')).toEqual({
      value: 'current',
      fromCache: false,
    });
  });

  it('a failed rotation leaves nothing cached and still rejects', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const getting = service.get('k');
    provider.getCalls[0].deferred.resolve('old');
    await getting;

    const rotating = service.rotate('k', 'new');
    provider.setCalls[0].deferred.reject(new Error('write failed'));
    await expect(rotating).rejects.toThrow('write failed');

    // The provider may have applied the value, so nothing is served from cache.
    expect(await read(service, provider, 'k', 'fresh')).toEqual({
      value: 'fresh',
      fromCache: false,
    });
  });

  it('a get overlapping a failed rotation does not cache the value it read', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const getting = service.get('k');
    const rotating = service.rotate('k', 'new');
    provider.setCalls[0].deferred.reject(new Error('write failed'));
    await expect(rotating).rejects.toThrow('write failed');
    provider.getCalls[0].deferred.resolve('old');
    expect(await getting).toBe('old');

    expect(await read(service, provider, 'k', 'fresh')).toEqual({
      value: 'fresh',
      fromCache: false,
    });
  });

  it('sequential rotations each cache their own value', async () => {
    const provider = new GatedProvider();
    const service = makeService(provider);

    const first = service.rotate('k', 'A');
    provider.setCalls[0].deferred.resolve();
    await first;
    const second = service.rotate('k', 'B');
    provider.setCalls[1].deferred.resolve();
    await second;

    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'B', fromCache: true });
  });
});

describe('SecretsService — expiry and disabled caching are unchanged', () => {
  it('a cached rotated value expires and is re-read after the TTL', async () => {
    const provider = new GatedProvider();
    let now = 0;
    const service = new SecretsService(provider, { cacheTtlSeconds: 60, clock: () => now });

    const rotating = service.rotate('k', 'new');
    provider.setCalls[0].deferred.resolve();
    await rotating;
    expect(await read(service, provider, 'k', 'unused')).toEqual({ value: 'new', fromCache: true });

    now += 60_001;
    expect(await read(service, provider, 'k', 'again')).toEqual({
      value: 'again',
      fromCache: false,
    });
  });

  it('cacheTtlSeconds 0 never caches, even across a rotation', async () => {
    const provider = new GatedProvider();
    const service = new SecretsService(provider, { cacheTtlSeconds: 0, clock: () => 0 });

    const rotating = service.rotate('k', 'new');
    provider.setCalls[0].deferred.resolve();
    await rotating;

    expect(await read(service, provider, 'k', 'first')).toEqual({
      value: 'first',
      fromCache: false,
    });
    expect(await read(service, provider, 'k', 'second')).toEqual({
      value: 'second',
      fromCache: false,
    });
  });
});

describe('RotationLedger — the internal in-flight state', () => {
  it('keeps a name only while a read or rotation is in progress', () => {
    const ledger = new RotationLedger();
    expect(ledger.size).toBe(0);

    const read = ledger.beginRead('k');
    expect(ledger.size).toBe(1);
    read.done();
    expect(ledger.size).toBe(0);

    const rotation = ledger.beginRotation('k');
    expect(ledger.size).toBe(1);
    rotation.done();
    expect(ledger.size).toBe(0);
  });

  it('keeps a name while a read and a rotation overlap, then empties', () => {
    const ledger = new RotationLedger();
    const read = ledger.beginRead('k');
    const rotation = ledger.beginRotation('k');
    expect(ledger.size).toBe(1);

    rotation.done();
    expect(ledger.size).toBe(1);
    read.done();
    expect(ledger.size).toBe(0);
  });

  it('empties after a mixed workload of reads and rotations settles', () => {
    const ledger = new RotationLedger();
    const guards: { done: () => void }[] = [];
    for (let i = 0; i < 50; i++) {
      guards.push(ledger.beginRead(`n${i}`));
      guards.push(ledger.beginRotation(`n${i}`));
    }
    expect(ledger.size).toBe(50);
    for (const guard of guards) {
      guard.done();
    }
    expect(ledger.size).toBe(0);
  });

  it('a read may cache only when no rotation started or ended during it', () => {
    const ledger = new RotationLedger();

    const undisturbed = ledger.beginRead('k');
    expect(undisturbed.mayCache()).toBe(true);
    undisturbed.done();

    const beforeStart = ledger.beginRead('k');
    const rotation = ledger.beginRotation('k');
    expect(beforeStart.mayCache()).toBe(false);
    rotation.done();
    expect(beforeStart.mayCache()).toBe(false);
    beforeStart.done();

    const duringRotation = ledger.beginRotation('k');
    const midRead = ledger.beginRead('k');
    expect(midRead.mayCache()).toBe(true);
    midRead.done();
    duringRotation.done();
    expect(ledger.size).toBe(0);
  });

  it('a rotation was sole only when it was alone for its whole life', () => {
    const ledger = new RotationLedger();

    const alone = ledger.beginRotation('k');
    expect(alone.wasSole()).toBe(true);
    alone.done();

    const first = ledger.beginRotation('k');
    const second = ledger.beginRotation('k');
    expect(first.wasSole()).toBe(false);
    expect(second.wasSole()).toBe(false);
    first.done();
    expect(second.wasSole()).toBe(false);
    second.done();
    expect(ledger.size).toBe(0);
  });
});
