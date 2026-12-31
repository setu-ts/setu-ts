import { describe, expect, it } from 'vitest';
import { _getDefaults, createTestContext, MockResponse } from '../../src/mock-context.ts';
import { MockServiceRegistry } from '../../src/mock-registry.ts';
import {
  httpStatusHintOf,
  MalformedRequestBodyError,
  UnsupportedFormEncodingError,
} from '@setu-ts/common';
import type {
  FormBody,
  IRequestContext,
  IRuntimeServices,
  IServiceRegistry,
} from '@setu-ts/common';

// Build a runtime fake where every accessor is verified individually.
// This covers all DEFAULT_TEST_RUNTIME accessors plus any injected runtime.

describe('createTestContext', () => {
  it('returns context with default id from test runtime', () => {
    const ctx = createTestContext();
    expect(ctx.id).toBe('test-ctx');
  });

  it('honours the request identity single-write contract', () => {
    const ctx = createTestContext();
    ctx.request.user = { id: 'first', roles: [] };
    expect(() => {
      ctx.request.user = { id: 'second', roles: [] };
    }).toThrow('ctx.request.user has already been set');
  });

  it('treats a seeded request identity as already written', () => {
    const ctx = createTestContext({ request: { user: { id: 'seeded', roles: [] } } });
    expect(ctx.request.user?.id).toBe('seeded');
    expect(() => {
      ctx.request.user = { id: 'later', roles: [] };
    }).toThrow('ctx.request.user has already been set');
  });

  it('guards identity on the mock request prototype, with no own identity property', () => {
    const ctx = createTestContext({
      request: { user: { id: 'seeded', roles: [] }, tenant: { id: 't', name: 'T' }, locale: 'fr' },
    });
    expect(
      ['user', 'tenant', 'locale'].filter((field) => Object.hasOwn(ctx.request, field)),
    ).toEqual([]);
    expect(ctx.request.tenant?.id).toBe('t');
    expect(ctx.request.locale).toBe('fr');
    expect(() => {
      ctx.request.locale = 'de';
    }).toThrow('ctx.request.locale has already been set');
  });

  it('reads every query value under one name, from the URL or the given query', () => {
    const fromUrl = createTestContext({ request: { url: 'http://localhost/x?tag=a&tag=b' } });
    expect(fromUrl.queries?.('tag')).toEqual(['a', 'b']);
    expect(fromUrl.query).toEqual({ tag: 'b' });
    expect(fromUrl.queries?.('none')).toEqual([]);
    const given = createTestContext({ query: { tag: 'c' } });
    expect(given.queries?.('tag')).toEqual(['c']);
  });

  it('default startTime is 0 (not Date.now())', () => {
    const ctx = createTestContext();
    expect(ctx.startTime).toBe(0);
    expect(ctx.startTime).toBeLessThan(10000);
  });

  it('signal defaults to a live AbortSignal', () => {
    const ctx = createTestContext();
    expect(ctx.signal).toBeInstanceOf(AbortSignal);
    expect(ctx.signal?.aborted).toBe(false);
  });

  it('services defaults to MockServiceRegistry', () => {
    const ctx = createTestContext();
    expect(ctx.services).toBeInstanceOf(MockServiceRegistry);
  });

  it('response defaults to MockResponse', () => {
    const ctx = createTestContext();
    expect(ctx.response).toBeInstanceOf(MockResponse);
  });

  it('params defaults to empty object', () => {
    const ctx = createTestContext();
    expect(ctx.params).toEqual({});
  });

  it('state defaults to Map', () => {
    const ctx = createTestContext();
    expect(ctx.state).toBeInstanceOf(Map);
  });

  it('query defaults to parsed from request URL search params', () => {
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/?foo=bar&baz=qux' },
    });
    expect(ctx.query).toEqual({ foo: 'bar', baz: 'qux' });
  });

  it('query can be overridden', () => {
    const ctx = createTestContext({ query: { custom: 'value' } });
    expect(ctx.query).toEqual({ custom: 'value' });
  });

  it('startTime precedence: default 0', () => {
    const ctx = createTestContext();
    expect(ctx.startTime).toBe(0);
  });

  it('startTime precedence: runtime.hrtime() when only runtime passed', () => {
    const runtime: IRuntimeServices = {
      platform: () => 'deno' as const,
      version: () => '1.0',
      hostname: () => 'local',
      uuid: () => 'r-uuid',
      randomBytes: () => new Uint8Array(0),
      subtle: null as unknown as SubtleCrypto,
      now: () => 0,
      hrtime: () => 42,
      setTimeout: () => 0 as unknown as ReturnType<IRuntimeServices['setTimeout']>,
      clearTimeout: () => {},
      setInterval: () => 0 as unknown as ReturnType<IRuntimeServices['setInterval']>,
      clearInterval: () => {},
      env: {} as Readonly<Record<string, string | undefined>>,
      exit: () => {
        throw new Error('exit');
      },
    };
    const ctx = createTestContext({ runtime });
    expect(ctx.startTime).toBe(42);
  });

  it('startTime precedence: direct override wins over runtime.hrtime()', () => {
    const runtime: IRuntimeServices = {
      platform: () => 'deno' as const,
      version: () => '1.0',
      hostname: () => 'local',
      uuid: () => 'r-uuid',
      randomBytes: () => new Uint8Array(0),
      subtle: null as unknown as SubtleCrypto,
      now: () => 0,
      hrtime: () => 42,
      setTimeout: () => 0 as unknown as ReturnType<IRuntimeServices['setTimeout']>,
      clearTimeout: () => {},
      setInterval: () => 0 as unknown as ReturnType<IRuntimeServices['setInterval']>,
      clearInterval: () => {},
      env: {} as Readonly<Record<string, string | undefined>>,
      exit: () => {
        throw new Error('exit');
      },
    };
    const ctx = createTestContext({ startTime: 7, runtime });
    expect(ctx.startTime).toBe(7);
  });

  it('runtime.uuid() sets context id', () => {
    const runtime: IRuntimeServices = {
      platform: () => 'deno' as const,
      version: () => '1.0',
      hostname: () => 'local',
      uuid: () => 'custom-uuid',
      randomBytes: () => new Uint8Array(0),
      subtle: null as unknown as SubtleCrypto,
      now: () => 0,
      hrtime: () => 0,
      setTimeout: () => 0 as unknown as ReturnType<IRuntimeServices['setTimeout']>,
      clearTimeout: () => {},
      setInterval: () => 0 as unknown as ReturnType<IRuntimeServices['setInterval']>,
      clearInterval: () => {},
      env: {} as Readonly<Record<string, string | undefined>>,
      exit: () => {
        throw new Error('exit');
      },
    };
    const ctx = createTestContext({ runtime });
    expect(ctx.id).toBe('custom-uuid');
  });

  it('signal override is honored', () => {
    const controller = new AbortController();
    const ctx = createTestContext({ signal: controller.signal });
    expect(ctx.signal).toBe(controller.signal);
  });

  it('MockRequest body readers parse the provided body', async () => {
    const ctx = createTestContext({ body: JSON.stringify({ key: 'val' }) });
    expect((await ctx.request.json<{ key: string }>()).key).toBe('val');
    expect(await ctx.request.text()).toBe('{"key":"val"}');
  });

  it('MockRequest.bytes() reads body as bytes', async () => {
    const ctx = createTestContext({ body: 'hello' });
    expect(await ctx.request.bytes()).toEqual(new TextEncoder().encode('hello'));
  });

  it('MockRequest.bytes() serializes a non-string body instead of dropping it', async () => {
    const ctx = createTestContext({ body: 42 });
    expect(await ctx.request.bytes()).toEqual(new TextEncoder().encode('42'));
  });

  // All three readers must agree about what the request carries. Deriving each
  // from the raw value independently previously let an object body answer
  // json() correctly while text() returned '' and bytes() returned 0 bytes —
  // a middleware reading text() and parsing it got a SyntaxError on a request
  // whose json() worked fine.
  it('MockRequest json()/text()/bytes() agree on an object body', async () => {
    const ctx = createTestContext({ body: { a: 1 } });
    expect(await ctx.request.json()).toEqual({ a: 1 });
    expect(await ctx.request.text()).toBe('{"a":1}');
    expect(await ctx.request.bytes()).toEqual(new TextEncoder().encode('{"a":1}'));
    // The round-trip a handler would actually perform.
    expect(JSON.parse(await ctx.request.text())).toEqual({ a: 1 });
  });

  it('MockRequest json()/text()/bytes() agree on an array body', async () => {
    const ctx = createTestContext({ body: [1, 2] });
    expect(await ctx.request.json()).toEqual([1, 2]);
    expect(await ctx.request.text()).toBe('[1,2]');
    expect(await ctx.request.bytes()).toEqual(new TextEncoder().encode('[1,2]'));
  });

  it('MockRequest with no body reads as empty text, empty bytes, empty json object', async () => {
    const ctx = createTestContext();
    expect(await ctx.request.text()).toBe('');
    expect(await ctx.request.bytes()).toEqual(new Uint8Array(0));
    expect(await ctx.request.json()).toEqual({});
  });

  // X37-1 (M90f): the double must reject a malformed body with the same
  // `400`-branded class the served path and `inject()` reject with — a
  // double that matched the real producers in success but not in failure
  // would let a suite prove the opposite of production.
  it('MockRequest.json() rejects a malformed body with the 400-branded class', async () => {
    const ctx = createTestContext({ body: '{not-json' });
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = ctx.request.json();
    }).not.toThrow();
    try {
      await pending;
      throw new Error('json() should have rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(MalformedRequestBodyError);
      const hint = httpStatusHintOf(error);
      expect(hint?.status).toBe(400);
      expect((error as MalformedRequestBodyError).cause).toBeInstanceOf(SyntaxError);
    }
  });

  it('request.path defaults to pathname from url', () => {
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/foo/bar?x=1' },
    });
    expect(ctx.request.path).toBe('/foo/bar');
  });

  it('request.path can be overridden', () => {
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/', path: '/custom' },
    });
    expect(ctx.request.path).toBe('/custom');
  });

  it('context with explicit services uses provided registry', () => {
    const customRegistry = new MockServiceRegistry();
    customRegistry.register('token', { test: true });
    const ctx = createTestContext({ services: customRegistry });
    expect(ctx.services).toBe(customRegistry);
    expect(ctx.services.get('token')).toEqual({ test: true });
  });

  // `services` is typed as the IServiceRegistry INTERFACE, so a test may pass
  // any implementation — a custom fake, or a real kernel registry from a
  // started app. Typing it as the concrete MockServiceRegistry would reject
  // both at compile time.
  it('context accepts any IServiceRegistry implementation, not just MockServiceRegistry', () => {
    const calls: string[] = [];
    const custom: IServiceRegistry = {
      register: () => {},
      registerFactory: () => {},
      get: <T extends object>(token: string): T => {
        calls.push(token);
        return { custom: true } as unknown as T;
      },
      getAll: () => [],
      has: () => true,
      unregister: () => true,
    };
    const ctx = createTestContext({ services: custom });
    expect(ctx.services).toBe(custom);
    expect(ctx.services.get('anything')).toEqual({ custom: true });
    expect(calls).toEqual(['anything']);
  });

  it('context with explicit response uses provided response', () => {
    const customResp = new MockResponse();
    const ctx = createTestContext({ response: customResp });
    expect(ctx.response).toBe(customResp);
  });

  it('context with explicit params uses provided params', () => {
    const ctx = createTestContext({ params: { id: '42' } });
    expect(ctx.params).toEqual({ id: '42' });
  });

  it('context with explicit state uses provided map', () => {
    const customState = new Map<string, unknown>();
    customState.set('key', 'value');
    const ctx = createTestContext({ state: customState });
    expect(ctx.state).toBe(customState);
    expect(ctx.state.get('key')).toBe('value');
  });

  it('context with body as object returns it via json()', async () => {
    const ctx = createTestContext({ body: { typed: true } });
    expect((await ctx.request.json<{ typed: boolean }>()).typed).toBe(true);
  });

  it('context with headers in request uses provided headers', () => {
    const customHeaders = new Headers();
    customHeaders.set('X-Custom', 'value');
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/', headers: customHeaders },
    });
    expect(ctx.request.headers.get('X-Custom')).toBe('value');
  });

  it('default runtime accessors: platform, version, hostname, now, randomBytes', () => {
    // Create a context and verify all runtime-accessed fields work.
    // This implicitly exercises DEFAULT_TEST_RUNTIME's uuid and hrtime.
    const ctx = createTestContext();
    expect(ctx.id).toBe('test-ctx');
    expect(ctx.startTime).toBe(0);
  });

  it('all DEFAULT_TEST_RUNTIME accessors return expected defaults', async () => {
    const defaults = _getDefaults();
    // Verify every accessor on DEFAULT_TEST_RUNTIME directly.
    expect(defaults.platform()).toBe('deno');
    expect(defaults.version()).toBe('0.0.0');
    expect(defaults.hostname()).toBe('localhost');
    expect(defaults.uuid()).toBe('test-ctx');
    // randomBytes honors its length contract — a fake that returns fewer
    // bytes than asked silently starves code deriving a token or IV from it.
    const rb = defaults.randomBytes(4);
    expect(rb).toBeInstanceOf(Uint8Array);
    expect(rb.length).toBe(4);
    expect(defaults.randomBytes(0).length).toBe(0);
    expect(defaults.now()).toBe(0);
    expect(defaults.hrtime()).toBe(0);

    // subtle is an object, not null: a missing method reads as undefined
    // rather than throwing on property access.
    expect(typeof defaults.subtle).toBe('object');
    expect(defaults.subtle).not.toBe(null);

    // env is a plain Record, not a Map — Object.keys/spread must work on it,
    // which they silently do not for a Map cast to Record.
    expect(Object.keys(defaults.env)).toEqual([]);
    expect({ ...defaults.env }).toEqual({});

    // Timers are INERT no-ops: they hand back a handle but never arm anything,
    // so a callback can never fire after the test that created it finished.
    let fired = false;
    const timerHandle = defaults.setTimeout(() => {
      fired = true;
    }, 0);
    const intervalHandle = defaults.setInterval(() => {
      fired = true;
    }, 0);
    expect(timerHandle).toBeDefined();
    expect(intervalHandle).toBeDefined();
    // Clearing an inert handle is a total function — never throws.
    defaults.clearTimeout(timerHandle);
    defaults.clearInterval(intervalHandle);
    // Yield past a real 0ms timer's turn; nothing should have run.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fired).toBe(false);

    // exit throws
    let exited = false;
    try {
      defaults.exit();
    } catch {
      exited = true;
    }
    expect(exited).toBe(true);
  });
});

