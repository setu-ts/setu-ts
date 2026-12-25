import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { ZodType } from 'zod-v4';
import type { RouteInfo } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';
import { ZodToOpenApi } from '../../src/transformers/zod-to-openapi.ts';
import type { OpenApiDocument } from '../../src/generators/openapi-generator.ts';
/** A GET route that responds with `schema`. */
function response(path: string, schema: unknown): RouteInfo {
  return {
    method: 'GET',
    path,
    definition: { handler: (ctx) => ctx.response.send(), schema: { response: { 200: schema } } },
  };
}

/** What the response at `path` says about its `ship` property, with every reference followed. */
function deepShip(doc: OpenApiDocument, path: string): object {
  const follow = (schema: { $ref?: string }): object => {
    const { $ref, ...own } = schema;
    if ($ref === undefined) return own;
    const target = doc.components?.schemas?.[$ref.replace('#/components/schemas/', '')];
    expect(target, $ref).toBeDefined();
    return { ...follow(target as { $ref?: string }), ...own };
  };
  const text = JSON.stringify(doc.paths[path]?.get?.responses['200']);
  return follow(JSON.parse(text).content['application/json'].schema.properties.ship);
}

function route(path: string, body: unknown): RouteInfo {
  return {
    method: 'POST',
    path,
    definition: { handler: (ctx) => ctx.response.send(), schema: { body } },
  };
}
for (const named of [false, true]) {
  it(`M131b 3.15 reserves site roots and names nested models from identity/path named=${named}`, () => {
    const line = named
      ? z.object({ value: z.string() }).meta({ id: 'OrderLine' })
      : z.object({ value: z.string() });
    const orders = z.object({ lines: z.array(line) });
    const returns = z.object({ lines: z.array(line) });
    const doc = new OpenApiGenerator({}).generate([
      route('/orders', orders),
      route('/orders-again', orders),
      route('/returns', returns),
    ]);
    const schemas = doc.components!.schemas!;
    const child = named ? 'OrderLine' : 'PostOrdersBodyLinesItems';
    expect(schemas[child]).toMatchObject({
      type: 'object',
      properties: { value: expect.any(Object) },
    });
    expect(schemas['PostOrdersBody']).toMatchObject({
      properties: { lines: { type: 'array', items: { $ref: `#/components/schemas/${child}` } } },
    });
    expect(Object.keys(schemas)).not.toContain('PostOrdersBody2');
  });
}
it('M131b 3.15 keeps nullable primitives inline', () => {
  const maybe = z.string().nullable();
  const doc = new OpenApiGenerator({}).generate([route('/a', maybe), route('/b', maybe)]);
  expect(doc.components?.schemas ?? {}).toEqual({});
  expect(doc.paths['/a']!.post!.requestBody).toMatchObject({
    content: { 'application/json': { schema: { anyOf: [{ type: 'string' }, { type: 'null' }] } } },
  });
});

it('M131b audit F5: an id outside the component-name grammar falls back to the site name', () => {
  const line = z.object({ value: z.string() }).meta({ id: 'Order/Line #2 ~x' });
  const orders = z.object({ lines: z.array(line) });
  const doc = new OpenApiGenerator({}).generate([
    route('/orders', orders),
    route('/orders-again', orders),
  ]);
  const schemas = doc.components!.schemas!;
  for (const name of Object.keys(schemas)) expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
  expect(schemas['PostOrdersBodyLinesItems']).toMatchObject({ type: 'object' });
  expect(schemas['PostOrdersBody']).toMatchObject({
    properties: { lines: { items: { $ref: '#/components/schemas/PostOrdersBodyLinesItems' } } },
  });
});

