import { it, expect } from 'vitest';
import { webcrypto } from 'node:crypto';
import { z } from 'zod-v4';
import { withValidationMetadata } from '@setu-ts/common';
import type { IRuntimeServices, MiddlewareFunction } from '@setu-ts/common';
import { createTestContext } from '@setu-ts/testing';
import { innerRequest } from '../../src/call/inner-request.ts';
import { UnusableArgumentError } from '../../src/errors.ts';
import { tool, declaration } from '../fixtures.ts';
const runtime = { subtle: webcrypto.subtle } as unknown as IRuntimeServices;
const validate = (target: 'body' | 'query', schema: unknown) =>
  withValidationMetadata<MiddlewareFunction>(() => {}, { target, schema });
const call = {
  outer: createTestContext({
    request: {
      url: 'https://app.test/mcp',
      headers: new Headers({
        authorization: 'Bearer caller',
        'x-tenant-id': 'tenant',
        origin: 'https://app.test',
        'mcp-protocol-version': '2026',
        'Mcp-Param-test': 'bad',
        'last-event-id': 'bad',
        'idempotency-key': 'outer',
        'content-length': '123',
        'content-type': 'text/plain',
        'transfer-encoding': 'chunked',
        accept: 'text/event-stream',
        'accept-encoding': 'gzip',
        connection: 'keep-alive',
        'accept-language': 'en-IN',
        'x-custom': 'forwarded',
      }),
    },
  }),
};
it('splits URL/query/body, encodes path values and filters the full transport header table', async () => {
  const c = tool(
    {
      middleware: [
        validate('query', z.object({ q: z.string(), tags: z.array(z.string()) })),
        validate('body', z.object({ name: z.string() })),
      ],
    },
    { ...declaration, route: { method: 'POST', path: '/items/:id' }, repeatable: true },
  );
  const controller = new AbortController();
  const r = await innerRequest(
    c,
    { id: 'a/b %2F', q: 'x & y', tags: ['a', 'b'], name: 'Ada' },
    call,
    controller.signal,
    runtime,
  );
  expect(r.url).toBe('https://app.test/items/a%2Fb%20%252F?q=x+%26+y&tags=a&tags=b');
  expect(await r.json()).toEqual({ name: 'Ada' });
  expect(Object.fromEntries(r.headers)).toEqual({
    accept: 'application/json',
    'accept-language': 'en-IN',
    authorization: 'Bearer caller',
    'content-type': 'application/json',
    origin: 'https://app.test',
    'x-tenant-id': 'tenant',
    'x-custom': 'forwarded',
  });
  controller.abort();
  expect(r.signal.aborted).toBe(true);
  expect(call.outer.request.headers.get('idempotency-key')).toBe('outer');
  expect(r.headers.has('idempotency-key')).toBe(false);
});
it.each(['', '.', '..'])('refuses path %s', async (id) => {
  await expect(
    innerRequest(tool(), { id }, call, new AbortController().signal, runtime),
  ).rejects.toThrow(
    'The argument "id" cannot be used: expected text that is not empty, "." or "..".',
  );
});
it.each(['%2e%2e', '%2F', '/', 'a?b', 'a#b'])(
  'keeps path argument %s within one encoded segment',
  async (id) => {
    const r = await innerRequest(tool(), { id }, call, new AbortController().signal, runtime);
    expect(new URL(r.url).pathname).toBe('/items/' + encodeURIComponent(id));
  },
);
it.each([
  [null, 'The tool received arguments it cannot use: expected an object.'],
  [[], 'The tool received arguments it cannot use: expected an object.'],
  [{ id: 'x', extra: 1 }, 'The tool has no argument "extra".'],
  [{}, 'The argument "id" cannot be used: expected a value; it is required.'],
] as const)('refuses unusable arguments %j with %s', async (args, message) => {
  await expect(
    innerRequest(tool(), args, call, new AbortController().signal, runtime),
  ).rejects.toThrow(message);
});

it('names the error forms without a sent value', () => {
  expect(new UnusableArgumentError().message).toBe(
    'The tool received arguments it cannot use: expected an object.',
  );
  expect(new UnusableArgumentError('id', 'text, a number or a boolean').message).toBe(
    'The argument "id" cannot be used: expected text, a number or a boolean.',
  );
  expect(UnusableArgumentError.unknown('a'.repeat(70)).message).toBe(
    `The tool has no argument "${'a'.repeat(64)}".`,
  );
  expect(UnusableArgumentError.unknown('extra').message).toBe('The tool has no argument "extra".');
});

it.each([42, 2.5, true, false])('accepts path %j as text', async (id) => {
  const r = await innerRequest(tool(), { id }, call, new AbortController().signal, runtime);
  expect(new URL(r.url).pathname).toBe('/items/' + String(id));
});

