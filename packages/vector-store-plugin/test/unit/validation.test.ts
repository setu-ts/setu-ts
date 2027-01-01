/**
 * The three validators: declared collections, filters and records. Each refusal
 * is asserted by its error class and message, and every accepted value comes
 * back as a fresh copy the caller can no longer change.
 */
import { describe, expect, it } from 'vitest';
import {
  VectorDimensionError,
  VectorFilterError,
  VectorRecordError,
  VectorScopeInvalidError,
} from '@setu-ts/common';
import type { VectorFieldType } from '@setu-ts/common';
import { resolveCollections } from '../../src/services/collection-spec.ts';
import { validateFilter } from '../../src/services/filter-validation.ts';
import {
  validateId,
  validateIds,
  validateRecords,
  validateScope,
  validateVector,
} from '../../src/services/record-validation.ts';

const FIELDS: ReadonlyMap<string, VectorFieldType> = new Map([
  ['tag', 'string'],
  ['year', 'number'],
  ['public', 'boolean'],
]);

const STORED: ReadonlyMap<string, VectorFieldType> = new Map([
  ['title', 'string'],
  ['pages', 'number'],
  ['archived', 'boolean'],
]);

describe('resolveCollections', () => {
  it('freezes a copy of each declared collection', () => {
    const filterable: Record<string, VectorFieldType> = { tag: 'string' };
    const resolved = resolveCollections([{ name: 'documents', dimensions: 3, filterable }]);
    const documents = resolved.get('documents')!;
    expect(documents.spec).toEqual({
      name: 'documents',
      dimensions: 3,
      filterable: { tag: 'string' },
    });
    expect(Object.isFrozen(documents.spec)).toBe(true);
    expect(Object.isFrozen(documents.spec.filterable)).toBe(true);
    filterable['year'] = 'number';
    expect(documents.fields.has('year')).toBe(false);
    expect(resolveCollections([{ name: 'plain', dimensions: 1 }]).get('plain')!.fields.size).toBe(
      0,
    );
  });

  it.each([
    [undefined, 'non-empty array'],
    [[], 'non-empty array'],
    [[null], 'must be an object'],
    [[{ name: 'Documents', dimensions: 3 }], 'collection name'],
    [[{ name: 'a'.repeat(41), dimensions: 3 }], 'collection name'],
    [[{ name: 'docs', dimensions: 0 }], 'dimensions'],
    [[{ name: 'docs', dimensions: 1.5 }], 'dimensions'],
    [[{ name: 'docs', dimensions: 4097 }], 'dimensions'],
    [[{ name: 'docs', dimensions: '3' }], 'dimensions'],
    [[{ name: 'docs', dimensions: 3, filterable: [] }], 'filterable must be an object'],
    [[{ name: 'docs', dimensions: 3, filterable: null }], 'filterable must be an object'],
    [[{ name: 'docs', dimensions: 3, filterable: { 'a.b': 'string' } }], 'must match'],
    [[{ name: 'docs', dimensions: 3, filterable: { $tag: 'string' } }], 'must match'],
    [[{ name: 'docs', dimensions: 3, filterable: { scope: 'string' } }], 'must match'],
    [[{ name: 'docs', dimensions: 3, filterable: { content: 'string' } }], 'must match'],
    [[{ name: 'docs', dimensions: 3, filterable: { tag: 'date' } }], 'type must be'],
    [
      [
        { name: 'docs', dimensions: 3 },
        { name: 'docs', dimensions: 4 },
      ],
      'declared twice',
    ],
  ])('refuses %j (%s)', (collections, message) => {
    expect(() => resolveCollections(collections)).toThrow(message);
  });

  it('caps filterable fields at 10', () => {
    const filterable = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`f${i}`, 'string']),
    );
    expect(() => resolveCollections([{ name: 'docs', dimensions: 3, filterable }])).toThrow(
      'more than 10 filterable fields',
    );
  });
});