it("M131b audit F5: an id equal to another operation's root name leaves that root its name", () => {
  // The nested schema's id is the name the /orders body will claim; it is
  // resolved first (from /returns), so without the reservation it would take it.
  const line = z.object({ value: z.string() }).meta({ id: 'PostOrdersBody' });
  const returns = z.object({ lines: z.array(line) });
  const orders = z.object({ total: z.number() });
  const doc = new OpenApiGenerator({}).generate([
    route('/returns', returns),
    route('/returns-again', returns),
    route('/orders', orders),
    route('/orders-again', orders),
  ]);
  const schemas = doc.components!.schemas!;
  expect(schemas['PostOrdersBody']).toMatchObject({ properties: { total: expect.any(Object) } });
  expect(schemas['PostOrdersBody2']).toMatchObject({ properties: { value: expect.any(Object) } });
  expect(schemas['PostReturnsBody']).toMatchObject({
    properties: { lines: { items: { $ref: '#/components/schemas/PostOrdersBody2' } } },
  });
});

it('M131b re-audit R2: a nested name never takes another route root, whatever the order', () => {
  // `/a`'s nested `body` property derives `PostABodyBody`, the very name the
  // `/a/body` operation's own body uses.
  const inner = z.object({ deep: z.string() });
  const real = z.object({ real: z.string() });
  const a = route('/a', z.object({ body: inner, again: inner }));
  const ab = [route('/a/body', real), route('/a/body2', real)];
  for (const routes of [
    [a, ...ab],
    [...ab, a],
  ]) {
    const doc = new OpenApiGenerator({}).generate(routes);
    expect(doc.paths['/a/body']!.post!.requestBody).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/PostABodyBody' } } },
    });
    expect(doc.components!.schemas!['PostABodyBody']).toMatchObject({
      properties: { real: expect.any(Object) },
    });
  }
});

it('M131b review: a schema behind .optional() still shares its component with a plain site', () => {
  const address = z.object({ street: z.string(), city: z.string() });
  const doc = new OpenApiGenerator({}).generate([
    route('/a', z.object({ x: address.optional() })),
    route('/b', z.object({ y: address })),
  ]);
  const schemas = doc.components!.schemas!;
  expect(Object.keys(schemas)).toEqual(['PostABodyX']);
  expect(doc.paths['/a']!.post!.requestBody).toMatchObject({
    content: {
      'application/json': {
        schema: { properties: { x: { $ref: '#/components/schemas/PostABodyX' } } },
      },
    },
  });
  expect(doc.paths['/b']!.post!.requestBody).toMatchObject({
    content: {
      'application/json': {
        schema: { properties: { y: { $ref: '#/components/schemas/PostABodyX' } } },
      },
    },
  });
});

