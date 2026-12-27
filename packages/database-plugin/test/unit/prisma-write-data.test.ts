/**
 * The write data a Prisma client receives, checked in `checkedData` before the
 * client is called: an object tagged as a Decimal that is not one, a reserved
 * key inside the answer of a `toJSON()`, and data nested too deep — beside the
 * values that must still be stored exactly as they are given.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import { InvalidFieldValueError } from '@setu-ts/common';
import { PRISMA_RESERVED_NAME } from '../../src/query/query-input.ts';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';

const TYPES: Record<string, string> = {
  id: 'Int',
  js: 'Json',
  amount: 'Decimal',
  at: 'DateTime',
  tags: 'String',
};

/** As Prisma has it: every name is an own property of `fields`. */
const FIELDS: Record<string, { typeName: string }> = Object.fromEntries(
  Object.entries(TYPES).map(([name, typeName]) => [name, { typeName }]),
);

type RecordedWrite = { data: Record<string, unknown> };

/** A client whose `Doc` delegate records the data of the writes it receives, and how often it is called. */
async function database(fields: Record<string, { typeName: string }> | null = FIELDS) {
  const written: RecordedWrite[] = [];
  let calls = 0;
  const row = { id: 1, js: null, tags: null, amount: null, at: null };
  const count = (): number => {
    calls += 1;
    return 1;
  };
  const delegate: Record<string, unknown> = {
    ...(fields === null ? {} : { fields }),
    findUnique: () => {
      calls += 1;
      return Promise.resolve(row);
    },
    findMany: () => {
      calls += 1;
      return Promise.resolve([row]);
    },
    count: () => Promise.resolve(count()),
    create: (args: RecordedWrite) => {
      calls += 1;
      written.push(args);
      return Promise.resolve({ ...row, ...args.data });
    },
    update: (args: RecordedWrite) => {
      calls += 1;
      written.push(args);
      return Promise.resolve({ ...row, ...args.data });
    },
  };
  const client: Record<string, unknown> = {
    _activeProvider: 'postgresql',
    doc: delegate,
  };
  client['$connect'] = () => Promise.resolve();
  client['$disconnect'] = () => Promise.resolve();
  client['$transaction'] = (work: (tx: unknown) => unknown) => Promise.resolve(work(client));
  const adapter = new PrismaAdapter({ prismaClient: client as never });
  await adapter.connect();
  const source = adapter.createDataSource('Doc');
  return { written, source, calls: () => calls };
}

/** A value holding exactly `n` containers, nested one inside the next. */
function deep(n: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let level = 1; level < n; level += 1) value = { a: value };
  return value;
}

/** A value holding exactly `n` containers, alternating list and object. */
function mixed(n: number): unknown {
  let value: unknown = { leaf: 1 };
  for (let level = 1; level < n; level += 1) {
    value = level % 2 === 0 ? { a: value } : [value];
  }
  return value;
}

/** `count` containers wrapped around `value`, so `value` sits `count + 1` levels down. */
function wrapped(value: unknown, count: number): Record<string, unknown> {
  let holder: unknown = value;
  for (let level = 0; level < count; level += 1) holder = { a: holder };
  return holder as Record<string, unknown>;
}

/** The refusal every misfit takes: the class, its 400 hint, and a client never called. */
function expectFieldRefusal(error: unknown): void {
  expect(error).toBeInstanceOf(InvalidFieldValueError);
  expect(httpStatusHintOf(error)?.status).toBe(400);
}

describe('an object tagged as a Decimal', () => {
  it('is refused for its own tag, in a field of no declared type', async () => {
    const { source, calls } = await database();
    const error: unknown = await source
      .create({ id: 1, js: { toStringTag: '[object Decimal]', d: 'lookalike' } })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });

  it('is refused for an inherited tag', async () => {
    const { source, calls } = await database();
    const tagged = Object.create({ toStringTag: '[object Decimal]' }) as object;
    const error: unknown = await source
      .create({ id: 1, js: tagged })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });

  it('is refused in a list, with and without client fields, and under set', async () => {
    const tagged = { toStringTag: '[object Decimal]' };
    for (const [client, js] of [
      [await database(null), [tagged]],
      [await database(), [tagged]],
      [await database(), { set: tagged }],
    ] as const) {
      const error: unknown = await client.source.update(1, { js }).catch((error: unknown) => error);
      expectFieldRefusal(error);
      expect(client.calls()).toBe(0);
    }
  });

  it('is refused on Decimal and DateTime fields, where a real decimal is not', async () => {
    const { source, calls, written } = await database();
    for (const field of ['amount', 'at']) {
      const error: unknown = await source
        .create({ id: 1, [field]: { toStringTag: '[object Decimal]' } })
        .catch((error: unknown) => error);
      expectFieldRefusal(error);
    }
    const decimal = { s: 1, e: 0, d: [7], toFixed: () => '7' };
    await source.create({ id: 1, amount: decimal });
    expect(written[0]?.data).toMatchObject({ amount: decimal });
    expect(calls()).toBe(1);
  });

  it("is refused without calling the tagged object's own toFixed", async () => {
    const { source, calls } = await database();
    let called = false;
    const tagged = {
      toStringTag: '[object Decimal]',
      toFixed: (): string => {
        called = true;
        return '1';
      },
    };
    const error: unknown = await source
      .create({ id: 1, js: tagged })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(called).toBe(false);
    expect(calls()).toBe(0);
  });
});

