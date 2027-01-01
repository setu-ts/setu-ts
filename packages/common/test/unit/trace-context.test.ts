import { describe, expect, it } from 'vitest';
import {
  BAGGAGE_MAX_BYTES,
  BAGGAGE_MAX_MEMBERS,
  contextToTraceparent,
  extractContextFromHeaders,
  parseBaggage,
  parseTraceparentToContext,
  serializeBaggage,
  TELEMETRY_CONTEXT_OPAQUE,
  TRACEPARENT_HEADER,
  TRACESTATE_HEADER,
  traceHeaders,
} from '../../src/index.ts';
import type { SpanContext, TraceHeaderSource } from '../../src/index.ts';

describe('W3C trace context codec', () => {
  it('round-trips a valid traceparent', () => {
    const context = parseTraceparentToContext(
      '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    );
    expect(contextToTraceparent(context)).toBe(
      '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    );
  });

  it('formats the span-context shape without an opaque marker', () => {
    const span: SpanContext = {
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: '01',
    };
    const source: TraceHeaderSource = span;
    expect(contextToTraceparent(source)).toBe(
      '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    );
  });

  it('returns an opaque context for absent, malformed, and unsupported headers', () => {
    expect(parseTraceparentToContext(null)).toEqual({ _opaque: TELEMETRY_CONTEXT_OPAQUE });
    expect(parseTraceparentToContext('broken')).toEqual({ _opaque: TELEMETRY_CONTEXT_OPAQUE });
    expect(
      parseTraceparentToContext('ff-0123456789abcdef0123456789abcdef-0123456789abcdef-01'),
    ).toEqual({ _opaque: TELEMETRY_CONTEXT_OPAQUE });
    expect(
      parseTraceparentToContext('00-00000000000000000000000000000000-0123456789abcdef-01'),
    ).toEqual({ _opaque: TELEMETRY_CONTEXT_OPAQUE });
    expect(
      parseTraceparentToContext('00-0123456789abcdef0123456789abcdef-0000000000000000-01'),
    ).toEqual({ _opaque: TELEMETRY_CONTEXT_OPAQUE });
    expect(
      parseTraceparentToContext('00-ABCDEFABCDEFABCDEFABCDEFABCDEFAB-0123456789abcdef-01'),
    ).toEqual({ _opaque: TELEMETRY_CONTEXT_OPAQUE });
  });

  it('reads a newer version by its first four fields, and refuses more fields in version 00', () => {
    const fields = '0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    const read = {
      _opaque: TELEMETRY_CONTEXT_OPAQUE,
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: '01',
    };
    for (const header of [`01-${fields}`, `cc-${fields}-what-comes-later`]) {
      expect(parseTraceparentToContext(header)).toEqual(read);
    }
    for (const header of [`00-${fields}-more`, `01-${fields}more`]) {
      expect(parseTraceparentToContext(header)).toEqual({ _opaque: TELEMETRY_CONTEXT_OPAQUE });
    }
  });

  it('extracts tracestate and does not format incomplete contexts', () => {
    const headers = new Headers({
      [TRACEPARENT_HEADER]: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      [TRACESTATE_HEADER]: 'vendor=value',
    });
    expect(extractContextFromHeaders(headers).tracestate).toBe('vendor=value');
    // Neither header present: an opaque context, with no tracestate key.
    const bare = extractContextFromHeaders(new Headers());
    expect(bare.traceId).toBeUndefined();
    expect(bare.tracestate).toBeUndefined();
    expect(contextToTraceparent({})).toBeNull();
    expect(
      contextToTraceparent({
        traceId: '00000000000000000000000000000000',
        spanId: '0123456789abcdef',
      }),
    ).toBeNull();
    expect(
      contextToTraceparent({
        traceId: 'ABCDEFABCDEFABCDEFABCDEFABCDEFAB',
        spanId: '0123456789abcdef',
      }),
    ).toBeNull();
  });
});

describe('W3C baggage codec and traceHeaders', () => {
  it('round-trips `key=value` members, in order', () => {
    const header = serializeBaggage({ session: 'abc', user: 'zoe@example.com' });
    expect(header).toBe('session=abc,user=zoe%40example.com');
    expect(parseBaggage(header)).toEqual({ session: 'abc', user: 'zoe@example.com' });
    // A percent sign that is not valid escaping keeps the value raw (readers
    // in the wild do not decode either); valid escapes decode.
    expect(parseBaggage('k=100%')).toEqual({ k: '100%' });
    expect(parseBaggage('k=100%25')).toEqual({ k: '100%' });
    expect(parseBaggage('k=a%2Fb')).toEqual({ k: 'a/b' });
  });

  it('answers null for an empty record and {} for an absent header', () => {
    expect(serializeBaggage({})).toBeNull();
    expect(parseBaggage(null)).toEqual({});
    expect(parseBaggage(undefined)).toEqual({});
    expect(parseBaggage('')).toEqual({});
  });

  it('parses the W3C Baggage specification examples, field by field', () => {
    // The examples from the W3C Baggage spec's HTTP header format section.
    expect(parseBaggage('key1=value1,key2=value2')).toEqual({
      key1: 'value1',
      key2: 'value2',
    });
    expect(parseBaggage('key3=value3;property1;property2, key4 = value4')).toEqual({
      key3: 'value3',
      key4: 'value4',
    });
    // `foo = bar;baz, qux`: property `baz` dropped, and the bare key `qux`
    // DROPPED with it — the W3C grammar requires `key=value`, and the real
    // propagators drop a member without one.
    expect(parseBaggage('foo = bar;baz, qux')).toEqual({ foo: 'bar' });
    // W3C example: server-sidesessionid is percent-encoded.
    expect(parseBaggage('server-side.sessionid=803cb5.28123.175c2f0bcde56')).toEqual({
      'server-side.sessionid': '803cb5.28123.175c2f0bcde56',
    });
  });

  it('drops malformed members without throwing, as a table', () => {
    const cases: readonly [string, Record<string, string>][] = [
      // A bare key (no `=`) carries no entry: dropped, as the real
      // propagators drop it.
      ['member-without-equals-or-key', {}],
      ['=no-key', {}],
      ['"quoted"=v', {}],
      ['bad;key=v', {}], // `bad;key` carries `;`: invalid token
      // A bare member with a property but no `=` is not a key the grammar keeps.
      [';prop=meta', {}],
      // Keys outside the RFC 7230 token charset are refused: `=`, `/`, `@`,
      // `(`, `{` and `:` never form an entry.
      ['bad/key=v', {}],
      ['a@b=v', {}],
      ['a(b=v', {}],
      ['a{b=v', {}],
      ['k=%zz-not-percent', { k: '%zz-not-percent' }],
      ['k=spaced value', { k: 'spaced value' }],
      ['k=v;prop=meta;prop2', { k: 'v' }],
      [' k = v ', { k: 'v' }],
      ['first=1,first=2', { first: '1' }],
      [',,k=v,,', { k: 'v' }],
      // An empty VALUE is kept (`key=` is a well-formed member).
      ['empty=', { empty: '' }],
    ];
    for (const [header, expected] of cases) {
      expect(parseBaggage(header)).toEqual(expected);
    }
  });

  it('refuses non-token keys on write, so the wire format never lies', () => {
    // Writing `k=eq=y` would have EVERY parser read the key as `k`, value
    // `eq=y` — the member is dropped instead of written corrupted.
    expect(serializeBaggage({ 'k=eq': 'y' })).toBeNull();
    expect(serializeBaggage({ ok: 'v', 'bad/key': 'x' })).toBe('ok=v');
    // A lone surrogate cannot be percent-encoded: that member is dropped, never thrown.
    expect(serializeBaggage({ k: '\uD800', ok: 'v' })).toBe('ok=v');
    expect(serializeBaggage({ 'a@b': 'x' })).toBeNull();
    expect(serializeBaggage({ 'a(b': 'x' })).toBeNull();
    // The first `=` splits, so a value may still carry `=`.
    expect(parseBaggage('k=eq=y')).toEqual({ k: 'eq=y' });
    expect(serializeBaggage({ k: 'eq=y' })).toBe('k=eq%3Dy');
  });

  it('enforces the W3C limits: 64 members, 8192 bytes, 4096 per member', () => {
    // 65 members: the 65th is dropped.
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, 'v']));
    const parsed = parseBaggage(
      Object.keys(many)
        .map((k) => `${k}=v`)
        .join(','),
    );
    expect(Object.keys(parsed)).toHaveLength(BAGGAGE_MAX_MEMBERS);
    // A serialized record is capped at the same count on write.
    expect(Object.keys(parseBaggage(serializeBaggage(many)!))).toHaveLength(BAGGAGE_MAX_MEMBERS);
    // A member over 4096 bytes is dropped on read and on write.
    const big = 'x'.repeat(4097);
    expect(parseBaggage(`big=${big},small=v`)).toEqual({ small: 'v' });
    expect(serializeBaggage({ big, small: 'v' })).toBe('small=v');
    // An oversized hostile header stops the scan at the byte bound: two
    // distinct members just under the per-member cap fill the 8192 bytes, and
    // the `ok` member behind them is never examined.
    const member = (prefix: string): string => `${prefix}${'y'.repeat(4091)}=v`;
    const hostile = `${member('a')},${member('b')},ok=v`;
    const hostileParsed = parseBaggage(hostile);
    expect(Object.hasOwn(hostileParsed, 'ok')).toBe(false);
    expect(Object.keys(hostileParsed)).toHaveLength(2);
    // Serialization stops at 8192 bytes total.
    const wide = Object.fromEntries(
      Array.from({ length: 64 }, (_, i) => [`w${i}`, 'z'.repeat(200)]),
    );
    const serialized = serializeBaggage(wide)!;
    expect(serialized.length).toBeLessThanOrEqual(BAGGAGE_MAX_BYTES);
  });

  it('writes headers from a span context and optional baggage, field by field', () => {
    const span = {
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: '01',
    };
    expect(traceHeaders(span)).toEqual({
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    });
    expect(traceHeaders({ ...span, tracestate: 'vendor=1' }, { k: 'v' })).toEqual({
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      tracestate: 'vendor=1',
      baggage: 'k=v',
    });
    // An invalid context yields no traceparent, but allowed baggage still rides.
    expect(traceHeaders({ traceId: 'nope' }, { k: 'v' })).toEqual({ baggage: 'k=v' });
    // Empty baggage adds no header.
    expect(traceHeaders(span, {})).toEqual({
      traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
    });
    // A SpanContext satisfies the same structural source.
    const spanContext: SpanContext = {
      traceId: span.traceId,
      spanId: span.spanId,
      traceFlags: '01',
    };
    expect(traceHeaders(spanContext)).toEqual(traceHeaders(span));
  });
});
