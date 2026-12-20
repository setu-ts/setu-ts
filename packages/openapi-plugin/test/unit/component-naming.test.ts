import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { ZodType } from 'zod-v4';
import type { RouteInfo } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';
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