describe('MockResponse', () => {
  it.each([
    ['json', (response: MockResponse) => response.json({ ok: true }), '{"ok":true}'],
    ['text', (response: MockResponse) => response.text('replacement'), 'replacement'],
    ['html', (response: MockResponse) => response.html('<p>replacement</p>'), '<p>replacement</p>'],
    [
      'send',
      (response: MockResponse) => response.send(new Uint8Array([7, 8])),
      new Uint8Array([7, 8]),
    ],
    ['redirect', (response: MockResponse) => response.redirect('/replacement'), null],
  ] as const)(
    '%s replaces a stream, clears trailers, and cancels once',
    (_name, terminal, body) => {
      let cancelCalls = 0;
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelCalls++;
        },
      });
      const response = new MockResponse();
      response.stream(stream, { trailers: Promise.resolve(new Headers({ 'x-end': 'yes' })) });

      terminal(response);

      const snapshot = response.snapshot();
      expect(snapshot.streaming).toBe(false);
      expect(snapshot.body).toEqual(body);
      expect('trailers' in snapshot).toBe(false);
      expect(cancelCalls).toBe(1);
    },
  );

  it('does not wait for a replaced stream cancellation that never settles', () => {
    const response = new MockResponse();
    response.stream(new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>(() => {}) }));

    expect(() => response.text('ready')).not.toThrow();
    expect(response.snapshot().streaming).toBe(false);
    expect(response.snapshot().body).toBe('ready');
  });

  it('observes but ignores a replaced stream cancellation rejection', async () => {
    const response = new MockResponse();
    response.stream(
      new ReadableStream<Uint8Array>({ cancel: () => Promise.reject(new Error('cancel failed')) }),
    );

    expect(() => response.send(new Uint8Array([1]))).not.toThrow();
    await Promise.resolve();
    expect(response.snapshot().streaming).toBe(false);
    expect(response.snapshot().body).toEqual(new Uint8Array([1]));
  });

  it('json() sets ended=true and snapshot body', () => {
    const resp = new MockResponse();
    resp.json({ x: 1 });
    expect(resp.ended).toBe(true);
    const snap = resp.snapshot();
    expect(snap.streaming).toBe(false);
    expect(snap.status).toBe(200);
    expect(snap.body).toBe('{"x":1}');
  });

  it('stream() sets streaming: true in snapshot', () => {
    const resp = new MockResponse();
    const stream = new ReadableStream<Uint8Array>();
    resp.stream(stream);
    expect(resp.ended).toBe(true);
    const snap = resp.snapshot();
    expect(snap.streaming).toBe(true);
    expect(snap.body).toBe(stream);
  });

  it('header() overwrites existing value', () => {
    const resp = new MockResponse();
    resp.header('x-test', 'a').header('x-test', 'b');
    expect(resp.snapshot().headers.get('x-test')).toBe('b');
  });

  it('appendHeader() appends value', () => {
    const resp = new MockResponse();
    resp.appendHeader('x-multi', 'a').appendHeader('x-multi', 'b');
    expect(resp.snapshot().headers.get('x-multi')).toContain('a');
  });

  it('redirect() sets Location header and ended', () => {
    const resp = new MockResponse();
    resp.redirect('/new-path', 301);
    expect(resp.ended).toBe(true);
    expect(resp.snapshot().status).toBe(301);
    expect(resp.snapshot().headers.get('Location')).toBe('/new-path');
  });

  it('redirect() encodes the location as the kernel does', () => {
    const resp = new MockResponse();
    resp.redirect('/\u4e2d\r\nx-injected: 1');
    const headers = resp.snapshot().headers;
    expect(headers.get('Location')).toBe('/%E4%B8%AD%0D%0Ax-injected:%201');
    expect(headers.has('x-injected')).toBe(false);
  });

  it('send() sets ended', () => {
    const resp = new MockResponse();
    resp.send(new Uint8Array([1, 2, 3]));
    expect(resp.ended).toBe(true);
  });

  it('text() sets ended', () => {
    const resp = new MockResponse();
    resp.text('hello');
    expect(resp.ended).toBe(true);
  });

  it('html() sets ended, body, and the html content-type', () => {
    const resp = new MockResponse();
    const result = resp.html('<h1>hello</h1>');
    expect(result.__handlerResult).toBe(true);
    expect(resp.ended).toBe(true);
    const snap = resp.snapshot();
    expect(snap.body).toBe('<h1>hello</h1>');
    expect(snap.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });

  it('status() chains and updates snapshot', () => {
    const resp = new MockResponse();
    resp.status(404);
    expect(resp.snapshot().status).toBe(404);
    expect(resp.ended).toBe(false);
  });

  it('snapshot status defaults to 200', () => {
    const resp = new MockResponse();
    expect(resp.snapshot().status).toBe(200);
  });

  it('snapshot headers are empty by default', () => {
    const resp = new MockResponse();
    expect(resp.snapshot().headers.get('x-fake')).toBeNull();
  });

  it('snapshot body is null by default', () => {
    const resp = new MockResponse();
    expect(resp.snapshot().body).toBeNull();
  });

  it('redirect with default status sets 302', () => {
    const resp = new MockResponse();
    resp.redirect('/new-path');
    expect(resp.snapshot().status).toBe(302);
  });

  it('send without argument sets body to null', () => {
    const resp = new MockResponse();
    resp.send();
    expect(resp.snapshot().body).toBeNull();
  });

  // --- P1-1 content-type fidelity ---

  it('json() sets content-type application/json; charset=utf-8', () => {
    const resp = new MockResponse();
    resp.json({ x: 1 });
    expect(resp.snapshot().headers.get('content-type')).toBe('application/json; charset=utf-8');
  });

  it('text() sets content-type text/plain; charset=utf-8', () => {
    const resp = new MockResponse();
    resp.text('hello');
    expect(resp.snapshot().headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });

  it('send(Uint8Array) sets content-type application/octet-stream when not previously set', () => {
    const resp = new MockResponse();
    resp.send(new Uint8Array([1, 2, 3]));
    expect(resp.snapshot().headers.get('content-type')).toBe('application/octet-stream');
  });

  it('send() does NOT override content-type when already set', () => {
    const resp = new MockResponse();
    resp.header('content-type', 'custom/type');
    resp.send(new Uint8Array([1, 2, 3]));
    expect(resp.snapshot().headers.get('content-type')).toBe('custom/type');
  });

  it('redirect() clears a prior body', () => {
    const resp = new MockResponse();
    resp.json({ x: 1 });
    expect(resp.snapshot().body).toBe('{"x":1}');
    resp.redirect('/new-path');
    expect(resp.snapshot().body).toBeNull();
  });

  // --- P1-2 ip/user/tenant propagation ---

  it('createTestContext propagates ip from request override', () => {
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/', ip: '1.2.3.4' },
    });
    expect(ctx.request.ip).toBe('1.2.3.4');
  });

  it('createTestContext propagates user from request override', () => {
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/', user: { name: 'alice' } as never },
    });
    expect((ctx.request as unknown as Record<string, unknown>).user).toEqual({ name: 'alice' });
  });

  it('createTestContext propagates tenant from request override', () => {
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/', tenant: { id: 't1' } as never },
    });
    expect((ctx.request as unknown as Record<string, unknown>).tenant).toEqual({ id: 't1' });
  });

  it('createTestContext propagates locale and seals it as the kernel does (M103)', () => {
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/', locale: 'de' },
    });
    expect(ctx.request.locale).toBe('de');
    // A seeded locale is the first write, exactly as on a kernel request.
    expect(() => {
      ctx.request.locale = 'fr';
    }).toThrow('ctx.request.locale has already been set');
  });

  it('createTestContext leaves locale absent when not seeded', () => {
    const ctx = createTestContext();
    expect(ctx.request.locale).toBeUndefined();
  });

  // --- P1-1: request.signal propagation to ctx.signal ---

  it('options.request.signal propagates to ctx.signal', () => {
    const controller = new AbortController();
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/', signal: controller.signal },
    });
    expect(ctx.signal).toBe(controller.signal);
  });

  it('aborting options.request.signal is observable on ctx.signal', async () => {
    const controller = new AbortController();
    const ctx = createTestContext({
      request: { method: 'GET', url: 'http://localhost/', signal: controller.signal },
    });
    let aborted = false;
    ctx.signal?.addEventListener('abort', () => {
      aborted = true;
    });
    controller.abort();
    // Give the event loop a tick to fire the abort event
    await Promise.resolve();
    expect(aborted).toBe(true);
    expect(ctx.signal?.aborted).toBe(true);
  });

  it('top-level options.signal is used when options.request.signal is absent', () => {
    const controller = new AbortController();
    const ctx = createTestContext({ signal: controller.signal });
    expect(ctx.signal).toBe(controller.signal);
  });

  // --- P1-2: Uint8Array body readers (bytes() and text()) ---

  it('MockRequest.bytes() returns Uint8Array body directly', async () => {
    const raw = new Uint8Array([72, 101, 108, 108, 111]); // "Hello"
    const ctx = createTestContext({ body: raw });
    const result = await ctx.request.bytes();
    expect(result).toBe(raw);
  });

  it('MockRequest.text() decodes Uint8Array body as UTF-8', async () => {
    const raw = new TextEncoder().encode('Hello world');
    const ctx = createTestContext({ body: raw });
    expect(await ctx.request.text()).toBe('Hello world');
  });

  it('MockRequest.json() still works with object body', async () => {
    const obj = { key: 'val' };
    const ctx = createTestContext({ body: obj });
    expect(await ctx.request.json<{ key: string }>()).toEqual(obj);
  });

  // --- M94b: MockRequest.formData() ---

  /** Reads the form; the mock ALWAYS provides the accessor (the guard keeps
   * the optional member's type honest without a non-null assertion). */
  function readForm(ctx: IRequestContext): Promise<FormBody> {
    const read = ctx.request.formData;
    if (read === undefined) {
      return Promise.reject(new Error('MockRequest must provide formData()'));
    }
    return read.call(ctx.request);
  }

  it('MockRequest.formData() reads a urlencoded string body with web semantics', async () => {
    const ctx = createTestContext({ body: 'a=1&b=&a=2' });
    ctx.request.headers.set('content-type', 'application/x-www-form-urlencoded');
    const form = await readForm(ctx);
    expect(form.get('a')).toBe('1');
    expect(form.getAll('a')).toEqual(['1', '2']);
    expect(form.get('b')).toBe('');
  });

  it('MockRequest.formData() reads a Uint8Array multipart body', async () => {
    const body = new TextEncoder().encode(
      '--fb\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n' +
        'Content-Type: application/octet-stream\r\n\r\nDATA\r\n--fb--\r\n',
    );
    const ctx = createTestContext({ body });
    ctx.request.headers.set('content-type', 'multipart/form-data; boundary=fb');
    const form = await readForm(ctx);
    expect(form.get('file')).toEqual({
      filename: 'a.bin',
      mimeType: 'application/octet-stream',
      data: new TextEncoder().encode('DATA'),
    });
  });

  it('MockRequest.formData() memoizes: two awaits return the same reference', async () => {
    const ctx = createTestContext({ body: 'a=1' });
    ctx.request.headers.set('content-type', 'application/x-www-form-urlencoded');
    const [first, second] = await Promise.all([readForm(ctx), readForm(ctx)]);
    expect(first).toBe(second);
  });

  it('MockRequest.formData() rejects a non-form content-type with the 415-branded error', async () => {
    const ctx = createTestContext({ body: '{"a":1}' });
    ctx.request.headers.set('content-type', 'application/json');
    await expect(readForm(ctx)).rejects.toThrow(UnsupportedFormEncodingError);
    let thrown: unknown;
    try {
      await readForm(ctx);
    } catch (error) {
      thrown = error;
    }
    expect(httpStatusHintOf(thrown)?.status).toBe(415);
  });

  it('MockResponse.setHeaders sets each entry as header() would', () => {
    const ctx = createTestContext();
    ctx.response.setHeaders({ 'X-One': '1', 'x-two': '2' });
    const headers = ctx.response.snapshot().headers;
    expect(headers.get('x-one')).toBe('1');
    expect(headers.get('x-two')).toBe('2');
  });
});

