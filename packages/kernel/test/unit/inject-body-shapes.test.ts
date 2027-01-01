/**
 * The `inject()` body table (M95c §3.9).
 *
 * `inject()` used to JSON-stringify every non-string body, so a
 * `URLSearchParams` arrived as the two bytes `{}` and a `Uint8Array` as
 * `{"0":97,…}` — destroying the input while answering 200. Each row here
 * asserts the EXACT bytes `ctx.request.bytes()` yields and the content-type
 * default the shape carries, so the `{}`-for-everything outcome cannot return.
 *
 * The refusal rows drive the RUNTIME check the type-level union cannot
 * enforce: `InjectRequest.body` is reachable from JavaScript and from an
 * `unknown`-typed caller, so a `Date` and a class instance — each rejected by
 * the type (the `@ts-expect-error` directives below are satisfied, not unused)
 * — must still be refused by name at runtime instead of silently stringified.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import type { InjectRequest } from '../../src/application/application.ts';
import { InjectedRequest } from '../../src/application/inject-body.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const encoder = new TextEncoder();

/** A minimal application whose echo route reports the bytes it received. */
async function buildApp() {
  const runtime: IPlugin = {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext) {
      ctx.services.register(CAPABILITIES.RUNTIME, createFakeRuntime().runtime);
    },
  };

  const app = createApplication({ plugins: [runtime] });

  app.router.post('/echo', async (ctx) => {
    const bytes = await ctx.request.bytes();
    return ctx.response.json({
      length: bytes.length,
      body: new TextDecoder().decode(bytes),
      contentType: ctx.request.headers.get('content-type'),
      headers: Object.fromEntries(ctx.request.headers),
    });
  });

  // Plugins register during start(); without it the registry is empty and
  // `#handleRequest` cannot resolve the runtime. No port → no socket binds.
  await app.start();

  return app;
}

interface Echoed {
  readonly length: number;
  readonly body: string;
  readonly contentType: string | null;
  readonly headers: Record<string, string>;
}

/**
 * The happy-path table's body parameter is the PUBLISHED union itself, with no
 * cast — so narrowing `InjectRequest.body` is a compile error here rather than
 * a silently smaller surface. Before this was typed, dropping `ArrayBuffer` and
 * `Blob` from the union left `deno check` and the entire suite green: the
 * widening's REFUSALS were pinned (by the `@ts-expect-error` rows below) while
 * its ACCEPTANCES were pinned by nothing. Row 1 of this same milestone exists
 * because a type-level claim needs a type-level guard.
 */
type InjectBody = NonNullable<InjectRequest['body']>;

async function echo(body: InjectBody, headers?: Record<string, string>): Promise<Echoed> {
  const app = await buildApp();
  const res = await app.inject({
    method: 'POST',
    url: '/echo',
    ...(headers === undefined ? {} : { headers }),
    body,
  });
  expect(res.statusCode).toBe(200);
  return res.json<Echoed>();
}

// Every arm of the published union, asserted at COMPILE time. A row deleted
// from `InjectRequest.body` fails `pnpm run check` on the matching line — the
// `echo()` calls below exercise the same arms at runtime, but a test helper can
// always be re-typed, so the union's shape is pinned here independently.
const _acceptsString: InjectBody = 'a=1';
const _acceptsBytes: InjectBody = new Uint8Array([1]);
const _acceptsArrayBuffer: InjectBody = new ArrayBuffer(1);
const _acceptsBlob: InjectBody = new Blob([new Uint8Array([1])]);
const _acceptsSearchParams: InjectBody = new URLSearchParams('a=1');
const _acceptsPlainObject: InjectBody = { a: 1 };
void [
  _acceptsString,
  _acceptsBytes,
  _acceptsArrayBuffer,
  _acceptsBlob,
  _acceptsSearchParams,
  _acceptsPlainObject,
];

