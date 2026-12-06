/**
 * V13-326: redaction sees what the serializer writes.
 *
 * The shared walker used to copy only plain objects and return any other
 * object untouched, so an own `toJSON`, a prototype `toJSON`, a nested
 * `toJSON`, and a class instance with a secret field all reached the log
 * unmasked. Redaction now runs on the JSON form of a value: `toJSON` is
 * applied once, and any object is walked by its own enumerable fields.
 *
 * Each acceptance case below fails on the pre-fix walker; the two controls
 * and the plain-`ArrayBuffer` keeper (binary values passed through before the
 * fix and pass through still) hold on both sides.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { createRedactionService, DEFAULT_SECRET_FIELD_PATTERNS } from '../../src/index.ts';
import type { IRedactionService } from '../../src/index.ts';
import { valueKind } from '../../src/redaction/redaction-service.ts';

/** The framework default policy: the secret patterns the logger applies by default. */
function defaultPolicyService(): IRedactionService {
  return createRedactionService({
    fields: Object.fromEntries(DEFAULT_SECRET_FIELD_PATTERNS.map((path) => [path, 'secret'])),
  });
}

const SECRET_URL = 'postgres://u:pw@host/db';
const MASKED_URL = 'postgres://***@host/db';
const UNSER = '[unserializable value]';

