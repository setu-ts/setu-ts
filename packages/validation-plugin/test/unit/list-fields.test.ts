/**
 * Unit tests for the build-time schema reader (`src/middleware/list-fields.ts`).
 *
 * Covers which top-level fields take a list ('list' or 'maybe'), the
 * top-level field names, and whether a body schema accepts `undefined` —
 * through Zod 4 wrappers, unions, pipes, intersections, cycles, and the JSON
 * Schema fallback for a schema the Zod walk cannot read.
 */
import { describe, expect, it } from 'vitest';
import { withJsonSchema } from '@setu-ts/common';
import { z } from 'zod';

import {
  acceptsUndefinedBody,
  listFieldsOf,
  topLevelFields,
} from '../../src/middleware/list-fields.ts';

/** Reads the kinds of a schema's fields as a plain record for assertions. */
function kindsOf(schema: unknown): Record<string, string> {
  return Object.fromEntries(listFieldsOf(schema));
}

describe('listFieldsOf — list fields of a Zod object', () => {
  it('reads array and tuple fields as list and scalar fields as nothing', () => {
    const kinds = kindsOf(
      z.object({
        tags: z.array(z.string()),
        pair: z.tuple([z.string(), z.number()]),
        name: z.string(),
        count: z.number(),
      }),
    );
    expect(kinds).toEqual({ tags: 'list', pair: 'list' });
  });

  it('reads a union of only arrays and tuples as list', () => {
    const kinds = kindsOf(
      z.object({ values: z.union([z.array(z.string()), z.tuple([z.string()])]) }),
    );
    expect(kinds).toEqual({ values: 'list' });
  });

  it('reads a wrapped list used twice in one union as list', () => {
    const wrapped = z.array(z.string()).optional();
    const kinds = kindsOf(
      z.object({
        same: z.union([wrapped, wrapped]),
        inner: z.union([wrapped.nullable(), wrapped]),
      }),
    );
    expect(kinds).toEqual({ same: 'list', inner: 'list' });
  });

  it('reads a union of a list and something else as maybe', () => {
    const kinds = kindsOf(
      z.object({ values: z.union([z.array(z.string()), z.string(), z.number()]) }),
    );
    expect(kinds).toEqual({ values: 'maybe' });
  });

  it('ignores a union option that is only null or undefined', () => {
    const list = z.array(z.string());
    expect(
      kindsOf(
        z.object({
          a: z.union([list, z.null()]),
          b: z.union([z.undefined(), list]),
          c: z.union([list, z.string(), z.null()]),
          d: z.union([z.null(), z.undefined()]),
        }),
      ),
    ).toEqual({ a: 'list', b: 'list', c: 'maybe' });
    const properties = {
      a: { anyOf: [{ type: 'array' }, { type: 'null' }] },
      b: { oneOf: [{ type: 'null' }] },
    };
    expect(kindsOf(withJsonSchema({ type: 'object', properties }))).toEqual({ a: 'list' });
  });

  it('reads the fields of every option of a top-level union', () => {
    const list = z.array(z.string());
    expect(
      kindsOf(
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('a'), only: list, same: list, mixed: list }),
          z.object({ kind: z.literal('b'), same: list, mixed: z.string() }),
        ]),
      ),
    ).toEqual({ only: 'list', same: 'list', mixed: 'maybe' });
  });

  it('reads a union with no list member as nothing', () => {
    const kinds = kindsOf(z.object({ values: z.union([z.string(), z.number()]) }));
    expect(kinds).toEqual({});
  });

  it('reads a discriminated union and an xor union through the union def', () => {
    const discriminated = z.object({
      value: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('a'), v: z.array(z.string()) }),
        z.object({ kind: z.literal('b') }),
      ]),
    });
    // A union of objects carries no list at the top level.
    expect(kindsOf(discriminated)).toEqual({});
    const xor = z.object({
      value: z.xor([z.array(z.string()), z.tuple([z.string()])]),
    });
    expect(kindsOf(xor)).toEqual({ value: 'list' });
  });

  it('reads a union nested in a union by its members', () => {
    const kinds = kindsOf(
      z.object({
        outer: z.union([
          z.union([z.array(z.string()), z.tuple([z.string()])]),
          z.array(z.number()),
        ]),
        mixed: z.union([z.union([z.array(z.string()), z.string()]), z.number()]),
      }),
    );
    expect(kinds).toEqual({ outer: 'list', mixed: 'maybe' });
  });

  it('reads a pipe whose in is an array as list and a preprocess pipe as neither', () => {
    const kinds = kindsOf(
      z.object({
        piped: z.pipe(z.array(z.string()), z.array(z.string())),
        preprocessed: z.preprocess((value) => value, z.array(z.string())),
      }),
    );
    expect(kinds).toEqual({ piped: 'list' });
  });

  it('reads fields through every wrapper the object walk allows', () => {
    const kinds = kindsOf(
      z.object({
        optional: z.array(z.string()).optional(),
        nullable: z.array(z.string()).nullable(),
        defaulted: z.array(z.string()).default([]),
        prefaulted: z.array(z.string()).prefault([]),
        readonlyField: z.array(z.string()).readonly(),
        caught: z.array(z.string()).catch([]),
        nonoptional: z.array(z.string()).nonoptional(),
        lazyField: z.lazy(() => z.array(z.string())),
      }),
    );
    expect(Object.keys(kinds).sort()).toEqual(
      [
        'optional',
        'nullable',
        'defaulted',
        'prefaulted',
        'readonlyField',
        'caught',
        'nonoptional',
        'lazyField',
      ].sort(),
    );
    for (const kind of Object.values(kinds)) expect(kind).toBe('list');
  });

  it('reads an object found through every wrapper', () => {
    const fields = z.object({ tags: z.array(z.string()), name: z.string() });
    const wrapped = [
      fields.optional(),
      fields.nullable(),
      fields.default({ tags: [], name: '' }),
      fields.prefault({ tags: [], name: '' }),
      z.readonly(fields),
      fields.catch({ tags: [], name: '' }),
      z.lazy(() => fields),
      z.pipe(fields, fields),
    ];
    for (const schema of wrapped) {
      expect(kindsOf(schema), String(schema._zod?.def?.type)).toEqual({
        tags: 'list',
      });
    }
  });

  it('reads an object found through each side of an intersection', () => {
    const kinds = kindsOf(
      z.intersection(
        z.object({ left: z.array(z.string()), shared: z.string() }),
        z.object({ right: z.array(z.number()), shared: z.string() }),
      ),
    );
    expect(kinds).toEqual({ left: 'list', right: 'list' });
  });

  it('terminates on a cyclic schema', () => {
    type Category = { readonly name: string; readonly children: Category[] };
    const category: z.ZodType<Category> = z.object({
      name: z.string(),
      children: z.array(z.lazy(() => category)),
    });
    expect(kindsOf(category)).toEqual({ children: 'list' });
    // A field cycle through a plain self-referencing shape also ends.
    const cyclic: { fields?: z.ZodType } = {};
    // The getter runs long after the assignment below, so the cycle is closed.
    cyclic.fields = z.object({ nested: z.array(z.lazy(() => cyclic.fields!)) });
    expect(kindsOf(cyclic.fields)).toEqual({ nested: 'list' });
  });

  it('terminates on a lazy cycle and reads the cycle as nothing', () => {
    // The getter runs long after the initialization, so the cycle is closed.
    const cycle: z.ZodType = z.lazy(() => cycle);
    const kinds = kindsOf(z.object({ self: cycle, list: z.array(z.string()) }));
    expect(kinds).toEqual({ list: 'list' });
  });
});

