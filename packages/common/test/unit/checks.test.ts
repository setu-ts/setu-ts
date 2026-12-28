import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  callbackAnswers,
  describeValueKind,
  observeCallback,
  observeRefusedInput,
  optionChecks,
} from '../../src/checks.ts';
import type { OptionChecks } from '../../src/checks.ts';
import { ODD_VALUE_MARKER, oddValues, refusedValues } from '../fixtures/odd-values.ts';

const checks = optionChecks('cache-plugin');
const name = 'testOption';
const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

type Kind = keyof OptionChecks<never>;
const operations = {
  boolean: (c, v) => c.boolean(name, v),
  oneOf: (c, v) => c.oneOf(name, v, ['fast', 'slow']),
  text: (c, v) => c.text(name, v),
  path: (c, v) => c.path(name, v),
  number: (c, v) => c.number(name, v),
  timerMs: (c, v) => c.timerMs(name, v),
  textList: (c, v) => c.textList(name, v),
  pathPatterns: (c, v) => c.pathPatterns(name, v),
  numberList: (c, v) => c.numberList(name, v),
  func: (c, v) => c.func(name, v as () => void),
  functionList: (c, v) => c.functionList(name, v as readonly (() => void)[]),
  object: (c, v) => c.object(name, v as object),
  record: (c, v) => c.record(name, v as Readonly<Record<string, unknown>>),
} satisfies Record<Kind, (checks: OptionChecks<undefined>, value: unknown) => unknown>;

const controls: Readonly<Record<Kind, unknown>> = {
  boolean: false,
  oneOf: 'slow',
  text: 'hello world',
  path: '/ready',
  number: -0.5,
  timerMs: 2,
  textList: ['one', 'two'],
  pathPatterns: ['/ready', /^\/admin/],
  numberList: [0, -1, 2.5],
  func: (n: number) => n > 0,
  functionList: [(n: number) => n > 0],
  object: { named: true },
  record: { nested: { mutable: true }, missing: undefined, nothing: null },
};