it.each([
  [{ secret: 'LEAKME' }, 'LEAKME'],
  [[1, 2], ''],
  [NaN, ''],
  [Infinity, ''],
  [null, ''],
  [undefined, ''],
] as const)('refuses path value %j without naming its contents', async (id, secret) => {
  const error = await innerRequest(
    tool(),
    { id },
    call,
    new AbortController().signal,
    runtime,
  ).then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(UnusableArgumentError);
  expect((error as Error).message).toBe(
    'The argument "id" cannot be used: expected text, a number or a boolean.',
  );
  if (secret !== '') expect((error as Error).message).not.toContain(secret);
});
it('uses query scalars, sends DELETE bodies when branded, and derives branded keys', async () => {
  const middleware = [
    validate('body', z.object({ x: z.string() })),
    validate('query', z.object({ n: z.number() })),
  ];
  const c = {
    ...tool({ middleware }, { ...declaration, route: { method: 'DELETE', path: '/items/:id' } }),
    idempotent: true,
    idempotencyKeyHeader: 'Idempotency-Key',
  };
  const r = await innerRequest(
    c,
    { id: 'x', n: 2, x: 'y' },
    call,
    new AbortController().signal,
    runtime,
  );
  expect(r.url).toBe('https://app.test/items/x?n=2');
  expect(await r.json()).toEqual({ x: 'y' });
  expect(r.headers.get('idempotency-key')).toMatch(/^mcp-[A-Za-z0-9_-]{43}$/);
  const get = await innerRequest(tool(), { id: 'x' }, call, new AbortController().signal, runtime);
  expect(get.headers.has('content-type')).toBe(false);
  expect(get.body).toBeNull();
});

it('fills a final optional path parameter, or drops its segment when omitted', async () => {
  const c = tool({}, { ...declaration, route: { method: 'GET', path: '/items/:id?' } });
  const given = await innerRequest(c, { id: 'a b' }, call, new AbortController().signal, runtime);
  expect(new URL(given.url).pathname).toBe('/items/a%20b');
  const omitted = await innerRequest(c, {}, call, new AbortController().signal, runtime);
  expect(new URL(omitted.url).pathname).toBe('/items');
});

it("sends the derived key in the route's own header, replacing a caller-sent value", async () => {
  const c = {
    ...tool(
      { middleware: [validate('body', z.object({ x: z.string() }))] },
      { ...declaration, route: { method: 'PUT', path: '/items' } },
    ),
    idempotent: true,
    idempotencyKeyHeader: 'X-Request-Key',
  };
  const outer = {
    outer: createTestContext({
      request: {
        url: 'https://api.test/mcp',
        headers: new Headers({ 'x-request-key': 'caller-chosen' }),
      },
    }),
  };
  const r = await innerRequest(c, { x: 'y' }, outer, new AbortController().signal, runtime);
  expect(r.headers.get('x-request-key')).toMatch(/^mcp-/);
  expect(r.headers.get('idempotency-key')).toBeNull();
});

const queryTool = () =>
  tool({
    middleware: [
      validate(
        'query',
        z.object({ q: z.string(), tags: z.array(z.string()), n: z.number(), flag: z.boolean() }),
      ),
    ],
  });

it('leaves a null query argument out, and accepts text, numbers, booleans and lists of them', async () => {
  const r = await innerRequest(
    queryTool(),
    { id: 'x', q: null, tags: ['a', 2, true], n: 3, flag: false },
    call,
    new AbortController().signal,
    runtime,
  );
  expect(r.url).toBe('https://app.test/items/x?tags=a&tags=2&tags=true&n=3&flag=false');
  const allNull = await innerRequest(
    queryTool(),
    { id: 'x', q: null, tags: [null, null], n: 3, flag: false },
    call,
    new AbortController().signal,
    runtime,
  );
  expect(allNull.url).toBe('https://app.test/items/x?n=3&flag=false');
});

it.each([
  [{ secret: 'LEAKME' }, 'LEAKME'],
  [undefined, ''],
  [NaN, ''],
  [Infinity, ''],
  [[{ secret: 'LEAKME' }], 'LEAKME'],
  [[1, {}], ''],
  [[[1]], ''],
] as const)('refuses query value %j without naming its contents', async (q, secret) => {
  const error = await innerRequest(
    queryTool(),
    { id: 'x', q },
    call,
    new AbortController().signal,
    runtime,
  ).then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(UnusableArgumentError);
  expect((error as Error).message).toBe(
    'The argument "q" cannot be used: expected text, a number, a boolean or a list of them.',
  );
  if (secret !== '') expect((error as Error).message).not.toContain(secret);
});

it('passes body arguments on unchanged, including objects and lists', async () => {
  const c = tool(
    {
      middleware: [
        validate('body', z.object({ payload: z.object({}), list: z.array(z.number()) })),
      ],
    },
    { ...declaration, route: { method: 'POST', path: '/items' }, repeatable: true },
  );
  const r = await innerRequest(
    c,
    { payload: { nested: 'x', count: 2 }, list: [1, 2] },
    call,
    new AbortController().signal,
    runtime,
  );
  expect(await r.json()).toEqual({ payload: { nested: 'x', count: 2 }, list: [1, 2] });
});