describe('resolveCollections stored', () => {
  it('freezes a copy of stored and leaves the key out when not given', () => {
    const stored: Record<string, VectorFieldType> = { title: 'string' };
    const resolved = resolveCollections([
      { name: 'documents', dimensions: 3, filterable: { tag: 'string' }, stored },
    ]);
    const documents = resolved.get('documents')!;
    expect(documents.spec).toEqual({
      name: 'documents',
      dimensions: 3,
      filterable: { tag: 'string' },
      stored: { title: 'string' },
    });
    expect(Object.isFrozen(documents.spec.stored)).toBe(true);
    expect(documents.stored.get('title')).toBe('string');
    stored['pages'] = 'number';
    expect(documents.stored.has('pages')).toBe(false);
    const plain = resolveCollections([{ name: 'plain', dimensions: 1 }]).get('plain')!;
    expect('stored' in plain.spec).toBe(false);
    expect(plain.stored.size).toBe(0);
    expect(Object.keys(plain.spec).sort()).toEqual(['dimensions', 'filterable', 'name']);
  });

  it('accepts 20 stored fields and refuses 21', () => {
    const stored = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`s${i}`, 'string']));
    expect(
      resolveCollections([{ name: 'docs', dimensions: 3, stored }]).get('docs')!.stored.size,
    ).toBe(20);
    const tooMany = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, 'string']));
    expect(() => resolveCollections([{ name: 'docs', dimensions: 3, stored: tooMany }])).toThrow(
      'more than 20 stored fields',
    );
  });

  it.each([
    [[{ name: 'docs', dimensions: 3, stored: [] }], 'stored must be an object'],
    [[{ name: 'docs', dimensions: 3, stored: null }], 'stored must be an object'],
    [[{ name: 'docs', dimensions: 3, stored: { 'a.b': 'string' } }], 'must match'],
    [[{ name: 'docs', dimensions: 3, stored: { $title: 'string' } }], 'must match'],
    [[{ name: 'docs', dimensions: 3, stored: { scope: 'string' } }], 'must match'],
    [[{ name: 'docs', dimensions: 3, stored: { content: 'string' } }], 'must match'],
    [[{ name: 'docs', dimensions: 3, stored: { title: 'date' } }], 'type must be'],
  ])('refuses stored %j (%s)', (collections, message) => {
    expect(() => resolveCollections(collections)).toThrow(message);
  });

  it('refuses a name in both filterable and stored', () => {
    expect(() =>
      resolveCollections([
        {
          name: 'docs',
          dimensions: 3,
          filterable: { title: 'string' },
          stored: { title: 'string' },
        },
      ]),
    ).toThrow(
      "VectorStorePlugin: collection 'docs' field 'title' is in both 'filterable' and 'stored'.",
    );
  });
});

describe('validateFilter stored', () => {
  it('refuses a filter on a stored field, including nested', () => {
    expect(() => validateFilter({ field: 'title', op: 'eq', value: 'x' }, FIELDS, STORED)).toThrow(
      VectorFilterError,
    );
    expect(() => validateFilter({ field: 'title', op: 'eq', value: 'x' }, FIELDS, STORED)).toThrow(
      "filter field 'title' is declared 'stored', which a filter cannot use; declare it in 'filterable'",
    );
    expect(() =>
      validateFilter(
        {
          and: [
            { field: 'tag', op: 'eq', value: 'x' },
            { field: 'pages', op: 'gt', value: 1 },
          ],
        },
        FIELDS,
        STORED,
      ),
    ).toThrow("filter field 'pages' is declared 'stored'");
  });
});

