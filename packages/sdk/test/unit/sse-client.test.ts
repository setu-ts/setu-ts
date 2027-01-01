import { httpStatusHintOf } from '@setu-ts/common';
/** Behavior tests for the fetch-based SSE client. */

import { describe, expect, it, vi } from 'vitest';
import { createSseClient } from '../../src/realtime/sse-client.ts';
import { HttpClientError } from '../../src/errors.ts';
import { jitteredReconnectDelay } from '../../src/realtime/reconnect-jitter.ts';
import { MAX_EVENT_CHARS } from '../../src/realtime/sse-frame-parser.ts';
import type { IClientTiming } from '../../src/http/contracts.ts';

function streamResponse(source: string): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(new TextEncoder().encode(source));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

/** Streams one answer in fixed-size chunks, the way a transport would. */
function chunkedResponse(source: string, size: number): Response {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller): void {
        if (index >= source.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(source.slice(index, index + size)));
        index += size;
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

/** A cancelled-stream spy response with no content type, one the caller picks. */
function bodyResponse(
  status: number,
  headers: Record<string, string> | undefined,
  onCancel: () => void,
): Response {
  const init: ResponseInit = headers === undefined ? { status } : { status, headers };
  if (status === 204) return new Response(null, init);
  return new Response(
    new ReadableStream<Uint8Array>({
      cancel(): void {
        onCancel();
      },
    }),
    init,
  );
}

/** An event-stream response whose body stays open until the test closes it. */
function openStreamResponse(...sources: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller): void {
        for (const source of sources) controller.enqueue(encoder.encode(source));
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

const immediateTiming: IClientTiming = {
  now: () => 0,
  sleep: () => Promise.resolve(),
};

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createSseClient', () => {
  it('delivers parsed events while sending configured bearer headers', async () => {
    let seenHeaders: Headers | undefined;
    const delivered = new Promise<{ readonly score: number }>((resolve) => {
      createSseClient<{ score: { readonly score: number } }>({
        url: 'https://example.test/events',
        headers: { Authorization: 'Bearer token' },
        timing: immediateTiming,
        reconnect: { maxAttempts: 0 },
        fetch: (_input, init) => {
          seenHeaders = new Headers(init?.headers);
          return Promise.resolve(streamResponse('event: score\ndata: {"score":2}\n\n'));
        },
        onEvent: (event) => resolve(event.data),
      });
    });

    await expect(delivered).resolves.toEqual({ score: 2 });
    expect(seenHeaders?.get('authorization')).toBe('Bearer token');
  });

  it('filters comment heartbeats before dispatching application events', async () => {
    const delivered = new Promise<string>((resolve) => {
      createSseClient<{ message: string }>({
        url: 'https://example.test/events',
        timing: immediateTiming,
        reconnect: { maxAttempts: 0 },
        fetch: () =>
          Promise.resolve(streamResponse(': heartbeat\n\nevent: message\ndata: "ready"\n\n')),
        onEvent: (event) => resolve(String(event.data)),
      });
    });

    await expect(delivered).resolves.toBe('ready');
  });

  it('resends Last-Event-ID after a stream ends', async () => {
    const calls: Headers[] = [];
    let call = 0;
    const completed = new Promise<void>((resolve) => {
      createSseClient<{ message: string }>({
        url: 'https://example.test/events',
        timing: immediateTiming,
        reconnect: { maxAttempts: 1, delayMs: 0 },
        fetch: (_input, init) => {
          calls.push(new Headers(init?.headers));
          call++;
          if (call === 2) {
            resolve();
            return Promise.reject(new Error('server stopped'));
          }
          return Promise.resolve(
            streamResponse('id: checkpoint\nevent: message\ndata: "first"\n\n'),
          );
        },
        onEvent: () => {},
      });
    });

    await completed;
    expect(calls).toHaveLength(2);
    expect(calls[1]?.get('last-event-id')).toBe('checkpoint');
  });

  it('stops after the configured number of ended-stream reconnects', async () => {
    let calls = 0;
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      fetch: () => {
        calls++;
        return Promise.resolve(streamResponse('data: null\n\n'));
      },
      onEvent: () => {},
    });

    await flush();

    expect(calls).toBe(2);
    expect(client.state).toBe('closed');
  });

  it.each(['clean end', 'read error'])(
    'keeps reconnecting after stable streams ending in %s',
    async (ending) => {
      const random = vi.spyOn(Math, 'random').mockReturnValue(1);
      try {
        let now = 0;
        let connections = 0;
        const delays: number[] = [];
        const errors: unknown[] = [];
        const readError = new Error('stream terminated');
        let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const client = createSseClient({
          url: 'https://example.test/events',
          reconnect: { maxAttempts: 3, delayMs: 100 },
          timing: {
            now: () => now,
            sleep: (delay) => {
              delays.push(delay);
              return Promise.resolve();
            },
          },
          fetch: () => {
            connections++;
            return Promise.resolve(
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    streamController = controller;
                    controller.enqueue(new TextEncoder().encode('data: null\n\n'));
                  },
                }),
                { status: 200, headers: { 'content-type': 'text/event-stream' } },
              ),
            );
          },
          onEvent: () => {
            now += 5_000;
            if (connections === 6) client.close();
            else if (ending === 'read error') streamController?.error(readError);
            else streamController?.close();
          },
          onError: (error) => errors.push(error),
        });
        try {
          await flush();
          expect(connections).toBe(6);
          expect(delays).toEqual([100, 100, 100, 100, 100]);
          expect(errors).toEqual(ending === 'read error' ? Array<Error>(5).fill(readError) : []);
        } finally {
          client.close();
        }
      } finally {
        random.mockRestore();
      }
    },
  );

  it.each([
    { retry: 70, expected: 100 },
    { retry: 9007199254740991, expected: 100 },
  ])(
    'uses the earlier server retry hint of $retry ms, floored at 100, after a stable stream fails',
    async ({ retry, expected }) => {
      const random = vi.spyOn(Math, 'random').mockReturnValue(1);
      try {
        let now = 0;
        let connections = 0;
        const delays: number[] = [];
        const error = new Error('stream terminated');
        const errors: unknown[] = [];
        const client = createSseClient({
          url: 'https://example.test/events',
          reconnect: { maxAttempts: 1, delayMs: 20, maxDelayMs: 100 },
          timing: {
            now: () => now,
            sleep: (delay) => {
              delays.push(delay);
              return Promise.resolve();
            },
          },
          fetch: () => {
            connections++;
            if (connections === 1) return Promise.resolve(streamResponse(`retry: ${retry}\n\n`));
            if (connections === 2) return Promise.resolve(streamResponse('data: null\n\n'));
            now += 5_000;
            return Promise.reject(error);
          },
          onEvent: () => {
            now += 5_000;
            throw error;
          },
          onError: (failure) => errors.push(failure),
        });
        try {
          await flush();
          expect(connections).toBe(3);
          expect(delays).toEqual([expected, expected]);
          expect(errors).toEqual([error, error]);
          expect(client.state).toBe('closed');
        } finally {
          client.close();
        }
      } finally {
        random.mockRestore();
      }
    },
  );

  it('doubles delays for consecutive short stream errors and stops at the attempt limit', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    try {
      let connections = 0;
      const delays: number[] = [];
      const client = createSseClient({
        url: 'https://example.test/events',
        reconnect: { maxAttempts: 3, delayMs: 100, maxDelayMs: 250 },
        timing: {
          now: () => 4_999 * connections,
          sleep: (delay) => {
            delays.push(delay);
            return Promise.resolve();
          },
        },
        fetch: () => Promise.resolve(streamResponse('data: null\n\n')),
        onEvent: () => {
          connections++;
          throw new Error('stream terminated');
        },
      });
      try {
        await flush();
        expect(connections).toBe(4);
        expect(delays).toEqual([100, 200, 250]);
        expect(client.state).toBe('closed');
      } finally {
        client.close();
      }
    } finally {
      random.mockRestore();
    }
  });

  it('clears a prior event ID when the server supplies an empty ID', async () => {
    const calls: Headers[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      fetch: (_input, init) => {
        calls.push(new Headers(init?.headers));
        return Promise.resolve(
          streamResponse(
            calls.length === 1 ? 'id: checkpoint\n\nid:\ndata: null\n\n' : 'data: null\n\n',
          ),
        );
      },
      onEvent: () => {},
    });

    await flush();

    expect(calls[1]?.has('last-event-id')).toBe(false);
    expect(client.state).toBe('closed');
  });

  it.each([
    ['ECONNREFUSED', 503],
    ['UND_ERR_SOCKET', 504],
  ] as const)('reports the original transport error %s with status %s', async (code, status) => {
    const failure = new TypeError('connection ended', { cause: { code } });
    const errors: unknown[] = [];
    createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 0 },
      fetch: () => Promise.reject(failure),
      onEvent: () => {},
      onError: (error) => errors.push(error),
    });
    await flush();
    expect(errors).toEqual([failure]);
    expect(httpStatusHintOf(failure)?.status).toBe(status);
  });

  it('reports transport and payload errors before giving up', async () => {
    const errors: unknown[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 0 },
      fetch: () => Promise.resolve(streamResponse('data: invalid-json\n\n')),
      onEvent: () => {},
      onError: (error) => errors.push(error),
    });

    await flush();

    expect(errors).toHaveLength(1);
    expect(client.state).toBe('closed');
  });

  it('uses custom parsing and validates reconnect options', async () => {
    const values: string[] = [];
    const client = createSseClient<{ message: string }>({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 0 },
      fetch: () => Promise.resolve(streamResponse('event: message\ndata: raw\n\n')),
      parse: (event) => event.data.toUpperCase(),
      onEvent: (event) => {
        values.push(event.data);
      },
    });

    await flush();

    expect(values).toEqual(['RAW']);
    expect(client.state).toBe('closed');
    for (const reconnect of [
      { maxAttempts: -1 },
      { maxAttempts: 1.5 },
      { delayMs: -1 },
      { maxDelayMs: -1 },
      { delayMs: Number.NaN },
      { delayMs: Infinity },
      { maxDelayMs: -Infinity },
    ]) {
      expect(() =>
        createSseClient({
          url: 'https://example.test/events',
          reconnect,
          onEvent: () => {},
        }),
      ).toThrow();
    }
  });

  it('does not start when its external signal was already aborted', () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const client = createSseClient({
      url: 'https://example.test/events',
      signal: controller.signal,
      fetch: () => {
        calls++;
        return Promise.resolve(streamResponse('data: null\n\n'));
      },
      onEvent: () => {},
    });

    expect(calls).toBe(0);
    expect(client.state).toBe('closed');
  });

  it('uses the global fetch fallback and reports rejected HTTP responses', async () => {
    const originalFetch = globalThis.fetch;
    const errors: unknown[] = [];
    globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 503 }))) as typeof fetch;
    try {
      const client = createSseClient({
        url: 'https://example.test/events',
        timing: immediateTiming,
        reconnect: { maxAttempts: 0 },
        onEvent: () => {},
        onError: (error) => errors.push(error),
      });
      await flush();

      expect(errors).toHaveLength(1);
      expect(client.state).toBe('closed');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('stops an active stream when close is called', async () => {
    let cancelled = false;
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      fetch: () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              cancel(): void {
                cancelled = true;
              },
            }),
            { status: 200 },
          ),
        ),
      onEvent: () => {},
    });

    await Promise.resolve();
    client.close();
    await Promise.resolve();
    expect(client.state).toBe('closed');
    expect(cancelled).toBe(true);
  });

  it('clamps a server retry hint to the configured maximum delay', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    const slept: number[] = [];
    try {
      let served = 0;
      const client = createSseClient({
        url: 'https://example.test/events',
        reconnect: { maxAttempts: 1, delayMs: 1_000, maxDelayMs: 30_000 },
        timing: {
          now: () => 0,
          sleep: (ms: number) => {
            slept.push(ms);
            return Promise.resolve();
          },
        },
        fetch: (_input, init) => {
          served += 1;
          if (served > 1 || (init?.signal as AbortSignal | undefined)?.aborted) {
            return Promise.reject(new DOMException('Aborted', 'AbortError'));
          }
          // A server may send any digit string; the parser accepts up to
          // Number.MAX_SAFE_INTEGER, which overflows a 32-bit timer and fires
          // immediately, turning the reconnect policy into a hot loop.
          return Promise.resolve(streamResponse('retry: 9007199254740991\ndata: 1\n\n'));
        },
        onEvent: () => {},
      });

      await flush();
      client.close();

      // The exact ceiling, not merely "within it": asserting <= 30_000 would also
      // accept the 1_000 base delay, so it would not prove the hint was clamped
      // rather than ignored.
      expect(slept[0]).toBe(30_000);
    } finally {
      random.mockRestore();
    }
  });

  it('does not reopen a closed client when a custom fetch ignores the abort signal', async () => {
    let release: ((response: Response) => void) | undefined;
    const states: string[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 0 },
      fetch: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
      onEvent: () => {},
      onStateChange: (state) => states.push(state),
    });

    client.close();
    release?.(streamResponse('data: 1\n\n'));
    await flush();

    expect(client.state).toBe('closed');
    expect(states).not.toContain('open');
  });
});

