/**
 * The fields of an intersection reach the document at every place that lists
 * them one by one: path, query and header parameters and an upload body. Zod
 * writes a plain intersection as one object, but not one with an id, a
 * description or a refinement, so each of those forms is compared with it.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { RouteInfo } from '@setu-ts/common';
import { withUploadMetadata } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/index.ts';

type Site = 'params' | 'query' | 'headers' | 'body';
const SITES: readonly Site[] = ['params', 'query', 'headers', 'body'];
const NOT_PLAIN = 'is not a plain object, so its fields are not in the document';
const PART = 'could not be merged into one object, so it is not in the document';

interface Documented {
  readonly fields: Record<string, unknown> | readonly unknown[] | undefined;
  readonly warnings: readonly string[];
  readonly components: Record<string, unknown>;
}

/** What a route documents for a schema at one site, with the warnings raised. */
function documented(site: Site, schema: unknown): Documented {
  const warnings: string[] = [];
  const upload = withUploadMetadata(async () => {}, { fieldname: 'file', maxBytes: 10 });
  const route: RouteInfo = {
    method: site === 'body' ? 'POST' : 'GET',
    path: site === 'params' ? '/items/:a' : '/items',
    definition: {
      handler: (ctx) => ctx.response.json({}),
      middleware: site === 'body' ? [upload] : [],
      schema: { [site]: schema },
    },
  };
  const document = new OpenApiGenerator({
    title: 'Intersections',
    version: '1',
    onWarning: (message: string) => warnings.push(message),
  }).generate([route]);
  const item = Object.values(document.paths)[0]!;
  const operation = (item.post ?? item.get)!;
  const fields: unknown =
    site === 'body'
      ? operation.requestBody!.content['multipart/form-data']!.schema
      : operation.parameters;
  return {
    fields: fields as Documented['fields'],
    warnings,
    components: document.components?.schemas ?? {},
  };
}

const A = () => z.object({ a: z.string().max(5), shared: z.string().optional() });
const B = () => z.object({ b: z.string().optional(), shared: z.string() });
const plain = () => z.intersection(A(), B());

/** Each form means the same as `plain()`. */
const FORMS: Readonly<Record<string, () => unknown>> = {
  'an id': () => plain().meta({ id: 'Both' }),
  'a description': () => plain().describe('Both of them'),
  'parts with ids': () => z.intersection(A().meta({ id: 'A' }), B().meta({ id: 'B' })),
  'a refinement': () => plain().refine(() => true),
  'parts with metadata of their own': () =>
    z.intersection(A().meta({ 'x-owner': 'a' }), B().meta({ 'x-owner': 'b' })),
  'one described part': () => z.intersection(A().describe('The first'), B()),
  'a nested intersection with an id': () =>
    z.intersection(z.intersection(A(), z.object({})).meta({ id: 'Inner' }), B()).meta({
      id: 'Outer',
    }),
  'a part that accepts anything': () => z.intersection(plain().meta({ id: 'Both' }), z.any()),
};

describe('the fields of an intersection', () => {
  for (const site of SITES) {
    for (const [form, schema] of Object.entries(FORMS)) {
      it(`documents the same ${site} fields for ${form} as for the plain form`, () => {
        const expected = documented(site, plain());
        const actual = documented(site, schema());
        if (site === 'body') delete (actual.fields as Record<string, unknown>)['description'];
        expect(actual.fields).toEqual(expected.fields);
        expect(actual.warnings).toEqual([]);
        // The merged parts are not referenced, so they are not emitted either.
        expect(actual.components).toEqual({});
      });
    }
  }

  it('documents every query field, required when one part requires it', () => {
    const { fields } = documented('query', FORMS['parts with ids']!());
    expect(fields).toEqual([
      { name: 'a', in: 'query', required: true, schema: { type: 'string', maxLength: 5 } },
      { name: 'shared', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'b', in: 'query', required: false, schema: { type: 'string' } },
    ]);
  });

  it('keeps the rules of both parts for a field they define differently', () => {
    const { fields } = documented(
      'query',
      z.intersection(
        z.object({ name: z.string().max(5) }).meta({ id: 'Short' }),
        z.object({ name: z.string().min(2).optional() }),
      ),
    );
    expect(fields).toEqual([
      {
        name: 'name',
        in: 'query',
        required: true,
        schema: {
          allOf: [
            { type: 'string', maxLength: 5 },
            { type: 'string', minLength: 2 },
          ],
        },
      },
    ]);
  });

  it("keeps the intersection's own description on an upload body, not a part's", () => {
    const { fields } = documented(
      'body',
      z.intersection(A().describe('The first'), B()).describe('Both of them'),
    );
    expect(fields).toMatchObject({ description: 'Both of them' });
    expect(documented('body', FORMS['one described part']!()).fields).not.toHaveProperty(
      'description',
    );
  });
});