describe('validateFilter', () => {
  it('returns a frozen copy of a valid filter', () => {
    const input = {
      and: [
        { field: 'tag', op: 'in', value: ['a', 'b'] },
        { field: 'year', op: 'gte', value: 2020 },
        { field: 'public', op: 'eq', value: true },
      ],
    };
    const copy = validateFilter(input, FIELDS, STORED);
    expect(copy).toEqual(input);
    expect(copy).not.toBe(input);
    expect(Object.isFrozen(copy)).toBe(true);
    (input.and[0]!.value as string[]).push('c');
    expect(copy).not.toEqual(input);
  });

  it.each([
    [null, 'must be an object'],
    [[], 'must be an object'],
    [{ field: 'secret', op: 'eq', value: 'x' }, "'secret' is not declared"],
    [{ field: 'tag', op: 'eq', value: 'x', extra: 1 }, "exactly 'field', 'op' and 'value'"],
    [{ field: 'tag', op: 'eq' }, "exactly 'field', 'op' and 'value'"],
    [{ field: 'tag', op: 'contains', value: 'x' }, "unsupported operator 'contains'"],
    [{ field: 'tag', op: 'eq', value: '' }, 'non-empty string'],
    [{ field: 'tag', op: 'eq', value: 'x'.repeat(65) }, 'at most 64 UTF-8 bytes'],
    [{ field: 'tag', op: 'eq', value: '\uD800' }, 'non-empty string'],
    [{ field: 'tag', op: 'eq', value: 7 }, 'non-empty string'],
    [{ field: 'year', op: 'eq', value: Number.NaN }, 'finite number'],
    [{ field: 'year', op: 'lt', value: Number.POSITIVE_INFINITY }, 'finite number'],
    [{ field: 'public', op: 'eq', value: 'true' }, 'boolean'],
    [{ field: 'public', op: 'in', value: [true] }, "use 'eq', not 'in'"],
    [{ field: 'tag', op: 'in', value: [] }, '1 to 100 values'],
    [{ field: 'tag', op: 'in', value: 'a' }, '1 to 100 values'],
    [{ field: 'tag', op: 'in', value: Array.from({ length: 101 }, (_, i) => `v${i}`) }, '1 to 100'],
    [{ field: 'year', op: 'in', value: [1, Number.NaN] }, 'finite number'],
    [{ field: 'year', op: 'in', value: [1, undefined] }, 'finite number; received undefined'],
    [{ field: 'tag', op: 'in', value: [undefined] }, 'UTF-8 bytes; received undefined'],
    [{ field: 'tag', op: 'gt', value: 1 }, "'gt' needs a number field"],
    [{ and: [] }, 'at least one clause'],
    [{ and: { field: 'tag', op: 'eq', value: 'x' } }, 'at least one clause'],
    [{ and: [{ field: 'tag', op: 'eq', value: 'x' }], field: 'tag' }, 'no other keys'],
  ])('refuses %j (%s)', (filter, message) => {
    expect(() => validateFilter(filter, FIELDS, STORED)).toThrow(VectorFilterError);
    expect(() => validateFilter(filter, FIELDS, STORED)).toThrow(message);
  });

  it('refuses nesting deeper than 4 and more than 32 clauses', () => {
    let deep: unknown = { field: 'tag', op: 'eq', value: 'x' };
    for (let i = 0; i < 5; i++) deep = { and: [deep] };
    expect(() => validateFilter(deep, FIELDS, STORED)).toThrow('nests deeper than 4');
    const wide = {
      and: Array.from({ length: 32 }, () => ({ field: 'tag', op: 'eq', value: 'x' })),
    };
    expect(() => validateFilter(wide, FIELDS, STORED)).toThrow('more than 32 clauses');
  });

  it('does not read a field inherited through the prototype', () => {
    const inherited = Object.create({ field: 'tag', op: 'eq', value: 'x' }) as object;
    expect(() => validateFilter(inherited, FIELDS, STORED)).toThrow(
      "exactly 'field', 'op' and 'value'",
    );
  });

  it('validates the same in-list it returns, read once (audit F6)', () => {
    let reads = 0;
    const shifting = new Proxy(['a'], {
      get(target, key, receiver) {
        // A second pass over the list sees an over-long value.
        if (key === '0' && reads++ > 0) return 'x'.repeat(5000);
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const out = validateFilter({ field: 'tag', op: 'in', value: shifting }, FIELDS, STORED) as {
      value: readonly string[];
    };
    expect(out.value).toEqual(['a']);
  });

  it('bounds caller names quoted in refusals and survives a throwing toString (audit F7)', () => {
    const long = 'f'.repeat(10_000);
    let message = '';
    try {
      validateFilter({ field: long, op: 'eq', value: 'x' }, FIELDS, STORED);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('is not declared filterable');
    expect(message.length).toBeLessThan(200);
    const hostile = {
      toString(): string {
        throw new Error('boom');
      },
    };
    expect(() => validateFilter({ field: hostile, op: 'eq', value: 'x' }, FIELDS, STORED)).toThrow(
      VectorFilterError,
    );
    expect(() => validateFilter({ field: null, op: 'eq', value: 'x' }, FIELDS, STORED)).toThrow(
      "filter field '<null>' is not declared",
    );
    expect(() => validateFilter({ field: 7, op: 'eq', value: 'x' }, FIELDS, STORED)).toThrow(
      "filter field '<number>' is not declared",
    );
    expect(() => validateFilter({ field: 'tag', op: hostile, value: 'x' }, FIELDS, STORED)).toThrow(
      VectorFilterError,
    );
    let recordMessage = '';
    try {
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], metadata: { [long]: 'x' } }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      );
    } catch (error) {
      recordMessage = (error as Error).message;
    }
    expect(recordMessage).toContain("is declared in neither 'filterable' nor 'stored'");
    expect(recordMessage.length).toBeLessThan(200);
  });
});

describe('stored record metadata', () => {
  const one = (metadata: Record<string, unknown>) =>
    validateRecords([{ id: 'r', vector: [1, 0, 0], metadata }], 3, FIELDS, STORED, 500, 'upsert');

  it('accepts a stored string of 2,048 UTF-8 bytes and refuses 2,049', () => {
    expect(one({ title: 'x'.repeat(2048) })[0]!.metadata).toEqual({ title: 'x'.repeat(2048) });
    expect(one({ title: 'é'.repeat(1024) })[0]!.metadata).toEqual({ title: 'é'.repeat(1024) });
    expect(() => one({ title: 'x'.repeat(2049) })).toThrow(VectorRecordError);
    expect(() => one({ title: 'x'.repeat(2049) })).toThrow(
      "record metadata 'title' must be a well-formed string of at most 2048 UTF-8 bytes; received a string",
    );
    expect(() => one({ title: 'é'.repeat(1025) })).toThrow('at most 2048 UTF-8 bytes');
  });

  it('accepts an empty stored string and removes U+0000 before measuring', () => {
    expect(one({ title: '' })[0]!.metadata).toEqual({ title: '' });
    expect(one({ title: 'a\u0000b\u0000' })[0]!.metadata).toEqual({ title: 'ab' });
    expect(one({ title: '\u0000\u0000' })[0]!.metadata).toEqual({ title: '' });
    expect(one({ title: `${'x'.repeat(2048)}\u0000${'\u0000'.repeat(100)}` })[0]!.metadata).toEqual(
      {
        title: 'x'.repeat(2048),
      },
    );
    expect(() => one({ title: `${'x'.repeat(2049)}\u0000` })).toThrow('at most 2048 UTF-8 bytes');
  });

  it('refuses a stored string that is not well formed or not a string', () => {
    expect(() => one({ title: '\uD800' })).toThrow(
      "record metadata 'title' must be a well-formed string of at most 2048 UTF-8 bytes; received a string",
    );
    expect(() => one({ title: 7 })).toThrow('at most 2048 UTF-8 bytes; received a number');
  });

  it('accepts finite numbers and booleans and refuses other values', () => {
    expect(one({ pages: 12, archived: true })[0]!.metadata).toEqual({ pages: 12, archived: true });
    expect(() => one({ pages: Number.NaN })).toThrow(
      "record metadata 'pages' must be a finite number; received NaN",
    );
    expect(() => one({ pages: Number.POSITIVE_INFINITY })).toThrow('finite number');
    expect(() => one({ pages: '12' })).toThrow('finite number; received a string');
    expect(() => one({ archived: 'yes' })).toThrow(
      "record metadata 'archived' must be a boolean; received a string",
    );
  });

  it('refuses a key in neither map with the neither text', () => {
    expect(() => one({ other: 'x' })).toThrow(
      "record metadata key 'other' is declared in neither 'filterable' nor 'stored'",
    );
  });

  it('keeps the filterable rules: 64 bytes, non-empty, no U+0000', () => {
    expect(() => one({ tag: 'x'.repeat(65) })).toThrow('non-empty string of at most 64');
    expect(() => one({ tag: '' })).toThrow('non-empty string of at most 64');
    expect(() => one({ tag: 'a\u0000b' })).toThrow("record metadata 'tag' must not contain");
  });

  it('never puts a record value in a refusal', () => {
    let message = '';
    try {
      one({ title: 'secret-value'.repeat(200) });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('secret-value');
    expect(message).toContain('at most 2048 UTF-8 bytes');
  });
});

describe('U+0000 in text', () => {
  it('removes U+0000 from content and measures the limit on what is left', () => {
    const [stripped] = validateRecords(
      [{ id: 'r', vector: [1, 0, 0], content: 'a\u0000b\u0000' }],
      3,
      FIELDS,
      STORED,
      500,
      'upsert',
    );
    expect(stripped!.content).toBe('ab');
    const [onlyNul] = validateRecords(
      [{ id: 'r', vector: [1, 0, 0], content: '\u0000\u0000' }],
      3,
      FIELDS,
      STORED,
      500,
      'upsert',
    );
    expect(onlyNul!.content).toBe('');
    const padded = `${'x'.repeat(8192)}\u0000${'\u0000'.repeat(100)}`;
    expect(
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], content: padded }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      )[0]!.content,
    ).toBe('x'.repeat(8192));
    expect(() =>
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], content: `${'x'.repeat(8193)}\u0000` }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      ),
    ).toThrow(VectorRecordError);
    expect(() =>
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], content: `${'x'.repeat(8193)}\u0000` }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      ),
    ).toThrow('record content must be a well-formed string');
  });

  it('refuses a scope containing U+0000 without echoing the value', () => {
    let message = '';
    try {
      validateScope('secret-scope\u0000tail');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('a vector-store scope must not contain the character U+0000');
    expect(() => validateScope('a\u0000b')).toThrow(VectorScopeInvalidError);
    expect(validateScope('tenant-a')).toBe('tenant-a');
  });

  it.each([
    ['record id', 'r\u0000x', 'a record id must not contain the character U+0000'],
    ['source id', 's\u0000x', 'a source id must not contain the character U+0000'],
  ])('refuses a %s containing U+0000', (_label, id, message) => {
    const label = _label === 'record id' ? 'record id' : 'source id';
    expect(() => validateId(id, label)).toThrow(VectorRecordError);
    expect(() => validateId(id, label)).toThrow(message);
    expect(() => validateId(id, label)).not.toThrow(id);
  });

  it('refuses record ids and source ids containing U+0000 through records and delete', () => {
    expect(() =>
      validateRecords([{ id: 'r\u0000', vector: [1, 0, 0] }], 3, FIELDS, STORED, 500, 'upsert'),
    ).toThrow('a record id must not contain the character U+0000');
    expect(() =>
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], sourceId: 's\u0000' }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      ),
    ).toThrow('a source id must not contain the character U+0000');
    expect(() => validateIds(['ok', 'bad\u0000'])).toThrow(
      'a record id must not contain the character U+0000',
    );
  });

  it('refuses string metadata containing U+0000, but not other metadata types', () => {
    expect(() =>
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], metadata: { tag: 'a\u0000b' } }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      ),
    ).toThrow(VectorRecordError);
    expect(() =>
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], metadata: { tag: 'a\u0000b' } }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      ),
    ).toThrow("record metadata 'tag' must not contain the character U+0000");
    expect(
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], metadata: { year: 1, public: true } }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      )[0]!.metadata,
    ).toEqual({ year: 1, public: true });
  });

  it('refuses string filter values containing U+0000 for eq and each in entry', () => {
    expect(() =>
      validateFilter({ field: 'tag', op: 'eq', value: 'a\u0000b' }, FIELDS, STORED),
    ).toThrow(VectorFilterError);
    expect(() =>
      validateFilter({ field: 'tag', op: 'eq', value: 'a\u0000b' }, FIELDS, STORED),
    ).toThrow("filter field 'tag' 'eq' must not contain the character U+0000");
    expect(() =>
      validateFilter({ field: 'tag', op: 'in', value: ['ok', 'a\u0000b'] }, FIELDS, STORED),
    ).toThrow("filter field 'tag' 'in' must not contain the character U+0000");
    expect(() =>
      validateFilter({ field: 'tag', op: 'in', value: ['a\u0000b', 'ok'] }, FIELDS, STORED),
    ).toThrow("filter field 'tag' 'in' must not contain the character U+0000");
    expect(validateFilter({ field: 'tag', op: 'eq', value: 'plain' }, FIELDS, STORED)).toEqual({
      field: 'tag',
      op: 'eq',
      value: 'plain',
    });
    expect(validateFilter({ field: 'year', op: 'in', value: [1, 2] }, FIELDS, STORED)).toEqual({
      field: 'year',
      op: 'in',
      value: [1, 2],
    });
  });
});

