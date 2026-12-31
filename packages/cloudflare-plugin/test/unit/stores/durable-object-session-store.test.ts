import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * `DurableObjectSessionStore` through the gated fake namespace, which runs the
 * REAL `SessionObjectCore` per object — a read-it-back proof across the
 * object boundary, not an assertion about calls.
 */

import { describe, expect, it } from 'vitest';
import { BackendUnavailableError } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { FakeDurableObjectNamespace } from '../../do-fakes.ts';
import { CloudflareBindingMissingError } from '../../../src/errors.ts';
import { DurableObjectSessionStore } from '../../../src/stores/durable-object-session-store.ts';

/** A runtime with real timers (for the deadline) and a fixed clock. */
function runtime(): IRuntimeServices {
  return {
    platform: () => 'cloudflare-workers',
    version: () => '0.0.0',
    hostname: () => 'localhost',
    uuid: () => 'uuid',
    randomBytes: (length) => new Uint8Array(length),
    subtle: crypto.subtle,
    now: () => 0,
    hrtime: () => 0,
    setTimeout: (fn, ms) => setTimeout(fn, ms) as unknown as number,
    clearTimeout: (handle) => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>),
    setInterval: () => 0,
    clearInterval: () => {},
    env: {},
    exit: () => {
      throw new Error('exit');
    },
  };
}

/** Builds a store over a fresh gated fake namespace. */
function build(options: Record<string, unknown> = {}): {
  namespace: FakeDurableObjectNamespace;
  store: DurableObjectSessionStore;
} {
  const namespace = new FakeDurableObjectNamespace('session');
  const store = new DurableObjectSessionStore(namespace, runtime(), {
    namespace: 'app',
    binding: 'SESSIONS',
    ...options,
  });
  return { namespace, store };
}

