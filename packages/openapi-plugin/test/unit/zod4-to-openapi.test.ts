/**
 * Zod v4 to OpenAPI transformer tests (fix A9-1).
 *
 * Zod v4 diverges from v3 on every private-internal node (`_def.typeName` is
 * undefined), so the transformer used to fall through to `{}` for EVERY
 * zod-4 schema. These tests pin the zod-4 path: `schema.toJSONSchema()` with
 * an `override` bridge onto {@linkcode SchemaNodeHook}, adapted from JSON
 * Schema 2020-12 to OpenAPI 3.1, plus the `x-setu-unrepresentable`
 * diagnostics channel for nodes zod cannot represent.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { withJsonSchema } from '@setu-ts/common';
import { z as z4 } from 'zod-v4';

import type { OpenApiSchemaObject, SchemaNodeHook } from '../../src/transformers/zod-to-openapi.ts';
import { ZodToOpenApi } from '../../src/transformers/zod-to-openapi.ts';

describe('ZodToOpenApi — zod v4 (plain transform)', () => {
  it('populates an object body instead of the silent `{}`', () => {
    const result = new ZodToOpenApi().transform(z4.object({ id: z4.string() }));

    expect(result).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    });
  });

  it('drops the root `$schema` dialect key (R1)', () => {
    const result = new ZodToOpenApi().transform(z4.object({ id: z4.string() }));
    expect('$schema' in result).toBe(false);
  });

  it('passes formats and string constraints through verbatim (R2/R3)', () => {
    const result = new ZodToOpenApi().transform(
      z4.object({
        email: z4.string().email(),
        id: z4.string().uuid(),
        when: z4.string().datetime(),
        name: z4.string().min(2).max(10),
      }),
    ) as { properties: Record<string, OpenApiSchemaObject> };

    expect(result.properties.email.format).toBe('email');
    expect(result.properties.id.format).toBe('uuid');
    expect(result.properties.when.format).toBe('date-time');
    expect(result.properties.name.minLength).toBe(2);
    expect(result.properties.name.maxLength).toBe(10);
  });

  it('maps numbers and integers with bounds', () => {
    const result = new ZodToOpenApi().transform(
      z4.object({ n: z4.number().min(1).max(9), i: z4.number().int() }),
    ) as { properties: Record<string, OpenApiSchemaObject> };

    expect(result.properties.n.minimum).toBe(1);
    expect(result.properties.n.maximum).toBe(9);
    expect(result.properties.i.type).toBe('integer');
  });

  it('maps enums with their values', () => {
    const result = new ZodToOpenApi().transform(z4.object({ c: z4.enum(['a', 'b', 'c']) }));
    expect((result.properties?.c as OpenApiSchemaObject).enum).toEqual(['a', 'b', 'c']);
  });

  it('maps arrays with items and item bounds', () => {
    const result = new ZodToOpenApi().transform(
      z4.object({ tags: z4.array(z4.string()).min(1).max(5) }),
    ) as OpenApiSchemaObject & { $defs?: Record<string, unknown> };
    const tags = result.properties?.tags as OpenApiSchemaObject;
    expect(tags.type).toBe('array');
    expect(tags.minItems).toBe(1);
    expect(tags.maxItems).toBe(5);
    // A single-use element may be extracted into an inline `$defs` entry on
    // the plain path; either shape must carry a usable element schema.
    const items = tags.items as OpenApiSchemaObject;
    if (items.$ref !== undefined) {
      expect(items.$ref).toMatch(/^#\/\$defs\//);
      expect(result.$defs).toBeDefined();
    } else {
      expect(items).toEqual({ type: 'string' });
    }
  });

  it('keeps optional fields out of `required` and maps nullable/unions', () => {
    const result = new ZodToOpenApi().transform(
      z4.object({
        req: z4.string(),
        opt: z4.string().optional(),
        maybe: z4.string().nullable(),
        either: z4.union([z4.string(), z4.number()]),
      }),
    );

    // Zod v4 semantics: an OPTIONAL field leaves `required`, but a nullable
    // or union field is still required — it just permits more types.
    //
    // The two `anyOf` assertions below are a guarantee of THIS transformer,
    // not a pass-through of whichever spelling zod chose. Both encodings of a
    // type union are legal draft 2020-12, and zod switched between them
    // inside the declared `>=4.4.0 <5` range — 4.5 collapses a union of bare
    // types to `type: ['string', 'null']` — so `expandTypeUnions` normalizes
    // it back. Do not relax these to accept either encoding: that would let
    // an application's zod patch version decide the document's shape, which
    // is the defect issue #253 reported.
    expect(result.required).toEqual(['req', 'maybe', 'either']);
    expect(result.properties?.maybe).toEqual({
      anyOf: [{ type: 'string' }, { type: 'null' }],
    });
    expect(result.properties?.either).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }],
    });
  });

  it('maps records, literals and defaults', () => {
    const result = new ZodToOpenApi().transform(
      z4.object({
        flags: z4.record(z4.string(), z4.boolean()),
        kind: z4.literal('v'),
        withDefault: z4.string().default('x'),
      }),
    );

    expect(result.properties?.flags).toEqual({
      type: 'object',
      propertyNames: { type: 'string' },
      additionalProperties: { type: 'boolean' },
    });
    expect(result.properties?.kind).toEqual({ type: 'string', const: 'v' });
    expect((result.properties?.withDefault as OpenApiSchemaObject).default).toBe('x');
  });

  it('degrades unrepresentable nodes to `{}` without throwing', () => {
    const result = new ZodToOpenApi().transform(
      z4.object({ when: z4.date(), big: z4.bigint(), plain: z4.string() }),
    );

    expect(result.properties?.when).toEqual({});
    expect(result.properties?.big).toEqual({});
    expect(result.properties?.plain).toEqual({ type: 'string' });
  });

  it('reports unrepresentable nodes through the injected channel while still returning `{}`', () => {
    const reasons: string[] = [];
    const transformer = new ZodToOpenApi(undefined, {
      onUnrepresentable: (diagnostic) => reasons.push(diagnostic.reason),
    });

    const result = transformer.transform(z4.object({ when: z4.date() }));

    expect(result.properties?.when).toEqual({});
    expect(reasons.length).toBe(1);
    expect(reasons[0]).toContain('date');
  });

  it('reports a described, meta-tagged or refined unrepresentable node once, with and without a hook', () => {
    // `.describe()`/`.meta()` clones carry only annotations over their
    // original's `{}`; the report names the original's type, once per path.
    const hook: SchemaNodeHook = () => undefined;
    for (const withHook of [false, true]) {
      for (const [field, type] of [
        [z4.date().describe('when'), 'date'],
        [z4.custom(() => true).describe('x'), 'custom'],
        [z4.map(z4.string(), z4.string()).meta({ title: 'Lookup' }), 'map'],
        [z4.date().refine(() => true), 'date'],
        [z4.date(), 'date'],
      ] as const) {
        const reasons: string[] = [];
        const transformer = new ZodToOpenApi(withHook ? hook : undefined, {
          onUnrepresentable: (diagnostic) => reasons.push(diagnostic.reason),
        });
        transformer.transform(z4.object({ field }));
        expect(reasons, `${type} (hook: ${withHook})`).toEqual([
          `zod v4 type '${type}' has no JSON Schema representation`,
        ]);
      }
    }
  });

  it('stays silent for a described any/unknown and for a clone a hook replaces', () => {
    const reasons: string[] = [];
    const replaced = z4.custom(() => true);
    const hook: SchemaNodeHook = (schema) =>
      schema === replaced || (schema as { _zod?: { parent?: unknown } })._zod?.parent === replaced
        ? { type: 'string', format: 'binary' }
        : undefined;
    const transformer = new ZodToOpenApi(hook, {
      onUnrepresentable: (diagnostic) => reasons.push(diagnostic.reason),
    });
    const result = transformer.transform(
      z4.object({
        anything: z4.any().describe('free'),
        whatever: z4.unknown().meta({ title: 'W' }),
        file: replaced.refine(() => true),
      }),
    );
    expect(reasons).toEqual([]);
    expect(result.properties?.file).toEqual({ type: 'string', format: 'binary' });
  });

  it('does NOT report legitimately empty schemas (`any`/`unknown`) as unrepresentable', () => {
    const reasons: string[] = [];
    const transformer = new ZodToOpenApi(undefined, {
      onUnrepresentable: (diagnostic) => reasons.push(diagnostic.reason),
    });

    transformer.transform(z4.object({ anything: z4.any(), whatever: z4.unknown() }));

    expect(reasons).toEqual([]);
  });

  it('retains `$defs` inline with `#/$defs/…` pointers when no definition channel is attached (R6 fallback)', () => {
    const address = z4.object({ city: z4.string() });
    const person = z4.object({ home: address, billing: address });

    const result = new ZodToOpenApi().transform(person) as OpenApiSchemaObject & {
      $defs?: Record<string, unknown>;
    };

    expect(result.properties?.home).toEqual({ $ref: '#/$defs/__schema0' });
    const defs = result.$defs as Record<string, unknown>;
    expect(defs.__schema0).toEqual({
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
      additionalProperties: false,
    });
  });

  it('rewrites cycle refs by force-hoisting the root when a definition channel is attached (R7)', () => {
    interface Node {
      name: string;
      children: Node[];
    }
    const Tree: z4.ZodType<Node> = z4.lazy(() =>
      z4.object({ name: z4.string(), children: z4.array(Tree) }),
    );

    const delivered: { name: string; schema: OpenApiSchemaObject }[] = [];
    const transformer = new ZodToOpenApi(undefined, {
      onDefinitionClaim: () => `Component${delivered.length + 1}`,
      onDefinition: (_name, schema) => {
        delivered.push({ name: _name, schema });
      },
    });

    const result = transformer.transform(Tree);

    // The root was hoisted and the caller got a `$ref`; no bare `'#'` survives.
    expect(result).toEqual({ $ref: '#/components/schemas/Component1' });
    expect(JSON.stringify(delivered)).not.toContain('"$ref":"#"');
    expect(delivered).toHaveLength(1);
    const root = delivered[0].schema as {
      properties?: Record<string, OpenApiSchemaObject>;
    };
    expect(root.properties?.name).toEqual({ type: 'string' });
    expect(root.properties?.children).toBeDefined();
  });
});

describe('ZodToOpenApi — collapsed `type` arrays (issue #253)', () => {
  /**
   * A schema that duck-types as zod v4 and returns a fixed document.
   *
   * These cases drive the normalization through the PUBLIC surface without
   * depending on which zod the lockfile resolves: the collapsed spelling only
   * appears from 4.5, so with a 4.4 lock every one of them would otherwise be
   * dead. The documents below are the real 4.5.4 output, measured — see the
   * real-zod pin at the end of this block, which is what keeps this fake
   * honest.
   */
  const zod4Like = (document: Record<string, unknown>) => ({
    toJSONSchema: () => structuredClone(document),
  });

  it('rewrites a nullable primitive into `anyOf`', () => {
    const result = new ZodToOpenApi().transform(zod4Like({ type: ['string', 'null'] }));

    expect(result).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
  });

  it('preserves arm order for a union of more than two types', () => {
    const result = new ZodToOpenApi().transform(
      zod4Like({ type: ['string', 'number', 'boolean'] }),
    );

    expect(result).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }],
    });
  });

  it('keeps sibling keywords on the outer object rather than distributing them', () => {
    // Distributing `minLength` into the arms would assert a string constraint
    // on the `null` arm. Kept outside, `anyOf` and `minLength` are
    // independent assertions over the same instance — exactly as `type` and
    // `minLength` were before the rewrite.
    const result = new ZodToOpenApi().transform(
      zod4Like({ type: ['string', 'null'], minLength: 2, default: 'x' }),
    );

    expect(result).toEqual({
      minLength: 2,
      default: 'x',
      anyOf: [{ type: 'string' }, { type: 'null' }],
    });
  });

  it('spells a one-member array as a plain type', () => {
    const result = new ZodToOpenApi().transform(zod4Like({ type: ['string'] }));

    expect(result).toEqual({ type: 'string' });
  });

  it('spells a zero-member array as `anyOf: []`', () => {
    const result = new ZodToOpenApi().transform(zod4Like({ type: [] }));

    expect(result).toEqual({ anyOf: [] });
  });

  it('rewrites at every depth — properties, items and `$defs`', () => {
    const result = new ZodToOpenApi().transform(
      zod4Like({
        type: 'object',
        properties: {
          maybe: { type: ['string', 'null'] },
          list: { type: 'array', items: { type: ['number', 'null'] } },
          reused: { $ref: '#/$defs/__schema0' },
        },
        required: ['maybe', 'list', 'reused'],
        $defs: { __schema0: { type: ['boolean', 'null'] } },
      }),
    ) as OpenApiSchemaObject & { $defs?: Record<string, OpenApiSchemaObject> };

    const properties = result.properties ?? {};
    expect(properties.maybe).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(properties.list.items).toEqual({ anyOf: [{ type: 'number' }, { type: 'null' }] });
    // No definition channels attached, so `$defs` stays inline (R6 fallback)
    // — and the walk must have reached inside it all the same.
    expect(result.$defs?.__schema0).toEqual({
      anyOf: [{ type: 'boolean' }, { type: 'null' }],
    });
  });

  it('rewrites inside a hoisted definition on the channel path', () => {
    // The channel path detaches `$defs` and re-delivers each definition, so a
    // rewrite applied only to the main tree would miss every component.
    const delivered: { name: string; schema: OpenApiSchemaObject }[] = [];
    const result = new ZodToOpenApi(undefined, {
      onDefinitionClaim: (hint) => `Component-${hint}`,
      onDefinition: (name, schema) => delivered.push({ name, schema }),
    }).transform(
      zod4Like({
        type: 'object',
        properties: {
          a: { $ref: '#/$defs/__schema0' },
          b: { $ref: '#/$defs/__schema0' },
        },
        required: ['a', 'b'],
        $defs: { __schema0: { type: 'object', properties: { n: { type: ['string', 'null'] } } } },
      }),
    ) as OpenApiSchemaObject;

    expect(delivered.length).toBe(1);
    const hoisted = delivered[0].schema.properties ?? {};
    expect(hoisted.n).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(result.properties?.a).toEqual({ $ref: '#/components/schemas/Component-__schema0' });
  });

  it('never rewrites instance data — a `default` is an application value, not a schema', () => {
    // A JSON Schema node mixes subschemas with arbitrary instance data. This
    // is reachable from ORDINARY zod: an object with a `type: string[]` field
    // and a default emits `default: { type: [...] }`, where `type` is a field
    // NAME holding a list of strings. Walking every value rewrote the user's
    // default into `{ anyOf: [{ type: 'primary' }, …] }` — data corruption in
    // a published document.
    const result = new ZodToOpenApi().transform(
      zod4Like({
        type: 'object',
        properties: { type: { type: 'array', items: { type: ['string', 'null'] } } },
        default: { type: ['primary', 'secondary'], name: 'unnamed' },
        const: { type: ['a', 'b'] },
        enum: [{ type: ['x'] }],
        examples: [{ type: ['y', 'z'] }],
        'x-vendor': { type: ['keep', 'me'] },
      }),
    ) as OpenApiSchemaObject & Record<string, unknown>;

    expect(result.default).toEqual({ type: ['primary', 'secondary'], name: 'unnamed' });
    expect(result.const).toEqual({ type: ['a', 'b'] });
    expect(result.enum).toEqual([{ type: ['x'] }]);
    expect(result.examples).toEqual([{ type: ['y', 'z'] }]);
    expect(result['x-vendor']).toEqual({ type: ['keep', 'me'] });
    // The real subschema beside them is still normalized, so restricting the
    // walk did not simply stop it working.
    expect(result.properties?.type.items).toEqual({
      anyOf: [{ type: 'string' }, { type: 'null' }],
    });
  });

  it('normalizes a property whose NAME collides with a schema keyword', () => {
    // Under `properties` the keys are author-chosen, so a field may be called
    // `properties`, `items` or `enum`. Those values ARE schemas and must be
    // walked, which is why the map keywords recurse over values rather than
    // matching keys.
    const result = new ZodToOpenApi().transform(
      zod4Like({
        type: 'object',
        properties: {
          enum: { type: ['string', 'null'] },
          items: { type: ['number', 'null'] },
          properties: { type: ['boolean', 'null'] },
        },
      }),
    ) as OpenApiSchemaObject;

    const properties = result.properties ?? {};
    expect(properties.enum).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(properties.items).toEqual({ anyOf: [{ type: 'number' }, { type: 'null' }] });
    expect(properties.properties).toEqual({ anyOf: [{ type: 'boolean' }, { type: 'null' }] });
  });

  it('walks a pre-2020-12 `items` list, so the rewrite does not depend on the draft', () => {
    const result = new ZodToOpenApi().transform(
      zod4Like({ type: 'array', items: [{ type: ['string', 'null'] }, { type: 'number' }] }),
    ) as OpenApiSchemaObject & { items?: readonly OpenApiSchemaObject[] };

    expect(result.items?.[0]).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(result.items?.[1]).toEqual({ type: 'number' });
  });

  it('ignores a schema-keyword value of the wrong shape instead of throwing', () => {
    // A malformed document must degrade, never throw — this transformer's
    // stated contract for anything it cannot represent.
    const result = new ZodToOpenApi().transform(
      zod4Like({ type: ['string', 'null'], properties: 'not-a-map', anyOf: 'not-a-list' }),
    ) as OpenApiSchemaObject & Record<string, unknown>;

    expect(result.properties).toBe('not-a-map');
    // `anyOf` is present but not a list, so it is left exactly as found and
    // the union conjoins through `allOf` rather than replacing it.
    expect(result.anyOf).toBe('not-a-list');
    expect(result.allOf).toEqual([{ anyOf: [{ type: 'string' }, { type: 'null' }] }]);
  });

  it('preserves a sibling `anyOf` by conjoining through `allOf`', () => {
    // `type` and `anyOf` are independent assertions over the same instance, so
    // taking the `anyOf` key would silently drop the sibling constraint.
    const result = new ZodToOpenApi().transform(
      zod4Like({ type: ['string', 'null'], anyOf: [{ const: 'x' }] }),
    ) as OpenApiSchemaObject;

    expect(result.anyOf).toEqual([{ const: 'x' }]);
    expect(result.allOf).toEqual([{ anyOf: [{ type: 'string' }, { type: 'null' }] }]);
  });

  it('appends to an existing `allOf` rather than replacing it', () => {
    const result = new ZodToOpenApi().transform(
      zod4Like({
        type: ['string', 'null'],
        anyOf: [{ const: 'x' }],
        allOf: [{ minLength: 1 }],
      }),
    ) as OpenApiSchemaObject;

    expect(result.allOf).toEqual([
      { minLength: 1 },
      { anyOf: [{ type: 'string' }, { type: 'null' }] },
    ]);
  });

  it('leaves a one-member array beside an `anyOf` as a plain type', () => {
    // A scalar `type` and an `anyOf` already conjoin, so this needs no `allOf`.
    const result = new ZodToOpenApi().transform(
      zod4Like({ type: ['string'], anyOf: [{ const: 'x' }] }),
    ) as OpenApiSchemaObject;

    expect(result).toEqual({ type: 'string', anyOf: [{ const: 'x' }] });
  });

  it('leaves a schema that already spells its union as `anyOf` untouched', () => {
    const already = { anyOf: [{ type: 'string' }, { type: 'null' }] };

    expect(new ZodToOpenApi().transform(zod4Like(already))).toEqual(already);
  });

  it('emits `anyOf` from supported Zod despite its collapsed spelling', () => {
    // The fake above asserts the rewrite; this drives the public Zod converter.
    const result = new ZodToOpenApi().transform(
      z4.object({
        maybe: z4.string().nullable(),
        either: z4.union([z4.string(), z4.number()]),
      }),
    ) as { properties?: Record<string, OpenApiSchemaObject> };

    expect(result.properties?.maybe).toEqual({
      anyOf: [{ type: 'string' }, { type: 'null' }],
    });
    expect(result.properties?.either).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }],
    });
  });

  it('agrees byte for byte with equivalent explicit anyOf schemas', () => {
    const collapsing = new ZodToOpenApi().transform(
      z4.object({
        maybe: z4.string().nullable(),
        either: z4.union([z4.string(), z4.number()]),
        constrained: z4.string().min(2).nullable(),
      }),
    );
    const explicit = new ZodToOpenApi().transform(
      zod4Like({
        type: 'object',
        properties: {
          maybe: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          either: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          constrained: { anyOf: [{ type: 'string', minLength: 2 }, { type: 'null' }] },
        },
        required: ['maybe', 'either', 'constrained'],
        additionalProperties: false,
      }),
    );

    expect(JSON.stringify(collapsing)).toBe(JSON.stringify(explicit));
  });
});

