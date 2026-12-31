/**
 * Unit tests for the fingerprint and canonical-JSON walker (plan §3.6, §3.20).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { FormBody, IngressContext, IRequest, IRequestContext } from '@setu-ts/common';
import { CSRF_TOKEN_ACCESS_STATE_KEY, parseFormBody } from '@setu-ts/common';
import {
  canonicalJson,
  CanonicalJsonError,
  payloadFingerprint,
  queryOf,
  requestFingerprint,
  withoutFormField,
} from '../../src/core/fingerprint.ts';
import { lengthPrefixed, sha256Hex } from '../../src/core/hash.ts';

/** A minimal request context for fingerprinting. */
function context(request: {
  method?: string;
  path?: string;
  url?: string;
  contentType?: string | null;
  body?: Uint8Array;
  state?: Map<string, unknown>;
  formData?: () => Promise<FormBody>;
  withSlot?: boolean;
}): IRequestContext {
  const headers = new Headers();
  if (request.contentType !== null && request.contentType !== undefined) {
    headers.set('content-type', request.contentType);
  }
  const fake = {
    method: request.method ?? 'POST',
    path: request.path ?? '/orders',
    url: request.url ?? 'https://example.test/orders',
    headers,
    bytes: () => Promise.resolve(request.body ?? new Uint8Array()),
    ...(request.formData === undefined ? {} : { formData: request.formData }),
  } as unknown as IRequest;
  const state = request.state ?? new Map<string, unknown>();
  if (request.withSlot === true) {
    const slots = new Map<object, unknown>();
    const slot = <T>(key: object, create: () => T): T => {
      if (!slots.has(key)) slots.set(key, create());
      return slots.get(key) as T;
    };
    return { request: fake, state, slot } as unknown as IRequestContext;
  }
  return { request: fake, state } as unknown as IRequestContext;
}

/** Builds a multipart/form-data request body. */
function multipart(
  boundary: string,
  parts: readonly (
    | { readonly kind: 'text'; readonly name: string; readonly value: string }
    | {
        readonly kind: 'file';
        readonly name: string;
        readonly filename: string;
        readonly mimeType: string;
        readonly data: string;
      }
  )[],
): { contentType: string; body: Uint8Array } {
  let text = '';
  for (const part of parts) {
    text += `--${boundary}\r\n`;
    text += `Content-Disposition: form-data; name="${part.name}"`;
    if (part.kind === 'file') text += `; filename="${part.filename}"`;
    text += '\r\n';
    if (part.kind === 'file') text += `Content-Type: ${part.mimeType}\r\n`;
    text += `\r\n${part.kind === 'text' ? part.value : part.data}\r\n`;
  }
  text += `--${boundary}--\r\n`;
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: new TextEncoder().encode(text),
  };
}

const fieldState = (fieldName: string): Map<string, unknown> =>
  new Map([[CSRF_TOKEN_ACCESS_STATE_KEY, { fieldName }]]);