describe('redaction of the JSON form (V13-326)', () => {
  it('masks an own toJSON result that is a string with URL userinfo', () => {
    const service = defaultPolicyService();
    const result = service.redactRecord({
      error: { kind: 'x', toJSON: () => `failed ${SECRET_URL}` },
    });
    expect(result.error).toBe(`failed ${MASKED_URL}`);
  });

  it('masks a prototype toJSON result holding a URL', () => {
    const service = defaultPolicyService();
    class SecretHolder {
      toJSON(): { url: string } {
        return { url: SECRET_URL };
      }
    }
    const result = service.redactRecord({ holder: new SecretHolder() });
    expect(result.holder).toEqual({ url: MASKED_URL });
  });

  it('masks an own toJSON nested two levels deep', () => {
    const service = defaultPolicyService();
    const result = service.redactRecord({
      deep: { nested: { toJSON: () => SECRET_URL } },
    });
    expect((result.deep as { nested: unknown }).nested).toBe(MASKED_URL);
  });

  it("redacts a toJSON result's password the way a plain object's is redacted", () => {
    const service = defaultPolicyService();
    const plain = service.redactRecord({ nested: { password: 'x' } });
    const viaToJson = service.redactRecord({ nested: { toJSON: () => ({ password: 'x' }) } });
    expect(viaToJson).toEqual(plain);
    expect((viaToJson.nested as Record<string, unknown>).password).toBe('[Redacted]');
  });

  it("redacts a class instance's password field like a plain object's", () => {
    const service = defaultPolicyService();
    class Credentials {
      readonly password = 'x';
    }
    const plain = service.redactRecord({ nested: { password: 'x' } });
    const viaClass = service.redactRecord({ nested: new Credentials() });
    expect(viaClass).toEqual(plain);
  });

  it('masks a class instance url field holding userinfo', () => {
    const service = defaultPolicyService();
    class Connection {
      readonly url = SECRET_URL;
    }
    const result = service.redactRecord({ conn: new Connection() });
    expect(result.conn).toEqual({ url: MASKED_URL });
  });

  it('replaces a throwing toJSON with the unserializable constant', () => {
    const service = defaultPolicyService();
    const hostile = {
      toJSON(): never {
        throw new Error('boom');
      },
    };
    expect(service.redactRecord({ r: hostile }).r).toBe('[unserializable value]');
  });

  it('replaces a throwing toJSON getter with the unserializable constant', () => {
    const service = defaultPolicyService();
    const getter = Object.defineProperty({}, 'toJSON', {
      enumerable: true,
      get(): never {
        throw new Error('boom');
      },
    });
    expect(service.redactRecord({ r: getter }).r).toBe('[unserializable value]');
  });

  it('terminates when a toJSON result references the original', () => {
    const service = defaultPolicyService();
    const source: Record<string, unknown> = { password: 'cycle-secret' };
    source.self = { toJSON: () => source };
    const result = service.redactRecord(source);
    expect(result.password).toBe('[Redacted]');
    expect(result.self).toBe(result);
    expect((result.self as Record<string, unknown>).password).toBe('[Redacted]');
  });

  it('terminates when a toJSON returns a fresh object referencing the original at every call', () => {
    // Only the depth bound can stop this walk: every descent re-invokes the
    // `toJSON`, which answers with a new object holding the original again.
    // Nothing may survive into the copies — a `toJSON` function left in a copy
    // is called again by the serializer, outside redaction.
    const service = defaultPolicyService();
    const source: Record<string, unknown> = { password: 'deep-secret' };
    source['toJSON'] = () => ({ self: source, password: 'unredacted-by-redaction' });
    const result = service.redactRecord({ r: source });
    const seen = new Set<object>();
    const violations: string[] = [];
    const visit = (value: unknown): void => {
      if (typeof value === 'string') {
        if (value.includes('deep-secret') || value.includes('unredacted-by-redaction')) {
          violations.push(value);
        }
        return;
      }
      if (typeof value !== 'object' || value === null || seen.has(value)) return;
      seen.add(value);
      for (const child of Object.values(value)) {
        if (typeof child === 'function') violations.push('function survived');
        visit(child);
      }
    };
    visit(result);
    expect(violations).toEqual([]);
  });

  it('calls toJSON exactly once per value per redactRecord call', () => {
    const service = defaultPolicyService();
    let calls = 0;
    const value = {
      password: 'x',
      toJSON: (): { nested: { password: string } } => {
        calls++;
        return { nested: { password: 'x' } };
      },
    };
    service.redactRecord({ v: value });
    expect(calls).toBe(1);
  });

  it('keeps Date and binary values, and writes Map and Error the way JSON.stringify would', () => {
    const service = defaultPolicyService();
    // A Date passes through as the same object, as it always has.
    const date = new Date(0);
    expect(service.redactRecord({ d: date }).d).toBe(date);
    // A Map has no own enumerable entries: JSON.stringify writes {}.
    expect(service.redactRecord({ m: new Map([['a', 1]]) }).m).toEqual({});
    // An Error becomes its serializeError form, with its message masked.
    const err = service.redactRecord({ e: new Error(`failed ${SECRET_URL}`) }).e as {
      name: string;
      message: string;
      stack?: string;
    };
    expect(err.name).toBe('Error');
    expect(err.message).toBe(`failed ${MASKED_URL}`);
    expect(err.stack).not.toContain(':pw@');
    // Binary values pass through as the same object.
    const u8 = new Uint8Array([1, 2, 3]);
    expect(service.redactRecord({ b: u8 }).b).toBe(u8);
    const buf = Buffer.from([1, 2, 3]);
    expect(service.redactRecord({ b: buf }).b).toBe(buf);
  });

  it('keeps a plain ArrayBuffer as the same object', () => {
    const service = defaultPolicyService();
    const buffer = new ArrayBuffer(8);
    expect(service.redactRecord({ b: buffer }).b).toBe(buffer);
  });

  it('CONTROL: gives a plain object exactly the output it gives today', () => {
    const service = defaultPolicyService();
    const result = service.redactRecord({
      url: SECRET_URL,
      nullish: null,
      nested: { password: 'secret', safe: 'ok' },
      list: [{ token: 't' }],
    });
    expect(result).toEqual({
      url: MASKED_URL,
      nullish: null,
      nested: { password: '[Redacted]', safe: 'ok' },
      list: [{ token: '[Redacted]' }],
    });
  });

  it('CONTROL: leaves redactValue unchanged for primitives', () => {
    const service = defaultPolicyService();
    expect(service.redactValue('password', 'hunter2')).toBe('[Redacted]');
    expect(service.redactValue('note', 'plain text')).toBe('plain text');
    expect(service.redactValue('note', SECRET_URL)).toBe(MASKED_URL);
    expect(service.redactValue('count', 7)).toBe(7);
    expect(service.redactValue('flag', true)).toBe(true);
    expect(service.redactValue('absent', null)).toBe(null);
  });
});