describe('a record in an intersection', () => {
  const keys = () => z.enum(['x', 'y']);
  const names = (fields: Documented['fields']) =>
    (fields as { name: string }[]).map((field) => field.name);

  it.each([
    ['inline', keys],
    ['a component', () => keys().meta({ id: 'Keys' })],
  ])('lists its keys when their schema is %s', (_name, keySchema) => {
    const { fields, warnings } = documented(
      'query',
      z.intersection(z.object({ a: z.string() }), z.record(keySchema(), z.string())),
    );
    expect(names(fields)).toEqual(['a', 'x', 'y']);
    expect(warnings).toEqual([]);
  });

  it('lets an upload field through whatever the key pattern says', () => {
    const { fields, warnings } = documented(
      'body',
      z.intersection(
        z.object({ title: z.string() }),
        z.record(z.string().regex(/^[a-z]+$/), z.string()),
      ),
    );
    expect(Object.keys((fields as { properties: object }).properties)).toEqual(['title', 'file']);
    expect(fields).not.toHaveProperty('patternProperties');
    expect(fields).not.toHaveProperty('additionalProperties');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(PART);
  });
});

describe('fields that cannot be listed', () => {
  const union = () => z.union([z.object({ x: z.string() }), z.object({ y: z.string() })]);

  it.each(['params', 'query', 'headers'] as const)(
    'warns once when the %s schema is not a plain object',
    (site) => {
      const { fields, warnings } = documented(site, union());
      expect(fields).toEqual(
        site === 'params'
          ? [{ name: 'a', in: 'path', required: true, schema: { type: 'string' } }]
          : undefined,
      );
      expect(warnings).toEqual([
        `GET ${site === 'params' ? '/items/:a' : '/items'}: the declared ${site} schema ${NOT_PLAIN}.`,
      ]);
    },
  );

  it.each(SITES)('warns about the part of a %s intersection it leaves out', (site) => {
    const { fields, warnings } = documented(
      site,
      z.intersection(A().meta({ id: 'A' }), union().meta({ id: 'Either' })),
    );
    expect(JSON.stringify(fields)).toContain('"maxLength":5');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(PART);
  });

  it('does not refuse the fields of a part it leaves out', () => {
    const closed = z.strictObject({ a: z.string() }).meta({ id: 'A' });
    const { fields } = documented('body', z.intersection(closed, union().meta({ id: 'Either' })));
    expect(fields).toHaveProperty('properties.a');
    expect(fields).not.toHaveProperty('additionalProperties');
  });

  it('does not warn for a schema that accepts anything', () => {
    expect(documented('query', z.any()).warnings).toEqual([]);
    expect(documented('query', z.any().meta({ 'x-owner': 'a' })).warnings).toEqual([]);
    expect(documented('query', z.intersection(z.any(), z.unknown())).warnings).toEqual([]);
  });

  it('does not warn for a component that two routes share', () => {
    const warnings: string[] = [];
    const shared = plain().meta({ id: 'Both' });
    const route = (path: string): RouteInfo => ({
      method: 'GET',
      path,
      definition: { handler: (ctx) => ctx.response.json({}), schema: { query: shared } },
    });
    const document = new OpenApiGenerator({
      title: 'Shared',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([route('/one'), route('/two')]);
    expect(document.paths['/one']!.get!.parameters).toHaveLength(3);
    expect(document.paths['/two']!.get!.parameters).toEqual(
      document.paths['/one']!.get!.parameters,
    );
    expect(warnings).toEqual([]);
  });
});