describe('requestFingerprint (M109a §3.6)', () => {
  it('differs by method', async () => {
    const a = await requestFingerprint(crypto.subtle, context({ method: 'POST' }), 'request');
    const b = await requestFingerprint(crypto.subtle, context({ method: 'PUT' }), 'request');
    expect(a).not.toBe(b);
  });

  it('differs by path', async () => {
    const a = await requestFingerprint(crypto.subtle, context({ path: '/a' }), 'request');
    const b = await requestFingerprint(crypto.subtle, context({ path: '/b' }), 'request');
    expect(a).not.toBe(b);
  });

  it('differs by raw query order', async () => {
    const a = await requestFingerprint(crypto.subtle, context({ url: '/x?a=1&b=2' }), 'request');
    const b = await requestFingerprint(crypto.subtle, context({ url: '/x?b=2&a=1' }), 'request');
    expect(a).not.toBe(b);
  });

  it('differs by content-type', async () => {
    const a = await requestFingerprint(
      crypto.subtle,
      context({ contentType: 'application/json' }),
      'request',
    );
    const b = await requestFingerprint(
      crypto.subtle,
      context({ contentType: 'text/plain' }),
      'request',
    );
    expect(a).not.toBe(b);
  });

  it('differs by one body byte', async () => {
    const a = await requestFingerprint(
      crypto.subtle,
      context({ body: new Uint8Array([1, 2]) }),
      'request',
    );
    const b = await requestFingerprint(
      crypto.subtle,
      context({ body: new Uint8Array([1, 3]) }),
      'request',
    );
    expect(a).not.toBe(b);
  });

  it('re-hashes a custom function result', async () => {
    const digest = await requestFingerprint(crypto.subtle, context({}), () => 'custom');
    expect(digest).toBe(await requestFingerprint(crypto.subtle, context({}), () => 'custom'));
  });

  it('reads the raw query including the question mark', () => {
    expect(queryOf('https://x/y?a=1')).toBe('?a=1');
    expect(queryOf('https://x/y')).toBe('');
  });

  it('keeps the literal urlencoded and JSON hashes when no field is left out', async () => {
    const urlencoded = await requestFingerprint(
      crypto.subtle,
      context({
        url: 'https://example.test/orders?x=1',
        contentType: 'application/x-www-form-urlencoded; charset=utf-8',
        body: new TextEncoder().encode('a=1&b=two'),
      }),
      'request',
    );
    expect(urlencoded).toBe('2293f62ffe417e97a4c56dad82e96d4637521f94d644e84ca52be021129c5ff9');
    const json = await requestFingerprint(
      crypto.subtle,
      context({
        contentType: 'application/json',
        body: new TextEncoder().encode('{"a":1}'),
      }),
      'request',
    );
    expect(json).toBe('d14b420ebeed6f7c3efacba5ed89d9ffa44f0c96a361d6f2b953a6b21f91a03e');
  });

  it('leaves out a published urlencoded form field by decoded name', async () => {
    const base = {
      url: 'https://example.test/orders?x=1',
      contentType: 'application/x-www-form-urlencoded; charset=utf-8',
      state: fieldState('_csrf'),
    };
    const first = await requestFingerprint(
      crypto.subtle,
      context({ ...base, body: new TextEncoder().encode('a=1&_csrf=one&b=two') }),
      'request',
    );
    const second = await requestFingerprint(
      crypto.subtle,
      context({ ...base, body: new TextEncoder().encode('a=1&%5Fcsrf=two&b=two') }),
      'request',
    );
    const withoutField = await requestFingerprint(
      crypto.subtle,
      context({ ...base, body: new TextEncoder().encode('a=1&b=two') }),
      'request',
    );
    expect(first).toBe(withoutField);
    expect(second).toBe(withoutField);
    expect(withoutField).toBe('2293f62ffe417e97a4c56dad82e96d4637521f94d644e84ca52be021129c5ff9');
    const changed = await requestFingerprint(
      crypto.subtle,
      context({
        ...base,
        body: new TextEncoder().encode('_csrf=one&a=1'),
      }),
      'request',
    );
    const changedAgain = await requestFingerprint(
      crypto.subtle,
      context({
        ...base,
        body: new TextEncoder().encode('_csrf=two&a=1'),
      }),
      'request',
    );
    expect(changed).toBe(changedAgain);
  });

  it.each([
    ['?_csrf', '%3F_csrf'],
    ['?_csrf, unescaped', '?_csrf'],
    ['a byte order mark before _csrf', '\uFEFF_csrf'],
  ])('keeps a changed field named %s', async (_name, field) => {
    const hash = (value: string): Promise<string> =>
      requestFingerprint(
        crypto.subtle,
        context({
          body: new TextEncoder().encode(`a=1&${field}=${value}`),
          contentType: 'application/x-www-form-urlencoded',
          state: fieldState('_csrf'),
        }),
        'request',
      );
    expect(await hash('one')).not.toBe(await hash('two'));
  });

  it('keeps a changed _csrf when no field name is published', async () => {
    const one = await requestFingerprint(
      crypto.subtle,
      context({
        body: new TextEncoder().encode('_csrf=one'),
        contentType: 'application/x-www-form-urlencoded',
      }),
      'request',
    );
    const two = await requestFingerprint(
      crypto.subtle,
      context({
        body: new TextEncoder().encode('_csrf=two'),
        contentType: 'application/x-www-form-urlencoded',
      }),
      'request',
    );
    expect(one).not.toBe(two);
  });

  it('compares multipart forms by ordered entries, not boundary', async () => {
    const parts = [
      { kind: 'text', name: 'title', value: 'hello' },
      { kind: 'file', name: 'upload', filename: 'a.txt', mimeType: 'text/plain', data: 'file-a' },
    ] as const;
    const one = multipart('boundary-one', parts);
    const two = multipart('boundary-two', parts);
    const digest = (
      content: { contentType: string; body: Uint8Array },
      state?: Map<string, unknown>,
    ) =>
      requestFingerprint(
        crypto.subtle,
        context({
          contentType: content.contentType,
          body: content.body,
          ...(state ? { state } : {}),
        }),
        'request',
      );
    const first = await digest(one);
    expect(await digest(two)).toBe(first);

    const variants = [
      multipart('b', [{ kind: 'text', name: 'title', value: 'changed' }, parts[1]]),
      multipart('b', [
        parts[0],
        { kind: 'file', name: 'upload', filename: 'a.txt', mimeType: 'text/plain', data: 'file-b' },
      ]),
      multipart('b', [
        parts[0],
        { kind: 'file', name: 'upload', filename: 'b.txt', mimeType: 'text/plain', data: 'file-a' },
      ]),
      multipart('b', [
        parts[0],
        { kind: 'file', name: 'upload', filename: 'a.txt', mimeType: 'image/png', data: 'file-a' },
      ]),
      multipart('b', [parts[1], parts[0]]),
      multipart('b', [
        { kind: 'text', name: 'title', value: 'hel' },
        { kind: 'text', name: 'title', value: 'lo' },
      ]),
    ];
    for (const variant of variants) {
      expect(await digest(variant)).not.toBe(first);
    }
    expect(await digest(multipart('b', [{ kind: 'text', name: 'a', value: 'b' }]))).not.toBe(
      await digest(
        multipart('b', [
          { kind: 'file', name: 'a', filename: 'b', mimeType: 'text/plain', data: 'b' },
        ]),
      ),
    );
  });

  it('leaves out a published multipart text field but keeps a file with that name', async () => {
    const state = fieldState('_csrf');
    const withToken = multipart('b', [
      { kind: 'text', name: '_csrf', value: 'one' },
      { kind: 'text', name: 'title', value: 'hello' },
    ]);
    const withOtherToken = multipart('b', [
      { kind: 'text', name: '_csrf', value: 'two' },
      { kind: 'text', name: 'title', value: 'hello' },
    ]);
    const withoutToken = multipart('b', [{ kind: 'text', name: 'title', value: 'hello' }]);
    const asFile = multipart('b', [
      { kind: 'text', name: 'title', value: 'hello' },
      { kind: 'file', name: '_csrf', filename: 'token.txt', mimeType: 'text/plain', data: 'one' },
    ]);
    const digest = (content: { contentType: string; body: Uint8Array }) =>
      requestFingerprint(
        crypto.subtle,
        context({ contentType: content.contentType, body: content.body, state }),
        'request',
      );
    const expected = await digest(withoutToken);
    expect(await digest(withToken)).toBe(expected);
    expect(await digest(withOtherToken)).toBe(expected);
    expect(await digest(asFile)).not.toBe(expected);
  });

  it('reads multipart through request.formData and memoizes it in a slot', async () => {
    const state = fieldState('_csrf');
    const content = multipart('b', [
      { kind: 'text', name: '_csrf', value: 'one' },
      { kind: 'text', name: 'title', value: 'hello' },
    ]);
    let calls = 0;
    const parsed = parseFormBody(content.body, content.contentType);
    const ctx = context({
      contentType: content.contentType,
      body: content.body,
      state,
      withSlot: true,
      formData: () => {
        calls++;
        return Promise.resolve(parsed);
      },
    });
    const first = await requestFingerprint(crypto.subtle, ctx, 'request');
    const again = await requestFingerprint(crypto.subtle, ctx, 'request');
    expect(again).toBe(first);
    expect(calls).toBe(1);
  });

  it('compares an unparseable multipart body by raw bytes', async () => {
    const body = new TextEncoder().encode('not a multipart body');
    const contentType = 'multipart/form-data; boundary=xyz';
    const ctx = context({ contentType, body, state: fieldState('_csrf') });
    const digest = await requestFingerprint(crypto.subtle, ctx, 'request');
    expect(digest).toBe(
      await sha256Hex(
        crypto.subtle,
        lengthPrefixed(['POST', '/orders', '', contentType.toLowerCase()]),
        body,
      ),
    );
    const changed = await requestFingerprint(
      crypto.subtle,
      context({
        contentType: 'multipart/form-data; boundary=other',
        body,
        state: fieldState('_csrf'),
      }),
      'request',
    );
    expect(changed).not.toBe(digest);
  });
});