describe('MockResponse stream trailers (M139b)', () => {
  it('records trailers on the streaming snapshot and omits the key without them', async () => {
    const trailers = Promise.resolve(new Headers({ 'grpc-status': '0' }));
    const withTrailers = new MockResponse();
    withTrailers.stream(new ReadableStream<Uint8Array>(), { trailers });
    const snap = withTrailers.snapshot();
    if (!snap.streaming) throw new Error('expected a stream');
    expect(snap.trailers).toBe(trailers);

    const without = new MockResponse();
    without.stream(new ReadableStream<Uint8Array>());
    expect('trailers' in without.snapshot()).toBe(false);

    const rejecting = new MockResponse();
    rejecting.stream(new ReadableStream<Uint8Array>(), {
      trailers: Promise.reject(new Error('observed')),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
});

describe('MockRequest.bodyStream()', () => {
  const textOf = (stream: ReadableStream<Uint8Array>): Promise<string> =>
    new Response(stream).text();

  it.each([
    ['text', 'hello', 'hello'],
    ['bytes', new TextEncoder().encode('hello'), 'hello'],
    ['an object', { a: 1 }, '{"a":1}'],
    ['no body', undefined, ''],
  ])('streams %s', async (_name, body, expected) => {
    expect(await textOf(createTestContext({ body }).request.bodyStream!())).toBe(expected);
  });

  it('applies maxBytes, and refuses a read after the stream', async () => {
    const past = createTestContext({ body: 'hello' }).request.bodyStream!({ maxBytes: 4 });
    await expect(past.getReader().read()).rejects.toThrow('maximum of 4 bytes (maxBytes)');

    const { request } = createTestContext({ body: '"hello"' });
    expect(await request.json()).toBe('hello');
    expect(await textOf(request.bodyStream!())).toBe('"hello"');
    expect(await request.text()).toBe('"hello"');

    const taken = createTestContext({ body: 'hello' }).request;
    taken.bodyStream!();
    expect(() => taken.bodyStream!()).toThrow('already taken with bodyStream()');
    for (const read of ['bytes', 'text', 'json', 'formData'] as const) {
      await expect(taken[read]!()).rejects.toThrow('already taken with bodyStream()');
    }
  });
});