describe('redaction of the JSON form — review round 1', () => {
  it('leaves a nested toJSON out of the copy, so the serializer cannot call it', () => {
    const service = defaultPolicyService();
    const value = { a: { toJSON: () => ({ toJSON: () => SECRET_URL }) } };
    const once = service.redactRecord(value);
    expect(JSON.stringify(once)).toBe('{"a":{}}');
    // What JSON.stringify writes for the original, with no redaction at all.
    expect(JSON.stringify(value)).toBe('{"a":{}}');
    // A second pass (the logger runs two with a policy) finds nothing to call.
    expect(JSON.stringify(service.redactRecord(once))).toBe('{"a":{}}');
  });

  it('walks a plain object tagged Date instead of passing it through', () => {
    const service = defaultPolicyService();
    const fake = { [Symbol.toStringTag]: 'Date', password: 'x' };
    expect((service.redactRecord({ a: fake }).a as Record<string, unknown>).password).toBe(
      '[Redacted]',
    );
  });

  it('walks a plain object tagged ArrayBuffer or Error by its fields', () => {
    const service = defaultPolicyService();
    const asBuffer = { [Symbol.toStringTag]: 'ArrayBuffer', password: 'x' };
    const asError = { [Symbol.toStringTag]: 'Error', password: 'x' };
    const result = service.redactRecord({ b: asBuffer, e: asError });
    expect((result.b as Record<string, unknown>).password).toBe('[Redacted]');
    expect((result.e as Record<string, unknown>).password).toBe('[Redacted]');
  });

  it('does not let a throwing toStringTag getter escape redaction', () => {
    const service = defaultPolicyService();
    const hostile = Object.defineProperty({ password: 'x' }, Symbol.toStringTag, {
      get(): never {
        throw new Error('boom');
      },
    });
    const result = service.redactRecord({ h: hostile });
    expect((result.h as Record<string, unknown>).password).toBe('[Redacted]');
  });

  it('gives a Proxy whose tag changes between reads the same answer every time', () => {
    const service = defaultPolicyService();
    let tagReads = 0;
    const proxy = new Proxy(
      { password: 'x' },
      {
        get(target, key, receiver): unknown {
          if (key === Symbol.toStringTag) {
            tagReads++;
            return tagReads === 1 ? 'Object' : 'Date';
          }
          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );
    const result = service.redactRecord({ p: proxy, again: proxy });
    expect((result.p as Record<string, unknown>).password).toBe('[Redacted]');
    expect((result.again as Record<string, unknown>).password).toBe('[Redacted]');
  });

  it('writes boxed primitives as their primitive, masked like any string', () => {
    const service = defaultPolicyService();
    const result = service.redactRecord({
      s: new String(SECRET_URL),
      n: new Number(5),
      b: new Boolean(false),
      i: Object(BigInt(7)) as object,
      viaToJson: { toJSON: () => new String(SECRET_URL) },
    });
    expect(result.s).toBe(MASKED_URL);
    expect(result.n).toBe(5);
    expect(result.b).toBe(false);
    expect(result.i).toBe(BigInt(7));
    expect(result.viaToJson).toBe(MASKED_URL);
  });

  it('calls toJSON with the property key, as JSON.stringify does', () => {
    const service = defaultPolicyService();
    const keys: unknown[] = [];
    const probe = {
      toJSON(key: unknown): string {
        keys.push(key);
        return 'ok';
      },
    };
    service.redactRecord({ named: probe, list: [probe] });
    expect(keys).toEqual(['named', '0']);
  });

  it("walks a record by its own fields, never calling the record's own toJSON", () => {
    const service = defaultPolicyService();
    let called = false;
    const record = {
      url: SECRET_URL,
      toJSON: (): string => {
        called = true;
        return `failed ${SECRET_URL}`;
      },
    } as unknown as Record<string, unknown>;
    const result = service.redactRecord(record);
    // Always a record: the fields are redacted and the toJSON is left out.
    expect(result).toEqual({ url: MASKED_URL });
    expect(called).toBe(false);
    expect(JSON.stringify(result)).toBe(`{"url":"${MASKED_URL}"}`);
  });

  it('checks the slots of a value from another realm', async () => {
    const { runInNewContext } = await import('node:vm');
    const service = defaultPolicyService();
    const foreign = runInNewContext(
      `({ s: new String('${SECRET_URL}'), d: new Date(0), b: new ArrayBuffer(2) })`,
    ) as { s: object; d: object; b: object };
    const result = service.redactRecord({ s: foreign.s, d: foreign.d, b: foreign.b });
    expect(result.s).toBe(MASKED_URL);
    // Another realm's Date has that realm's toJSON, applied as JSON.stringify would.
    expect(result.d).toBe(new Date(0).toISOString());
    expect(result.b).toBe(foreign.b);
    expect(valueKind(runInNewContext('({ password: 1 })') as object)).toBe('object');
    expect(valueKind(runInNewContext('[1, 2]') as object)).toBe('object');
    expect(valueKind(runInNewContext('new (class Foreign {})()') as object)).toBe('object');
    expect(valueKind(runInNewContext('new Number(3)') as object)).toBe('boxed');
    // A non-null prototype whose own prototype throws is ordinary too.
    const twisted = Object.create(
      new Proxy(Object.create(null) as object, {
        getPrototypeOf(): never {
          throw new Error('boom');
        },
      }),
    ) as object;
    expect(valueKind(twisted)).toBe('object');
  });

  it('writes a boxed string on any prototype or tag as JSON.stringify would, never the secret', () => {
    const service = defaultPolicyService();
    const box = (): object => new String(SECRET_URL);
    // Converted with `String(box)`, as `JSON.stringify` does: the result is the
    // string itself where `String.prototype.toString` is reachable, the
    // `Object.prototype` form where only that is, and the unserializable
    // constant where no conversion exists or it throws (stringify throws there).
    const cases: [string, object, unknown][] = [
      ['on a null-prototype object', Object.setPrototypeOf(box(), Object.create(null)), UNSER],
      ['on Object.prototype', Object.setPrototypeOf(box(), Object.prototype), '[object String]'],
      ['on null', Object.setPrototypeOf(box(), null), UNSER],
      [
        'tagged Object',
        Object.defineProperty(box(), Symbol.toStringTag, { value: 'Object' }),
        MASKED_URL,
      ],
      [
        'tagged Anything',
        Object.defineProperty(box(), Symbol.toStringTag, { value: 'Anything' }),
        MASKED_URL,
      ],
      ['on Number.prototype', Object.setPrototypeOf(box(), Number.prototype), UNSER],
      ['on Date.prototype', Object.setPrototypeOf(box(), Date.prototype), UNSER],
      [
        'tagged Number, off its prototype',
        Object.setPrototypeOf(
          Object.defineProperty(box(), Symbol.toStringTag, { value: 'Number' }),
          Object.create(null) as object,
        ),
        UNSER,
      ],
    ];
    for (const [label, value, expected] of cases) {
      const written = service.redactRecord({ v: value }).v;
      expect(written, label).toBe(expected);
      expect(JSON.stringify(written), label).not.toContain(':pw@');
    }
    class DateTagged extends String {
      get [Symbol.toStringTag](): string {
        return 'Date';
      }
    }
    expect(service.redactRecord({ v: new DateTagged(SECRET_URL) }).v).toBe(MASKED_URL);
    // A plain object with a `length` field is still an ordinary object.
    expect(service.redactRecord({ f: { length: 2, password: 'x' } }).f).toEqual({
      length: 2,
      password: '[Redacted]',
    });
  });

  it('treats tagged built-ins and tagged classes as ordinary objects', () => {
    class Tagged {
      get [Symbol.toStringTag](): string {
        return 'Tagged';
      }
    }
    for (const value of [
      new Map([['a', 1]]),
      new Set([1]),
      new URL('https://example.test/x'),
      new Headers({ a: '1' }),
      Promise.resolve(1),
      new Tagged(),
    ]) {
      expect(valueKind(value)).toBe('object');
    }
    // A subclass of a built-in keeps its kind through its tag.
    class Stamp extends Date {}
    expect(valueKind(new Stamp(0))).toBe('date');
  });

  it("applies a boxed value's own or class toJSON before unwrapping it", () => {
    const service = defaultPolicyService();
    class Sensitive extends String {
      toJSON(): string {
        return '[hidden]';
      }
    }
    class SecretNumber extends Number {
      toJSON(): string {
        return '[hidden number]';
      }
    }
    const result = service.redactRecord({
      classString: new Sensitive('sk-live-abc123'),
      ownString: Object.assign(new String('sk-live-abc123'), { toJSON: () => '[own]' }),
      classNumber: new SecretNumber(4111),
      ownNumber: Object.assign(new Number(4111), { toJSON: () => SECRET_URL }),
    });
    expect(result).toEqual({
      classString: '[hidden]',
      ownString: '[own]',
      classNumber: '[hidden number]',
      ownNumber: MASKED_URL,
    });
    expect(JSON.stringify(result)).not.toContain('sk-live');
  });

  it('converts string and number boxes as JSON.stringify does, through their own methods', () => {
    const service = defaultPolicyService();
    class HiddenString extends String {
      override toString(): string {
        return '[hidden]';
      }
    }
    class HiddenNumber extends Number {
      override valueOf(): number {
        return 0;
      }
    }
    const result = service.redactRecord({
      a: new HiddenString('sk-live-abc'),
      b: new HiddenNumber(4111),
      c: Object.assign(new String('sk-live-abc'), { toString: () => '[own hidden]' }),
      d: Object.assign(new String('x'), { [Symbol.toPrimitive]: () => SECRET_URL }),
      e: { toJSON: () => new HiddenString('sk-live-abc') },
    });
    expect(result).toEqual({
      a: '[hidden]',
      b: 0,
      c: '[own hidden]',
      d: MASKED_URL,
      e: '[hidden]',
    });
    expect(JSON.stringify(result)).not.toContain('sk-live');
    const throwing = Object.assign(new String('sk-live-abc'), {
      toString: (): never => {
        throw new Error('boom');
      },
      valueOf: (): never => {
        throw new Error('boom');
      },
    });
    expect(service.redactRecord({ t: throwing }).t).toBe(UNSER);
    // `ToNumber` throws for a bigint `valueOf`, as JSON.stringify does.
    const bigValue = Object.assign(new Number(1), { valueOf: () => 4111111111111111n });
    expect(service.redactRecord({ n: bigValue }).n).toBe(UNSER);
  });

  it("applies a Date or binary subclass's own toJSON, but passes the built-in ones through", () => {
    const service = defaultPolicyService();
    class StampedDate extends Date {
      override toJSON(): string {
        return SECRET_URL;
      }
    }
    class SecretBytes extends Uint8Array {
      toJSON(): { password: string } {
        return { password: 'x' };
      }
    }
    const result = service.redactRecord({ d: new StampedDate(0), b: new SecretBytes(1) });
    expect(result.d).toBe(MASKED_URL);
    expect(result.b).toEqual({ password: '[Redacted]' });
    // The built-in toJSON methods keep the pass-through.
    const date = new Date(0);
    const buf = Buffer.from([1]);
    const bytes = new Uint8Array([1]);
    const kept = service.redactRecord({ date, buf, bytes });
    expect(kept.date).toBe(date);
    expect(kept.buf).toBe(buf);
    expect(kept.bytes).toBe(bytes);
    // A bound toJSON is native code too, but it is not the built-in one.
    const boundDate = Object.assign(new Date(0), {
      toJSON: function toJSON(): string {
        return SECRET_URL;
      }.bind(null),
    });
    expect(service.redactRecord({ b: boundDate }).b).toBe(MASKED_URL);
    // A callable Proxy prints as native code; it is applied, never trusted.
    const proxiedFn = Object.assign(new Date(0), {
      toJSON: new Proxy(function toJSON(): string {
        return SECRET_URL;
      }, {}),
    });
    expect(service.redactRecord({ p: proxiedFn }).p).toBe(MASKED_URL);
    // An own override on a Buffer is the caller's, and is applied.
    const overridden = Object.assign(Buffer.from([1]), { toJSON: () => ({ password: 'x' }) });
    expect(service.redactRecord({ o: overridden }).o).toEqual({ password: '[Redacted]' });
    // A prototype chain that loops forever is walked a bounded number of steps.
    const looping: object = new Proxy(
      {},
      {
        getPrototypeOf: (): object => looping,
        get: (_target, key): unknown => (key === 'toJSON' ? () => SECRET_URL : undefined),
      },
    );
    const loopBytes = Object.setPrototypeOf(new Uint8Array(1), looping) as object;
    expect(service.redactRecord({ l: loopBytes }).l).toBe(MASKED_URL);
    // A Proxy on the prototype chain cannot be walked: its toJSON is applied.
    const proxied = Object.setPrototypeOf(
      new Uint8Array(1),
      new Proxy(Uint8Array.prototype, {
        getPrototypeOf(): never {
          throw new Error('boom');
        },
        get: (target, key, receiver): unknown =>
          key === 'toJSON' ? () => SECRET_URL : Reflect.get(target, key, receiver),
      }),
    ) as object;
    expect(service.redactRecord({ p: proxied }).p).toBe(MASKED_URL);
  });

  it('does not let a revoked Proxy escape redaction', () => {
    const service = defaultPolicyService();
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => service.redactRecord({ a: proxy })).not.toThrow();
    expect(valueKind(proxy)).toBe('object');
  });

  it('answers a record for a boxed record, walked by its own fields', () => {
    const service = defaultPolicyService();
    const result = service.redactRecord(new String('x') as unknown as Record<string, unknown>);
    expect(typeof result).toBe('object');
    expect(result).toEqual({ 0: 'x' });
  });

  it('applies an own toJSON set on a Date or a binary value, never the built-in one', () => {
    const service = defaultPolicyService();
    const date = Object.assign(new Date(0), { toJSON: () => 'redis://u:p@h' });
    const bytes = Object.assign(new Uint8Array([1]), { toJSON: () => ({ password: 'x' }) });
    const result = service.redactRecord({ d: date, b: bytes });
    expect(result.d).toBe('redis://***@h');
    expect(result.b).toEqual({ password: '[Redacted]' });
    // Without an own toJSON, both pass through as the same objects.
    const plainDate = new Date(0);
    const buf = Buffer.from([1]);
    const kept = service.redactRecord({ d: plainDate, b: buf });
    expect(kept.d).toBe(plainDate);
    expect(kept.b).toBe(buf);
  });

  it('takes the fast path for a plain object: one prototype read and one own-key check', () => {
    const traps: string[] = [];
    const handler: ProxyHandler<object> = {};
    for (const trap of [
      'get',
      'has',
      'getOwnPropertyDescriptor',
      'getPrototypeOf',
      'ownKeys',
    ] as const) {
      (handler as Record<string, unknown>)[trap] = (...args: unknown[]): unknown => {
        traps.push(trap);
        return (Reflect[trap] as (...a: unknown[]) => unknown)(...args);
      };
    }
    expect(valueKind(new Proxy({}, handler), () => false)).toBe('object');
    expect(traps).toEqual(['getPrototypeOf', 'getOwnPropertyDescriptor']);
  });

  it('answers ordinary object for objects that only inherit a built-in prototype', () => {
    expect(valueKind(Object.create(Date.prototype) as object)).toBe('object');
    expect(valueKind(Object.create(ArrayBuffer.prototype) as object)).toBe('object');
    expect(valueKind(Object.create(String.prototype) as object)).toBe('object');
    class Holder {
      readonly password = 'x';
    }
    expect(valueKind(new Holder())).toBe('object');
    expect(valueKind(Object.create(null) as object)).toBe('object');
    const throwingProto = new Proxy(
      {},
      {
        getPrototypeOf(): never {
          throw new Error('boom');
        },
      },
    );
    expect(valueKind(throwingProto)).toBe('object');
  });

  it('decides the kind from internal slots, with a guarded fallback without Error.isError', () => {
    expect(valueKind(new Date(0))).toBe('date');
    expect(valueKind(new ArrayBuffer(1))).toBe('binary');
    expect(valueKind(new Uint8Array(1))).toBe('binary');
    expect(valueKind(new TypeError('x'))).toBe('error');
    expect(valueKind(new String('x'))).toBe('boxed');
    expect(valueKind({})).toBe('object');
    expect(valueKind(new Proxy(new Date(0), {}))).toBe('object');
    // The fallback: `instanceof`, guarded against a Proxy whose prototype read throws.
    expect(valueKind(new RangeError('x'), undefined)).toBe('error');
    expect(valueKind({}, undefined)).toBe('object');
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf(): never {
          throw new Error('boom');
        },
      },
    );
    expect(valueKind(hostile, undefined)).toBe('object');
  });
});
