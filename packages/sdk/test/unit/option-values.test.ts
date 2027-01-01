import { describe, expect, it, vi } from 'vitest';
import { oddValues, refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  createClient,
  createSseClient,
  createRealtimeClient,
  createBearerAuthInterceptor,
  createObservedFetch,
  createTraceContextInterceptor,
  generateOpenApiClient,
} from '../../src/index.ts';
import type {
  ClientOptions,
  ClientRateLimitPolicy,
  ClientRetryPolicy,
} from '../../src/http/contracts.ts';
import type { ClientIdempotencyOptions } from '../../src/http/idempotency-key.ts';
import type { ObservedFetchOptions } from '../../src/http/observed-fetch.ts';
import type { OpenApiCodegenOptions } from '../../src/codegen/openapi-codegen.ts';
import type { SseClientOptions, SseReconnectOptions } from '../../src/realtime/sse-contracts.ts';
import type {
  RealtimeClientOptions,
  RealtimeReconnectOptions,
} from '../../src/realtime/websocket-contracts.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept?: readonly string[];
      refuse?: readonly string[];
      control: unknown;
      message?: string;
    }
  | { skip: string };

function checkOptions(
  cases: Record<string, Case>,
  build: (key: string, value: unknown) => unknown,
) {
  for (const [key, row] of Object.entries(cases)) {
    if ('skip' in row) continue;
    const refused = [
      ...refusedValues(row.kind, row.accept),
      ...oddValues.filter(({ label }) => row.refuse?.includes(label)),
    ];
    it.each(refused)(`requires an allowed ${key} ($label)`, ({ make }) => {
      const value = make();
      if (value instanceof Promise) void value.catch(() => {});
      expect(() => build(key, value)).toThrow(row.message ?? key);
    });
    it(`accepts ${key}`, () => {
      expect(() => build(key, row.control)).not.toThrow();
    });
  }
}

const optional = ['undefined'];

const fn = { kind: 'func', accept: optional, control: () => undefined } as const;
const baseUrl = 'https://example.test/api/';
const http = {
  baseUrl: {
    kind: 'text',
    control: baseUrl,
    refuse: [
      'numeric text',
      'true text',
      'false text',
      'marked text',
      'path with control character',
    ],
  },
  headers: {
    kind: 'record',
    accept: [...optional, 'empty list'],
    control: { Accept: 'text/plain' },
  },
  fetch: fn,
  timing: { skip: 'Injected clock and sleep seam.' },
  timeoutMs: { kind: 'timerMs', accept: [...optional, 'zero'], control: 0 },
  retry: { kind: 'object', accept: optional, control: { limit: 1, delayMs: 0 } },
  circuitBreaker: {
    skip: 'The existing shared breaker-policy check covers both policy forms and absence values.',
  },
  rateLimit: { kind: 'object', accept: optional, control: { maxRequests: 1, windowMs: 100 } },
  idempotency: { kind: 'object', accept: optional, control: {} },
  requestInterceptors: { kind: 'functionList', accept: optional, control: [() => undefined] },
  responseInterceptors: {
    kind: 'functionList',
    accept: optional,
    control: [(value: unknown) => value],
  },
} satisfies Record<keyof Required<ClientOptions>, Case>;
const rate = {
  maxRequests: { kind: 'number', refuse: ['zero', 'negative', 'fraction'], control: 1 },
  windowMs: { kind: 'timerMs', control: 100 },
} satisfies Record<keyof Required<ClientRateLimitPolicy>, Case>;
const retry = {
  limit: { kind: 'number', refuse: ['zero', 'negative', 'fraction'], control: 1 },
  delayMs: { kind: 'number', refuse: ['negative'], control: 0 },
  backoff: { kind: 'oneOf', accept: optional, control: 'fixed' },
  jitter: { kind: 'oneOf', accept: optional, control: 'none' },
  maxDelayMs: { kind: 'number', accept: optional, refuse: ['negative'], control: 0 },
  maxRetryAfterMs: { kind: 'number', accept: optional, refuse: ['negative'], control: 0 },
} satisfies Record<keyof Required<ClientRetryPolicy>, Case>;
const idempotency = {
  header: { skip: 'Existing HTTP token check.' },
  methods: { skip: 'Existing HTTP token and list-length checks.' },
  generateKey: fn,
} satisfies Record<keyof Required<ClientIdempotencyOptions>, Case>;
const reconnect = {
  maxAttempts: { kind: 'number', accept: optional, refuse: ['negative', 'fraction'], control: 0 },
  delayMs: { kind: 'number', accept: optional, refuse: ['negative'], control: 0 },
  maxDelayMs: { kind: 'number', accept: optional, refuse: ['negative'], control: 0 },
} satisfies Record<
  keyof Required<SseReconnectOptions> | keyof Required<RealtimeReconnectOptions>,
  Case