describe('canonicalJson (M109a §3.20)', () => {
  it('is key-order independent', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ a: 2, b: 1 })).toBe('{"a":2,"b":1}');
  });

  it('fingerprints top-level undefined as the empty body', () => {
    expect(canonicalJson(undefined)).toBe('');
  });

  it('writes non-finite numbers as null', () => {
    expect(canonicalJson({ n: Number.POSITIVE_INFINITY })).toBe('{"n":null}');
    expect(canonicalJson({ n: Number.NaN })).toBe('{"n":null}');
  });

  it('writes a Date as its ISO string and refuses an invalid Date', () => {
    expect(canonicalJson(new Date('2020-01-01T00:00:00.000Z'))).toBe('"2020-01-01T00:00:00.000Z"');
    expect(() => canonicalJson(new Date('nonsense'))).toThrow(CanonicalJsonError);
  });

  it('turns an undefined array element into null and skips an undefined object entry', () => {
    expect(canonicalJson([1, undefined, 2])).toBe('[1,null,2]');
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it('handles nested arrays and objects', () => {
    expect(canonicalJson({ list: [{ z: 1 }] })).toBe('{"list":[{"z":1}]}');
  });

  it('refuses a Map, Set, function, symbol, bigint and class instance at depth 3, naming the path', () => {
    const cases: unknown[] = [
      new Map(),
      new Set(),
      () => 1,
      Symbol('s'),
      1n,
      new (class Widget {})(),
    ];
    for (const value of cases) {
      expect(() => canonicalJson({ a: { b: [value] } })).toThrow(CanonicalJsonError);
    }
    try {
      canonicalJson({ a: { b: [new Map()] } });
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as CanonicalJsonError).message).toContain('$.a.b[0]');
    }
  });

  it('refuses a cycle with CanonicalJsonError, not RangeError', () => {
    const cyclic: Record<string, unknown> = { name: 'x' };
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(CanonicalJsonError);
  });

  it('refuses a value deeper than 64', () => {
    let deep: unknown = 0;
    for (let i = 0; i < 70; i++) deep = [deep];
    expect(() => canonicalJson(deep)).toThrow(CanonicalJsonError);
  });
});