describe('listFieldsOf — the JSON Schema fallback', () => {
  it('classifies properties by their JSON Schema types', () => {
    const kinds = kindsOf(
      withJsonSchema({
        type: 'object',
        properties: {
          plainArray: { type: 'array' },
          nullableArray: { type: ['array', 'null'] },
          mixedTypes: { type: ['string', 'array'] },
          nonArray: { type: 'string' },
        },
      }),
    );
    expect(kinds).toEqual({
      plainArray: 'list',
      nullableArray: 'list',
      mixedTypes: 'maybe',
    });
  });

  it('classifies anyOf and oneOf properties by their array members', () => {
    const kinds = kindsOf(
      withJsonSchema({
        properties: {
          allArrays: { anyOf: [{ type: 'array' }, { type: 'array', items: {} }] },
          someArrays: { anyOf: [{ type: 'array' }, { type: 'string' }] },
          oneOfAll: { oneOf: [{ type: 'array' }, { type: 'array' }] },
          noArrays: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        },
      }),
    );
    expect(kinds).toEqual({ allArrays: 'list', someArrays: 'maybe', oneOfAll: 'list' });
  });

  it('reads a property whose type list has no array as nothing', () => {
    const kinds = kindsOf(
      withJsonSchema({
        properties: {
          textOrNumber: { type: ['string', 'number'] },
        },
      }),
    );
    expect(kinds).toEqual({});
  });

  it('reads a null member of an anyOf as not a list', () => {
    const kinds = kindsOf(
      withJsonSchema({
        properties: {
          arrayOrNull: { anyOf: [{ type: 'array' }, null] },
        },
      }),
    );
    expect(kinds).toEqual({ arrayOrNull: 'maybe' });
  });

  it('reads nothing from a branded non-object schema', () => {
    expect(kindsOf(withJsonSchema({ type: 'string' }))).toEqual({});
    expect(kindsOf(withJsonSchema({}))).toEqual({});
  });
});