>;
const url = { ...http.baseUrl, message: 'url' } as const;
const reconnectCase = { kind: 'object', accept: optional, control: {} } as const;
const sse = {
  url,
  headers: { ...http.headers, accept: [...http.headers.accept, 'function'] },
  fetch: fn,
  timing: http.timing,
  signal: { skip: 'Injected abort signal.' },
  reconnect: reconnectCase,
  parse: fn,
  onEvent: { ...fn, accept: [] },
  onError: fn,
  onStateChange: fn,
} satisfies Record<keyof Required<SseClientOptions>, Case>;
const text = { kind: 'text', accept: optional, control: 'room' } as const;
const realtime = {
  url: { ...url, accept: ['function'], control: 'wss://example.test/live' },
  room: text,
  roomParameter: text,
  heartbeatPayload: text,
  webSocket: fn,
  timing: http.timing,
  signal: sse.signal,
  reconnect: reconnectCase,
  parse: fn,
  onMessage: { ...fn, accept: [] },
  onBinary: fn,
  onError: fn,
  onStateChange: fn,
} satisfies Record<keyof Required<RealtimeClientOptions>, Case>;
const codegen = {
  factoryName: { ...text, control: 'makeClient' },
  sdkImport: { ...text, control: '@setu-ts/sdk' },
  apiTypeName: { ...text, control: 'ClientApi' },
} satisfies Record<keyof Required<OpenApiCodegenOptions>, Case>;
const observed = {
  alias: { skip: 'Existing constrained alias check.' },
  fetch: { ...fn, control: () => Promise.resolve(new Response()) },
  timing: { skip: 'Existing injected clock shape and answer checks.' },
} satisfies Record<keyof Required<ObservedFetchOptions>, Case>;

const trace = {
  activeSpanContext: fn,
  activeBaggage: fn,
} satisfies Record<keyof Required<Parameters<typeof createTraceContextInterceptor>[0]>, Case>;

describe('SDK options object', () => {
  it.each(refusedValues('object'))('requires an object ($label)', ({ make }) => {
    const value = make() as never;
    void Promise.resolve(value).catch(() => {});
    expect(() => createClient(value)).toThrow(/must be/);
    expect(() => createSseClient(value)).toThrow(/must be/);
    expect(() => createRealtimeClient(value)).toThrow(/must be/);
    expect(() => createTraceContextInterceptor(value)).toThrow(/must be/);
  });
  it.each(refusedValues('object', optional))(
    'requires an object for code generation ($label)',
    ({ make }) => {
      const value = make() as never;
      void Promise.resolve(value).catch(() => {});
      expect(() => generateOpenApiClient({ openapi: '3.0.0', paths: {} }, value)).toThrow(
        /must be/,
      );
    },
  );
});

describe('SDK option values', () => {
  const httpClient = (key: string, value: unknown) => createClient({ baseUrl, [key]: value });
  checkOptions(http, httpClient);
  describe('rateLimit', () =>
    checkOptions(rate, (key, value) =>
      httpClient('rateLimit', {
        maxRequests: 1,
        windowMs: 100,
        [key]: value,
      }),
    ));
  describe('retry', () =>
    checkOptions(retry, (key, value) =>
      httpClient('retry', {
        limit: 1,
        delayMs: 0,
        [key]: value,
      }),
    ));
  describe('idempotency', () =>
    checkOptions(idempotency, (key, value) => httpClient('idempotency', { [key]: value })));
  const aborted = AbortSignal.abort();
  const sseClient = (key: string, value: unknown) =>
    createSseClient({
      url: baseUrl,
      onEvent: () => {},
      signal: aborted,
      [key]: value,
    });
  const wsClient = (key: string, value: unknown) =>
    createRealtimeClient({
      url: realtime.url.control,
      onMessage: () => {},
      signal: aborted,
      [key]: value,
    });
  describe('SSE', () => {
    checkOptions(sse, sseClient);
    checkOptions(reconnect, (key, value) => sseClient('reconnect', { [key]: value }));
  });
  describe('WebSocket', () => {
    checkOptions(realtime, wsClient);
    checkOptions(reconnect, (key, value) => wsClient('reconnect', { [key]: value }));
  });
  describe('codegen', () =>
    checkOptions(codegen, (key, value) =>
      generateOpenApiClient({ openapi: '3.0.0', paths: {} }, { [key]: value }),
    ));
  describe('trace context', () =>
    checkOptions(trace, (key, value) => createTraceContextInterceptor({ [key]: value })));
  describe('observed fetch', () =>
    checkOptions(observed, (key, value) =>
      createObservedFetch({
        alias: 'api',
        [key]: value,
      }),
    ));
});

