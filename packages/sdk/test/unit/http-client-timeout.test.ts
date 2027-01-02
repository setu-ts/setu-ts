/**
 * Tests for the client's per-attempt deadline (`timeoutMs`).
 *
 * Covers the default, the request value winning, `0` turning it off, what the
 * deadline covers (one attempt's fetch, redirects included — never the rate
 * limiter, the retry delay, or body reading), the `TimeoutError` rejection
 * even when `fetch` ignores its signal, the late response's cancelled body and
 * handled rejection, retry and breaker classification, the caller's signal,
 * and the validation bounds.
 */

import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../../src/sdk.ts';
import { ClientCircuitOpenError } from '../../src/errors.ts';
import type {
  ClientOptions,
  IClientTiming,
  IHttpClient,
  OperationRequestOptions,
} from '../../src/http/contracts.ts';

const JSON_OK = (): Response =>
  new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });

/** A fetch that never settles and ignores every signal. */
function hangingFetch(calls: number[] = []): NonNullable<ClientOptions['fetch']> {
  return () => {
    calls.push(1);
    return new Promise<Response>(() => {});
  };
}

describe('ClientRequest.timeoutMs', () => {
  it('defaults the deadline to 30000 ms', async () => {
    vi.useFakeTimers();
    try {
      const failures: unknown[] = [];
      const client = createClient({ baseUrl: 'https://api.example.com', fetch: hangingFetch() });
      const pending = client.request({ method: 'GET', path: 'x' });
      void pending.catch((error: unknown) => failures.push(error));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(failures).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(failures).toHaveLength(1);
      const error = failures[0] as DOMException;
      expect(error.name).toBe('TimeoutError');
      expect(error.message).toBe('No answer within 30000 ms.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects the attempt with TimeoutError at the deadline', async () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 25,
      fetch: hangingFetch(),
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'No answer within 25 ms.',
    });
  });

  it('rejects with TimeoutError when the supplied fetch rejects with its own error', async () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 25,
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('my own abort', 'AbortError')),
          );
        }),
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'No answer within 25 ms.',
    });
  });

  it("rejects with the caller's reason when the supplied fetch rejects with its own error", async () => {
    const caller = new AbortController();
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('my own abort')));
        }),
    });
    const pending = client.request({ method: 'GET', path: 'x', signal: caller.signal });
    const reason = new Error('the caller left');
    caller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it('rejects with TimeoutError even when the supplied fetch ignores its signal', async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 25,
      fetch: () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    // A response that arrives after the deadline has its body cancelled.
    let cancelled = false;
    const late = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
    resolveFetch?.(late);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).toBe(true);
  });

  it('leaves a late rejection handled', async () => {
    let rejectFetch: ((reason?: unknown) => void) | undefined;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 25,
      fetch: () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    // Settling the underlying fetch now must not surface as an unhandled
    // rejection: vitest fails the suite when one is left behind.
    rejectFetch?.(new Error('too late'));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('lets the request value win over the client default', async () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 10_000,
      fetch: hangingFetch(),
    });
    await expect(client.request({ method: 'GET', path: 'x', timeoutMs: 25 })).rejects.toMatchObject(
      { message: 'No answer within 25 ms.' },
    );
  });

  it('carries the deadline through OperationRequestOptions as generated code forwards it', async () => {
    // The shape every generated operation forwards from its trailing
    // `request` parameter into `ClientRequest`.
    const callOperation = (client: IHttpClient, request?: OperationRequestOptions) =>
      client.request<unknown>({
        method: 'GET',
        path: 'items',
        ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        ...(request?.signal === undefined ? {} : { signal: request.signal }),
      });
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 10_000,
      fetch: hangingFetch(),
    });
    await expect(callOperation(client, { timeoutMs: 25 })).rejects.toMatchObject({
      message: 'No answer within 25 ms.',
    });
  });

  it('turns the deadline off with 0, whatever the client default says', async () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise<Response>((resolve) => {
          // A response that arrives after the (disabled) deadline would have
          // fired: with `0` on the request the call must still succeed.
          setTimeout(() => {
            expect(init?.signal).toBeUndefined();
            resolve(JSON_OK());
          }, 60);
        }),
    });
    await expect(client.request({ method: 'GET', path: 'x', timeoutMs: 0 })).resolves.toMatchObject(
      { status: 200 },
    );
  });

  it('sends no signal with 0 and no caller signal, as before', async () => {
    let seenInit: RequestInit | undefined;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 0,
      fetch: (_input, init) => {
        seenInit = init;
        return Promise.resolve(JSON_OK());
      },
    });
    await client.request({ method: 'GET', path: 'x' });
    expect(seenInit?.signal).toBeUndefined();
  });

  it('keeps handing the caller signal to fetch unchanged with 0', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 0,
      fetch: (_input, init) => {
        seenSignal = init?.signal ?? undefined;
        return Promise.resolve(JSON_OK());
      },
    });
    await client.request({ method: 'GET', path: 'x', signal: controller.signal });
    expect(seenSignal).toBe(controller.signal);
  });

  it('mirrors a caller abort onto the signal fetch receives', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    let resolveFetch: ((response: Response) => void) | undefined;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: (_input, init) => {
        seenSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      },
    });
    const pending = client.request({ method: 'GET', path: 'x', signal: controller.signal });
    expect(seenSignal).toBeDefined();
    expect(seenSignal).not.toBe(controller.signal);
    controller.abort();
    resolveFetch?.(JSON_OK());
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(seenSignal?.aborted).toBe(true);
    expect(seenSignal?.reason).toBe(controller.signal.reason);
  });

  it('ends the call at any time on a caller abort, with the caller reason', async () => {
    const controller = new AbortController();
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 10_000,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    });
    const pending = client.request({ method: 'GET', path: 'x', signal: controller.signal });
    controller.abort(new Error('caller gave up'));
    await expect(pending).rejects.toThrow('caller gave up');
  });

  it('ends the call on a caller abort when the supplied fetch ignores its signal', async () => {
    const controller = new AbortController();
    let calls = 0;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 10_000,
      circuitBreaker: { threshold: 1, windowMs: 60_000, resetTimeoutMs: 60_000 },
      fetch: () => {
        calls++;
        return calls === 1 ? new Promise<Response>(() => {}) : Promise.resolve(JSON_OK());
      },
    });
    const pending = client.request({ method: 'GET', path: 'x', signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    // The caller's own abort is no failure of the server.
    expect((await client.request({ method: 'GET', path: 'x' })).status).toBe(200);
  });

  it('handles an aborted caller signal when the supplied fetch throws at once', async () => {
    const client = createClient({
      baseUrl: 'https://api.example.com',
      fetch: () => {
        throw new Error('no network');
      },
    });
    const signal = AbortSignal.abort(new Error('caller gave up'));
    // vitest fails the run when a rejection is left unhandled.
    await expect(client.request({ method: 'GET', path: 'x', signal })).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

  it('ends body reading on a caller abort, with the caller reason', async () => {
    // The fake fetch wires its signal to the body stream like the real
    // transport does: aborting the attempt signal errors the unread body.
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 10_000,
      fetch: (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
              once: true,
            });
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );
      },
    });
    const controller = new AbortController();
    const pending = client.request({ method: 'GET', path: 'x', signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error('stop reading'));
    await expect(pending).rejects.toThrow('stop reading');
  });

  it('leaves no caller-signal listener behind without a deadline', async () => {
    let added = 0;
    let removed = 0;
    const counting = {
      get aborted(): boolean {
        return false;
      },
      get reason(): undefined {
        return undefined;
      },
      addEventListener(): void {
        added += 1;
      },
      removeEventListener(): void {
        removed += 1;
      },
    } as unknown as AbortSignal;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 0,
      fetch: () => Promise.resolve(JSON_OK()),
    });
    await client.request({ method: 'GET', path: 'x', signal: counting });
    // With the deadline off, the caller signal itself goes to fetch and no
    // listener is attached to it at all.
    expect(added).toBe(0);
    expect(removed).toBe(0);
  });

  it('leaves no caller-signal listener behind with a deadline', async () => {
    let added = 0;
    let removed = 0;
    const counting = {
      get aborted(): boolean {
        return false;
      },
      get reason(): undefined {
        return undefined;
      },
      addEventListener(): void {
        added += 1;
      },
      removeEventListener(): void {
        removed += 1;
      },
    } as unknown as AbortSignal;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 5,
      fetch: () => Promise.resolve(JSON_OK()),
    });
    await client.request({ method: 'GET', path: 'x', signal: counting });
    expect(added).toBeGreaterThan(0);
    expect(added).toBe(removed);
  });

  it('leaves no timer or listener behind after a deadline expiry', async () => {
    let added = 0;
    let removed = 0;
    const counting = {
      get aborted(): boolean {
        return false;
      },
      get reason(): undefined {
        return undefined;
      },
      addEventListener(): void {
        added += 1;
      },
      removeEventListener(): void {
        removed += 1;
      },
    } as unknown as AbortSignal;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 20,
      fetch: hangingFetch(),
    });
    await expect(
      client.request({ method: 'GET', path: 'x', signal: counting }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(added).toBeGreaterThan(0);
    expect(added).toBe(removed);
  });

  it('retries a deadline expiry like a transport failure', async () => {
    const calls: number[] = [];
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 25,
      retry: { limit: 2, delayMs: 0, backoff: 'fixed', jitter: 'none' },
      fetch: hangingFetch(calls),
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(calls).toHaveLength(2);
  });

  it('counts a deadline expiry as a circuit-breaker failure', async () => {
    const calls: number[] = [];
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 25,
      circuitBreaker: { threshold: 1, windowMs: 10_000, resetTimeoutMs: 10_000 },
      fetch: hangingFetch(calls),
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toBeInstanceOf(
      ClientCircuitOpenError,
    );
    expect(calls).toHaveLength(1);
  });

  it('excludes the retry delay from the deadline', async () => {
    const calls: number[] = [];
    // A real 200 ms sleep between attempts: a deadline that covered the wait
    // would expire before the second fetch is ever made.
    const timing: IClientTiming = {
      now: () => 0,
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    };
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 40,
      timing,
      retry: { limit: 2, delayMs: 200, backoff: 'fixed', jitter: 'none' },
      fetch: hangingFetch(calls),
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(calls).toHaveLength(2);
  });

  it('excludes the rate-limiter wait from the deadline', async () => {
    let calls = 0;
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 60,
      rateLimit: { maxRequests: 1, windowMs: 400 },
      fetch: () => {
        calls += 1;
        return new Promise<Response>(() => {});
      },
    });
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    // The second call waits out the window first; a deadline started before
    // the wait would expire during it and no second fetch would be made.
    await expect(client.request({ method: 'GET', path: 'x' })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(calls).toBe(2);
  });

  it('refuses an out-of-range client deadline at construction', () => {
    for (const timeoutMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => createClient({ baseUrl: 'https://api.example.com', timeoutMs })).toThrow(
        RangeError,
      );
      expect(() => createClient({ baseUrl: 'https://api.example.com', timeoutMs })).toThrow(
        "sdk: 'timeoutMs' must be a whole number at least 0 at most 2147483647 (finite)",
      );
    }
  });

  it('refuses an out-of-range request deadline before any request', async () => {
    const calls: number[] = [];
    const client = createClient({
      baseUrl: 'https://api.example.com',
      timeoutMs: 0,
      fetch: hangingFetch(calls),
    });
    await expect(client.request({ method: 'GET', path: 'x', timeoutMs: -1 })).rejects.toThrow(
      RangeError,
    );
    await expect(client.request({ method: 'GET', path: 'x', timeoutMs: -1 })).rejects.toThrow(
      "sdk: 'timeoutMs' must be a whole number at least 0 at most 2147483647 (finite)",
    );
    expect(calls).toEqual([]);
  });
});