describe('the answer of a toJSON()', () => {
  it('is refused when it carries the marker key at the top', async () => {
    const { source, calls } = await database();
    const error: unknown = await source
      .create({ id: 1, js: { toJSON: () => ({ $type: 'Json', value: 'x' }) } })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });

  it('is refused when it carries the reserved argument name at the top', async () => {
    const { source, calls } = await database();
    const error: unknown = await source
      .create({ id: 1, js: { toJSON: () => ({ [PRISMA_RESERVED_NAME]: true }) } })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });

  it('is refused when the key sits nested in the answer', async () => {
    const { source, calls } = await database();
    const error: unknown = await source
      .create({ id: 1, js: { toJSON: () => ({ ok: { $type: 'Json' } }) } })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });

  it('is refused when the key sits inside a nested toJSON() answer', async () => {
    const { source, calls } = await database();
    const error: unknown = await source
      .create({
        id: 1,
        js: { toJSON: () => ({ inner: { toJSON: () => ({ [PRISMA_RESERVED_NAME]: 1 }) } }) },
      })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });

  it('is stored unchanged when it carries none of the keys, and its toJSON() is asked once', async () => {
    const { source, calls, written } = await database();
    let answers = 0;
    const holder = {
      toJSON: (): unknown => {
        answers += 1;
        return { plain: 1 };
      },
    };
    await source.create({ id: 1, js: holder });
    expect(answers).toBe(1);
    expect(written[0]?.data).toEqual({ id: 1, js: holder });
    expect(calls()).toBe(1);
  });

  it('is refused for a key of an object whose toJSON() answers itself', async () => {
    class Itself {
      constructor(fields: object) {
        Object.assign(this, fields);
      }
      toJSON(): this {
        return this;
      }
    }
    const { source, written } = await database();
    const error: unknown = await source
      .create({ id: 1, js: new Itself({ $type: 'Json', value: 'x' }) })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(written).toHaveLength(0);
    const stored = new Itself({ plain: 1 });
    await source.create({ id: 1, js: stored });
    expect(written[0]?.data).toEqual({ id: 1, js: stored });
  });

  it('is refused for a key at either step at which it is read', async () => {
    const { source, written } = await database();
    const marked = { $type: 'Json', value: 'x' };
    class Inherited {
      readonly value = 1;
      get $type(): string {
        return 'Raw';
      }
    }
    for (const js of [
      // On the answer itself, and on what its own toJSON() returns.
      { toJSON: () => ({ ...marked, toJSON: () => ({ plain: 1 }) }) },
      { toJSON: () => ({ toJSON: () => marked }) },
      // A member is asked once, so its answer is written with the key.
      { toJSON: () => ({ m: { toJSON: () => ({ ...marked, toJSON: () => 1 }) } }) },
      { toJSON: () => new Inherited() },
      { toJSON: () => ({ m: [new Inherited()] }) },
    ]) {
      expectFieldRefusal(await source.create({ id: 1, js }).catch((error: unknown) => error));
    }
    expect(written).toHaveLength(0);
  });

  it('is stored with a key that Prisma does not read', async () => {
    const { source, written } = await database();
    const list = Object.assign([1], { $type: 'Json' });
    for (const answer of [{ $type: undefined, a: 1 }, { $type: 5 }, { m: { $type: null } }, list]) {
      const js = { toJSON: () => answer };
      await source.create({ id: 1, js });
      expect(written.at(-1)?.data).toEqual({ id: 1, js });
    }
  });

  it('is asked with the name JSON gives it', async () => {
    const { source, written } = await database();
    const names: unknown[] = [];
    const member = {
      toJSON: (name?: unknown): string => {
        names.push(name);
        return 'x';
      },
    };
    const js = { toJSON: () => ({ when: member, list: [member] }) };
    await source.create({ id: 1, js });
    expect(names).toEqual(['when', '0']);
    expect(written).toHaveLength(1);
  });

  it('is not asked of a list in plain data, whose members Prisma reads', async () => {
    const { source, written } = await database();
    const list = (members: unknown[], answer: unknown): unknown[] =>
      Object.assign(members, { toJSON: () => answer });
    const stored = list([1, 2], { $type: 'Raw' });
    await source.create({ id: 1, js: stored });
    expect(written[0]?.data['js']).toBe(stored);
    for (const js of [
      list([{ $type: '' }], 1),
      list([deep(1_000)], 1),
      list([{ toStringTag: '[object Decimal]' }], 1),
      list([{ toJSON: () => ({ v: { $type: 'Raw', value: 1 } }) }], 1),
    ]) {
      expectFieldRefusal(await source.create({ id: 2, js }).catch((error: unknown) => error));
    }
    // Inside an answer JSON does ask the list.
    const answered = { toJSON: () => ({ m: list([1], { $type: 'Raw' }) }) };
    expectFieldRefusal(
      await source.create({ id: 2, js: answered }).catch((error: unknown) => error),
    );
    expect(written).toHaveLength(1);
  });

  it('leaves a Date, bytes and a real decimal untouched', async () => {
    const { source, calls, written } = await database();
    const at = new Date(0);
    const bytes = new Uint8Array([1, 2]);
    const decimal = { s: 1, e: 0, d: [7], toFixed: () => '7' };
    await source.create({ id: 1, at, amount: decimal, tags: bytes });
    expect(written[0]?.data).toEqual({ id: 1, at, amount: decimal, tags: bytes });
    expect(calls()).toBe(1);
  });
});

