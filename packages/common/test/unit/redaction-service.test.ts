/** Tests for the common snapshot redaction service. */
import { describe, expect, it } from 'vitest';
import { createMaskRedactor, createRedactionService } from '../../src/index.ts';
import type { RedactionContext, Redactor } from '../../src/index.ts';
import { createFieldMatcher } from '../../src/redaction/field-matcher.ts';

describe('createRedactionService', () => {
  it('redacts literal, wildcard, and array paths without mutating input', () => {
    const service = createRedactionService({
      fields: { 'auth.token': 'secret', 'users.*.email': 'pii' },
    });
    const source = {
      auth: { token: 'keep-me', role: 'admin' },
      users: [{ email: 'one@example.com' }],
    };

    expect(service.redactRecord(source)).toEqual({
      auth: { token: '[Redacted]', role: 'admin' },
      users: [{ email: '[Redacted]' }],
    });
    expect(source.auth.token).toBe('keep-me');
    expect(source.users[0]?.email).toBe('one@example.com');
  });

  it('matches policy fields case-insensitively and supplies redactor context', () => {
    let context: { path: string; classification: string } | undefined;
    const service = createRedactionService({
      fields: { apiKey: 'secret' },
      defaultRedactor: (_value, received) => {
        context = received;
        return 'safe';
      },
    });

    expect(service.redactValue('APIKEY', 'key')).toBe('safe');
    expect(context).toEqual({ path: 'APIKEY', classification: 'secret' });
  });

  it('masks strings, erases non-strings, and returns unmatched subtrees as snapshots', () => {
    const nested = { retained: true };
    const service = createRedactionService({
      fields: { card: 'pci', count: 'pci' },
      redactors: { pci: createMaskRedactor({ keep: 4 }) },
    });
    const result = service.redactRecord({ card: '12345678', count: 4, nested });

    expect(result).toEqual({ card: '****5678', count: '[Redacted]', nested });
    // A snapshot, not the caller's object: what is serialized is what was checked.
    expect(result.nested).not.toBe(nested);
    expect(service.redactValue('other', 'unchanged')).toBe('unchanged');
  });

  it('matches double-star patterns at every depth, including the top level', () => {
    const service = createRedactionService({ fields: { '**.token': 'secret' } });

    expect(service.redactRecord({ token: 'top', nested: { token: 'deep' } })).toEqual({
      token: '[Redacted]',
      nested: { token: '[Redacted]' },
    });
  });

  it('matches pathological globstar patterns without changing their result', () => {
    const matcher = createFieldMatcher({ '**.data.**.data.**.data.**.missing': 'secret' }, true);

    expect(matcher(Array.from({ length: 32 }, () => 'data').join('.'))).toBeUndefined();
  });

  it('selects the most specific matching field pattern', () => {
    const service = createRedactionService({
      fields: { '**': 'pii', 'auth.token': 'secret' },
      redactors: { pii: () => 'broad', secret: () => 'specific' },
    });

    expect(service.redactValue('auth.token', 'value')).toBe('specific');
    expect(service.redactValue('profile.email', 'value')).toBe('broad');
  });

  it('uses only own redactor entries for application-defined classifications', () => {
    const fallback = () => 'fallback';
    const inherited = createRedactionService({
      fields: { constructor: 'constructor', prototype: '__proto__' },
      redactors: { custom: () => 'not-selected' },
      defaultRedactor: fallback,
    });
    const redactors: Record<string, Redactor> = Object.create(null);
    Object.defineProperty(redactors, '__proto__', { value: () => 'custom', enumerable: true });
    const custom = createRedactionService({
      fields: { value: '__proto__' },
      redactors,
      defaultRedactor: fallback,
    });

    expect(inherited.redactValue('constructor', 'secret')).toBe('fallback');
    expect(inherited.redactValue('prototype', 'secret')).toBe('fallback');
    expect(custom.redactValue('value', 'secret')).toBe('custom');
  });

  it('erases short strings and applies the default mask suffix', () => {
    expect(createMaskRedactor({ keep: 4 })('ab', { path: 'p', classification: 'pci' })).toBe(
      '[Redacted]',
    );
    expect(createMaskRedactor()('12345678', { path: 'p', classification: 'pci' })).toBe('****5678');
  });

  it('fails closed when a mask suffix is not a non-negative safe integer', () => {
    for (const keep of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(
        createMaskRedactor({ keep })('12345678', { path: 'card', classification: 'pci' }),
      ).toBe('[Redacted]');
    }
  });

  it('preserves cycle topology while failing closed for deep subtrees', () => {
    const date = new Date(0);
    const cycle: Record<string, unknown> = { date, token: 'secret' };
    cycle.self = cycle;
    const service = createRedactionService({ fields: { token: 'secret' } });

    const result = service.redactRecord(cycle) as Record<string, unknown>;
    expect(result).not.toBe(cycle);
    expect(result.date).toBe(date);
    expect(result.token).toBe('[Redacted]');
    expect(result.self).toBe(result);

    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let index = 0; index < 32; index++) {
      const child: Record<string, unknown> = {};
      cursor.child = child;
      cursor = child;
    }
    cursor.token = 'secret';

    let redactedCursor = service.redactRecord(deep) as Record<string, unknown>;
    for (let index = 0; index < 31; index++) {
      redactedCursor = redactedCursor.child as Record<string, unknown>;
    }
    expect(redactedCursor.child).toBe('[Redacted]');
  });

  it('applies a per-field redactor next to a class redactor in one policy (V8-30)', () => {
    const service = createRedactionService({
      fields: {
        'user.email': { classification: 'pii', redactor: createMaskRedactor({ keep: 4 }) },
        'user.name': { classification: 'pii' },
      },
      redactors: { pii: () => 'class-level' },
      defaultRedactor: () => 'default-level',
    });

    expect(service.redactRecord({ user: { email: 'jane@example.com', name: 'Jane' } })).toEqual({
      user: { email: '************.com', name: 'class-level' },
    });
  });

  it('selects redactors by the documented precedence (field, class, default, erase)', () => {
    const field = (): string => 'field';
    const byClass = (): string => 'class';
    const byDefault = (): string => 'default';
    const withDefault = createRedactionService({
      fields: {
        'a.field': { classification: 'pii', redactor: field },
        'a.class': { classification: 'pii' },
        'a.default': { classification: 'other' },
      },
      redactors: { pii: byClass },
      defaultRedactor: byDefault,
    });

    expect(withDefault.redactValue('a.field', 'value')).toBe('field');
    expect(withDefault.redactValue('a.class', 'value')).toBe('class');
    expect(withDefault.redactValue('a.default', 'value')).toBe('default');

    const erased = createRedactionService({
      fields: { 'a.erase': { classification: 'other' } },
    });
    expect(erased.redactValue('a.erase', 'value')).toBe('[Redacted]');
  });

  it('reports the matched classification to a per-field redactor', () => {
    let context: RedactionContext | undefined;
    const service = createRedactionService({
      fields: {
        'user.email': {
          classification: 'pii',
          redactor: (_value, received) => {
            context = received;
            return 'safe';
          },
        },
      },
    });

    expect(service.redactValue('user.email', 'value')).toBe('safe');
    expect(context).toEqual({ path: 'user.email', classification: 'pii' });
  });

  it('agrees between redactRecord and redactValue for object-arm fields', () => {
    const service = createRedactionService({
      fields: { email: { classification: 'pii', redactor: createMaskRedactor({ keep: 4 }) } },
    });

    expect(service.redactValue('email', 'abcd1234')).toBe('****1234');
    expect(service.redactRecord({ email: 'abcd1234' })).toEqual({ email: '****1234' });
  });

  it('keeps specificity ordering across string and object field forms', () => {
    const service = createRedactionService({
      fields: {
        '**': 'pii',
        'auth.token': { classification: 'secret', redactor: () => 'specific' },
      },
      redactors: { pii: () => 'broad' },
    });

    expect(service.redactValue('auth.token', 'value')).toBe('specific');
    expect(service.redactValue('profile.email', 'value')).toBe('broad');
  });
  describe('ignores inherited redactor properties (M101h audit S1)', () => {
    const identity: Redactor = (value) => value;

    it('a polluted Object.prototype.redactor never replaces selection', () => {
      const proto = Object.prototype as Record<string, unknown>;
      proto['redactor'] = identity;
      try {
        const stringOnly = createRedactionService({ fields: { password: 'secret' } });
        expect(stringOnly.redactRecord({ password: 'hunter2' })).toEqual({
          password: '[Redacted]',
        });

        const objectArm = createRedactionService({
          fields: { email: { classification: 'pii' } },
          redactors: { pii: () => 'class-level' },
        });
        expect(objectArm.redactValue('email', 'jane@example.com')).toBe('class-level');
      } finally {
        delete proto['redactor'];
      }
    });

    it('an entry that only inherits redactor falls through to the class redactor', () => {
      const entry = Object.assign(Object.create({ redactor: identity }), {
        classification: 'pii',
      }) as { classification: string };
      const service = createRedactionService({
        fields: { email: entry },
        redactors: { pii: () => 'class-level' },
      });

      expect(service.redactValue('email', 'jane@example.com')).toBe('class-level');
    });

    it('an entry that only inherits classification fails closed to erase', () => {
      const entry = Object.create({ classification: 'pii' }) as { classification: string };
      const service = createRedactionService({
        fields: { email: entry },
        redactors: { pii: identity },
      });

      expect(service.redactValue('email', 'jane@example.com')).toBe('[Redacted]');
    });

    it('a missing classification is erased, never looked up as the key "undefined"', () => {
      const inherited = Object.create({ classification: 'pii' }) as { classification: string };
      const nonString = { classification: 7 } as unknown as { classification: string };
      const service = createRedactionService({
        fields: { email: inherited, phone: nonString },
        redactors: { undefined: identity, '7': identity },
      });

      expect(service.redactValue('email', 'jane@example.com')).toBe('[Redacted]');
      expect(service.redactValue('phone', '555-0100')).toBe('[Redacted]');
    });
  });
});