it.each([
  ['https://elsewhere.test/data', false],
  ['//elsewhere.test/data', false],
  ['\\\\elsewhere.test/data', false],
  [' \thttps://elsewhere.test/data', false],
  ['data', true],
] as const)("keeps requests on the base URL's origin (%s)", async (path, accepted) => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  const client = createClient({ baseUrl, fetch });
  const request = client.request({ method: 'GET', path });
  if (accepted) {
    await expect(request).resolves.toMatchObject({ status: 204 });
    expect(fetch.mock.calls).toHaveLength(1);
  } else {
    await expect(request).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  }
});

it.each([
  ['token', true],
  ['  ', false],
  [null, false],
] as const)('sends a request only with a non-blank token (%s)', async (value, accepted) => {
  const fetch = vi.fn((_input: RequestInfo, _init?: RequestInit) =>
    Promise.resolve(new Response(null, { status: 204 })),
  );
  const client = createClient({
    baseUrl,
    fetch,
    requestInterceptors: [createBearerAuthInterceptor(() => Promise.resolve(value as string))],
  });
  const request = client.request({ method: 'GET', path: 'data' });
  if (accepted) {
    await request;
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe(
      'Bearer token',
    );
  } else {
    await expect(request).rejects.toThrow('non-blank string');
    expect(fetch).not.toHaveBeenCalled();
  }
});