it('uses the default host fetch and contains failed cancellation after a late response', async () => {
  const original = globalThis.fetch;
  let release: ((value: Response) => void) | undefined;
  let cancellations = 0;
  const calls: string[] = [];
  globalThis.fetch = (input) => {
    calls.push(String(input));
    return new Promise<Response>((resolve) => {
      release = resolve;
    });
  };
  try {
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 0 },
      onEvent: () => {
        throw new Error('closed client delivered');
      },
    });
    client.close();
    release!(
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancellations++;
            return Promise.reject(new Error('already closed'));
          },
        }),
      ),
    );
    await flush();
    expect(calls).toEqual(['https://example.test/events']);
    expect(cancellations).toBe(1);
    expect(client.state).toBe('closed');
  } finally {
    globalThis.fetch = original;
  }
});

it('delivers nothing after the client is closed during an awaited parse', async () => {
  const parsing = Promise.withResolvers<void>();
  const parsed = Promise.withResolvers<string>();
  const seen: unknown[] = [];
  const read: string[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    fetch: () =>
      Promise.resolve(
        new Response('data: one\n\ndata: two\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
    parse: ({ data }) => {
      read.push(data);
      parsing.resolve();
      return parsed.promise;
    },
    onEvent: (event) => {
      seen.push(event);
    },
  });
  await parsing.promise;
  client.close();
  parsed.resolve('late');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(seen).toEqual([]);
  expect(read).toEqual(['one']);
});

it.each([400, 401, 403, 404, 409, 418, 431, 451])(
  'stops for good when the request is refused with HTTP %i',
  async (status) => {
    let calls = 0;
    let cancellations = 0;
    const states: string[] = [];
    const errors: unknown[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 3, delayMs: 0 },
      fetch: () => {
        calls++;
        return Promise.resolve(
          bodyResponse(status, undefined, () => {
            cancellations++;
          }),
        );
      },
      onEvent: () => {},
      onStateChange: (state) => states.push(state),
      onError: (error) => errors.push(error),
    });

    await flush();

    expect(calls).toBe(1);
    expect(cancellations).toBe(1);
    expect(states).not.toContain('open');
    expect(client.state).toBe('closed');
    const error = errors[0];
    expect(error).toBeInstanceOf(HttpClientError);
    expect((error as HttpClientError).status).toBe(status);
    expect((error as HttpClientError).headers).toBeInstanceOf(Headers);
    expect((error as HttpClientError).message).toBe(`SSE request refused with HTTP ${status}.`);
  },
);