describe('the depth of one field value', () => {
  it('stores 1,000 nested containers', async () => {
    const { source, calls, written } = await database();
    const value = deep(1_000);
    await source.create({ id: 1, js: value });
    expect(written[0]?.data).toEqual({ id: 1, js: value });
    expect(calls()).toBe(1);
  });

  it('refuses 1,001 nested containers', async () => {
    const { source, calls } = await database();
    const error: unknown = await source
      .create({ id: 1, js: deep(1_001) })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });

  it('counts 1,000 levels in lists, and refuses 1,001', async () => {
    const { source, calls, written } = await database();
    await source.create({ id: 1, js: [deep(999)] });
    expect(written[0]?.data).toEqual({ id: 1, js: [deep(999)] });
    const refused: unknown = await source
      .update(1, { js: [deep(1_000)] })
      .catch((error: unknown) => error);
    expectFieldRefusal(refused);
    expect(written).toHaveLength(1);
    expect(calls()).toBe(1);
  });

  it('counts 1,000 mixed levels, and refuses 1,001', async () => {
    const { source, calls, written } = await database();
    await source.create({ id: 1, js: mixed(1_000) });
    expect(written[0]?.data).toEqual({ id: 1, js: mixed(1_000) });
    const refused: unknown = await source
      .update(1, { js: mixed(1_001) })
      .catch((error: unknown) => error);
    expectFieldRefusal(refused);
    expect(written).toHaveLength(1);
    expect(calls()).toBe(1);
  });

  it('counts 1,000 levels through an answer, and refuses 1,001', async () => {
    const { source, calls, written } = await database();
    await source.create({ id: 1, js: { toJSON: () => deep(1_000) } });
    expect(calls()).toBe(1);
    const refused: unknown = await source
      .update(1, { js: { toJSON: () => deep(1_001) } })
      .catch((error: unknown) => error);
    expectFieldRefusal(refused);
    expect(written).toHaveLength(1);
    expect(calls()).toBe(1);
  });

  it('counts an object shared by a shallow and a deep path at both depths', async () => {
    const { source, calls, written } = await database();
    const tail = deep(600);
    // Shallow alone: tail at level 2, ending at 601 — stored.
    await source.create({ id: 1, js: { shallow: tail } });
    expect(written).toHaveLength(1);
    // The same tail reached again 400 levels down ends past the limit.
    const refused: unknown = await source
      .update(1, { js: { shallow: tail, deep: wrapped(tail, 400) } })
      .catch((error: unknown) => error);
    expectFieldRefusal(refused);
    expect(written).toHaveLength(1);
    expect(calls()).toBe(1);
  });

  it('opens each object once, however often it is reached', async () => {
    const { source, written } = await database();
    let opened = 0;
    let tail: unknown = { end: 1 };
    for (let level = 0; level < 60; level += 1) {
      const below = tail;
      tail = {
        toJSON: () => {
          opened += 1;
          return { left: below, right: below };
        },
      };
    }
    await source.create({ id: 1, js: tail });
    expect(written).toHaveLength(1);
    expect(opened).toBe(60);
  });

  it('refuses two instances that name each other, and a wide object that names itself', async () => {
    const { source, calls } = await database();
    let opened = 0;
    class Node {
      left?: Node;
      right?: Node;
      toJSON(): object {
        opened += 1;
        return { ...this };
      }
    }
    const [a, b] = [new Node(), new Node()];
    Object.assign(a, { left: b, right: b });
    Object.assign(b, { left: a, right: a });
    expectFieldRefusal(await source.create({ id: 1, js: a }).catch((error: unknown) => error));
    // The first is read as data once, and once more inside an answer.
    expect(opened).toBe(3);
    let read = 0;
    const wide: Record<string, unknown> = {};
    for (let field = 0; field < 100; field += 1) {
      Object.defineProperty(wide, `f${field}`, {
        enumerable: true,
        get: () => {
          read += 1;
          return field;
        },
      });
    }
    wide['self'] = wide;
    expectFieldRefusal(await source.create({ id: 1, js: wide }).catch((error: unknown) => error));
    // Not once for each of the 1,000 levels.
    expect(read).toBeLessThan(1_000);
    expect(calls()).toBe(0);
  });

  it('refuses a toJSON() that never ends', async () => {
    const { source, calls } = await database();
    const endless = (): object => ({ toJSON: () => ({ a: endless(), b: endless() }) });
    const error: unknown = await source
      .create({ id: 1, js: endless() })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });

  it('refuses data that contains itself', async () => {
    const { source, calls } = await database();
    const box: Record<string, unknown> = {};
    box['a'] = box;
    const error: unknown = await source.create({ id: 1, js: box }).catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(0);
  });
});

