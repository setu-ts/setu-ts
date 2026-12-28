/**
 * Unit — session-store fault classification and the wrapping store.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  httpStatusHintOf,
  retryHintOf,
  withRetryHint,
  withHttpStatusHint,
} from '@setu-ts/common';
import type { ISessionStore, SessionData } from '@setu-ts/common';

import { storeFault, withStoreFaults } from '../../../src/stores/store-faults.ts';

const SOURCE = 'test-plugin: store';

/** The connection-refused shape a Redis driver throws. */
function connectionRefused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' });
}

/** An `HttpError`-shaped error carrying `statusCode` and an optional cause. */
function shapedHttpError(statusCode: unknown, cause?: unknown): Error {
  return Object.assign(new Error('HttpError'), {
    name: 'HttpError',
    statusCode,
    ...(cause === undefined ? {} : { cause }),
  });
}

describe('storeFault', () => {
  it('keeps the driver retry refusal when wrapping a store fault', () => {
    const original = withRetryHint(connectionRefused(), { retryable: false });
    expect(retryHintOf(storeFault(original, SOURCE))).toEqual({ retryable: false });
  });

  it('turns a connection refusal into a 503 keeping the original as cause', () => {
    const original = connectionRefused();
    const fault = storeFault(original, SOURCE);
    expect(fault).toBeInstanceOf(BackendUnavailableError);
    expect(httpStatusHintOf(fault)?.status).toBe(503);
    expect((fault as Error).cause).toBe(original);
  });

  it('turns a timeout into a 504 keeping the original as cause', () => {
    const original = new Error('Command timed out');
    const fault = storeFault(original, SOURCE);
    expect(fault).toBeInstanceOf(BackendOutcomeUnknownError);
    expect(httpStatusHintOf(fault)?.status).toBe(504);
    expect((fault as Error).cause).toBe(original);
  });

  it('keeps an error that carries its own status hint', () => {
    const original = withHttpStatusHint(
      Object.assign(new Error('outer'), { cause: connectionRefused() }),
      { status: 400, title: 'Bad Request', detail: 'bad input' },
    );
    expect(storeFault(original, SOURCE)).toBe(original);
  });

  it('keeps a renamed subclass of HttpError with its own status', () => {
    class HttpError extends Error {
      override name = 'HttpError';
      readonly statusCode = 502;
    }
    class PaymentDown extends HttpError {
      override name = 'PaymentDown';
    }
    const original = Object.assign(new PaymentDown('billing is down'), {
      cause: connectionRefused(),
    });
    expect(storeFault(original, SOURCE)).toBe(original);
  });

  it.each<[string, PropertyDescriptor]>([
    ['is null', { value: null }],
    [
      'throws when read',
      {
        get() {
          throw new Error('unreadable');
        },
      },
    ],
  ])('classifies an error whose prototype constructor %s', (_name, constructor) => {
    const original = connectionRefused();
    Object.setPrototypeOf(original, Object.create(Error.prototype, { constructor }));
    expect(storeFault(original, SOURCE)).toBeInstanceOf(BackendUnavailableError);
  });

  it('wraps an error that only carries a statusCode field', () => {
    const original = Object.assign(connectionRefused(), { statusCode: 502 });
    expect(storeFault(original, SOURCE)).toBeInstanceOf(BackendUnavailableError);
  });

  it.each([[400], [502], [599]])('keeps an HttpError-shaped error with status %i', (statusCode) => {
    const original = shapedHttpError(statusCode, connectionRefused());
    expect(storeFault(original, SOURCE)).toBe(original);
  });

  it.each([
    ['200', 200],
    ['399', 399],
    ['600', 600],
    ['fractional', 502.5],
    ['text', '502'],
    ['missing', undefined],
  ])('does not treat an HttpError with status %s as shaped', (_name, statusCode) => {
    const original = shapedHttpError(statusCode, connectionRefused());
    expect(storeFault(original, SOURCE)).toBeInstanceOf(BackendUnavailableError);
  });

  it('returns an unknown error as the same reference', () => {
    const original = new Error('something else');
    expect(storeFault(original, SOURCE)).toBe(original);
  });

  it('returns a non-Error value unchanged', () => {
    expect(storeFault('boom', SOURCE)).toBe('boom');
    expect(storeFault(null, SOURCE)).toBe(null);
    expect(storeFault(42, SOURCE)).toBe(42);
  });
});

/** A minimal map-backed store. */
function mapStore(): ISessionStore & { readonly rows: Map<string, SessionData> } {
  const rows = new Map<string, SessionData>();
  return {
    rows,
    read: (id) => Promise.resolve(rows.get(id) ?? null),
    write: (id, data) => {
      rows.set(id, data);
      return Promise.resolve();
    },
    destroy: (id) => Promise.resolve(rows.delete(id)),
  };
}