it('stops for good on 204 and names the status', async () => {
  let calls = 0;
  const errors: unknown[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    reconnect: { maxAttempts: 3, delayMs: 0 },
    fetch: () => {
      calls++;
      return Promise.resolve(bodyResponse(204, undefined, () => {}));
    },
    onEvent: () => {},
    onError: (error) => errors.push(error),
  });

  await flush();

  expect(calls).toBe(1);
  expect(client.state).toBe('closed');
  const error = errors[0] as HttpClientError;
  expect(error).toBeInstanceOf(HttpClientError);
  expect(error.message).toBe('SSE request refused with HTTP 204.');
  expect(error.status).toBe(204);
  expect(error.headers).toBeInstanceOf(Headers);
  expect(error.body).toBeUndefined();
});

it.each(['application/json', 'text/plain;charset=utf-8', 'text/event-streamx'])(
  'stops for good when a 2xx answer is a %s answer',
  async (contentType) => {
    let calls = 0;
    let cancellations = 0;
    const states: string[] = [];
    const errors: unknown[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 3, delayMs: 0 },
      fetch: () => {
        calls++;
        return Promise.resolve(
          bodyResponse(200, { 'content-type': contentType }, () => {
            cancellations++;
          }),
        );
      },
      onEvent: () => {},
      onStateChange: (state) => states.push(state),
      onError: (error) => errors.push(error),
    });

    await flush();

    expect(calls).toBe(1);
    expect(cancellations).toBe(1);
    expect(states).not.toContain('open');
    expect(client.state).toBe('closed');
    expect(errors).toEqual([
      new Error(`SSE answer is not an event stream (content type '${contentType}').`),
    ]);
  },
);