describe('ZodToOpenApi — supported Zod range', () => {
  it('transforms an object with the supported Zod v4 range', () => {
    const result = new ZodToOpenApi().transform(z4.object({ id: z4.string() })) as {
      properties?: Record<string, OpenApiSchemaObject>;
    };

    expect(result.properties?.id).toEqual({ type: 'string' });
  });
});

describe('ZodToOpenApi — hook bridge over the zod v4 path', () => {
  it('lets the hook replace a reused node inside the generated tree', () => {
    // With `reused: 'ref'`, both occurrences of Address become refs to one
    // mechanical $def; the hook splice lands INSIDE that def, so every site
    // ends up pointing at the hook's component.
    const address = z4.object({ city: z4.string() });
    const person = z4.object({ home: address, billing: address });

    const hook: SchemaNodeHook = (schema) =>
      schema === address ? { $ref: '#/components/schemas/Address' } : undefined;

    const result = new ZodToOpenApi(hook).transform(person) as OpenApiSchemaObject & {
      $defs?: Record<string, unknown>;
    };

    expect(result.properties?.home).toEqual({ $ref: '#/$defs/__schema0' });
    // The def itself became the alias the hook spliced in.
    expect(result.$defs).toEqual({ __schema0: { $ref: '#/components/schemas/Address' } });
  });

  it('still transforms normally when the hook answers `undefined`', () => {
    const result = new ZodToOpenApi(() => undefined).transform(z4.object({ id: z4.string() }));

    expect(result).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    });
  });
});