describe('inject() carries each documented body shape', () => {
  it('carries a string verbatim, as text unless the caller names a type', async () => {
    const echoed = await echo('a=1&b=2');
    expect(echoed.body).toBe('a=1&b=2');
    expect(echoed.length).toBe(7);
    expect(echoed.contentType).toBe('text/plain;charset=UTF-8');
  });

  it('serialises a plain object as JSON — unchanged', async () => {
    const echoed = await echo({ hello: 'world', n: 2 });
    expect(echoed.body).toBe('{"hello":"world","n":2}');
    expect(echoed.contentType).toBe('application/json');
  });

  it('serialises a URLSearchParams with its own toString() and defaults urlencoded', async () => {
    const echoed = await echo(
      new URLSearchParams([
        ['a', '1'],
        ['b', '2'],
      ]),
    );
    expect(echoed.body).toBe('a=1&b=2');
    expect(echoed.contentType).toBe('application/x-www-form-urlencoded');
  });

  it('carries a Uint8Array verbatim with NO content-type default', async () => {
    const bytes = encoder.encode('hello-bytes');
    const echoed = await echo(bytes);
    expect(echoed.body).toBe('hello-bytes');
    expect(echoed.length).toBe(bytes.length);
    expect(echoed.contentType).toBe(null);
  });

  it('carries an ArrayBuffer verbatim with NO content-type default', async () => {
    const echoed = await echo(encoder.encode('ab-bytes').buffer);
    expect(echoed.body).toBe('ab-bytes');
    expect(echoed.contentType).toBe(null);
  });

  it('carries a typeless Blob verbatim with NO content-type default', async () => {
    const echoed = await echo(new Blob([encoder.encode('blob-bytes')]));
    expect(echoed.body).toBe('blob-bytes');
    expect(echoed.contentType).toBe(null);
  });

  it('defaults a typed Blob content type from blob.type, as the platform does (M99c V7-1)', async () => {
    // `new Request(url, { body: blob })` sets the header from `blob.type` —
    // the caller HAS said what the bytes are, so `inject()` now says it too.
    const echoed = await echo(new Blob([encoder.encode('PNG-DATA')], { type: 'image/png' }));
    expect(echoed.body).toBe('PNG-DATA');
    expect(echoed.contentType).toBe('image/png');
  });

  it('lets an explicit header beat a typed Blob own type (M99c §3.4)', async () => {
    const echoed = await echo(new Blob([encoder.encode('x')], { type: 'image/png' }), {
      'content-type': 'multipart/form-data; boundary=m99c',
    });
    expect(echoed.contentType).toBe('multipart/form-data; boundary=m99c');
  });

  it('lets an explicitly supplied content type win over every default', async () => {
    const echoed = await echo(encoder.encode('x'), {
      'content-type': 'multipart/form-data; boundary=m95c',
    });
    expect(echoed.body).toBe('x');
    expect(echoed.contentType).toBe('multipart/form-data; boundary=m95c');
  });
});

describe("inject() copies a byte body rather than aliasing the caller's", () => {
  it('does not let a handler that mutates bytes() corrupt the array it was passed', async () => {
    const app = await buildApp();
    const fixture = encoder.encode('abc');

    app.router.post('/mutate', async (ctx) => {
      const bytes = await ctx.request.bytes();
      bytes[0] = 0x5a;
      return ctx.response.json({ seen: new TextDecoder().decode(bytes) });
    });

    const first = await app.inject({ method: 'POST', url: '/mutate', body: fixture });
    expect(first.json<{ seen: string }>().seen).toBe('Zbc');
    // The caller's fixture is untouched, so reusing it in a second request
    // carries none of the first request's mutation.
    expect(new TextDecoder().decode(fixture)).toBe('abc');

    const second = await app.inject({ method: 'POST', url: '/mutate', body: fixture });
    expect(second.json<{ seen: string }>().seen).toBe('Zbc');
  });

  it('does not alias an ArrayBuffer body either — new Uint8Array(buffer) is a view', async () => {
    const app = await buildApp();
    const buffer = encoder.encode('abc').buffer;

    app.router.post('/mutate-ab', async (ctx) => {
      (await ctx.request.bytes())[0] = 0x5a;
      return ctx.response.json({ ok: true });
    });

    await app.inject({ method: 'POST', url: '/mutate-ab', body: buffer });
    expect(new TextDecoder().decode(new Uint8Array(buffer))).toBe('abc');
  });
});