it('stops for good when a 2xx answer carries no content type', async () => {
  let calls = 0;
  const errors: unknown[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    reconnect: { maxAttempts: 3, delayMs: 0 },
    fetch: () => {
      calls++;
      return Promise.resolve(bodyResponse(200, undefined, () => {}));
    },
    onEvent: () => {},
    onError: (error) => errors.push(error),
  });

  await flush();

  expect(calls).toBe(1);
  expect(client.state).toBe('closed');
  expect(errors).toEqual([new Error("SSE answer is not an event stream (content type '').")]);
});

it('cuts a refused content type to 100 characters', async () => {
  const errors: unknown[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    reconnect: { maxAttempts: 0 },
    fetch: () =>
      Promise.resolve(
        bodyResponse(200, { 'content-type': `application/${'x'.repeat(150)}` }, () => {}),
      ),
    onEvent: () => {},
    onError: (error) => errors.push(error),
  });

  await flush();
  client.close();

  expect((errors[0] as Error).message).toBe(
    `SSE answer is not an event stream (content type '${`application/${'x'.repeat(88)}`}').`,
  );
});

it.each(['text/event-stream', 'Text/Event-Stream; charset=utf-8'])(
  'connects to a %s answer',
  async (contentType) => {
    const delivered = new Promise<string>((resolve) => {
      createSseClient({
        url: 'https://example.test/events',
        timing: immediateTiming,
        reconnect: { maxAttempts: 0 },
        fetch: () =>
          Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller): void {
                  controller.enqueue(new TextEncoder().encode('data: "ready"\n\n'));
                  controller.close();
                },
              }),
              { status: 200, headers: { 'content-type': contentType } },
            ),
          ),
        onEvent: (event) => resolve(String(event.data)),
      });
    });

    await expect(delivered).resolves.toBe('ready');
  },
);

