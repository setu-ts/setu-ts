/**
 * The SSE pump takes the next event only when the reader has room: a reader
 * that never reads holds the source back, and a cancel releases the source
 * at once.
 */

import { describe, expect, it } from 'vitest';
import type {
  GraphqlExecutionResult,
  GraphqlOperationContext,
  GraphqlRequestParams,
  GraphqlSubscriptionOutcome,
  IGraphqlService,
  IRequest,
  IRequestContext,
  IResponse,
  IServiceRegistry,
} from '@setu-ts/common';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createSseHandler } from '../../src/transports/sse/graphql-sse-handler.ts';

const decoder = new TextDecoder();

function createMockService(
  subscribeImpl: (
    params: GraphqlRequestParams,
    ctx?: GraphqlOperationContext,
  ) => GraphqlSubscriptionOutcome,
): IGraphqlService {
  return {
    execute: () => Promise.resolve({ status: 200, result: { data: {} } }),
    subscribe: (params: GraphqlRequestParams, ctx?: GraphqlOperationContext) =>
      Promise.resolve(subscribeImpl(params, ctx)),
    get endpoint() {
      return '/graphql';
    },
    get cachedDocumentCount() {
      return 0;
    },
  };
}

function createMockResponse() {
  const captures: {
    status?: number;
    headers: Map<string, string>;
    body?: Uint8Array;
    stream?: ReadableStream<Uint8Array>;
  } = { headers: new Map() };
  const mock = {
    status: (s: number) => {
      captures.status = s;
      return mock;
    },
    header: (k: string, v: string) => {
      captures.headers.set(k, v);
      return mock;
    },
    send: (b?: Uint8Array) => {
      if (b) captures.body = b;
      return mock as unknown as IResponse;
    },
    stream: (s: ReadableStream<Uint8Array>) => {
      captures.stream = s;
      return mock as unknown as IResponse;
    },
  } as unknown as IResponse;
  return { mock, captures };
}

function createMockRequest(opts: { body?: unknown; response: IResponse }): IRequestContext {
  return {
    request: {
      json: () => Promise.resolve(opts.body),
      headers: new Headers({ 'content-type': 'application/json' }),
      method: 'POST',
    } as unknown as IRequest,
    query: {},
    response: opts.response,
    services: {
      register: () => {},
      registerFactory: () => {},
      get: () => ({}) as never,
      getAll: () => [],
      has: () => false,
      unregister: () => true,
    } as unknown as IServiceRegistry,
    url: new URL('http://localhost/graphql'),
    method: 'POST',
    body: null,
    signal: undefined,
    user: undefined,
    tenant: undefined,
  } as unknown as IRequestContext;
}

/** A source of `count` events that counts how many were taken. */
function countingSource(count: number): {
  stream: AsyncIterable<GraphqlExecutionResult>;
  taken: () => number;
  released: () => boolean;
} {
  let taken = 0;
  let released = false;
  const iterator: AsyncIterator<GraphqlExecutionResult> = {
    next: () => {
      if (taken >= count) return Promise.resolve({ done: true, value: undefined });
      taken++;
      return Promise.resolve({ done: false, value: { data: { tick: taken } } });
    },
    return: () => {
      released = true;
      return Promise.resolve({ done: true, value: undefined });
    },
  };
  return {
    stream: { [Symbol.asyncIterator]: () => iterator },
    taken: () => taken,
    released: () => released,
  };
}