/** A store whose named method fails through `fail`. */
function failingStore(
  method: 'read' | 'write' | 'destroy',
  fail: () => Promise<never>,
): ISessionStore {
  return {
    read: () => (method === 'read' ? fail() : Promise.resolve(null)),
    write: () => (method === 'write' ? fail() : Promise.resolve()),
    destroy: () => (method === 'destroy' ? fail() : Promise.resolve(false)),
  };
}

describe('withStoreFaults', () => {
  it('reads a null close or isHealthy as left out', () => {
    const wrapped = withStoreFaults({ ...mapStore(), close: null, isHealthy: null } as never);
    expect('close' in wrapped).toBe(false);
    expect('isHealthy' in wrapped).toBe(false);
  });

  it('delegates read, write and destroy and keeps their answers', async () => {
    const wrapped = withStoreFaults(mapStore());
    await wrapped.write('s-1', { userId: 'u-1' }, 60_000);
    expect(await wrapped.read('s-1')).toEqual({ userId: 'u-1' });
    expect(await wrapped.destroy('s-1')).toBe(true);
    expect(await wrapped.destroy('s-1')).toBe(false);
    expect(await wrapped.read('s-1')).toBe(null);
  });

  it('calls a class store with private state as its methods', async () => {
    class PrivateStore implements ISessionStore {
      readonly #rows = new Map<string, SessionData>();

      read(id: string): Promise<SessionData | null> {
        return Promise.resolve(this.#rows.get(id) ?? null);
      }

      write(id: string, data: SessionData): Promise<void> {
        this.#rows.set(id, data);
        return Promise.resolve();
      }

      destroy(id: string): Promise<boolean> {
        return Promise.resolve(this.#rows.delete(id));
      }
    }

    const wrapped = withStoreFaults(new PrivateStore());
    await wrapped.write('s-1', { userId: 'u-1' }, 60_000);
    expect(await wrapped.read('s-1')).toEqual({ userId: 'u-1' });
    expect(await wrapped.destroy('s-1')).toBe(true);
  });

  it('keeps isHealthy and close only when the original has them', async () => {
    const bare = withStoreFaults(mapStore());
    expect('isHealthy' in bare).toBe(false);
    expect('close' in bare).toBe(false);

    class WithLifecycle implements ISessionStore {
      #closed = false;

      read(): Promise<SessionData | null> {
        return Promise.resolve(null);
      }

      write(): Promise<void> {
        return Promise.resolve();
      }

      destroy(): Promise<boolean> {
        return Promise.resolve(false);
      }

      isHealthy(): Promise<boolean> {
        return Promise.resolve(!this.#closed);
      }

      close(): Promise<void> {
        this.#closed = true;
        return Promise.resolve();
      }
    }

    const wrapped = withStoreFaults(new WithLifecycle());
    expect('isHealthy' in wrapped).toBe(true);
    expect('close' in wrapped).toBe(true);
    expect(await wrapped.isHealthy?.()).toBe(true);
    await wrapped.close?.();
    expect(await wrapped.isHealthy?.()).toBe(false);
  });

  it('leaves errors from isHealthy and close unchanged', async () => {
    const healthError = connectionRefused();
    const closeError = new Error('close failed');
    const wrapped = withStoreFaults({
      read: () => Promise.resolve(null),
      write: () => Promise.resolve(),
      destroy: () => Promise.resolve(false),
      isHealthy: () => Promise.reject(healthError),
      close: () => Promise.reject(closeError),
    });
    await expect(wrapped.isHealthy?.()).rejects.toBe(healthError);
    await expect(wrapped.close?.()).rejects.toBe(closeError);
  });

  it.each(['read', 'write', 'destroy'] as const)(
    'classifies an asynchronous failure from %s',
    async (method) => {
      const original = connectionRefused();
      const wrapped = withStoreFaults(failingStore(method, () => Promise.reject(original)));
      const call =
        method === 'read'
          ? wrapped.read('s-1')
          : method === 'write'
            ? wrapped.write('s-1', {}, 60_000)
            : wrapped.destroy('s-1');
      const error = await call.then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect((error as Error).cause).toBe(original);
    },
  );

  it.each(['read', 'write', 'destroy'] as const)(
    'classifies a synchronous throw from %s',
    async (method) => {
      const original = connectionRefused();
      const wrapped = withStoreFaults(
        failingStore(method, () => {
          throw original;
        }),
      );
      const call =
        method === 'read'
          ? wrapped.read('s-1')
          : method === 'write'
            ? wrapped.write('s-1', {}, 60_000)
            : wrapped.destroy('s-1');
      const error = await call.then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect((error as Error).cause).toBe(original);
    },
  );

  it('classifies a timeout from the wrapped store as a 504', async () => {
    const original = new Error('Command timed out');
    const wrapped = withStoreFaults(failingStore('read', () => Promise.reject(original)));
    const error = await wrapped.read('s-1').then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(BackendOutcomeUnknownError);
    expect((error as Error).cause).toBe(original);
  });
});