describe('M143l §3.4 — an id names one component (anonymous def inlining)', () => {
  it('a .meta({ id }) schema produces exactly one component named after the id', () => {
    const thing = z.object({ id: z.string(), at: z.string().nullable() }).meta({ id: 'Thing' });
    // Used at two sites so the dedup hook hoists it under its id; the
    // `.meta()` clone's anonymous `__schemaN` defs are inlined into it.
    const doc = new OpenApiGenerator({}).generate([
      route('/thing', thing),
      route('/thing2', thing),
    ]);
    const names = Object.keys(doc.components?.schemas ?? {});
    expect(names).toEqual(['Thing']);
    expect(names).not.toContainEqual(expect.stringMatching(/^__schema\d+$/));
    // The named component holds the full shape; the nullable field is inline.
    // A POST body is the INPUT view, so it carries no `additionalProperties`
    // marker (that is output-view only).
    expect(doc.components?.schemas?.Thing).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string' },
        at: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
      required: ['id', 'at'],
    });
  });

  it('a .describe() clone after .optional() stays inline, with no component for it', () => {
    const doc = new OpenApiGenerator({}).generate([
      route('/a', z.object({ a: z.string().optional().describe('A desc') })),
    ]);
    const names = Object.keys(doc.components?.schemas ?? {});
    expect(names).not.toContainEqual(expect.stringMatching(/^__schema\d+$/));
    const body = doc.paths['/a']!.post!.requestBody!.content['application/json']!.schema;
    expect(body).toMatchObject({
      properties: {
        a: { description: 'A desc', type: 'string' },
      },
    });
  });

  it('a primitive shared twice stays inline, with no component for it', () => {
    const shared = z.string().uuid();
    const doc = new OpenApiGenerator({}).generate([
      route('/a', z.object({ a: shared })),
      route('/b', z.object({ b: shared })),
    ]);
    const names = Object.keys(doc.components?.schemas ?? {});
    expect(names).not.toContainEqual(expect.stringMatching(/^__schema\d+$/));
    const schemaA = doc.paths['/a']!.post!.requestBody!.content['application/json']!.schema;
    expect(schemaA).toMatchObject({ properties: { a: { type: 'string' } } });
  });

  it('inlines a non-object, non-array definition whatever its count (primitive, nullable primitive, enum)', () => {
    // ONE route whose body uses the same nullable uuid string twice and the
    // same enum twice. Before the primitive arm both hoisted to components;
    // after it neither does, because their content is not an object or array
    // schema.
    const s = z.string().uuid().nullable();
    const e = z.enum(['a', 'b']);
    const doc = new OpenApiGenerator({}).generate([
      route('/a', z.object({ a: s, b: s, c: e, d: e })),
    ]);
    const names = Object.keys(doc.components?.schemas ?? {});
    // No component for the nullable primitive or the enum, and no `__schemaN`
    // leaks.
    expect(names).not.toContainEqual(expect.stringMatching(/^__schema\d+$/));
    expect(names).toHaveLength(0);
    const body = doc.paths['/a']!.post!.requestBody!.content['application/json']!.schema;
    // Both fields are inline (no `$ref`): the nullable primitive keeps its
    // `anyOf` shape, the enum its `enum` list.
    expect(JSON.stringify(body)).not.toContain('$ref');
    expect(body.properties?.['a']).toMatchObject({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(body.properties?.['c']).toMatchObject({ type: 'string', enum: ['a', 'b'] });
    expect(body.properties?.['b']).toEqual(body.properties?.['a']);
    expect(body.properties?.['d']).toEqual(body.properties?.['c']);
  });

  it('a shared object referenced twice is kept as a component', () => {
    const child = z.object({ n: z.string() });
    const doc = new OpenApiGenerator({}).generate([route('/a', z.object({ x: child, y: child }))]);
    const names = Object.keys(doc.components?.schemas ?? {});
    expect(names).toContain('PostABodyX');
    expect(doc.paths['/a']!.post!.requestBody!.content['application/json']!.schema).toMatchObject({
      properties: {
        x: { $ref: '#/components/schemas/PostABodyX' },
        y: { $ref: '#/components/schemas/PostABodyX' },
      },
    });
  });

  it('a recursive child is kept as a component', () => {
    const node: ZodType = z.object({ name: z.string(), child: z.lazy(() => node) });
    const doc = new OpenApiGenerator({}).generate([route('/a', z.object({ root: node }))]);
    const names = Object.keys(doc.components?.schemas ?? {});
    expect(names).toContain('PostABodyRoot');
    const component = doc.components?.schemas?.PostABodyRoot;
    expect(component).toMatchObject({
      type: 'object',
      properties: {
        name: expect.any(Object),
        child: { $ref: '#/components/schemas/PostABodyRoot' },
      },
    });
  });

  it('a shared object containing a shared object hoists both, one referencing the other', () => {
    // `inner` and `shared` are each referenced twice (shared via a/b, inner via
    // c/d), so both are hoisted. `shared` contains `inner`, so its component
    // references the inner one — the recursion check walks that def edge.
    const inner = z.object({ x: z.string() });
    const shared = z.object({ inner });
    const doc = new OpenApiGenerator({}).generate([
      route('/a', z.object({ a: shared, b: shared, c: inner, d: inner })),
    ]);
    const names = Object.keys(doc.components?.schemas ?? {});
    // Both shared shapes survive as components; no `__schemaN` leaks.
    expect(names).not.toContainEqual(expect.stringMatching(/^__schema\d+$/));
    expect(names).toHaveLength(2);
    // The outer component references the inner one.
    const outer = names
      .map((n) => doc.components?.schemas?.[n])
      .find(
        (s) => (s as { properties?: Record<string, unknown> }).properties?.['inner'] !== undefined,
      );
    expect(
      (outer as { properties: Record<string, { $ref?: string }> }).properties.inner.$ref,
    ).toMatch(/^#\/components\/schemas\//);
  });
});

describe('an id names its component however many sites reach the schema', () => {
  /** The schema a POST body was documented as. */
  const bodyOf = (doc: OpenApiDocument, path = '/orders'): unknown =>
    doc.paths[path]!.post!.requestBody!.content['application/json']!.schema;
  /** The schema a POST 200 response was documented as. */
  const responseOf = (doc: OpenApiDocument, path = '/orders'): unknown =>
    doc.paths[path]!.post!.responses!['200']!.content!['application/json']!.schema;
  /** A POST route whose body and 200 response are both `schema`. */
  const roundTrip = (path: string, schema: unknown): RouteInfo => ({
    method: 'POST',
    path,
    definition: {
      handler: (ctx) => ctx.response.send(),
      schema: { body: schema, response: { 200: schema } },
    },
  });
  const schemasOf = (doc: OpenApiDocument): string[] => Object.keys(doc.components?.schemas ?? {});

  it('names a body one route uses after its id, not the operation', () => {
    const order = z.object({ total: z.number() }).meta({ id: 'Order' });
    const doc = new OpenApiGenerator({}).generate([route('/orders', order)]);
    // Before, one use inlined the body: the id never reached the document.
    expect(schemasOf(doc)).toEqual(['Order']);
    expect(bodyOf(doc)).toEqual({ $ref: '#/components/schemas/Order' });
    expect(doc.components!.schemas!.Order).toMatchObject({
      type: 'object',
      properties: { total: { type: 'number' } },
    });
  });

  it('hoists a nested id used once, and a nested id inside it, each under its own id', () => {
    const line = z.object({ sku: z.string() }).meta({ id: 'OrderLine' });
    const order = z.object({ lines: z.array(line) }).meta({ id: 'Order' });
    const doc = new OpenApiGenerator({}).generate([route('/orders', order)]);
    expect(schemasOf(doc).sort()).toEqual(['Order', 'OrderLine']);
    expect(doc.components!.schemas!.Order).toMatchObject({
      properties: { lines: { items: { $ref: '#/components/schemas/OrderLine' } } },
    });
    // An anonymous child of a hoisted schema stays inline: one use, no id.
    expect(doc.components!.schemas!.OrderLine).toMatchObject({
      properties: { sku: { type: 'string' } },
    });
  });

  it('names a primitive after its id too, where an anonymous one stays inline', () => {
    const sku = z.string().uuid().meta({ id: 'Sku' });
    const doc = new OpenApiGenerator({}).generate([route('/orders', z.object({ sku }))]);
    expect(schemasOf(doc)).toEqual(['Sku']);
    expect(bodyOf(doc)).toMatchObject({
      properties: { sku: { $ref: '#/components/schemas/Sku' } },
    });
    const anonymous = new OpenApiGenerator({}).generate([
      route('/orders', z.object({ sku: z.string().uuid() })),
    ]);
    expect(schemasOf(anonymous)).toEqual([]);
  });

  it('keeps an anonymous schema used once inline, gate unchanged', () => {
    const line = z.object({ sku: z.string() });
    const doc = new OpenApiGenerator({}).generate([route('/orders', z.object({ line }))]);
    expect(schemasOf(doc)).toEqual([]);
    expect(bodyOf(doc)).toMatchObject({ properties: { line: { type: 'object' } } });
  });

  it('shares one component between a request site and a response site when the two views agree', () => {
    // An array of strings reads the same on both sides. A plain `z.object` does
    // not: only its output view closes it to additional properties.
    const tags = z.array(z.string()).meta({ id: 'Tags' });
    const doc = new OpenApiGenerator({}).generate([roundTrip('/tags', tags)]);
    expect(schemasOf(doc)).toEqual(['Tags']);
    expect(bodyOf(doc, '/tags')).toEqual({ $ref: '#/components/schemas/Tags' });
    expect(responseOf(doc, '/tags')).toEqual({ $ref: '#/components/schemas/Tags' });
  });

  it('gives each view its own component when the input and output views differ', () => {
    // A default makes the two views differ (the field is optional on input,
    // required on output), so they cannot share one shape. The input side keeps
    // the id; the output side takes the next free name, as a schema reused on
    // both sides already does.
    const thing = z.object({ total: z.number().default(0) }).meta({ id: 'Thing' });
    const doc = new OpenApiGenerator({}).generate([roundTrip('/things', thing)]);
    expect(schemasOf(doc).sort()).toEqual(['Thing', 'Thing2']);
    expect(bodyOf(doc, '/things')).toEqual({ $ref: '#/components/schemas/Thing' });
    expect(responseOf(doc, '/things')).toEqual({ $ref: '#/components/schemas/Thing2' });
    // The input view leaves the defaulted field optional; the output view,
    // which is what a caller reads back, requires it.
    expect(doc.components!.schemas!.Thing!.required ?? []).not.toContain('total');
    expect(doc.components!.schemas!.Thing2!.required).toEqual(['total']);
  });

  it('resolves every reference of a registered schema whose child carries an id', () => {
    const line = z.object({ sku: z.string() }).meta({ id: 'Line' });
    const order = z.object({ lines: z.array(line) });
    for (const routes of [
      [],
      [route('/orders', order)],
      [route('/a', order), route('/b', order)],
    ]) {
      const generator = new OpenApiGenerator({});
      generator.addSchema('Order', order);
      const doc = generator.generate(routes);
      const text = JSON.stringify(doc);
      expect(Object.keys(doc.components!.schemas!)).toContain('Order');
      for (const [, name] of text.matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g))
        expect(Object.keys(doc.components!.schemas!), `${routes.length} routes`).toContain(name);
      expect(text).toContain('"sku"');
    }
  });

  it.each([
    [
      'describe',
      (schema: ZodType) => schema.describe('Where to ship'),
      { description: 'Where to ship' },
    ],
    [
      'meta',
      (schema: ZodType) => schema.meta({ description: 'Old', deprecated: true }),
      { description: 'Old', deprecated: true },
    ],
  ] as const)('keeps what a .%s() copy adds beside the reference', (_, copy, added) => {
    const address = z.object({ street: z.string() }).meta({ id: 'Address' });
    for (const parentId of [undefined, 'Order'])
      for (const paths of [['/a'], ['/a', '/b']])
        for (const registered of [false, true]) {
          const plain = z.object({ billing: address, shipping: copy(address) });
          const parent = parentId === undefined ? plain : plain.meta({ id: parentId });
          const generator = new OpenApiGenerator({});
          if (registered) generator.addSchema('Contributed', parent);
          const doc = generator.generate(paths.map((path) => route(path, parent)));
          const holders: Record<string, unknown>[] = [];
          JSON.stringify(doc, (_key, value) => {
            if (value?.properties?.shipping !== undefined) holders.push(value.properties);
            return value;
          });
          expect(holders.length).toBeGreaterThan(0);
          for (const { billing, shipping } of holders)
            expect(shipping, `${parentId} ${paths} ${registered}`).toEqual({
              ...(billing as object),
              ...added,
            });
        }
  });

  it('documents a registered schema whose child wraps another registered one', () => {
    const order = z.strictObject({ n: z.number() }).meta({ id: 'Order' });
    const generator = new OpenApiGenerator({});
    generator.addSchema('Order', order);
    generator.addSchema(
      'Box',
      z.strictObject({ last: order.optional().meta({ id: 'LastOrder' }) }),
    );
    generator.addSchema('Other', z.strictObject({ ok: z.boolean() }));
    const doc = generator.generate([route('/orders', order)]);
    expect(schemasOf(doc)).toEqual(expect.arrayContaining(['Order', 'Box', 'Other']));
    for (const [, name] of JSON.stringify(doc).matchAll(/"#\/components\/schemas\/([^"]+)"/g))
      expect(schemasOf(doc)).toContain(name);
  });

  describe('a copy or wrapper of a component', () => {
    const address = z.strictObject({ street: z.string() }).meta({ id: 'Address' });
    const annotated = {
      describe: [address.describe('Where to ship'), { description: 'Where to ship' }],
      default: [address.default({ street: 'Main' }), { default: { street: 'Main' } }],
      readonly: [address.readonly(), { readOnly: true }],
      'copy of a copy': [
        address.describe('Old').meta({ deprecated: true }),
        { description: 'Old', deprecated: true },
      ],
      'copy with another flag': [
        address.readonly().meta({ id: 'OldAddress', deprecated: true }).meta({ deprecated: false }),
        { readOnly: true, deprecated: false },
      ],
    } satisfies Record<string, [ZodType, object]>;

    it.each(Object.entries(annotated))('says the same at every site: %s', (_, [copy, expected]) => {
      const doc = new OpenApiGenerator({}).generate(
        ['/a', '/b', '/c'].map((path) => response(path, z.strictObject({ ship: copy }))),
      );
      for (const path of ['/a', '/b', '/c'])
        expect(deepShip(doc, path), path).toMatchObject({
          properties: { street: { type: 'string' } },
          ...expected,
        });
    });

    it('keeps a value the copy went back to', () => {
      const first = z.strictObject({ n: z.number() }).meta({ id: 'First', deprecated: false });
      const second = first.meta({ id: 'Second', deprecated: true });
      const ship = second.meta({ deprecated: false });
      const doc = new OpenApiGenerator({}).generate([
        response('/a', z.strictObject({ first, second, ship })),
      ]);
      expect(deepShip(doc, '/a')).toMatchObject({ deprecated: false });
    });

    it('never makes a component refer to itself', () => {
      const copy = address.describe('Old').meta({ deprecated: true });
      const doc = new OpenApiGenerator({}).generate([
        response('/a', z.strictObject({ ship: copy })),
        response('/b', copy),
      ]);
      for (const [name, component] of Object.entries(doc.components?.schemas ?? {}))
        expect(JSON.stringify(component)).not.toContain(`"#/components/schemas/${name}"`);
    });

    it('never makes an enum component refer to itself', () => {
      const status = z.enum(['open', 'closed']).meta({ id: 'Status' });
      const copy = status.describe('Old').meta({ deprecated: true });
      const doc = new OpenApiGenerator({}).generate([response('/a', copy), response('/b', copy)]);
      for (const [name, component] of Object.entries(doc.components?.schemas ?? {}))
        expect(JSON.stringify(component)).not.toContain(`"#/components/schemas/${name}"`);
    });

    it('keeps limits and descriptions in query parameters', () => {
      const int = z.coerce.number().int();
      const sku = z.string().min(2).meta({ id: 'Sku' });
      const query = z.object({
        page: int.min(1).describe('Page number'),
        size: int.min(1).max(100).describe('Page size'),
        sku: sku.describe('Stock code').meta({ deprecated: true }),
      });
      const doc = new OpenApiGenerator({}).generate([
        {
          method: 'GET',
          path: '/q',
          definition: { handler: (ctx) => ctx.response.send(), schema: { query } },
        },
      ]);
      const parameters = doc.paths['/q']?.get?.parameters ?? [];
      expect(
        Object.fromEntries(parameters.map(({ name, schema }) => [name, schema])),
      ).toMatchObject({
        page: { minimum: 1, description: 'Page number' },
        size: { minimum: 1, maximum: 100, description: 'Page size' },
        sku: { description: 'Stock code', deprecated: true },
      });
    });

    it.each([
      ['request first', ['/request', '/a']],
      ['responses first', ['/a', '/b', '/request']],
    ])('documents a prefault on the request side only: %s', (_, paths) => {
      const ship = z
        .strictObject({ theme: z.string() })
        .meta({ id: 'Settings' })
        .prefault({ theme: 'dark' })
        .describe('UI settings');
      const doc = new OpenApiGenerator({}).generate(
        paths.map((path) =>
          path === '/request'
            ? route(path, z.object({ ship }))
            : response(path, z.object({ ship })),
        ),
      );
      const text = JSON.stringify(doc.paths['/request']?.post?.requestBody);
      expect(text + JSON.stringify(doc.components)).toContain('"default":{"theme":"dark"}');
      for (const path of paths.filter((path) => path !== '/request')) {
        expect(deepShip(doc, path)).toMatchObject({ description: 'UI settings' });
        expect(deepShip(doc, path)).not.toHaveProperty('default');
      }
    });

    it.each([
      ['first', ['/copy', '/b', '/c']],
      ['last', ['/b', '/c', '/copy']],
    ])(
      'leaves the id to the original when a described copy is a whole response: %s',
      (_, paths) => {
        const doc = new OpenApiGenerator({}).generate(
          paths.map((path) => response(path, path === '/copy' ? address.describe('Old') : address)),
        );
        for (const path of ['/b', '/c'])
          expect(JSON.stringify(doc.paths[path])).toContain('"#/components/schemas/Address"');
        expect(schemasOf(doc)).not.toContain('Address2');
      },
    );

    it.each([
      ['string', z.string().min(2)],
      ['nullable string', z.string().nullable()],
      [
        'discriminated union',
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('a') }),
          z.object({ kind: z.literal('b') }),
        ]),
      ],
    ])('refers a copy to the component it was made from, with no number: %s', (_, schema) => {
      const copy = schema.meta({ id: 'Original' }).describe('Old').meta({ deprecated: true });
      const doc = new OpenApiGenerator({}).generate(
        ['/a', '/b'].map((path) => response(path, z.object({ copy }))),
      );
      expect(schemasOf(doc)).toContain('Original');
      expect(schemasOf(doc)).not.toContain('Original2');
      expect(JSON.stringify(doc.paths).split('"#/components/schemas/Original"')).toHaveLength(3);
    });

    it('keeps the fields of a recursive schema refined after its id', () => {
      const category: ZodType = z
        .object({
          name: z.string(),
          get children() {
            return z.array(category);
          },
        })
        .meta({ id: 'Category' })
        .refine(() => true);
      const doc = new OpenApiGenerator({}).generate([route('/a', category), route('/b', category)]);
      const schemas = doc.components?.schemas ?? {};
      for (const [name, component] of Object.entries(schemas))
        expect(component.$ref).not.toBe(`#/components/schemas/${name}`);
      expect(Object.values(schemas)).toContainEqual(
        expect.objectContaining({ type: 'object', required: ['name', 'children'] }),
      );
    });

    it('claims the id of an annotated root when no component is waiting', () => {
      const claims: string[] = [];
      const transformer = new ZodToOpenApi(undefined, {
        onDefinitionClaim: (hint) => {
          claims.push(hint);
          return hint;
        },
        onDefinition: () => {},
      });
      transformer.transform(address.describe('Old').meta({ deprecated: true }));
      expect(claims).toEqual(['Address']);
    });

    it('documents the request form of a registered schema inside a shared body', () => {
      const order = z.object({ sku: z.string() }).meta({ id: 'Order' });
      const parent = z.strictObject({ order, note: z.string() });
      const generator = new OpenApiGenerator({});
      generator.addSchema('Registered', order);
      const doc = generator.generate([route('/a', parent), route('/b', parent)]);
      const schemas = doc.components?.schemas ?? {};
      const twin = schemas['RegisteredInput']?.$ref?.replace('#/components/schemas/', '') ?? '';
      expect(schemas[twin]).toMatchObject({ properties: { sku: { type: 'string' } } });
    });

    it('leaves the registered schema it wraps in place for the next document', () => {
      const generator = new OpenApiGenerator({});
      generator.addSchema('Registered', address);
      const wrapper = address.optional();
      generator.generate([response('/a', wrapper)]);
      generator.addSchema('Maybe', wrapper);
      for (let run = 0; run < 2; run++)
        expect(schemasOf(generator.generate([response('/b', address)]))).toEqual(
          expect.arrayContaining(['Registered', 'Maybe']),
        );
    });
  });

  it.each([true, false])('registers a schema after a document used it, id=%s', (named) => {
    const plain = z.strictObject({ sku: z.string() });
    const line = named ? plain.meta({ id: 'Line' }) : plain;
    const generator = new OpenApiGenerator({});
    generator.generate([route('/a', line), route('/b', line)]);
    generator.addSchema('Order', z.strictObject({ lines: z.array(line) }));
    const doc = generator.generate([]);
    expect(schemasOf(doc).sort()).toEqual(named ? ['Line', 'Order'] : ['Order']);
    const items = doc.components!.schemas!.Order!.properties!.lines!.items;
    if (named) expect(items).toEqual({ $ref: '#/components/schemas/Line' });
    else expect(items).toMatchObject({ type: 'object' });
  });

  it('lets an addSchema registration win over the id, at any count', () => {
    const thing = z.object({ id: z.string() }).meta({ id: 'Thing' });
    const generator = new OpenApiGenerator({});
    generator.addSchema('Registered', thing);
    const doc = generator.generate([route('/things', thing)]);
    // The request side of a registered schema is its `Input` twin.
    expect(schemasOf(doc)).toEqual(expect.arrayContaining(['Registered', 'RegisteredInput']));
    expect(schemasOf(doc)).not.toContain('Thing');
    expect(bodyOf(doc, '/things')).toEqual({ $ref: '#/components/schemas/RegisteredInput' });
  });
});