describe('ZodToOpenApi — unsupported schemas', () => {
  it('degrades legacy schemas to the existing unrecognized-schema diagnostic', () => {
    const reasons: string[] = [];
    const transformer = new ZodToOpenApi(undefined, {
      onUnrepresentable: ({ reason }) => reasons.push(reason),
    });
    expect(transformer.transform({ _def: { typeName: 'ZodString' } })).toEqual({});
    expect(reasons).toEqual(['not a recognized zod schema']);
  });
});

describe('ZodToOpenApi — a $ref inside instance data is not a pointer (review)', () => {
  /** Transforms with a definition channel, returning the result and the delivered components. */
  function transformWithChannel(schema: unknown): {
    readonly result: OpenApiSchemaObject;
    readonly components: Record<string, unknown>;
  } {
    const components: Record<string, unknown> = {};
    let next = 0;
    const transformer = new ZodToOpenApi(undefined, {
      onDefinitionClaim: (hint) => `${hint}${next++}`,
      onDefinition: (name, definition) => {
        components[name] = definition;
      },
    });
    return { result: transformer.transform(schema), components };
  }

  it('inlines a non-recursive object whose example carries a `$ref` key', () => {
    const Name = z4.string().min(1);
    const plain = z4.object({ a: Name, b: z4.object({ x: z4.string() }) });
    const withExample = plain.meta({ examples: [{ $ref: '#' }] } as Record<string, unknown>);
    const expected = transformWithChannel(plain).result;
    const { result, components } = transformWithChannel(withExample);
    // No spurious root-cycle component: the example's `$ref` is a field name.
    expect(components).toEqual({});
    expect(result).not.toHaveProperty('$ref');
    expect(result.properties).toEqual(expected.properties);
    expect((result as Record<string, unknown>)['examples']).toEqual([{ $ref: '#' }]);
  });
});