describe('data that must still be stored', () => {
  it('takes a $type key with text in it, and what the object holds, as data', async () => {
    const { source, calls, written } = await database();
    const js = { $type: 'Json', inner: { $type: '' }, one: { toJSON: () => ({ $type: 'Raw' }) } };
    await source.create({ id: 1, js });
    expect(written[0]?.data).toEqual({ id: 1, js });
    // Prisma has no form for an object whose $type is empty text.
    const error: unknown = await source
      .create({ id: 1, js: { a: { $type: '' } } })
      .catch((error: unknown) => error);
    expectFieldRefusal(error);
    expect(calls()).toBe(1);
  });

  it('stores plain JSON data with a marker key, at any depth', async () => {
    const { source, calls, written } = await database();
    const value = { $type: 'Json', nested: { $type: 'Raw', deep: [{ $type: 'List' }] } };
    await source.create({ id: 1, js: value });
    expect(written[0]?.data).toEqual({ id: 1, js: value });
    expect(calls()).toBe(1);
  });

  it('stores the marker object whole', async () => {
    const { source, calls, written } = await database();
    const value = { $type: 'Json', value: 'x' };
    await source.update(1, { js: value });
    expect(written[0]?.data).toEqual({ js: value });
    expect(calls()).toBe(1);
  });

  it('stores an object whose toJSON key is no function', async () => {
    const { source, calls, written } = await database();
    const value = { toJSON: 'x', $type: 'Json' };
    await source.update(1, { js: value });
    expect(written[0]?.data).toEqual({ js: value });
    expect(calls()).toBe(1);
  });
});

describe('every write path checks the data', () => {
  const badJs = { toJSON: () => ({ $type: 'Json' }) };

  it('create refuses before the client, and stores clean data', async () => {
    const { source, calls, written } = await database();
    const refused: unknown = await source
      .create({ id: 1, js: badJs })
      .catch((error: unknown) => error);
    expectFieldRefusal(refused);
    await source.create({ id: 2, js: { plain: true } });
    expect(written).toHaveLength(1);
    expect(written[0]?.data).toEqual({ id: 2, js: { plain: true } });
    expect(calls()).toBe(1);
  });

  it('update refuses before the client, and stores clean data', async () => {
    const { source, calls, written } = await database();
    const refused: unknown = await source.update(1, { js: badJs }).catch((error: unknown) => error);
    expectFieldRefusal(refused);
    await source.update(1, { js: { plain: true } });
    expect(written).toHaveLength(1);
    expect(calls()).toBe(1);
  });

  it('updateWhere refuses before the client, and stores clean data', async () => {
    const { source, calls, written } = await database();
    const refused: unknown = await source.updateWhere!(1, { id: 1 }, { js: badJs }).catch(
      (error: unknown) => error,
    );
    expectFieldRefusal(refused);
    await source.updateWhere!(1, { id: 1 }, { js: { plain: true } });
    expect(written).toHaveLength(1);
    expect(calls()).toBe(1);
  });
});