it('requires a finite rate-limit wait before sleeping', async () => {
  const now = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(NaN);
  const sleep = vi.fn(() => Promise.reject(new Error('sleep must receive a finite duration')));
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  const client = createClient({
    baseUrl,
    fetch,
    timing: { now, sleep },
    rateLimit: { maxRequests: 1, windowMs: 100 },
  });
  await expect(client.request({ method: 'GET', path: 'data' })).resolves.toMatchObject({
    status: 204,
  });
  // A subsequent reading also makes a regressed loop terminate deterministically.
  now.mockReturnValue(100);
  await expect(client.request({ method: 'GET', path: 'data' })).rejects.toThrow(
    'Rate limit wait must be finite',
  );
  expect(sleep).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('awaits SSE parsing, and a callback rejection ends the connection and is reported', async () => {
  const transport = vi.fn(() =>
    Promise.resolve(
      new Response('data: first\n\ndata: second\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
    ),
  );
  const report = vi.fn(() => Promise.reject(new Error('reporter unavailable')));
  const deliver = vi.fn((value: string) =>
    value === 'FIRST' ? Promise.reject(new Error('event consumer unavailable')) : Promise.resolve(),
  );
  const client = createSseClient({
    url: baseUrl,
    fetch: transport,
    parse: (event) => Promise.resolve(event.data.toUpperCase()),
    onEvent: (event) => deliver(event.data as string),
    onError: report,
    reconnect: { maxAttempts: 0 },
  });
  try {
    await vi.waitFor(() => expect(client.state).toBe('closed'));
    expect(deliver.mock.calls).toEqual([['FIRST']]);
    expect(report).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledOnce();
  } finally {
    client.close();
  }
});

it.each(['file:///events', 'https://user:pass@example.test/events'])(
  'requires a credential-free HTTP endpoint for SSE',
  (url) => {
    const fetch = vi.fn(() => Promise.resolve(new Response()));
    expect(() => createSseClient({ url, fetch, onEvent: () => {} })).toThrow('url');
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(['https://example.test/socket', 'wss://user:pass@example.test/socket'])(
  'requires a credential-free WebSocket endpoint',
  (url) => {
    const factory = vi.fn((): never => {
      throw new Error('no socket');
    });
    expect(() => createRealtimeClient({ url, webSocket: factory, onMessage: () => {} })).toThrow(
      'url',
    );
    expect(factory).not.toHaveBeenCalled();
  },
);

it('serializes bigint query values and dates as ISO-8601 instants', async () => {
  const date = new Date('2026-01-01T12:00:00.000Z');
  const transport = vi.fn((_url: RequestInfo) =>
    Promise.resolve(new Response(null, { status: 204 })),
  );
  await createClient({ baseUrl, fetch: transport }).request({
    path: 'items',
    method: 'GET',
    query: { value: [12n, date] },
  });
  expect(new URL(String(transport.mock.calls[0]?.[0])).searchParams.getAll('value')).toEqual([
    '12',
    '2026-01-01T12:00:00.000Z',
  ]);
});

it('refuses an invalid Date query entry before any request', async () => {
  const transport = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  await expect(
    createClient({ baseUrl, fetch: transport }).request({
      path: 'items',
      method: 'GET',
      query: { value: new Date('not a date') },
    }),
  ).rejects.toThrow(
    'ClientRequest.query entries must be strings, numbers, booleans, bigints or dates.',
  );
  expect(transport).not.toHaveBeenCalled();
});

it.each([{}, () => 'value', Symbol('value')])(
  'refuses query entries without a supported representation',
  async (value) => {
    const transport = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    await expect(
      createClient({ baseUrl, fetch: transport }).request({
        path: 'items',
        method: 'GET',
        query: { value: value as string },
      }),
    ).rejects.toThrow('ClientRequest.query entries must');
    expect(transport).not.toHaveBeenCalled();
  },
);

it('calls generateKey on its options and fetch without a receiver', async () => {
  class KeyOptions {
    readonly #key = 'receiver-key';
    generateKey(): string {
      return this.#key;
    }
  }
  class HttpOptions {
    readonly baseUrl = baseUrl;
    readonly idempotency = new KeyOptions();
    fetch(this: unknown, _input: RequestInfo, init?: RequestInit): Promise<Response> {
      expect(this).toBeUndefined();
      expect(new Headers(init?.headers).get('Idempotency-Key')).toBe('receiver-key');
      return Promise.resolve(new Response(null, { status: 204 }));
    }
  }
  await expect(
    createClient(new HttpOptions()).request({ method: 'POST', path: 'items' }),
  ).resolves.toMatchObject({ status: 204 });
});

it('calls SSE callbacks on the supplied options', async () => {
  const calls = new Set<string>();
  class Options {
    readonly url = baseUrl;
    readonly reconnect = { maxAttempts: 0 };
    readonly #calls = calls;
    fetch(this: unknown): Promise<Response> {
      expect(this).toBeUndefined();
      calls.add('fetch');
      const headers = { 'content-type': 'text/event-stream' };
      return Promise.resolve(new Response('data: value\n\n', { headers }));
    }
    parse(): string {
      this.#calls.add('parse');
      return 'parsed';
    }
    onEvent(): Promise<void> {
      this.#calls.add('onEvent');
      return Promise.reject(new Error('event failed'));
    }
    onError(): void {
      this.#calls.add('onError');
    }
    onStateChange(): void {
      this.#calls.add('onStateChange');
    }
  }
  const client = createSseClient(new Options());
  try {
    await vi.waitFor(() => expect(client.state).toBe('closed'));
    expect(calls).toEqual(new Set(['fetch', 'parse', 'onEvent', 'onError', 'onStateChange']));
  } finally {
    client.close();
  }
});

it('resolves a relative SSE address only where a page address exists', () => {
  const create = () =>
    createSseClient({ url: '/events', signal: AbortSignal.abort(), onEvent: () => {} });
  expect(create).toThrow('url');
  vi.stubGlobal('location', { href: 'https://example.test/page' });
  try {
    expect(create).not.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  ['delay', 'delayMs'],
  ['maxDelay', 'maxDelayMs'],
])('refuses the old SDK retry key %s', (oldName, newName) => {
  const retry = { limit: 2, delayMs: 10, [oldName]: undefined };
  expect(() => createClient({ baseUrl: 'https://example.test', retry })).toThrow(
    new RegExp(`${oldName}.*${newName}`),
  );
});

it.each([
  ['timeout', 'windowMs'],
  ['resetTimeout', 'resetTimeoutMs'],
])('refuses the old SDK breaker key %s', (oldName, newName) => {
  const circuitBreaker = { threshold: 2, windowMs: 10, resetTimeoutMs: 100, [oldName]: undefined };
  expect(() => createClient({ baseUrl: 'https://example.test', circuitBreaker })).toThrow(
    new RegExp(`${oldName}.*${newName}`),
  );
});