it.each([408, 429, 500, 503])('reconnects after HTTP %i as before', async (status) => {
  let calls = 0;
  const errors: unknown[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    reconnect: { maxAttempts: 1, delayMs: 0 },
    fetch: () => {
      calls++;
      return Promise.resolve(new Response(null, { status }));
    },
    onEvent: () => {},
    onError: (error) => errors.push(error),
  });

  await flush();
  client.close();

  expect(calls).toBe(2);
  expect(errors).toEqual([
    new Error(`SSE request failed with HTTP ${status}.`),
    new Error(`SSE request failed with HTTP ${status}.`),
  ]);
});

it('calls a headers function before every request, the first included', async () => {
  const authorizations: string[] = [];
  let calls = 0;
  const completed = new Promise<void>((resolve) => {
    createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      headers: () => {
        calls++;
        return { authorization: `Bearer ${calls}` };
      },
      fetch: (_input, init) => {
        authorizations.push(new Headers(init?.headers).get('authorization') ?? '');
        if (authorizations.length === 2) {
          resolve();
          return Promise.reject(new Error('stream ended'));
        }
        return Promise.resolve(streamResponse('data: 1\n\n'));
      },
      onEvent: () => {},
    });
  });

  await completed;

  expect(authorizations).toEqual(['Bearer 1', 'Bearer 2']);
});

it('reads an async headers function answer into the request', async () => {
  const delivered = new Promise<string | null>((resolve) => {
    createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 0 },
      headers: () => Promise.resolve(new Headers({ authorization: 'Bearer async' })),
      fetch: (_input, init) => {
        resolve(new Headers(init?.headers).get('authorization'));
        return Promise.resolve(streamResponse('data: 1\n\n'));
      },
      onEvent: () => {},
    });
  });

  await expect(delivered).resolves.toBe('Bearer async');
});

it.each([
  {
    name: 'throws',
    answer: (): HeadersInit => {
      throw new Error('identity lookup failed');
    },
    failure: new Error('identity lookup failed'),
  },
  {
    name: 'rejects',
    answer: (): Promise<HeadersInit> => Promise.reject(new Error('identity lookup failed')),
    failure: new Error('identity lookup failed'),
  },
  {
    name: 'rejects with an AbortError of its own',
    answer: (): Promise<HeadersInit> =>
      Promise.reject(new DOMException('token request aborted', 'AbortError')),
    failure: new DOMException('token request aborted', 'AbortError'),
  },
  {
    name: 'returns a malformed list',
    answer: (): HeadersInit => [['authorization']] as unknown as HeadersInit,
    failure: new TypeError("sdk: 'headers' must contain name and value pairs."),
  },
])(
  'fails one connection when the headers function $name, then reconnects',
  async ({ answer, failure }) => {
    const asks: number[] = [];
    const authorizations: Array<string | null> = [];
    const errors: unknown[] = [];
    const seen: string[] = [];
    let calls = 0;
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      headers: () => {
        asks.push(asks.length + 1);
        return asks.length === 1 ? answer() : { authorization: 'Bearer retry' };
      },
      fetch: (_input, init) => {
        calls++;
        authorizations.push(new Headers(init?.headers).get('authorization'));
        return Promise.resolve(streamResponse('data: "retried"\n\n'));
      },
      onEvent: (event) => void seen.push(String(event.data)),
      onError: (error) => errors.push(error),
    });

    await flush();
    client.close();

    // The failed answer counted as a failed connection; the usual reconnect
    // then asked and sent again.
    expect(asks).toEqual([1, 2]);
    expect(calls).toBe(1);
    expect(authorizations).toEqual(['Bearer retry']);
    expect(errors).toEqual([failure]);
    expect(seen).toEqual(['retried']);
    expect(client.state).toBe('closed');
  },
);