describe('record validation', () => {
  it('M139c accepts each operation boundary and names the refused cap', () => {
    const records = Array.from({ length: 5001 }, (_, i) => ({ id: `r${i}`, vector: [1, 0, 0] }));
    const cases = [
      [500, 'upsert', 'an upsert'],
      [5000, 'replaceSource', 'a replaceSource call'],
      // The refusal names the operation, not a label guessed from the number.
      [500, 'replaceSource', 'a replaceSource call'],
    ] as const;
    for (const [max, operation, named] of cases) {
      expect(
        validateRecords(records.slice(0, max), 3, FIELDS, STORED, max, operation),
      ).toHaveLength(max);
      expect(() =>
        validateRecords(records.slice(0, max + 1), 3, FIELDS, STORED, max, operation),
      ).toThrow(`${named} takes at most ${max} records`);
    }
  });
  it('accepts and copies a valid record', () => {
    const vector = [1, 0, 0];
    const [record] = validateRecords(
      [{ id: 'r1', vector, sourceId: 's1', content: 'text', metadata: { tag: 'a', year: 1 } }],
      3,
      FIELDS,
      STORED,
      500,
      'upsert',
    );
    expect(record).toEqual({
      id: 'r1',
      vector: [1, 0, 0],
      sourceId: 's1',
      content: 'text',
      metadata: { tag: 'a', year: 1 },
    });
    vector[0] = 9;
    expect(record!.vector[0]).toBe(1);
    expect(
      validateRecords([{ id: 'r2', vector: [0, 1, 0] }], 3, FIELDS, STORED, 500, 'upsert')[0],
    ).toEqual({
      id: 'r2',
      vector: [0, 1, 0],
      metadata: {},
    });
  });

  it.each([
    ['not an array', 'x', 'at most 500 records'],
    [
      'too many',
      Array.from({ length: 501 }, (_, i) => ({ id: `r${i}`, vector: [1, 0, 0] })),
      'at most 500',
    ],
    ['a non-object record', [null], 'must be an object'],
    ['an empty id', [{ id: '', vector: [1, 0, 0] }], 'record id'],
    ['an over-long id', [{ id: 'x'.repeat(257), vector: [1, 0, 0] }], 'record id'],
    ['a bad source id', [{ id: 'r', vector: [1, 0, 0], sourceId: 3 }], 'source id'],
    ['non-string content', [{ id: 'r', vector: [1, 0, 0], content: 3 }], 'record content'],
    [
      'over-size content',
      [{ id: 'r', vector: [1, 0, 0], content: 'x'.repeat(8193) }],
      'record content',
    ],
    [
      'array metadata',
      [{ id: 'r', vector: [1, 0, 0], metadata: [] }],
      'metadata must be an object',
    ],
    [
      'an undeclared key',
      [{ id: 'r', vector: [1, 0, 0], metadata: { other: 'x' } }],
      "'other' is declared in neither",
    ],
    [
      'a constructor key',
      [{ id: 'r', vector: [1, 0, 0], metadata: { constructor: 'x' } }],
      "'constructor' is declared in neither",
    ],
    [
      'a mistyped string',
      [{ id: 'r', vector: [1, 0, 0], metadata: { tag: 1 } }],
      'non-empty string',
    ],
    [
      'a NaN number',
      [{ id: 'r', vector: [1, 0, 0], metadata: { year: Number.NaN } }],
      'finite number',
    ],
    [
      'a repeated id',
      [
        { id: 'r', vector: [1, 0, 0] },
        { id: 'r', vector: [0, 1, 0] },
      ],
      'same record id twice',
    ],
    ['a string boolean', [{ id: 'r', vector: [1, 0, 0], metadata: { public: 'yes' } }], 'boolean'],
  ])('refuses %s', (_label, records, message) => {
    expect(() => validateRecords(records, 3, FIELDS, STORED, 500, 'upsert')).toThrow(
      VectorRecordError,
    );
    expect(() => validateRecords(records, 3, FIELDS, STORED, 500, 'upsert')).toThrow(message);
  });

  it('reads only own properties of a record', () => {
    const inherited = Object.assign(Object.create({ metadata: { other: 'x' } }) as object, {
      id: 'r',
      vector: [1, 0, 0],
    });
    expect(validateRecords([inherited], 3, FIELDS, STORED, 500, 'upsert')[0]!.metadata).toEqual({});
  });

  it('refuses a promise as metadata with the object text', () => {
    expect(() =>
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], metadata: Promise.resolve() as never }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      ),
    ).toThrow('record metadata must be an object; received a promise');
    // An explicit empty metadata object is not a promise and stays accepted.
    expect(
      validateRecords(
        [{ id: 'r', vector: [1, 0, 0], metadata: {} }],
        3,
        FIELDS,
        STORED,
        500,
        'upsert',
      )[0]!.metadata,
    ).toEqual({});
  });

  it.each([
    [[1, 0], 'exactly 3 components'],
    ['abc', 'exactly 3 components'],
    [[1, Number.NaN, 0], 'finite number'],
    [[1, Number.POSITIVE_INFINITY, 0], 'finite number'],
    [[1, '0', 0], 'finite number'],
    [[0, 0, 0], 'all zeros'],
    [[-0, 0, 0], 'all zeros'],
    // Finite as a double but infinite once stored as float32 (pgvector, Qdrant, Vectorize).
    [[1e39, 0, 0], 'float32'],
    [[-3.5e38, 0, 0], 'float32'],
    // Non-zero as a double, all zeros once rounded to float32.
    [[1e-46, 0, 0], 'all zeros'],
    // The squared norm, accumulated in float32 as the backends do (audit F5).
    [[1e30, 0, 0], 'float32 norm'],
    [[1e-30, 0, 0], 'all zeros'],
  ])('refuses vector %j', (vector, message) => {
    expect(() => validateVector(vector, 3)).toThrow(VectorDimensionError);
    expect(() => validateVector(vector, 3)).toThrow(message);
  });

  it('accepts the largest and smallest vectors whose float32 norm is finite and non-zero', () => {
    expect(validateVector([1e19, 0, 0], 3)).toEqual([1e19, 0, 0]);
    expect(validateVector([1e-19, 0, 0], 3)).toEqual([1e-19, 0, 0]);
  });

  it('validates scopes and id lists', () => {
    expect(validateScope('tenant-a')).toBe('tenant-a');
    for (const scope of ['', 'x'.repeat(65), '\uDC00', 3, undefined]) {
      expect(() => validateScope(scope)).toThrow(VectorScopeInvalidError);
    }
    expect(validateIds(['a', 'b'])).toEqual(['a', 'b']);
    expect(() => validateIds('a')).toThrow('at most 1000 ids');
    expect(() => validateIds(Array.from({ length: 1001 }, (_, i) => `r${i}`))).toThrow(
      'at most 1000',
    );
    expect(() => validateIds([''])).toThrow('record id');
  });
});

