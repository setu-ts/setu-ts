import { describe, expect, it } from 'vitest';
import { ResponseBuilder } from '../../src/context/response.ts';

function isHeaderRecord(headers: HeadersInit): headers is Record<string, string> {
  return !Array.isArray(headers) && !(headers instanceof Headers);
}

describe('ResponseBuilder', () => {
  it('should default status to 200', () => {
    const res = new ResponseBuilder();
    const snap = res.snapshot();
    expect(snap.status).toBe(200);
  });

  it('should chain status and header', () => {
    const res = new ResponseBuilder();
    res.status(201).header('x-test', 'yes');
    const snap = res.snapshot();
    expect(snap.status).toBe(201);
    expect(snap.headers.get('x-test')).toBe('yes');
  });

  it('should set json body and content-type', () => {
    const res = new ResponseBuilder();
    const result = res.json({ ok: true });
    expect(result.__handlerResult).toBe(true);
    const snap = res.snapshot();
    expect(snap.body).toBe('{"ok":true}');
    expect(snap.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.ended).toBe(true);
  });

  it('keeps common terminal headers lazy and isolates native initializer mutation', () => {
    const res = new ResponseBuilder();
    res.json({ ok: true });
    const snapshot = res.snapshot();

    const init = snapshot.responseInit;
    expect(init?.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
    });
    if (init === undefined || !isHeaderRecord(init.headers)) {
      throw new Error('expected a record header initializer');
    }
    init.headers['content-length'] = '11';

    expect(snapshot.responseInit?.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
    });
    expect(snapshot.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(snapshot.headers.get('content-length')).toBeNull();
  });

  it('keeps an earlier snapshot headers view live after a later mutation', () => {
    const res = new ResponseBuilder();
    res.json({ ok: true });
    const snapshot = res.snapshot();
    res.header('x-after-snapshot', 'yes');

    expect(snapshot.responseInit).toBeUndefined();
    expect(snapshot.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(snapshot.headers.get('x-after-snapshot')).toBe('yes');
  });

  it('writes a terminal content type through already materialized headers', () => {
    const res = new ResponseBuilder();
    res.header('x-explicit', 'yes').json({ ok: true });

    const snapshot = res.snapshot();
    expect(snapshot.responseInit).toBeUndefined();
    expect(snapshot.headers.get('x-explicit')).toBe('yes');
    expect(snapshot.headers.get('content-type')).toBe('application/json; charset=utf-8');
  });

  it('materializes headers when terminal methods require different built-in names', () => {
    const res = new ResponseBuilder();
    res.json({ ok: true });
    res.redirect('/next');

    const snapshot = res.snapshot();
    expect(snapshot.responseInit).toBeUndefined();
    expect(snapshot.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(snapshot.headers.get('location')).toBe('/next');
  });

  it('should set text body and content-type', () => {
    const res = new ResponseBuilder();
    res.text('hello');
    const snap = res.snapshot();
    expect(snap.body).toBe('hello');
    expect(snap.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.ended).toBe(true);
  });

  it('should set html body and content-type', () => {
    const res = new ResponseBuilder();
    const result = res.html('<p>hi</p>');
    expect(result.__handlerResult).toBe(true);
    const snap = res.snapshot();
    expect(snap.body).toBe('<p>hi</p>');
    expect(snap.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.ended).toBe(true);
  });

  it('should compose status() with html()', () => {
    const res = new ResponseBuilder();
    res.status(201).html('<p>created</p>');
    const snap = res.snapshot();
    expect(snap.status).toBe(201);
    expect(snap.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });

  it('should set raw bytes body with send', () => {
    const res = new ResponseBuilder();
    const bytes = new Uint8Array([1, 2, 3]);
    res.send(bytes);
    const snap = res.snapshot();
    expect(snap.body).toBe(bytes);
    expect(snap.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.ended).toBe(true);
  });

  it('should send empty body with send()', () => {
    const res = new ResponseBuilder();
    res.send();
    const snap = res.snapshot();
    expect(snap.body).toBe(null);
    expect(res.ended).toBe(true);
  });

  it('should not override content-type in send when already set', () => {
    const res = new ResponseBuilder();
    res.header('content-type', 'image/png');
    res.send(new Uint8Array([1]));
    expect(res.snapshot().headers.get('content-type')).toBe('image/png');
  });

  it('should set redirect with default 302', () => {
    const res = new ResponseBuilder();
    res.redirect('https://example.com');
    const snap = res.snapshot();
    expect(snap.status).toBe(302);
    expect(snap.headers.get('location')).toBe('https://example.com');
    expect(snap.body).toBe(null);
    expect(res.ended).toBe(true);
  });

  it('should set redirect with custom status', () => {
    const res = new ResponseBuilder();
    res.redirect('https://example.com', 301);
    expect(res.snapshot().status).toBe(301);
  });

  it('should report ended false before terminal method', () => {
    const res = new ResponseBuilder();
    expect(res.ended).toBe(false);
    res.status(200);
    expect(res.ended).toBe(false);
  });

  it('should preserve multiple appended set-cookie headers', () => {
    const res = new ResponseBuilder();
    res.appendHeader('set-cookie', 'a=1').appendHeader('set-cookie', 'b=2');
    const cookies = res.snapshot().headers.getSetCookie();
    expect(cookies).toEqual(['a=1', 'b=2']);
  });

  it('should overwrite repeated header() calls (set semantics, contrast to append)', () => {
    const res = new ResponseBuilder();
    res.header('set-cookie', 'a=1').header('set-cookie', 'b=2');
    const cookies = res.snapshot().headers.getSetCookie();
    expect(cookies).toEqual(['b=2']);
  });

  it('should return the builder from appendHeader for chaining', () => {
    const res = new ResponseBuilder();
    expect(res.appendHeader('x-test', 'one')).toBe(res);
    expect(res.appendHeader('x-test', 'one').appendHeader('x-test', 'two')).toBe(res);
    expect(res.snapshot().headers.get('x-test')).toBe('one, one, two');
  });

  // M42 — streaming response body
  describe('M42 streaming', () => {
    it.each([
      ['json', (response: ResponseBuilder) => response.json({ ok: true }), '{"ok":true}'],
      ['text', (response: ResponseBuilder) => response.text('replacement'), 'replacement'],
      [
        'html',
        (response: ResponseBuilder) => response.html('<p>replacement</p>'),
        '<p>replacement</p>',
      ],
      [
        'send',
        (response: ResponseBuilder) => response.send(new Uint8Array([7, 8])),
        new Uint8Array([7, 8]),
      ],
      ['redirect', (response: ResponseBuilder) => response.redirect('/replacement'), null],
    ] as const)(
      '%s replaces a stream, clears trailers, and cancels once',
      (_name, terminal, body) => {
        let cancelCalls = 0;
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            cancelCalls++;
          },
        });
        const response = new ResponseBuilder();
        response.stream(stream, { trailers: Promise.resolve(new Headers({ 'x-end': 'yes' })) });

        terminal(response);

        const snapshot = response.snapshot();
        expect(snapshot.streaming).toBe(false);
        expect(snapshot.body).toEqual(body);
        expect('trailers' in snapshot).toBe(false);
        expect(cancelCalls).toBe(1);
      },
    );

    it('does not await a replaced stream cancellation that never settles', () => {
      const stream = new ReadableStream<Uint8Array>({
        cancel: () => new Promise<void>(() => {}),
      });
      const response = new ResponseBuilder();
      response.stream(stream);

      expect(() => response.text('ready')).not.toThrow();
      expect(response.snapshot().body).toBe('ready');
      expect(response.snapshot().streaming).toBe(false);
    });

    it('observes but ignores a replaced stream cancellation rejection', async () => {
      const stream = new ReadableStream<Uint8Array>({
        cancel: () => Promise.reject(new Error('cancel failed')),
      });
      const response = new ResponseBuilder();
      response.stream(stream);

      expect(() => response.send(new Uint8Array([1]))).not.toThrow();
      await Promise.resolve();
      expect(response.snapshot().streaming).toBe(false);
      expect(response.snapshot().body).toEqual(new Uint8Array([1]));
    });

    it('stream() returns HandlerResult brand and sets ended', () => {
      const res = new ResponseBuilder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.close();
        },
      });
      const result = res.stream(stream);
      expect(result.__handlerResult).toBe(true);
      expect(res.ended).toBe(true);
    });

    it('snapshot() returns the exact stream with streaming: true', () => {
      const res = new ResponseBuilder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.close();
        },
      });
      res.stream(stream);
      const snap = res.snapshot();
      expect(snap.streaming).toBe(true);
      expect(snap.body).toBe(stream);
    });

    it('snapshot() omits the fast init for a stream with no built-in headers', () => {
      const res = new ResponseBuilder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
      res.stream(stream);

      expect(res.snapshot().responseInit).toBeUndefined();
    });

    it('json/text/send/redirect still set streaming: false (regression)', () => {
      const res1 = new ResponseBuilder();
      res1.json({ ok: true });
      expect(res1.snapshot().streaming).toBe(false);

      const res2 = new ResponseBuilder();
      res2.text('hello');
      expect(res2.snapshot().streaming).toBe(false);

      const res3 = new ResponseBuilder();
      res3.send(new Uint8Array([1, 2]));
      expect(res3.snapshot().streaming).toBe(false);

      const res4 = new ResponseBuilder();
      res4.redirect('http://example.com');
      expect(res4.snapshot().streaming).toBe(false);
    });

    it('snapshot() buffered arm returns correct body type', () => {
      const res = new ResponseBuilder();
      res.json({ key: 'value' });
      const snap = res.snapshot();
      expect(snap.streaming).toBe(false);
      expect(snap.body).toBe('{"key":"value"}');
    });
  });
});