describe('optionChecks', () => {
  for (const [key, run] of Object.entries(operations)) {
    const kind = key as Kind;
    describe(kind, () => {
      it('returns undefined for an omitted option and refuses it when required', () => {
        expect(run(checks, undefined)).toBeUndefined();
        expect(() => run(checks.required, undefined)).toThrow(TypeError);
      });

      it('returns accepted controls in both modes', () => {
        for (const mode of [checks, checks.required]) {
          expect(run(mode, controls[kind])).toEqual(controls[kind]);
          const refused = refusedValues(kind).map(({ label }) => label);
          for (const { label, make } of oddValues) {
            if (!refused.includes(label)) {
              const value = make();
              expect(run(mode, value)).toEqual(value);
            }
          }
        }
      });

      it.each(refusedValues(kind, ['undefined']))(
        'refuses $label without including its contents',
        async ({ make }) => {
          const value = make();
          // Option checks inspect values without taking ownership of an input promise.
          if (value instanceof Promise) void value.catch(() => undefined);
          for (const mode of [checks, checks.required]) {
            let error: unknown;
            try {
              run(mode, value);
            } catch (failure) {
              error = failure;
            }
            const numeric = typeof value === 'number' && (kind === 'timerMs' || kind === 'number');
            expect(error).toBeInstanceOf(numeric ? RangeError : TypeError);
            expect((error as Error).message).toContain(`cache-plugin: '${name}`);
            expect((error as Error).message).toMatch(/must be .+; received .+\. /);
            expect((error as Error).message).not.toContain(ODD_VALUE_MARKER);
          }
          if (value instanceof Promise) await turn();
        },
      );
    });
  }

  it('returns the original options object without reading its members', () => {
    const getter = vi.fn(() => false);
    class Options {}
    Object.defineProperty(Options.prototype, 'flag', { get: getter });
    const instance = new Options();
    expect(checks.required.object('options', instance)).toBe(instance);
    expect(getter).not.toHaveBeenCalled();
    const dictionary: object = Object.create(null);
    expect(checks.object('options', dictionary)).toBe(dictionary);
  });

  it('accepts an options object with its own tag and a module namespace', async () => {
    class Tagged {
      readonly [Symbol.toStringTag] = 'Tagged';
    }
    const tagged = new Tagged();
    expect(checks.object('options', tagged)).toBe(tagged);
    const namespace: object = await import('../fixtures/odd-values.ts');
    expect(checks.object('options', namespace)).toBe(namespace);
  });

  it('reads the failures of every promise inside a refused value', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const late = (): Promise<never> =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 5));
    const getter = vi.fn(() => 1);
    try {
      const looped: Record<string, unknown> = { inner: [late(), { deep: [late()] }] };
      looped['self'] = looped;
      Object.defineProperty(looped, 'read', { enumerable: true, get: getter });
      observeRefusedInput(late());
      observeRefusedInput(looped);
      observeRefusedInput(Object.assign(Object.create(null) as object, { member: late() }));
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      observeRefusedInput([proxy, null, 'text', late()]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
      expect(getter).not.toHaveBeenCalled();

      class Holder {
        member = late();
      }
      observeRefusedInput(new Holder());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toHaveBeenCalledOnce();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('reads a bounded number of entries, and tests only possible promises', () => {
    const then = vi.spyOn(Promise.prototype, 'then');
    try {
      observeRefusedInput([[], {}, 'text', [{}]]);
      expect(then).not.toHaveBeenCalled();
      // The entry the refusal names is tested once, to describe its kind.
      expect(() => checks.textList('names', [{}, {}, {}])).toThrow(TypeError);
      expect(then).toHaveBeenCalledTimes(1);
    } finally {
      then.mockRestore();
    }
    const read = vi.fn();
    const list = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor: (target, key) => {
        read();
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    list.length = 300_000;
    read.mockClear();
    observeRefusedInput(list);
    expect(read).toHaveBeenCalledTimes(100_000);
  });

  it('reads plain objects before long lists', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      observeRefusedInput(
        Array.from({ length: 100 }, () => ({
          numbers: Array.from({ length: 2000 }, () => 0),
          data: { late: Promise.reject(new Error('late')) },
        })),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('accepts an instance of a class that extends a built-in value', () => {
    class Store extends Map<string, string> {}
    class Entries extends Set<string> {}
    class Failure extends Error {}
    for (const instance of [new Store(), new Entries(), new Failure('x')]) {
      expect(checks.required.object('store', instance)).toBe(instance);
    }
    class Items extends Array<string> {}
    for (const builtIn of [new Map(), new Set(), new TypeError('x'), new Items()]) {
      expect(() => checks.object('store', builtIn)).toThrow(TypeError);
    }
  });

  it('requires an options object without a callable then method', () => {
    for (const invalid of [
      new Date(),
      /a/,
      new Set(),
      new Map(),
      new Uint8Array(1),
      new ArrayBuffer(1),
      ['x'],
      new Number(1),
      new String('x'),
      {
        then(): void {},
      },
      {
        get then(): never {
          throw new Error('unreadable');
        },
      },
    ]) {
      expect(() => checks.object('options', invalid)).toThrow('options');
    }
  });

  it('uses the error factory for wrong types and out-of-range numbers', () => {
    const replacement = new Error('custom');
    const error = vi.fn(() => replacement);
    const custom = optionChecks('sample', { error });
    expect(() => custom.required.boolean('enabled', null)).toThrow(replacement);
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('null'), 'type');
    expect(() => custom.number('count', 1.5, { integer: true })).toThrow(replacement);
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('1.5'), 'range');
  });

  it('names the owner, option, allowed values, kind, remedy and entry index', () => {
    expect(() => checks.boolean('enabled', ODD_VALUE_MARKER)).toThrow(
      "cache-plugin: 'enabled' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.",
    );
    expect(() => checks.oneOf('mode', ODD_VALUE_MARKER, ['on', 'off'])).toThrow("'on', 'off'");
    expect(() => checks.number('count', '60')).toThrow('Number(value)');
    expect(() => checks.textList('entries', ['good', ''])).toThrow(/entries\[1\].*use \[value\]/);
    expect(() => checks.numberList('entries', [1, '60'])).toThrow(/entries\[1\].*use \[value\]/);
  });

  it('refuses coercible text, numbers and boxed booleans', () => {
    expect(() => checks.number('delay', '60')).toThrow(TypeError);
    for (const value of ['false', 1, new Boolean(true)]) {
      expect(() => checks.boolean('enabled', value)).toThrow(TypeError);
    }
  });

  it('returns frozen shallow copies and reads each getter only once', () => {
    const child = {};
    let listReads = 0;
    const input = ['before', 'stable'];
    Object.defineProperty(input, 0, { get: () => (++listReads === 1 ? 'before' : '') });
    const list = checks.required.textList('list', input);
    input[1] = 'after';
    expect(listReads).toBe(1);
    expect(list).toEqual(['before', 'stable']);
    expect(Object.isFrozen(list)).toBe(true);

    let recordReads = 0;
    const original = {
      get field() {
        return ++recordReads === 1 ? child : null;
      },
      other: 1,
    };
    const record = checks.required.record('record', original);
    original.other = 2;
    expect(recordReads).toBe(1);
    expect(record.field).toBe(child);
    expect(record.other).toBe(1);
    expect(Object.isFrozen(record)).toBe(true);
  });

  it('requires real arrays, refuses holes including inherited entries and accepts empty lists', () => {
    expect(() => checks.textList('items', { 0: 'a', length: 1 })).toThrow(TypeError);
    const sparse = new Array<string>(1);
    Object.setPrototypeOf(sparse, ['inherited']);
    expect(() => checks.textList('items', sparse)).toThrow(/items\[0\].*undefined/);
    expect(checks.required.textList('items', [])).toEqual([]);
  });

  it.each([' ', '\t', '\u0000', '\u0080', '\u200b', '\u2060', '\u0085', '\u2003'])(
    'refuses white space, control and format characters at text edges (%j)',
    (edge) => {
      for (const value of [edge, edge + ODD_VALUE_MARKER, ODD_VALUE_MARKER + edge]) {
        expect(() => checks.text('value', value)).toThrow(TypeError);
        expect(() => checks.textList('value', [value])).toThrow(TypeError);
        expect(() => checks.record('value', { [value]: 1 })).toThrow(TypeError);
      }
      expect(() => checks.pathPatterns('patterns', [`/ok${edge}`])).toThrow(TypeError);
    },
  );

  it('requires slash paths without controls and accepts regular expressions from another realm', () => {
    expect(checks.path('path', '/a b')).toBe('/a b');
    expect(() => checks.path('path', 'relative')).toThrow(TypeError);
    expect(() => checks.path('path', '/a\u007fb')).toThrow(TypeError);
    const foreign: unknown = runInNewContext('/^\\/foreign/');
    expect(checks.pathPatterns('patterns', ['/a', foreign])).toEqual(['/a', foreign]);
  });

  it('refuses objects that only claim to be regular expressions', () => {
    expect(() => checks.pathPatterns('patterns', [{ [Symbol.toStringTag]: 'RegExp' }])).toThrow(
      TypeError,
    );
  });

  it('enforces inclusive bounds, explicit Infinity and timer limits', () => {
    const range = { min: 2, max: 4, integer: true };
    expect(checks.number('n', 2, range)).toBe(2);
    expect(checks.number('n', 4, range)).toBe(4);
    for (const value of [1, 5, 2.5, NaN, Infinity, -Infinity]) {
      expect(() => checks.number('n', value, range)).toThrow(RangeError);
    }
    expect(checks.number('n', Infinity, { ...range, infinity: true })).toBe(Infinity);
    expect(() => checks.number('n', -Infinity, { infinity: true })).toThrow(RangeError);
    expect(() => checks.numberList('n', [1, 5], { max: 4 })).toThrow(RangeError);
    expect(() => checks.number('n', 0, { min: Number.MIN_VALUE })).toThrow('a number above 0');
    expect(checks.timerMs('ms', 2_147_483_647)).toBe(2_147_483_647);
    expect(() => checks.timerMs('ms', 2_147_483_648)).toThrow(RangeError);
    expect(checks.timerMs('ms', 0, { zero: true })).toBe(0);
    expect(() => checks.timerMs('ms', 0, { zero: false })).toThrow(RangeError);
  });

  it('accepts plain and null-prototype records and copies __proto__ as an own key', () => {
    const foreign = runInNewContext('({ key: 1 })') as Readonly<Record<string, number>>;
    expect(checks.record('foreign', foreign)).toEqual({ key: 1 });
    const input: Record<string, unknown> = Object.create(null);
    input.__proto__ = { marker: ODD_VALUE_MARKER };
    const snapshot = checks.required.record('input', input);
    expect(Object.hasOwn(snapshot, '__proto__')).toBe(true);
    expect(snapshot.__proto__).toBe(input.__proto__);
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
    expect(() => checks.record('input', Object.create({ parent: true }))).toThrow(TypeError);
  });

  it('preserves non-enumerable own keys and checks their text', () => {
    const input = Object.defineProperty({}, 'own', { value: 1 });
    const snapshot = checks.required.record('input', input);
    expect(Object.hasOwn(snapshot, 'own')).toBe(true);
    expect(Object.keys(snapshot)).toEqual([]);
    expect(() => checks.record('input', Object.defineProperty({}, ' bad', { value: 1 }))).toThrow(
      /'input key'/,
    );
  });
});

describe('callback checks', () => {
  it('describes a function, hostile object and a thenable without reading contents into the message', () => {
    expect(describeValueKind(() => undefined)).toBe('a function');
    const hostile = {
      get then(): never {
        throw new Error(ODD_VALUE_MARKER);
      },
    };
    expect(describeValueKind(hostile)).toBe('an object');
    expect(describeValueKind({ then() {} })).toBe('a promise');
  });

  it('reports a thrown callback or rejecting promise once and drops reporting failures', async () => {
    const error = new Error('callback failed');
    const thrown = vi.fn(() => {
      throw new Error('sink failed');
    });
    const rejected = vi.fn(() => Promise.reject(new Error('sink failed')));
    observeCallback(() => {
      throw error;
    }, thrown);
    observeCallback(() => Promise.reject(error), rejected);
    const unused = vi.fn();
    observeCallback(() => Promise.resolve(), unused);
    await turn();
    expect(thrown).toHaveBeenCalledExactlyOnceWith(error);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(error);
    expect(unused).not.toHaveBeenCalled();
  });

  it('warns once, debugs later, and uses the configured undefined answer without logging', () => {
    const warn = vi.fn();
    const debug = vi.fn();
    const answers = callbackAnswers('common', 'contains', () => ({ warn, debug }));
    expect(answers.yesNo(true, false)).toBe(true);
    expect(answers.yesNo(false, true)).toBe(false);
    expect(answers.yesNo(undefined, true, false)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(answers.yesNo(ODD_VALUE_MARKER, false)).toBe(false);
    expect(answers.yesNo(5, true)).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "'contains' callback must return a boolean; received a string. Using false.",
      ),
    );
    expect(debug).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('received a number. Using true.'),
    );
    expect(warn.mock.calls[0]?.[0]).not.toContain(ODD_VALUE_MARKER);
  });

  it('handles a missing, throwing or rejecting logger', async () => {
    expect(callbackAnswers('common', 'callback').yesNo(null, true)).toBe(true);
    expect(callbackAnswers('common', 'callback', () => undefined).yesNo(null, false)).toBe(false);
    expect(
      callbackAnswers('common', 'callback', () => {
        throw new Error('logger');
      }).yesNo(null, true),
    ).toBe(true);
    const warn = vi.fn(() => Promise.reject(new Error('logger')));
    expect(
      callbackAnswers('common', 'callback', () => ({ warn, debug: warn })).yesNo(null, true),
    ).toBe(true);
    await turn();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('observes rejecting promises and thenables before refusing or replacing them', async () => {
    const answers = callbackAnswers('common', 'resolve');
    const reject = () => Promise.reject(new Error(ODD_VALUE_MARKER));
    const then = vi.fn((_resolve: unknown, fail: (error: unknown) => void) =>
      fail(new Error(ODD_VALUE_MARKER)),
    );
    const getter = vi.fn(() => then);
    const thenable: unknown = Object.defineProperty({}, 'then', { get: getter });
    expect(answers.yesNo(reject(), false)).toBe(false);
    expect(() => answers.text(reject())).toThrow(
      "common: 'resolve' callback must return a non-blank string.",
    );
    expect(() => answers.sync(reject())).toThrow(
      "common: 'resolve' callback must return synchronously.",
    );
    expect(() => answers.sync(thenable)).toThrow(TypeError);
    expect(then).toHaveBeenCalledTimes(1);
    expect(() =>
      answers.sync({
        get then() {
          throw new Error(ODD_VALUE_MARKER);
        },
      }),
    ).toThrow(TypeError);
    expect(answers.sync({ then: 1 })).toEqual({ then: 1 });
    expect(answers.text('  ok  ')).toBe('  ok  ');
    expect(() => answers.text(' \t')).toThrow(TypeError);
    await turn();
    expect(then).toHaveBeenCalledTimes(1);
    expect(getter).toHaveBeenCalledTimes(1);
  });
});

describe('refused values', () => {
  it('observes a refused promise and leaves another thenable alone', async () => {
    const checks = optionChecks('common');
    const unhandled = vi.fn();
    const then = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      expect(() => checks.boolean('flag', Promise.reject(new Error('late')))).toThrow("'flag'");
      const late = [Promise.reject(new Error('one')), Promise.reject(new Error('two'))];
      expect(() => checks.textList('names', late)).toThrow("'names[0]'");
      expect(describeValueKind(Promise.reject(new Error('late')))).toBe('a promise');
      expect(() => checks.boolean('flag', { then })).toThrow('received a promise');
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(unhandled).not.toHaveBeenCalled();
      expect(then).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('shows a number only when it is outside a range', () => {
    const checks = optionChecks('common');
    expect(() => checks.text('token', 1234567890)).toThrow('received a number.');
    expect(() => checks.number('port', 70_000, { max: 65_535 })).toThrow('the number 70000');
    expect(() => checks.number('port', NaN)).toThrow('received NaN');
  });
});