describe('which anonymous schemas become components', () => {
  const generate = (routes: RouteInfo[]) => new OpenApiGenerator({}).generate(routes);
  const names = (doc: OpenApiDocument): string[] => Object.keys(doc.components?.schemas ?? {});
  /** `Money`, used by an order and by its line; the order of the two fields differs. */
  const shop = (moneyFirst: boolean) => {
    const money = z.strictObject({ amount: z.number() });
    const line = z.strictObject({ price: money });
    const lines = z.array(line);
    const order = moneyFirst
      ? z.strictObject({ total: money, lines })
      : z.strictObject({ lines, total: money });
    return { money, line, order };
  };

  it.each([true, false])('shares a schema used by a parent and by its child, first=%s', (first) => {
    const doc = generate([response('/order', shop(first).order)]);
    expect(names(doc)).toHaveLength(1);
    const [money] = names(doc);
    expect(JSON.stringify(doc.paths).split(`"#/components/schemas/${money}"`)).toHaveLength(3);
  });

  it.each([true, false])('shares it when the child has a route of its own, first=%s', (first) => {
    const { order, line } = shop(first);
    const doc = generate([response('/order', order), response('/lines', z.array(line))]);
    // The line is used by both routes, the money by the order and by the line.
    expect(names(doc)).toHaveLength(2);
    for (const name of names(doc))
      expect(JSON.stringify(doc).split(`"#/components/schemas/${name}"`), name).toHaveLength(3);
  });

  it('keeps a child inline when only its shared parent uses it', () => {
    const { line } = shop(true);
    const doc = generate([response('/a', line), response('/b', line), response('/c', line)]);
    expect(names(doc)).toEqual(['GetAResponse200']);
  });

  it('shares a schema that two responses wrap in optional()', () => {
    const { line } = shop(true);
    const doc = generate([response('/a', line.optional()), response('/b', line.optional())]);
    expect(names(doc)).toEqual(['GetAResponse200']);
  });

  it.each([
    ['refined', (named: ZodType) => named.refine(() => true)],
    ['described', (named: ZodType) => named.describe('A copy')],
    ['retitled', (named: ZodType) => named.meta({ title: 'A copy' })],
  ])('keeps the name of a schema whose %s copy is used twice', (_, copy) => {
    const named = z.strictObject({ amount: z.number() }).meta({ id: 'Money' });
    const twice = copy(named);
    const whole = z.strictObject({ from: twice, to: twice });
    expect(names(generate([response('/a', whole)]))).toContain('Money');
    const tree: ZodType = z.strictObject({
      from: twice,
      to: twice,
      get next(): ZodType {
        return tree.optional();
      },
    });
    expect(names(generate([response('/a', tree)]))).toContain('Money');
  });
});