describe('payloadFingerprint (M109a §3.7)', () => {
  it('ignores queue attempts and uses name + data', async () => {
    const one: IngressContext = {
      kind: 'queue',
      name: 'email.send',
      payload: { id: 'j1', name: 'email.send', data: { to: 'a' }, attempts: 1 },
    };
    const two: IngressContext = { ...one, payload: { ...(one.payload as object), attempts: 3 } };
    expect(await payloadFingerprint(crypto.subtle, one, 'payload')).toBe(
      await payloadFingerprint(crypto.subtle, two, 'payload'),
    );
  });

  it('re-hashes a custom function result', async () => {
    const ctx: IngressContext = { kind: 'messaging', name: 't', payload: 1 };
    expect(await payloadFingerprint(crypto.subtle, ctx, () => 'p')).toBe(
      await payloadFingerprint(crypto.subtle, ctx, () => 'p'),
    );
  });
});

describe('withoutFormField', () => {
  /** The plain definition: each pair is parsed on its own, as `URLSearchParams` reads it. */
  function expected(bytes: Uint8Array, name: string): number[] {
    const pairs: number[][] = [[]];
    for (const byte of bytes) {
      if (byte === 0x26) pairs.push([]);
      else pairs.at(-1)!.push(byte);
    }
    const kept = pairs.filter((pair, index) => {
      const text = new TextDecoder('utf-8', { ignoreBOM: index > 0 }).decode(Uint8Array.from(pair));
      return !new URLSearchParams(index === 0 ? text : `&${text}`).has(name);
    });
    return kept.flatMap((pair, index) => (index === 0 ? pair : [0x26, ...pair]));
  }

  const utf8 = (text: string): number[] => [...new TextEncoder().encode(text)];
  const PARTS: readonly number[][] = [
    ...['&', '&', '=', '=', '?', '+', '%', '%5', '%5f', '%74', '_t', 't', 'é', '%C3', '%A9'].map(
      utf8,
    ),
    ...['%C3%A9', '%EF%BB%BF', '%26', '%3D', '\ufffd', ' ', '%00'].map(utf8),
    [0xef, 0xbb, 0xbf],
    [0xc3],
    [0xa9],
    [0xff],
    [0xf0, 0x9f],
    [0],
  ];

  it.each([
    '_t',
    't',
    '',
    'é',
    '\ufffd',
    '\ufeff_t',
    '?t',
    '?',
    ' ',
    '=',
    '&',
    '%',
    '\0',
    '_t\ud800',
  ])('removes the pairs URLSearchParams names %j, on generated bodies', (name) => {
    let seed = 11;
    const next = (limit: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >> 8) % limit;
    };
    for (let run = 0; run < 4000; run++) {
      const bytes = Uint8Array.from(
        Array.from({ length: 1 + next(9) }, () => PARTS[next(PARTS.length)]!).flat(),
      );
      const result = withoutFormField(bytes, name);
      expect([...result], `body ${bytes.join(' ')}`).toEqual(expected(bytes, name));
    }
  });

  it.each([
    ['_t=1&a=2', 'a=2'],
    ['a=2&_t=1', 'a=2'],
    ['a=1&%5Ft=x&b=2', 'a=1&b=2'],
    ['?_t=1&a=2', 'a=2'],
    ['a=1&?_t=1', 'a=1&?_t=1'],
    ['\ufeff_t=1&a=2', 'a=2'],
    ['_t&a&_t', 'a'],
    ['&&_t=1&&a=_t', '&&&a=_t'],
    ['_t=1', ''],
  ])('turns %j into %j', (body, rest) => {
    const result = withoutFormField(new TextEncoder().encode(body), '_t');
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(result)).toBe(rest);
  });

  it.each([
    ['a=1&%EF%BB%BF_t=1&b=2', '\ufeff_t', 'a=1&b=2'],
    ['a=1&?t=1&b=2', '?t', 'a=1&b=2'],
    ['a=1&%3ft&b=2', '?t', 'a=1&b=2'],
  ])('removes from %j the pair named %j', (body, name, rest) => {
    const result = withoutFormField(new TextEncoder().encode(body), name);
    expect(new TextDecoder().decode(result)).toBe(rest);
  });

  it('returns the same bytes when no pair has the name', () => {
    const bytes = new TextEncoder().encode('a=1&&b=_t');
    expect(withoutFormField(bytes, '_t')).toBe(bytes);
  });
});