/** The headers a response ends with, as sorted pairs, read through the public snapshot. */
function headerPairs(response: ResponseBuilder): [string, string][] {
  const snapshot = response.snapshot();
  const init = snapshot.responseInit?.headers;
  const headers = init !== undefined ? new Headers(init) : snapshot.headers;
  return [...headers.entries()];
}

/** Applies a record the slow way: one header() call per entry. */
function viaHeader(record: Readonly<Record<string, string>>): ResponseBuilder {
  const response = new ResponseBuilder();
  for (const name of Object.keys(record)) response.header(name, record[name]!);
  return response;
}

const SECURITY = { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };

describe('ResponseBuilder.setHeaders', () => {
  const records: readonly (readonly [string, () => Readonly<Record<string, string>>])[] = [
    ['a frozen plain record (templated)', () => Object.freeze({ ...SECURITY })],
    ['an unfrozen record', () => ({ ...SECURITY })],
    [
      'a frozen null-prototype record (templated)',
      () => Object.freeze(Object.assign(Object.create(null) as Record<string, string>, SECURITY)),
    ],
    [
      'a frozen record with an accessor (never templated)',
      () =>
        Object.freeze(
          Object.defineProperty({ 'X-Frame-Options': 'DENY' }, 'Referrer-Policy', {
            get: () => 'no-referrer',
            enumerable: true,
          }) as Record<string, string>,
        ),
    ],
    [
      'a frozen record with a class prototype (never templated)',
      () => Object.freeze(Object.assign(Object.create({ inherited: 'x' }) as object, SECURITY)),
    ],
  ];

  it.each(records)('sets the same headers as header() per entry for %s', (_label, make) => {
    const record = make();
    for (let round = 0; round < 2; round++) {
      const response = new ResponseBuilder().setHeaders(record) as ResponseBuilder;
      response.json({ ok: true });
      const expected = viaHeader(record);
      expected.json({ ok: true });
      expect(headerPairs(response)).toEqual(headerPairs(expected));
    }
  });

  it('gives every response its own copy of a templated record', () => {
    const record = Object.freeze({ ...SECURITY });
    const first = new ResponseBuilder();
    first.setHeaders(record);
    first.header('x-only-first', '1');
    const second = new ResponseBuilder();
    second.setHeaders(record);
    expect(second.snapshot().headers.has('x-only-first')).toBe(false);
    expect(first.snapshot().headers.get('x-frame-options')).toBe('DENY');
  });

  it('honours an unfrozen record changed between calls', () => {
    const record: Record<string, string> = { 'X-Frame-Options': 'DENY' };
    new ResponseBuilder().setHeaders(record);
    record['X-Frame-Options'] = 'SAMEORIGIN';
    const response = new ResponseBuilder();
    response.setHeaders(record);
    expect(response.snapshot().headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });

  it('applies on top of headers already set, and lets later calls override', () => {
    const record = Object.freeze({ ...SECURITY });
    const response = new ResponseBuilder();
    response.header('x-before', '1');
    response.setHeaders(record);
    response.header('x-frame-options', 'SAMEORIGIN');
    response.text('done');
    const headers = response.snapshot().headers;
    expect(headers.get('x-before')).toBe('1');
    expect(headers.get('referrer-policy')).toBe('no-referrer');
    expect(headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });

  it('applies a templated record after a terminal built-in header', () => {
    const response = new ResponseBuilder();
    response.json({});
    response.setHeaders(Object.freeze({ ...SECURITY }));
    expect(response.snapshot().headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.snapshot().headers.get('x-frame-options')).toBe('DENY');
  });

  it.each([
    ['a frozen', true],
    ['an unfrozen', false],
  ] as const)(
    'refuses %s record with an invalid value exactly as header() does',
    (_label, frozen) => {
      const raw = { 'x-ok': 'yes', 'x-bad': 'a\r\nInjected: 1' };
      const record = frozen ? Object.freeze(raw) : raw;
      let viaSetHeaders: unknown;
      const response = new ResponseBuilder();
      try {
        response.setHeaders(record);
      } catch (error) {
        viaSetHeaders = error;
      }
      let viaHeaderCall: unknown;
      const reference = new ResponseBuilder();
      try {
        reference.header('x-ok', 'yes').header('x-bad', 'a\r\nInjected: 1');
      } catch (error) {
        viaHeaderCall = error;
      }
      expect(viaSetHeaders).toBeInstanceOf(TypeError);
      expect((viaSetHeaders as Error).message).toBe((viaHeaderCall as Error).message);
      expect(headerPairs(response)).toEqual([]);
      // Refused again on a second use: nothing invalid was cached.
      expect(() => new ResponseBuilder().setHeaders(record)).toThrow(TypeError);
    },
  );
});

describe('M131b 3.9 atomic setHeaders', () => {
  for (const frozen of [false, true]) {
    for (const prior of [false, true]) {
      it(`refuses all entries atomically frozen=${frozen} prior=${prior}`, () => {
        const headers = { 'x-before': 'one', 'bad name': 'bad', 'x-after': 'two' };
        if (frozen) Object.freeze(headers);
        for (let retry = 0; retry < 2; retry++) {
          const response = new ResponseBuilder();
          if (prior) response.header('x-prior', 'keep');
          expect(() => response.setHeaders(headers)).toThrow(TypeError);
          expect([...response.snapshot().headers]).toEqual(prior ? [['x-prior', 'keep']] : []);
        }
      });
    }
  }
});

describe('M139b §3.3 stream trailers', () => {
  it('stream(body, { trailers }) carries the same promise onto the snapshot', () => {
    const response = new ResponseBuilder();
    const trailers = Promise.resolve(new Headers({ 'grpc-status': '0' }));
    response.stream(new ReadableStream<Uint8Array>(), { trailers });
    const snap = response.snapshot();
    if (!snap.streaming) throw new Error('expected a stream');
    expect(snap.trailers).toBe(trailers);
    expect(response.streamOptions).toEqual({ trailers });
  });

  it('stream(body) leaves no trailers key, and a later call without them clears earlier ones', () => {
    const response = new ResponseBuilder();
    response.stream(new ReadableStream<Uint8Array>(), {
      trailers: Promise.resolve(new Headers()),
    });
    response.stream(new ReadableStream<Uint8Array>());
    const snap = response.snapshot();
    expect('trailers' in snap).toBe(false);
    expect(response.streamOptions).toBeUndefined();
  });

  it('a rejecting trailers promise is observed, so no unhandled rejection escapes', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      const response = new ResponseBuilder();
      response.stream(new ReadableStream<Uint8Array>(), {
        trailers: Promise.reject(new Error('never written')),
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});

describe('ResponseBuilder.json after stream with an unserializable body', () => {
  it('leaves the stream in place when serialization throws', () => {
    const response = new ResponseBuilder();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    response.stream(stream);
    const circular: { self?: unknown } = {};
    circular.self = circular;

    expect(() => response.json(circular)).toThrow(TypeError);
    expect(cancelled).toBe(false);
    expect(response.streamingBody).toBe(stream);
  });
});

describe('ResponseBuilder.redirect location encoding', () => {
  it.each([
    ['/next\r\nx-injected: 1', '/next%0D%0Ax-injected:%201'],
    ['/\u4e2d', '/%E4%B8%AD'],
    ['https://example.com', 'https://example.com'],
  ])('sends %j as %j', (url, expected) => {
    for (const prior of [false, true]) {
      const response = new ResponseBuilder();
      if (prior) response.header('x-existing', '1');
      response.redirect(url);
      // The fast-path initializer is what a native server writes; read it before
      // the snapshot materializes the headers.
      if (!prior) {
        expect(response.responseInitForSnapshot()?.headers).toEqual({ location: expected });
      }
      expect(response.snapshot().headers.get('location')).toBe(expected);
    }
  });

  it('replaces a stream with an encoded redirect when no header was set first', () => {
    const response = new ResponseBuilder();
    let cancelled = false;
    response.stream(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }),
    );

    response.redirect('/next\r\nx-injected: 1', 307);

    expect(cancelled).toBe(true);
    expect(response.streamingBody).toBeUndefined();
    const snapshot = response.snapshot();
    expect(snapshot.status).toBe(307);
    expect(snapshot.headers.get('location')).toBe('/next%0D%0Ax-injected:%201');
    expect(snapshot.headers.has('x-injected')).toBe(false);
  });
});

describe('ResponseBuilder status range', () => {
  const refused: readonly [string, number][] = [
    ['below the range', 199],
    ['zero', 0],
    ['a negative status', -1],
    ['above the range', 600],
    ['a fractional status', 200.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ];

  it.each(refused)('refuses status() with %s', (_label, code) => {
    const response = new ResponseBuilder();
    expect(() => response.status(code)).toThrow(RangeError);
    expect(
      (() => {
        try {
          response.status(code);
        } catch (error) {
          return (error as RangeError).message;
        }
        return '';
      })(),
    ).toBe(
      `response.status(): the status must be a whole number from 200 to 599; received ${code}.`,
    );
  });

  it('leaves the builder unchanged when status() is refused', () => {
    const response = new ResponseBuilder();
    response.status(201).header('x-kept', '1');
    expect(() => response.status(999)).toThrow(RangeError);
    expect(response.snapshot().status).toBe(201);
    expect(response.snapshot().headers.get('x-kept')).toBe('1');
    expect(response.ended).toBe(false);
  });

  it('accepts every whole number from 200 to 599', () => {
    const response = new ResponseBuilder();
    for (let code = 200; code <= 599; code++) {
      expect(() => response.status(code)).not.toThrow();
    }
    expect(response.snapshot().status).toBe(599);
  });

  it.each(refused)('refuses redirect() with %s before anything is written', (_label, status) => {
    const response = new ResponseBuilder();
    response.header('x-kept', '1');
    expect(() => response.redirect('/next', status)).toThrow(RangeError);
    expect(response.snapshot().status).toBe(200);
    expect(response.snapshot().headers.get('location')).toBeNull();
    expect(response.snapshot().headers.get('x-kept')).toBe('1');
    expect(response.ended).toBe(false);
  });

  it('still writes a redirect for a serveable status', () => {
    const response = new ResponseBuilder();
    response.redirect('/next', 307);
    expect(response.snapshot().status).toBe(307);
    expect(response.ended).toBe(true);
  });
});

describe('ResponseBuilder.dropBodyHeaders', () => {
  /** Every header name an error answer removes, one value each. */
  const DROPPED: readonly (readonly [string, string])[] = [
    ['content-type', 'text/csv'],
    ['content-length', '12'],
    ['content-encoding', 'gzip'],
    ['content-language', 'de'],
    ['content-location', '/sources/en.csv'],
    ['content-disposition', 'attachment'],
    ['content-range', 'bytes 0-1/12'],
    ['content-digest', 'sha-256=AAAA'],
    ['repr-digest', 'sha-256=AAAA'],
    ['digest', 'sha-256=AAAA'],
    ['content-md5', 'AAAAAAAAAA=='],
    ['accept-ranges', 'bytes'],
    ['etag', '"v1"'],
    ['last-modified', 'Wed, 21 Oct 2015 07:28:00 GMT'],
    ['expires', 'Wed, 21 Oct 2015 07:28:00 GMT'],
    ['age', '3600'],
    ['cache-control', 'public, max-age=60'],
    ['x-cache-control', 'public'],
    ['CACHE-CONTROL', 'max-age=60'],
  ];

  it.each(DROPPED)('removes %s (materialized headers)', (name, value) => {
    const response = new ResponseBuilder();
    response.header('vary', 'Origin').header(name, value).header('x-kept', '1');
    response.dropBodyHeaders();
    const headers = response.snapshot().headers;
    expect(headers.has(name)).toBe(false);
    expect(headers.get('vary')).toBe('Origin');
    expect(headers.get('x-kept')).toBe('1');
  });

  it.each(DROPPED)('removes %s (fast-path initializer)', (name, value) => {
    const response = new ResponseBuilder();
    response.header(name, value);
    response.dropBodyHeaders();
    expect(response.responseInitForSnapshot()).toBeUndefined();
    expect(response.snapshot().headers.has(name)).toBe(false);
  });

  it('keeps a cache policy that carries no-store', () => {
    for (const value of ['no-store', 'private, no-store', 'no-store, max-age=0']) {
      const response = new ResponseBuilder();
      response.header('cache-control', value);
      response.dropBodyHeaders();
      expect(response.snapshot().headers.get('cache-control')).toBe(value);
    }
  });

  it.each([
    ['cache-control', 'private, max-age=600'],
    ['Cache-Control', 'max-age=600, PRIVATE'],
    ['cdn-cache-control', 'private'],
    ['x-cache-control', 'private="set-cookie", max-age=60'],
  ])('reduces %s: %s to plain private', (name, value) => {
    const before = new ResponseBuilder();
    before.header(name, value);
    before.json({});
    const after = new ResponseBuilder();
    after.json({});
    after.header(name, value);
    for (const response of [before, after]) {
      response.dropBodyHeaders();
      expect([...response.snapshot().headers]).toEqual([[name.toLowerCase(), 'private']]);
    }
  });

  it.each(['private, x="unclosed', 'x="a, private", max-age=60'])(
    'removes %s, which names no readable private',
    (value) => {
      const response = new ResponseBuilder();
      response.header('cache-control', value);
      response.dropBodyHeaders();
      expect(response.snapshot().headers.has('cache-control')).toBe(false);
    },
  );

  it('removes a malformed cache policy, and keeps the headers an error may carry', () => {
    const response = new ResponseBuilder();
    response
      .header('cache-control', 'public, x="unclosed')
      .header('retry-after', '30')
      .header('www-authenticate', 'Bearer')
      .header('content-security-policy', "default-src 'none'")
      .header('set-cookie', 'a=1')
      .header('vary', 'Origin');
    response.dropBodyHeaders();
    const headers = response.snapshot().headers;
    expect(headers.has('cache-control')).toBe(false);
    expect(headers.get('retry-after')).toBe('30');
    expect(headers.get('www-authenticate')).toBe('Bearer');
    expect(headers.get('content-security-policy')).toBe("default-src 'none'");
    expect(headers.getSetCookie()).toEqual(['a=1']);
    expect(headers.get('vary')).toBe('Origin');
  });

  it('leaves an empty builder unchanged', () => {
    const response = new ResponseBuilder();
    expect(() => response.dropBodyHeaders()).not.toThrow();
    expect([...response.snapshot().headers.entries()]).toEqual([]);
    expect(response.responseInitForSnapshot()).toBeUndefined();
  });
});