describe('the email pattern Zod writes by itself', () => {
  it('strips the pattern beside the email format and keeps the format', () => {
    const result = new ZodToOpenApi().transform(
      z4.object({ email: z4.email(), id: z4.string().uuid() }),
    ) as { properties: Record<string, { format?: string; pattern?: string }> };

    expect(result.properties.email).toEqual({ type: 'string', format: 'email' });
    // Another format keeps its pattern, and a pattern without the email
    // format keeps it too.
    expect(result.properties.id.format).toBe('uuid');
    expect(result.properties.id.pattern).toBeDefined();
    const bare = new ZodToOpenApi().transform(z4.string().regex(/^x$/));
    expect(bare).toEqual({ type: 'string', pattern: '^x$' });
  });

  it('strips it nested and inside allOf/anyOf members', () => {
    const nested = new ZodToOpenApi().transform(z4.object({ list: z4.array(z4.email()) })) as {
      properties: { list: { items: { pattern?: string } } };
    };
    expect(nested.properties.list.items).toEqual({ type: 'string', format: 'email' });

    const conjoined = new ZodToOpenApi().transform(
      z4.intersection(z4.email(), z4.object({ ok: z4.boolean() })),
    ) as { allOf: { format?: string; pattern?: string }[] };
    expect(conjoined.allOf[0]).toEqual({ type: 'string', format: 'email' });
    expect(conjoined.allOf[1]?.pattern).toBeUndefined();
  });

  it('keeps the checks a caller adds beside the email', () => {
    const result = new ZodToOpenApi().transform(z4.email().regex(/@example\.com$/));
    expect(result).toEqual({
      type: 'string',
      allOf: [{ format: 'email' }, { pattern: '@example\\.com$' }],
    });
  });

  it('keeps an email pattern the application wrote', () => {
    const schema = { type: 'string', format: 'email', pattern: '@example\\.com$' };
    expect(new ZodToOpenApi().transform(z4.email({ pattern: /@example\.com$/ }))).toEqual(schema);
    expect(new ZodToOpenApi().transform(withJsonSchema({ ...schema }))).toEqual(schema);
  });

  it("keeps a format of its own beside Zod's pattern", () => {
    const { pattern } = z4.toJSONSchema(z4.email());
    const schema = { type: 'string', format: 'work-email', pattern };
    expect(new ZodToOpenApi().transform(withJsonSchema({ ...schema }))).toEqual(schema);
    expect(new ZodToOpenApi().transform(withJsonSchema({ type: 'string', pattern }))).toEqual({
      type: 'string',
      format: 'email',
    });
  });
});