describe('DurableObjectSessionStore', () => {
  it('writes, reads and destroys across the object boundary', async () => {
    const { store } = build();
    expect(await store.read('abc')).toBeNull();
    await store.write('abc', { userId: 1 }, 60_000);
    expect(await store.read('abc')).toEqual({ userId: 1 });
    await store.write('abc', { userId: 2 }, 60_000);
    expect(await store.read('abc')).toEqual({ userId: 2 });
    expect(await store.destroy('abc')).toBe(true);
    expect(await store.read('abc')).toBeNull();
    expect(await store.destroy('abc')).toBe(false);
  });

  it('names the object session:<namespace>:<id>', async () => {
    const { namespace, store } = build();
    await store.write('abc', {}, 60_000);
    expect(namespace.requestedNames).toEqual(['session:app:abc']);
  });

  it('reads an expired session as null', async () => {
    const { namespace, store } = build();
    await store.write('abc', { userId: 1 }, 1_000);
    // The clock every core reads; the logical deadline decides, exactly as KV.
    namespace.now = () => 2_000;
    expect(await store.read('abc')).toBeNull();
  });

  it('refuses a ttl that is not a whole number from 0', async () => {
    const cases: readonly number[] = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
    for (const ttlMs of cases) {
      const { namespace, store } = build();
      const caught = await store.write('abc', {}, ttlMs).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(caught, String(ttlMs)).toBeInstanceOf(RangeError);
      // Refused before any object call.
      expect(namespace.requestedNames, String(ttlMs)).toEqual([]);
    }
  });

  it('takes a ttl of 0, for a session that ran out during its request', async () => {
    const { namespace, store } = build();
    await store.write('abc', { userId: 1 }, 0);
    namespace.now = () => 1;
    expect(await store.read('abc')).toBeNull();
  });

  it('passes data that is no JSON on as the error it is, before any call', async () => {
    const { namespace, store } = build();
    await expect(store.write('abc', { amount: 1n }, 60_000)).rejects.toThrow(TypeError);
    expect(namespace.requestedNames).toEqual([]);
  });

  it('refuses invalid options before any call', () => {
    const cases: readonly { readonly name: string; readonly options: Record<string, unknown> }[] = [
      { name: 'a missing namespace', options: {} },
      { name: 'a wrong-shaped namespace', options: { namespace: 'Bad Space' } },
      { name: 'an empty keyPrefix', options: { namespace: 'app', keyPrefix: '' } },
      { name: 'a long keyPrefix', options: { namespace: 'app', keyPrefix: 'p'.repeat(65) } },
      { name: 'a non-string binding', options: { namespace: 'app', binding: 7 } },
      {
        name: 'a negative timeout',
        options: { namespace: 'app', timeoutMs: -1 },
      },
      {
        name: 'a fractional timeout',
        options: { namespace: 'app', timeoutMs: 1.5 },
      },
      {
        name: 'a timeout past the 32-bit range',
        options: { namespace: 'app', timeoutMs: 2_147_483_648 },
      },
    ];
    for (const { name, options } of cases) {
      const namespace = new FakeDurableObjectNamespace('session');
      expect(
        () => new DurableObjectSessionStore(namespace, runtime(), options as never),
        name,
      ).toThrow();
    }
  });

  it('refuses a binding that is not a Durable Object namespace', () => {
    expect(
      () => new DurableObjectSessionStore({}, runtime(), { namespace: 'app', binding: 'SESSIONS' }),
    ).toThrow(CloudflareBindingMissingError);
  });

  describe('unavailable answers', () => {
    /** A namespace whose object answers `status` instead of handling the call. */
    function refusing(status: number): FakeDurableObjectNamespace {
      const namespace = new FakeDurableObjectNamespace('session');
      namespace.status = status;
      return namespace;
    }

    /** A namespace whose stub rejects, as a broken binding does. */
    class RejectingNamespace {
      idFromName(name: string): unknown {
        return name;
      }

      get(): { fetch: () => Promise<Response> } {
        return { fetch: (): Promise<Response> => Promise.reject(new Error('stub fetch failed')) };
      }
    }

    /** A namespace whose stub never answers, so the deadline fires. */
    class HangingNamespace {
      idFromName(name: string): unknown {
        return name;
      }

      get(): { fetch: () => Promise<Response> } {
        return { fetch: (): Promise<Response> => new Promise<Response>(() => {}) };
      }
    }

    /** A namespace answering 200 with a body the store cannot read. */
    class MisshapenNamespace {
      idFromName(name: string): unknown {
        return name;
      }

      get(): { fetch: (input: string) => Promise<Response> } {
        return {
          fetch: (input: string): Promise<Response> =>
            Promise.resolve(new Response(input.endsWith('/read') ? '{}' : '{"existed":"yes"}')),
        };
      }
    }

    /** A namespace answering 200 with a body that is not JSON. */
    class UnparseableNamespace {
      idFromName(name: string): unknown {
        return name;
      }

      get(): { fetch: () => Promise<Response> } {
        return { fetch: (): Promise<Response> => Promise.resolve(new Response('not json')) };
      }
    }

    async function caughtOf(run: () => Promise<unknown>): Promise<unknown> {
      return await run().then(
        () => undefined,
        (error: unknown) => error,
      );
    }

    it('a non-ok answer is a backend fault carrying the advice as its cause', async () => {
      const store = new DurableObjectSessionStore(refusing(500), runtime(), {
        namespace: 'app',
        binding: 'SESSIONS',
      });
      const error = (await caughtOf(() => store.read('abc'))) as BackendUnavailableError;
      expect(error).toBeInstanceOf(BackendUnavailableError);
      const cause = error.cause as Error;
      expect(cause.message).toContain('500');
      expect(cause.message).toContain('SessionObject');
    });

    it('a rejecting stub is a backend fault carrying the failure as its cause', async () => {
      const store = new DurableObjectSessionStore(new RejectingNamespace() as never, runtime(), {
        namespace: 'app',
      });
      const error = (await caughtOf(() =>
        store.write('abc', {}, 1_000),
      )) as BackendUnavailableError;
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect((error.cause as Error).message).toBe('stub fetch failed');
    });

    it('a hanging object is a backend fault once the bound elapses', async () => {
      const store = new DurableObjectSessionStore(new HangingNamespace() as never, runtime(), {
        namespace: 'app',
        timeoutMs: 20,
      });
      const error = (await caughtOf(() => store.read('abc'))) as BackendUnavailableError;
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect((error.cause as Error).message).toContain('20 ms');
    }, 5_000);

    it('a misshapen answer is a backend fault', async () => {
      const store = new DurableObjectSessionStore(new MisshapenNamespace() as never, runtime(), {
        namespace: 'app',
      });
      expect(await caughtOf(() => store.read('abc'))).toBeInstanceOf(BackendUnavailableError);
      expect(await caughtOf(() => store.destroy('abc'))).toBeInstanceOf(BackendUnavailableError);
    });

    it('an answer with no JSON body is a backend fault', async () => {
      const store = new DurableObjectSessionStore(new UnparseableNamespace() as never, runtime(), {
        namespace: 'app',
      });
      expect(await caughtOf(() => store.read('abc'))).toBeInstanceOf(BackendUnavailableError);
    });

    it('a `timeoutMs` of 0 disables the bound', async () => {
      const { store } = build({ timeoutMs: 0 });
      await store.write('abc', {}, 1_000);
      expect(await store.read('abc')).toEqual({});
    });
  });

  it('a key limit does not apply here — the object carries the record', async () => {
    // Unlike the KV stores, a long id is ordinary: the object is addressed by
    // name, and no platform key limit stands in the way.
    const { namespace, store } = build();
    const id = 'i'.repeat(600);
    await store.write(id, { userId: 1 }, 60_000);
    expect(await store.read(id)).toEqual({ userId: 1 });
    expect(namespace.requestedNames).toEqual([`session:app:${id}`, `session:app:${id}`]);
  });
});