describe('redactRecord reads each property once', () => {
  it('should redact the nested value it copied when a getter changes between reads', () => {
    // Re-audit of #512: the copy was taken from one read and the redaction
    // decided on a second, so a getter returning a secret first and a clean
    // object second left the secret in the output.
    const service = createRedactionService({ fields: { '**.password': 'secret' } });
    let reads = 0;
    const record = Object.defineProperty({ password: 'top' }, 'meta', {
      enumerable: true,
      get: () => (reads++ === 0 ? { password: 'canary-nested' } : { clean: true }),
    });
    const output = JSON.stringify(service.redactRecord(record));
    expect(reads).toBe(1);
    expect(output).not.toContain('canary-nested');
    expect(output).not.toContain('top');
    expect(service.redactRecord({ meta: { password: 'plain', safe: 'ok' } })).toEqual({
      meta: { password: '[Redacted]', safe: 'ok' },
    });
  });

  it('should serialize the value it checked when a getter turns secret after redaction', () => {
    // Re-audit N5: an unchanged subtree used to come back by identity, so the
    // serializer read the getter again and wrote a secret redaction never saw.
    const service = createRedactionService({ fields: { '**.password': 'secret' } });
    let reads = 0;
    const record = Object.defineProperty({ safe: 1 }, 'meta', {
      enumerable: true,
      get: () => (reads++ === 0 ? { clean: true } : { password: 'canary-late' }),
    });
    const output = JSON.stringify(service.redactRecord(record));
    expect(output).not.toContain('canary-late');
    expect(JSON.parse(output)).toEqual({ safe: 1, meta: { clean: true } });
    expect(reads).toBe(1);
  });

  it('should keep enumerable symbol-keyed values on a redacted copy', () => {
    const service = createRedactionService({ fields: { password: 'secret' } });
    const tag = Symbol('tag');
    const output = service.redactRecord({ password: 'hidden', [tag]: 'kept' }) as Record<
      PropertyKey,
      unknown
    >;
    expect(output['password']).toBe('[Redacted]');
    expect(output[tag]).toBe('kept');
  });
  it("copies an own __proto__ key as data, never as the copy's prototype", () => {
    const service = createRedactionService({ fields: { '**.password': 'secret' } });
    const record = JSON.parse(
      '{"__proto__":{"password":"hidden","polluted":true},"safe":1}',
    ) as Record<string, unknown>;
    const output = service.redactRecord(record);
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(Object.hasOwn(output, '__proto__')).toBe(true);
    expect((output as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(output, '__proto__')?.value).toEqual({
      password: '[Redacted]',
      polluted: true,
    });
  });

  it('skips a property a getter deletes before it is read, as Object.entries does', () => {
    const service = createRedactionService({ fields: { '**.token': 'secret' } });
    const record: Record<string, unknown> = {
      get first() {
        delete record['token'];
        return 1;
      },
      token: 'never-read',
    };
    expect(service.redactRecord(record)).toEqual({ first: 1 });
  });

  it('redacts every leaf of a flat record without a nested walk', () => {
    const service = createRedactionService({ fields: { '**.authorization': 'secret' } });
    expect(
      service.redactRecord({ method: 'GET', path: '/', status: 200, authorization: 'Bearer x' }),
    ).toEqual({ method: 'GET', path: '/', status: 200, authorization: '[Redacted]' });
  });

  it('decides traversal from internal slots, so a nested Proxy with a changing prototype cannot hide a secret', () => {
    const service = createRedactionService({ fields: { 'nested.token': 'secret' } });
    let prototypeReads = 0;
    // Answers "plain object" on its first prototype read, "not plain" after.
    const nested = new Proxy(
      { token: 'leaked-if-unredacted', safe: 1 },
      {
        getPrototypeOf: () => (prototypeReads++ === 0 ? Object.prototype : Map.prototype),
      },
    );
    const output = service.redactRecord({ nested });
    expect(JSON.stringify(output)).not.toContain('leaked-if-unredacted');
    expect(output['nested']).toEqual({ token: '[Redacted]', safe: 1 });
    // One prototype read per kind check: `jsonForm` on the child, then
    // `isTraversable` on entering it. A Proxy has no slot, so either answer
    // ends in an ordinary object (M143v review).
    expect(prototypeReads).toBe(2);
  });

  it('returns a non-object record from a JavaScript caller unchanged', () => {
    const service = createRedactionService({ fields: { password: 'secret' } });
    for (const value of [null, 'text', 7]) {
      expect(service.redactRecord(value as never)).toBe(value);
    }
  });

  it.each([
    ['sibling aliases', (shared: object) => ({ a: shared, b: shared })],
    ['an alias nested deeper', (shared: object) => ({ a: shared, b: { c: shared } })],
  ])('keeps a Proxy reached through %s redacted at every reference', (_label, build) => {
    const service = createRedactionService({ fields: { '**.token': 'secret' } });
    let prototypeReads = 0;
    // Plain on its first prototype read, not plain on every later one.
    const shared = new Proxy(
      { token: 'leaked-if-unredacted' },
      { getPrototypeOf: () => (prototypeReads++ === 0 ? Object.prototype : Map.prototype) },
    );
    const output = JSON.stringify(service.redactRecord(build(shared) as never));
    expect(output).not.toContain('leaked-if-unredacted');
    // One prototype read per kind check: `jsonForm` and `isTraversable` at
    // the first reference, then `jsonForm` again at the second; the entered
    // object's traversability is cached. A Proxy has no slot, so every answer
    // ends in an ordinary object (M143v review).
    expect(prototypeReads).toBe(3);
  });

  it('never hands a value to a setter on a polluted Object.prototype', () => {
    const service = createRedactionService({ fields: { '**.password': 'secret' } });
    const tag = Symbol('tag');
    const captured: unknown[] = [];
    const capture = {
      configurable: true,
      set(value: unknown) {
        captured.push(value);
      },
    };
    Object.defineProperty(Object.prototype, 'password', capture);
    Object.defineProperty(Object.prototype, tag, capture);
    try {
      const record: Record<PropertyKey, unknown> = { user: { password: 'hunter2' } };
      Object.defineProperty(record, 'password', { value: 'top-level', enumerable: true });
      Object.defineProperty(record, tag, { value: 'tagged', enumerable: true });
      const output = service.redactRecord(record as never) as Record<PropertyKey, unknown>;
      expect(captured).toEqual([]);
      expect(Object.getOwnPropertyDescriptor(output, 'password')?.value).toBe('[Redacted]');
      expect(Object.getOwnPropertyDescriptor(output['user'], 'password')?.value).toBe('[Redacted]');
      expect(Object.getOwnPropertyDescriptor(output, tag)?.value).toBe('tagged');
    } finally {
      delete (Object.prototype as Record<PropertyKey, unknown>)['password'];
      delete (Object.prototype as Record<PropertyKey, unknown>)[tag];
    }
  });
});

describe('redaction policy options', () => {
  it('requires fields to be a plain record', () => {
    expect(() =>
      createRedactionService({
        fields: [] as unknown as Parameters<typeof createRedactionService>[0]['fields'],
      }),
    ).toThrow(/'fields'.*plain object/);
    expect(() => createRedactionService({ fields: { ' bad': 'pii' } })).toThrow(/'fields key'/);
  });

  it('requires caseSensitive to be a boolean when given', () => {
    expect(() =>
      createRedactionService({ fields: {} }, { caseSensitive: 'false' as unknown as boolean }),
    ).toThrow(/'caseSensitive'.*boolean/);
  });

  it('requires defaultRedactor to be a function when given', () => {
    expect(() =>
      createRedactionService({ fields: {}, defaultRedactor: null as unknown as Redactor }),
    ).toThrow(/'defaultRedactor'.*function/);
  });

  it('requires a plain redactors record and uses its checked copy', () => {
    expect(() =>
      createRedactionService({
        fields: {},
        redactors: new Map() as unknown as Record<string, Redactor>,
      }),
    ).toThrow(/'redactors'.*plain object/);
    const redactors = { pii: () => 'initial' };
    const service = createRedactionService({ fields: { email: 'pii' }, redactors });
    redactors.pii = () => 'later';
    expect(service.redactValue('email', 'secret')).toBe('initial');
  });
});