it('sends nothing when the client closes while the headers function is pending', async () => {
  let asks = 0;
  let requests = 0;
  const answer = Promise.withResolvers<HeadersInit>();
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    headers: () => {
      asks++;
      return answer.promise;
    },
    fetch: () => {
      requests++;
      return Promise.resolve(streamResponse('data: 1\n\n'));
    },
    onEvent: () => {},
  });

  await flush();
  client.close();
  answer.resolve({ authorization: 'Bearer late' });
  await flush();

  expect(asks).toBe(1);
  expect(requests).toBe(0);
  expect(client.state).toBe('closed');
});

it('skips an unreadable event, reports it, and keeps the connection going', async () => {
  let calls = 0;
  const errors: unknown[] = [];
  const seen: string[] = [];
  const delivered = Promise.withResolvers<void>();
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    reconnect: { maxAttempts: 1, delayMs: 0 },
    fetch: () => {
      calls++;
      return Promise.resolve(
        openStreamResponse('data: not-json\n\n', 'event: note\ndata: "ok"\n\n'),
      );
    },
    onEvent: (event) => {
      seen.push(String(event.data));
      delivered.resolve();
    },
    onError: (error) => errors.push(error),
  });

  await delivered.promise;
  await flush();
  client.close();
  await flush();

  // Both events arrived on the one connection: the unreadable one was
  // skipped, not reconnected from.
  expect(calls).toBe(1);
  expect(seen).toEqual(['ok']);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toBeInstanceOf(SyntaxError);
});

it.each(['throws', 'rejects'])('skips an event whose parse %s and keeps going', async (mode) => {
  let calls = 0;
  const failure = new Error('payload unreadable');
  const errors: unknown[] = [];
  const seen: string[] = [];
  const delivered = Promise.withResolvers<void>();
  const client = createSseClient<{ message: string }>({
    url: 'https://example.test/events',
    timing: immediateTiming,
    reconnect: { maxAttempts: 1, delayMs: 0 },
    fetch: () => {
      calls++;
      return Promise.resolve(openStreamResponse('data: 1\n\n', 'data: 2\n\n'));
    },
    parse: (event) => {
      if (event.data === '1') {
        if (mode === 'throws') throw failure;
        return Promise.reject(failure);
      }
      return event.data;
    },
    onEvent: (event) => {
      seen.push(event.data);
      delivered.resolve();
    },
    onError: (error) => errors.push(error),
  });

  await delivered.promise;
  await flush();
  client.close();
  await flush();

  expect(calls).toBe(1);
  expect(seen).toEqual(['2']);
  expect(errors).toEqual([failure]);
});

it('resumes from the id of a skipped event', async () => {
  const ids: Array<string | null> = [];
  let calls = 0;
  const completed = new Promise<void>((resolve) => {
    createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      fetch: (_input, init) => {
        calls++;
        ids.push(new Headers(init?.headers).get('last-event-id'));
        if (calls === 2) {
          resolve();
          return Promise.reject(new Error('stream ended'));
        }
        return Promise.resolve(streamResponse('id: bad-event\ndata: not-json\n\n'));
      },
      onEvent: () => {},
      onError: () => {},
    });
  });

  await completed;

  expect(ids).toEqual([null, 'bad-event']);
});

it('reports nothing when the client closes during a rejecting parse', async () => {
  const parsing = Promise.withResolvers<void>();
  const parsed = Promise.withResolvers<string>();
  const errors: unknown[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    fetch: () => Promise.resolve(streamResponse('data: one\n\n')),
    parse: () => {
      parsing.resolve();
      return parsed.promise;
    },
    onEvent: () => {},
    onError: (error) => errors.push(error),
  });
  await parsing.promise;
  client.close();
  parsed.reject(new Error('late failure'));
  await flush();

  expect(errors).toEqual([]);
  expect(client.state).toBe('closed');
});

it('ends the connection and reconnects when onEvent throws, as before', async () => {
  let calls = 0;
  const failure = new Error('listener failed');
  const errors: unknown[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    reconnect: { maxAttempts: 1, delayMs: 0 },
    fetch: () => {
      calls++;
      return Promise.resolve(streamResponse('data: 1\n\n'));
    },
    onEvent: () => {
      throw failure;
    },
    onError: (error) => errors.push(error),
  });

  await flush();
  client.close();

  expect(calls).toBe(2);
  expect(errors).toEqual([failure, failure]);
});