describe('listFieldsOf — unknown schemas', () => {
  it('reads nothing from a schema the walk cannot read', () => {
    const duckTyped = { safeParse: () => ({ success: true as const, data: 1 }) };
    expect(kindsOf(duckTyped)).toEqual({});
  });

  it('never throws on a throwing lazy getter', () => {
    const hostile: unknown = z.lazy(() => {
      throw new Error('getter refused');
    });
    expect(() => kindsOf(z.object({ hostile, list: z.array(z.string()) }))).not.toThrow();
    expect(kindsOf(z.object({ hostile, list: z.array(z.string()) }))).toEqual({
      list: 'list',
    });
  });
});

/**
 * A shape the reader supports structurally but a real Zod node does not
 * carry, built by hand: each one walks an edge the fixtures above cannot
 * reach, and every one of them must read as "no list" rather than throw.
 */
describe('listFieldsOf — hand-shaped defs at the edges', () => {
  /** An object schema carrying `field` as its only field. */
  function shapeOf(field: unknown): Record<string, unknown> {
    return { _zod: { def: { type: 'object', shape: { field } } } };
  }

  it('reads a lazy def without a getter as nothing', () => {
    const kinds = kindsOf(shapeOf({ _zod: { def: { type: 'lazy' } } }));
    expect(kinds).toEqual({});
  });

  it('reads an object def whose shape is not a record as fieldless', () => {
    const fields = topLevelFields({ _zod: { def: { type: 'object', shape: 'not a record' } } });
    expect(fields.size).toBe(0);
  });

  it('reads a union def without an options list as nothing', () => {
    const kinds = kindsOf(shapeOf({ _zod: { def: { type: 'union' } } }));
    expect(kinds).toEqual({});
  });

  it('reads a pipe whose in is not a schema as nothing', () => {
    const kinds = kindsOf(shapeOf({ _zod: { def: { type: 'pipe', in: 'not a schema' } } }));
    expect(kinds).toEqual({});
  });

  it('reads a wrapper whose inner type is missing as nothing', () => {
    const kinds = kindsOf(shapeOf({ _zod: { def: { type: 'optional' } } }));
    expect(kinds).toEqual({});
  });

  it('reads a field-level intersection by its sides', () => {
    const kinds = kindsOf(shapeOf(z.intersection(z.array(z.string()), z.array(z.number()))));
    expect(kinds).toEqual({ field: 'list' });
  });

  it('reads a field as a list when one side of an intersection asks for one', () => {
    const list = z.array(z.string());
    const text = z.union([z.string(), list]);
    expect(kindsOf(shapeOf(z.intersection(list, z.unknown())))).toEqual({ field: 'list' });
    expect(kindsOf(shapeOf(z.intersection(text, z.unknown())))).toEqual({ field: 'maybe' });
    expect(kindsOf(z.object({ field: text }).and(z.object({ field: list })))).toEqual({
      field: 'list',
    });
    expect(kindsOf(z.object({ field: list }).and(z.object({ field: z.unknown() })))).toEqual({
      field: 'list',
    });
  });
});