describe('inject() refuses every shape outside the union — by name', () => {
  it('refuses a Date, which the old path silently stringified to "{}"', async () => {
    const app = await buildApp();
    await expect(
      app.inject({
        method: 'POST',
        url: '/echo',
        // @ts-expect-error M95c: the TYPE refuses a Date; this row drives the RUNTIME refusal a JavaScript caller reaches.
        body: new Date(),
      }),
    ).rejects.toThrow(/received Date/);
  });

  it('refuses a class instance, naming its class', async () => {
    class Widget {
      value = 1;
    }
    const app = await buildApp();
    await expect(
      app.inject({
        method: 'POST',
        url: '/echo',
        // @ts-expect-error M95c: the TYPE refuses a class instance; this row drives the RUNTIME refusal.
        body: new Widget(),
      }),
    ).rejects.toThrow(/received Widget/);
  });

  it('refuses an array, which the old path destroyed as a JSON object', async () => {
    const app = await buildApp();
    await expect(
      app.inject({
        method: 'POST',
        url: '/echo',
        // @ts-expect-error M95c: the TYPE refuses an array; this row drives the RUNTIME refusal.
        body: [1, 2, 3],
      }),
    ).rejects.toThrow(TypeError);
  });

  it('refuses a bare number, closing the silent JSON.stringify path for primitives', async () => {
    const app = await buildApp();
    await expect(
      app.inject({
        method: 'POST',
        url: '/echo',
        // @ts-expect-error M95c: a number was never a documented body; the old path stringified it anyway.
        body: 42,
      }),
    ).rejects.toThrow(/received number/);
  });
});

describe('inject() never mutates the caller-supplied Headers', () => {
  it('leaves a reused Headers instance clean, so the next body gets its OWN default', async () => {
    const app = await buildApp();
    // ONE Headers instance reused across two requests — ordinary in a test
    // that hoists its auth header into a shared fixture.
    const shared = new Headers({ 'x-api-key': 'k' });

    const json = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: shared,
      body: { a: 1 },
    });
    expect(json.json<Echoed>().contentType).toBe('application/json');
    // The caller's object is untouched: `inject()` defaulted onto its COPY.
    expect(shared.has('content-type')).toBe(false);

    // Without the copy the first request's `application/json` stuck to
    // `shared`, `!headers.has('content-type')` then declined to set the form
    // default, and this urlencoded body arrived as JSON.
    const form = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: shared,
      body: new URLSearchParams({ a: '1' }),
    });
    expect(form.json<Echoed>().contentType).toBe('application/x-www-form-urlencoded');

    // The same leak reached the M99c Blob default, which is how it was found.
    const blob = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: shared,
      body: new Blob([encoder.encode('PNG')], { type: 'image/png' }),
    });
    expect(blob.json<Echoed>().contentType).toBe('image/png');
    expect(shared.has('content-type')).toBe(false);
  });

  it('still honours an explicit content-type carried on a Headers instance', async () => {
    const app = await buildApp();
    const explicit = new Headers({ 'content-type': 'application/vnd.setu+json' });
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: explicit,
      body: { a: 1 },
    });
    expect(res.json<Echoed>().contentType).toBe('application/vnd.setu+json');
  });

  it('carries every header the caller set, so copying loses nothing', async () => {
    const app = await buildApp();
    // Including a repeated name, which `Headers` combines rather than drops —
    // a copy built the wrong way would keep only one of the two values.
    const many = new Headers([
      ['x-api-key', 'k'],
      ['accept-language', 'en'],
      ['accept-language', 'fr'],
    ]);
    const res = await app.inject({ method: 'POST', url: '/echo', headers: many, body: 'x' });
    expect(res.statusCode).toBe(200);
    const echoed = res.json<Echoed>();
    expect(echoed.headers['x-api-key']).toBe('k');
    expect(echoed.headers['accept-language']).toBe('en, fr');
    expect(echoed.contentType).toBe('text/plain;charset=UTF-8');
  });
});

describe('InjectedRequest', () => {
  it('reads an absent body as empty text, empty bytes and an empty JSON object', async () => {
    const request = new InjectedRequest(
      'GET',
      'http://localhost/a/b?x=1',
      new Headers(),
      undefined,
      undefined,
      undefined,
    );
    expect(request.path).toBe('/a/b');
    expect(await request.text()).toBe('');
    expect(await request.bytes()).toEqual(new Uint8Array(0));
    expect(await request.json()).toEqual({});
    expect(Object.hasOwn(request, 'ip')).toBe(false);
    expect(Object.hasOwn(request, 'raw')).toBe(false);
  });

  it('parses an absent form body once and returns the same promise again', async () => {
    const request = new InjectedRequest(
      'POST',
      'http://localhost/',
      new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),
      undefined,
      '192.0.2.9',
      new Request('http://localhost/'),
    );
    const first = request.formData();
    expect(request.formData()).toBe(first);
    expect(await first).toBeDefined();
    expect(request.ip).toBe('192.0.2.9');
    expect(request.raw).toBeInstanceOf(Request);
  });
});