/** Lets pending microtasks settle without waiting on real time. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe('SSE backpressure', () => {
  it('holds a 1,000-event source back while the reader never reads, then delivers in order', async () => {
    const source = countingSource(1000);
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: source.stream,
    }));
    const { mock, captures } = createMockResponse();
    const ctx = createMockRequest({ body: { query: 'subscription { tick }' }, response: mock });

    const { post } = createSseHandler(service, createFakeRuntime().runtime);
    await post(ctx);
    await flush();

    // The reader never reads: only what fits the stream's queue was taken.
    expect(source.taken()).toBeLessThanOrEqual(3);

    const reader = captures.stream!.getReader();
    const seen: number[] = [];
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      const text = decoder.decode(read.value);
      for (const match of text.matchAll(/"tick":(\d+)/g)) {
        seen.push(Number(match[1]));
      }
      if (text.includes('event: complete')) break;
    }

    expect(seen).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
    expect(source.taken()).toBe(1000);
    await reader.cancel().catch(() => {});
  });

  it('releases the source when cancelled while waiting for room', async () => {
    const source = countingSource(1000);
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: source.stream,
    }));
    const { mock, captures } = createMockResponse();
    const ctx = createMockRequest({ body: { query: 'subscription { tick }' }, response: mock });

    const { post } = createSseHandler(service, createFakeRuntime().runtime);
    await post(ctx);
    await flush();
    expect(source.taken()).toBeLessThanOrEqual(3);
    expect(source.released()).toBe(false);

    const reader = captures.stream!.getReader();
    await reader.read();
    await reader.cancel();
    await flush();

    expect(source.released()).toBe(true);
    // The pump ended instead of pulling further.
    expect(source.taken()).toBeLessThanOrEqual(3);
  });

  it('releases an idle source at once when the stream is cancelled', async () => {
    let released = false;
    let nextCalls = 0;
    const iterator: AsyncIterator<GraphqlExecutionResult> = {
      next: () => {
        nextCalls++;
        // Never settles: the source is idle.
        return new Promise<never>(() => {});
      },
      return: () => {
        released = true;
        return Promise.resolve({ done: true, value: undefined });
      },
    };
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: { [Symbol.asyncIterator]: () => iterator },
    }));
    const { mock, captures } = createMockResponse();
    const ctx = createMockRequest({ body: { query: 'subscription { tick }' }, response: mock });

    const { post } = createSseHandler(service, createFakeRuntime().runtime);
    await post(ctx);
    await flush();
    expect(nextCalls).toBe(1);

    const reader = captures.stream!.getReader();
    await reader.cancel();
    await flush();

    expect(released).toBe(true);
  });

  it('skips a heartbeat comment while there is no room', async () => {
    const source = countingSource(10);
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: source.stream,
    }));
    const { fake, runtime } = createFakeRuntime();
    const { mock, captures } = createMockResponse();
    const ctx = createMockRequest({ body: { query: 'subscription { tick }' }, response: mock });

    const { post } = createSseHandler(service, runtime, 1000);
    await post(ctx);
    await flush();
    // One event is queued and the reader has not read: no room for a comment.
    expect(source.taken()).toBeLessThanOrEqual(3);
    fake.runTimers();
    await flush();

    const reader = captures.stream!.getReader();
    let out = '';
    while (true) {
      const read = await reader.read();
      if (read.done) break;
      out += decoder.decode(read.value);
      if (out.includes('event: complete')) break;
    }
    expect(out).not.toContain(':keep-alive');
    expect(out).toContain('"tick":10');
    expect(out).toContain('event: complete');
    await reader.cancel().catch(() => {});
  });

  it('releases the source exactly once across cancel and pump end', async () => {
    let returnCalls = 0;
    const iterator: AsyncIterator<GraphqlExecutionResult> = {
      next: () => Promise.resolve({ done: false, value: { data: { tick: 1 } } }),
      return: () => {
        returnCalls++;
        return Promise.resolve({ done: true, value: undefined });
      },
    };
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: { [Symbol.asyncIterator]: () => iterator },
    }));
    const { mock, captures } = createMockResponse();
    const ctx = createMockRequest({ body: { query: 'subscription { tick }' }, response: mock });

    const { post } = createSseHandler(service, createFakeRuntime().runtime);
    await post(ctx);
    await flush();

    const reader = captures.stream!.getReader();
    await reader.cancel();
    await flush();

    expect(returnCalls).toBe(1);
  });

  it('sends a heartbeat while the reader has room, and none after the stream ended', async () => {
    let finish: (value: IteratorResult<GraphqlExecutionResult>) => void = () => {};
    // A source without `return()`: ending the stream still settles the pump.
    const iterator: AsyncIterator<GraphqlExecutionResult> = {
      next: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    };
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: { [Symbol.asyncIterator]: () => iterator },
    }));
    const { fake, runtime } = createFakeRuntime();
    const { mock, captures } = createMockResponse();
    const ctx = createMockRequest({ body: { query: 'subscription { tick }' }, response: mock });
    await createSseHandler(service, runtime, 1000).post(ctx);
    await flush();

    const reader = captures.stream!.getReader();
    const comment = reader.read();
    fake.runTimers();
    expect(decoder.decode((await comment).value)).toBe(':keep-alive\n\n');

    await reader.cancel();
    expect(() => fake.runTimers()).not.toThrow();
    finish({ done: true, value: undefined });
    await flush();
    expect(fake.activeTimerCount).toBe(0);
  });
});