describe('listFieldsOf — memoisation', () => {
  it('classifies a node repeated inside one union once, from the cache', () => {
    const shared = z.array(z.string());
    const kinds = kindsOf(z.object({ values: z.union([shared, shared]) }));
    expect(kinds).toEqual({ values: 'list' });
  });

  it('revisits a memoised node reached again through a lazy wrapper', () => {
    const shared = z.array(z.string());
    const kinds = kindsOf(z.object({ values: z.union([shared, z.lazy(() => shared)]) }));
    expect(kinds).toEqual({ values: 'list' });
  });

  it('ends a union that carries itself as one of its options', () => {
    // The options array is held by reference, so the cycle closes only after
    // construction; the in-progress mark on the union is what ends the walk.
    const options: unknown[] = [z.array(z.string())];
    const selfUnion: unknown = z.union(options as unknown as [z.ZodType]);
    options.push(selfUnion);
    const kinds = kindsOf(z.object({ value: selfUnion }));
    expect(kinds).toEqual({ value: 'maybe' });
  });
});

describe('acceptsUndefinedBody — edges', () => {
  it('requires a body when the lazy chain ends without a schema', () => {
    expect(acceptsUndefinedBody({ _zod: { def: { type: 'lazy' } } })).toBe(false);
  });

  it('requires a body for a lazy chain that closes on itself', () => {
    const selfLazy: { def?: unknown; _zod?: unknown } = {};
    selfLazy._zod = { def: { type: 'lazy', getter: () => selfLazy } };
    expect(acceptsUndefinedBody(selfLazy)).toBe(false);
  });
});

describe('topLevelFields', () => {
  it('lists the field names of the object the walk finds', () => {
    expect([
      ...topLevelFields(z.object({ a: z.string(), b: z.number() }).optional()).keys(),
    ]).toEqual(['a', 'b']);
    expect(
      [
        ...topLevelFields(
          z.intersection(z.object({ left: z.string() }), z.object({ right: z.string() })),
        ).keys(),
      ].sort(),
    ).toEqual(['left', 'right']);
  });

  it('lists no fields for a schema without an object', () => {
    expect(topLevelFields(z.array(z.string())).size).toBe(0);
    expect(topLevelFields({ safeParse: () => ({ success: true, data: 1 }) }).size).toBe(0);
  });
});

describe('acceptsUndefinedBody', () => {
  it('accepts undefined through an outermost optional, default, prefault or catch', () => {
    for (const schema of [
      z.string().optional(),
      z.object({ a: z.string() }).optional(),
      z.string().default('x'),
      z.string().prefault('x'),
      z.string().catch('x'),
    ]) {
      expect(acceptsUndefinedBody(schema), String(schema._zod?.def?.type)).toBe(true);
    }
  });

  it('sees through the transparent nullable, readonly, lazy and pipe wrappers', () => {
    for (const schema of [
      z.nullable(z.optional(z.string())),
      z.readonly(z.string().optional()),
      z.lazy(() => z.string().optional()),
      z.pipe(z.string().optional(), z.string().optional()),
      z.optional(z.nullable(z.string())),
    ]) {
      expect(acceptsUndefinedBody(schema)).toBe(true);
    }
  });

  it('requires a body for every other schema', () => {
    for (const schema of [
      z.string(),
      z.object({ a: z.string() }),
      z.nullable(z.string()),
      z.union([z.string(), z.undefined()]),
      z.string().readonly(),
      z.lazy(() => z.string()),
      { safeParse: () => ({ success: true as const, data: 1 }) },
    ]) {
      expect(acceptsUndefinedBody(schema)).toBe(false);
    }
  });
});