it('uses a server retry hint below 100 ms as 100 ms', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(1);
  try {
    const delays: number[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      reconnect: { maxAttempts: 1, delayMs: 20, maxDelayMs: 30_000 },
      timing: {
        now: () => 0,
        sleep: (delay) => {
          delays.push(delay);
          return Promise.resolve();
        },
      },
      fetch: () => Promise.resolve(streamResponse('retry: 50\n\n')),
      onEvent: () => {},
    });

    await flush();
    client.close();

    expect(delays).toEqual([100]);
  } finally {
    random.mockRestore();
  }
});

it('does not raise the application reconnect delay without a server hint', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(1);
  try {
    const delays: number[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      reconnect: { maxAttempts: 1, delayMs: 20 },
      timing: {
        now: () => 0,
        sleep: (delay) => {
          delays.push(delay);
          return Promise.resolve();
        },
      },
      fetch: () => Promise.resolve(streamResponse('data: 1\n\n')),
      onEvent: () => {
        throw new Error('stream terminated');
      },
    });

    await flush();
    client.close();

    expect(delays).toEqual([20]);
  } finally {
    random.mockRestore();
  }
});

it('jitters each reconnect delay after the cap, halving on random zero', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    let connections = 0;
    const delays: number[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      reconnect: { maxAttempts: 3, delayMs: 100, maxDelayMs: 250 },
      timing: {
        now: () => 4_999 * connections,
        sleep: (delay) => {
          delays.push(delay);
          return Promise.resolve();
        },
      },
      fetch: () => Promise.resolve(streamResponse('data: null\n\n')),
      onEvent: () => {
        connections++;
        throw new Error('stream terminated');
      },
    });

    await flush();
    client.close();

    // The capped values 100, 200 and 250 halve; the doubling works on the
    // value without the random part, and the capped 250 is what halves last.
    expect(delays).toEqual([50, 100, 125]);
    expect(connections).toBe(4);
  } finally {
    random.mockRestore();
  }
});

it('keeps a zero SSE reconnect delay at zero', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.25);
  try {
    const delays: number[] = [];
    const client = createSseClient({
      url: 'https://example.test/events',
      reconnect: { maxAttempts: 1, delayMs: 0 },
      timing: {
        now: () => 0,
        sleep: (delay) => {
          delays.push(delay);
          return Promise.resolve();
        },
      },
      fetch: () => Promise.resolve(streamResponse('data: 1\n\n')),
      onEvent: () => {
        throw new Error('stream terminated');
      },
    });

    await flush();
    client.close();

    expect(delays).toEqual([0]);
  } finally {
    random.mockRestore();
  }
});

describe('jitteredReconnectDelay', () => {
  it.each([
    { random: 0, delay: 100, expected: 50 },
    { random: 0.5, delay: 100, expected: 75 },
    { random: 1, delay: 100, expected: 100 },
    { random: 0.3, delay: 0, expected: 0 },
  ])('applies the factor of random $random to $delay ms', ({ random, delay, expected }) => {
    const stub = vi.spyOn(Math, 'random').mockReturnValue(random);
    try {
      expect(jitteredReconnectDelay(delay)).toBe(expected);
    } finally {
      stub.mockRestore();
    }
  });
});

it('reports an oversized event once, skips it, and never uses its id', async () => {
  const giant = `id: skip\ndata: ${'a'.repeat(MAX_EVENT_CHARS + 64)}\n\n`;
  const errors: unknown[] = [];
  const seen: string[] = [];
  const ids: Array<string | null> = [];
  let calls = 0;
  const secondRequest = Promise.withResolvers<void>();
  const client = createSseClient({
    url: 'https://example.test/events',
    reconnect: { maxAttempts: 1, delayMs: 0 },
    fetch: (_input, init) => {
      calls++;
      ids.push(new Headers(init?.headers).get('last-event-id'));
      if (calls === 2) {
        secondRequest.resolve();
        return Promise.reject(new Error('stream ended'));
      }
      return Promise.resolve(chunkedResponse(`${giant}id: keep\ndata: "kept"\n\n`, 16_384));
    },
    onEvent: (event) => void seen.push(`${String(event.id)}:${String(event.data)}`),
    onError: (error) => errors.push(error),
  });

  await secondRequest.promise;
  await flush();
  client.close();

  expect(calls).toBe(2);
  // The skipped event's id was never used; the next event's id was.
  expect(ids).toEqual([null, 'keep']);
  expect(seen).toEqual(['keep:kept']);
  expect(errors).toEqual([
    new Error('SSE event is larger than 10485760 characters and was skipped.'),
    new Error('stream ended'),
  ]);
});