describe('a refused value names its kind', () => {
  /** Expects `attempt` to refuse the promise it is given, naming it. */
  function expectRefused(attempt: (promise: never) => unknown, message: string): void {
    expect(() => attempt(Promise.resolve() as never)).toThrow(message);
  }

  it('names the kind of a filter clause that is no object', () => {
    // A promise is an object, so this refusal never fires for one; the kinds
    // below are the values the clause check actually refuses.
    expect(() => validateFilter(null, FIELDS, STORED)).toThrow(
      'a filter clause must be an object; received null',
    );
    expect(() => validateFilter(['a'], FIELDS, STORED)).toThrow(
      'a filter clause must be an object; received a list',
    );
    expect(() => validateFilter({ and: 7 } as never, FIELDS, STORED)).toThrow(
      "an 'and' clause must hold at least one clause; received a number",
    );
  });

  it("names the kind of an 'in' value that is no list", () => {
    expectRefused(
      (late) => validateFilter({ field: 'tag', op: 'in', value: late } as never, FIELDS, STORED),
      "'in' takes 1 to 100 values; received a promise",
    );
    expectRefused(
      (late) =>
        validateFilter({ field: 'tag', op: 'in', value: ['a', late] } as never, FIELDS, STORED),
      "'in' needs a non-empty string of at most 64 UTF-8 bytes; received a promise",
    );
  });

  it('counts and copies the same entries of a list with its own iterator', () => {
    class Listed extends Array<unknown> {
      yielded: unknown[] = [];
      override [Symbol.iterator](): ArrayIterator<unknown> {
        return this.yielded[Symbol.iterator]();
      }
    }
    const clause = { field: 'tag', op: 'eq', value: 'mine' };
    const clauses = new Listed();
    clauses.push(clause);
    expect(validateFilter({ and: clauses }, FIELDS, STORED)).toEqual({ and: [clause] });

    const ids = new Listed();
    ids.push('a');
    ids.yielded = Array.from({ length: 1001 }, () => 'b');
    expect(validateIds(ids)).toEqual(['a']);

    const row = { id: 'r', vector: [1, 0, 0] };
    const records = new Listed();
    records.push(row);
    records.yielded = [row, { ...row, id: 's' }];
    expect(validateRecords(records, 3, FIELDS, STORED, 1, 'upsert')).toHaveLength(1);

    const vector = new Listed();
    vector.push(1, 0, 0);
    vector.yielded = [1, 0];
    expect(validateVector(vector, 3)).toEqual([1, 0, 0]);
  });

  it('accepts a record that has a then method of its own', () => {
    const record = { id: 'r', vector: [1, 0, 0], then: () => undefined };
    expect(validateRecords([record], 3, FIELDS, STORED, 500, 'upsert')).toEqual([
      { id: 'r', vector: [1, 0, 0], metadata: {} },
    ]);
  });

  it('names the length of a list of the wrong length', () => {
    expect(() => validateVector([1, 2], 3)).toThrow(
      'a vector must have exactly 3 components; received a list of 2',
    );
    expect(() => validateFilter({ and: [] }, FIELDS, STORED)).toThrow('received a list of 0');
  });

  it('names the kind of a filter value of the wrong type', () => {
    expectRefused(
      (late) => validateFilter({ field: 'tag', op: 'eq', value: late } as never, FIELDS, STORED),
      "'eq' needs a non-empty string of at most 64 UTF-8 bytes; received a promise",
    );
    expectRefused(
      (late) => validateFilter({ field: 'year', op: 'eq', value: late } as never, FIELDS, STORED),
      "'eq' needs a finite number; received a promise",
    );
    expectRefused(
      (late) => validateFilter({ field: 'public', op: 'eq', value: late } as never, FIELDS, STORED),
      "'eq' needs a boolean; received a promise",
    );
  });

  it('names the kind of a scope or id that is no text', () => {
    expectRefused(
      (late) => validateScope(late),
      'must be a non-empty, well-formed string of at most 64 UTF-8 bytes; received a promise',
    );
    expectRefused(
      (late) => validateId(late, 'record id'),
      'a record id must be a non-empty, well-formed string of at most 256 UTF-8 bytes; received a promise',
    );
  });

  it('names the kind of a vector that is no list', () => {
    expectRefused(
      (late) => validateVector(late, 3),
      'a vector must have exactly 3 components; received a promise',
    );
    expectRefused(
      (late) => validateVector([1, late, 0] as never, 3),
      'every vector component must be a finite number; received a promise',
    );
  });

  it('names the kind of refused records, ids and content', () => {
    expectRefused(
      (late) => validateRecords(late, 3, FIELDS, STORED, 500, 'upsert'),
      'an upsert takes at most 500 records; received a promise',
    );
    expectRefused(
      (late) => validateRecords([late] as never, 3, FIELDS, STORED, 500, 'upsert'),
      'each record must be an object; received a promise',
    );
    expectRefused(
      (late) => validateIds(late),
      'delete takes an array of at most 1000 ids; received a promise',
    );
    expectRefused(
      (late) => validateIds(['a', late] as never),
      'a record id must be a non-empty, well-formed string of at most 256 UTF-8 bytes; received a promise',
    );
    expectRefused(
      (late) =>
        validateRecords(
          [{ id: 'r', vector: [1, 0, 0], content: late }] as never,
          3,
          FIELDS,
          STORED,
          500,
          'upsert',
        ),
      'record content must be a well-formed string of at most 8192 UTF-8 bytes; received a promise',
    );
  });

  it('names the kind of refused metadata', () => {
    // A promise metadata object is an object with no own keys, so it is
    // accepted as empty; the refused values below are the metadata VALUES.
    expectRefused(
      (late) =>
        validateRecords(
          [{ id: 'r', vector: [1, 0, 0], metadata: { tag: late } }] as never,
          3,
          FIELDS,
          STORED,
          500,
          'upsert',
        ),
      "record metadata 'tag' must be a non-empty string of at most 64 UTF-8 bytes; received a promise",
    );
    expectRefused(
      (late) =>
        validateRecords(
          [{ id: 'r', vector: [1, 0, 0], metadata: { year: late, tag: 7 } }] as never,
          3,
          FIELDS,
          STORED,
          500,
          'upsert',
        ),
      "record metadata 'year' must be a finite number; received a promise",
    );
  });
});