it('delivers a 9 MB event fed in 16 KB chunks well under two seconds', async () => {
  const body = 'x'.repeat(9 * 1024 * 1024);
  const seen = Promise.withResolvers<string>();
  const started = performance.now();
  const client = createSseClient({
    url: 'https://example.test/events',
    reconnect: { maxAttempts: 0 },
    fetch: () => Promise.resolve(chunkedResponse(`data: ${body}\n\n`, 16_384)),
    parse: (event) => event.data,
    onEvent: (event) => seen.resolve(String(event.data)),
  });
  const delivered = await seen.promise;
  const elapsed = performance.now() - started;
  client.close();

  expect(delivered.length).toBe(body.length);
  expect(delivered.charCodeAt(0)).toBe(120);
  expect(delivered.charCodeAt(delivered.length - 1)).toBe(120);
  expect(elapsed).toBeLessThan(2_000);
});

it('delivers the events before an oversized one of the same chunk first', async () => {
  const giant = `data: ${'a'.repeat(MAX_EVENT_CHARS + 64)}\n\n`;
  const seen: string[] = [];
  const reported = Promise.withResolvers<void>();
  const client = createSseClient({
    url: 'https://example.test/events',
    reconnect: { maxAttempts: 0 },
    fetch: () =>
      Promise.resolve(
        new Response(`data: "first"\n\n${giant}`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
    onEvent: (event) => void seen.push(String(event.data)),
    onError: () => {
      client.close();
      reported.resolve();
    },
  });
  await reported.promise;

  expect(seen).toEqual(['first']);
});

it('reports nothing when the client closes while an oversized event streams', async () => {
  const giant = `data: ${'a'.repeat(MAX_EVENT_CHARS + 64)}\n\n`;
  const errors: unknown[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    reconnect: { maxAttempts: 0 },
    fetch: () => Promise.resolve(chunkedResponse(giant, 16_384)),
    onEvent: () => {},
    onError: (error) => errors.push(error),
  });
  client.close();
  await flush();

  expect(errors).toEqual([]);
  expect(client.state).toBe('closed');
});

it('reports a refusal whose body never finishes its cancel', async () => {
  const errors: unknown[] = [];
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    fetch: () =>
      Promise.resolve(
        new Response(new ReadableStream({ cancel: () => new Promise(() => {}) }), { status: 401 }),
      ),
    onEvent: () => {},
    onError: (error) => errors.push(error),
  });

  await flush();

  expect(errors).toHaveLength(1);
  expect(client.state).toBe('closed');
});

it('keeps going when onError throws and the stream refuses to be cancelled', async () => {
  let calls = 0;
  const second = Promise.withResolvers<void>();
  const client = createSseClient({
    url: 'https://example.test/events',
    timing: immediateTiming,
    reconnect: { maxAttempts: 1, delayMs: 0 },
    fetch: () => {
      calls++;
      if (calls === 2) second.resolve();
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode('data: 1\n\n')),
        cancel: () => Promise.reject(new Error('cancel failed')),
      });
      return Promise.resolve(
        new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      );
    },
    onEvent: () => {
      throw new Error('handler failed');
    },
    onError: () => {
      throw new Error('reporter failed');
    },
  });
  await second.promise;
  client.close();
  await flush();
  expect(client.state).toBe('closed');
});

it('closes for good when it is closed during the reconnect wait', async () => {
  let calls = 0;
  const waiting = Promise.withResolvers<void>();
  const client = createSseClient({
    url: 'https://example.test/events',
    reconnect: { delayMs: 60_000 },
    fetch: () => {
      calls++;
      return Promise.reject(new Error('offline'));
    },
    onEvent: () => {},
    onError: () => waiting.resolve(),
  });
  await waiting.promise;
  await flush();
  client.close();
  await flush();
  expect(calls).toBe(1);
  expect(client.state).toBe('closed');
});

it.each(['an error status', 'a failing onEvent'])(
  'closes the previous stream before it reconnects after %s',
  async (cause) => {
    let open = 0;
    let openAtReconnect: number | undefined;
    let calls = 0;
    const second = Promise.withResolvers<void>();
    const client = createSseClient({
      url: 'https://example.test/events',
      timing: immediateTiming,
      reconnect: { maxAttempts: 1, delayMs: 0 },
      fetch: () => {
        calls++;
        if (calls === 2) {
          openAtReconnect = open;
          second.resolve();
          return Promise.resolve(streamResponse(''));
        }
        open++;
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode('data: 1\n\n')),
          cancel: () => void open--,
        });
        return Promise.resolve(
          new Response(body, {
            status: cause === 'an error status' ? 500 : 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
      },
      onEvent: () => {
        throw new Error('handler failed');
      },
    });
    await second.promise;
    expect(openAtReconnect).toBe(0);
    client.close();
  },
);
