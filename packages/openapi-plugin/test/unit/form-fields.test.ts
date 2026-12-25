import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { withFormFileMetadata, withFormJsonMetadata } from '@setu-ts/common';
import {
  bodyShapesOf,
  fileFieldsIn,
  fileMetadataOf,
  formFileFieldsOf,
  formJsonFieldsOf,
  jsonFieldsIn,
} from '../../src/generators/form-fields.ts';
import { OpenApiGenerator } from '../../src/index.ts';

const file = () => withFormFileMetadata(z.custom<unknown>(), { mimeTypes: ['image/*'] });
const json = (schema: unknown) => withFormJsonMetadata(z.custom<unknown>(), { schema });

describe('the fields of each part of a body', () => {
  const names = (schema: unknown) => bodyShapesOf(schema).map((shape) => Object.keys(shape));
  const a = z.object({ a: z.string() });

  it('lists the parts in order, each once', () => {
    const both = z.intersection(a, z.object({ b: z.string() }));
    expect(names(z.intersection(both, a.describe('again')).optional())).toEqual([['a'], ['b']]);
    expect(names(z.string())).toEqual([[]]);
  });

  it('reads the keys a record lists by name', () => {
    const value = z.string();
    enum Level {
      Low = 1,
    }
    expect(names(z.record(z.enum(['x', 'y']), value))).toEqual([['x', 'y']]);
    expect(names(z.partialRecord(z.enum(['x']).describe('keys'), value))).toEqual([['x']]);
    expect(names(z.record(z.union([z.literal(['x', 'y']), z.enum(['z'])]), value))).toEqual([
      ['x', 'y', 'z'],
    ]);
    expect(names(z.record(z.enum(Level), value))[0]).toContain('1');
    expect(names(z.record(z.string(), value))).toEqual([[]]);
  });

  it('finds the branded values of a record', () => {
    const shapeOf = (value: z.ZodType) => bodyShapesOf(z.record(z.enum(['part']), value))[0]!;
    expect([...fileFieldsIn(shapeOf(file()))]).toEqual([['part', { mimeTypes: ['image/*'] }]]);
    expect([...jsonFieldsIn(shapeOf(json(z.string()))).keys()]).toEqual(['part']);
    expect(jsonFieldsIn(shapeOf(z.string())).size).toBe(0);
  });
});

describe('form field structural walk', () => {
  it('reads own brands and metadata clone parents but does not unwrap wrappers in fileMetadataOf', () => {
    const schema = file();
    for (const node of [
      schema,
      schema.describe('image'),
      schema.meta({ title: 'image' }).describe('image'),
    ])
      expect(fileMetadataOf(node)).toEqual({ mimeTypes: ['image/*'] });
    expect(fileMetadataOf(schema.optional())).toBeUndefined();
    for (const node of [undefined, null, false, {}, { _zod: null }, { _zod: { parent: 1 } }])
      expect(fileMetadataOf(node)).toBeUndefined();
    const cycle: { _zod: { parent?: unknown } } = { _zod: {} };
    cycle._zod.parent = cycle;
    expect(fileMetadataOf(cycle)).toBeUndefined();
    expect(formFileFieldsOf(cycle).size).toBe(0);
  });
  it('unwraps every root and field wrapper, arrays and metadata clones', () => {
    const field = file();
    const object = z.object({
      file: field,
      names: z.array(z.string()),
      nested: z.object({ file: field }),
    });
    const roots = [
      object,
      object.describe('body'),
      object.optional(),
      object.nullable(),
      object.default({ file: '', names: [], nested: { file: '' } }),
      object.readonly(),
      object.catch({ file: '', names: [], nested: { file: '' } }),
      object.pipe(z.custom<z.output<typeof object>>()),
    ];
    for (const root of roots) expect([...formFileFieldsOf(root).keys()]).toEqual(['file']);
    const fields = [
      field,
      field.describe('file'),
      field.optional(),
      field.nullable(),
      field.default(''),
      field.readonly(),
      field.catch(''),
      field.pipe(z.unknown()),
      z.array(field),
      z.array(field.optional()).optional(),
    ];
    for (const value of fields)
      expect([...formFileFieldsOf(z.object({ upload: value }))]).toEqual([
        ['upload', { mimeTypes: ['image/*'] }],
      ]);
  });
  it('finds file fields through .required(), which wraps each field in nonoptional (review)', () => {
    const field = file();
    const body = z.object({ upload: field, maybe: field.optional(), title: z.string() }).required();
    expect([...formFileFieldsOf(body).keys()]).toEqual(['upload', 'maybe']);
  });

  it('finds file and form-json fields wrapped in .prefault() (review)', () => {
    const schema = z.object({ id: z.string() });
    const files = z.object({ upload: file().prefault(''), plain: z.string().prefault('') });
    expect([...formFileFieldsOf(files)]).toEqual([['upload', { mimeTypes: ['image/*'] }]]);
    const parts = z.object({ part: json(schema).prefault({ id: '' }), plain: z.string() });
    expect([...formJsonFieldsOf(parts)]).toEqual([['part', { schema }]]);
    // A prefaulted root body is unwrapped the same way.
    expect([...formFileFieldsOf(files.prefault({ upload: '', plain: '' })).keys()]).toEqual([
      'upload',
    ]);
  });

  it('returns no fields for non-Zod, non-object and malformed inputs', () => {
    for (const input of [
      undefined,
      null,
      1,
      {},
      z.string(),
      z.array(file()),
      { _zod: { def: { type: 'object' } } },
      { _zod: { def: { type: 'optional' } } },
    ])
      expect(formFileFieldsOf(input).size).toBe(0);
  });

  it('reads form-json fields through the same wrapper walk as files', () => {
    const schema = z.object({ id: z.string() });
    const field = json(schema);
    const base = z.object({ part: field });
    const roots = [
      base,
      base.optional(),
      base.nullable(),
      base.default({ part: { id: '' } }),
      base.readonly(),
      base.catch({ part: { id: '' } }),
      base.pipe(z.custom<z.output<typeof base>>()),
    ];
    for (const root of roots) {
      expect([...formJsonFieldsOf(root).keys()]).toEqual(['part']);
      expect(formJsonFieldsOf(root).get('part')).toEqual({ schema });
    }
    const fields = [
      field,
      field.describe('part'),
      field.optional(),
      field.nullable(),
      field.default({ id: '' }),
      field.readonly(),
      field.catch({ id: '' }),
      field.pipe(z.unknown()),
      z.array(field),
      z.array(field.optional()).optional(),
    ];
    for (const value of fields) {
      expect([...formJsonFieldsOf(z.object({ part: value }))]).toEqual([['part', { schema }]]);
    }
    // A non-object body, a non-branded field and a missing brand all read nothing.
    for (const input of [undefined, null, 1, {}, z.string(), z.array(json(schema))]) {
      expect(formJsonFieldsOf(input).size).toBe(0);
    }
    expect(formJsonFieldsOf(z.object({ plain: z.string() })).size).toBe(0);
  });
});

describe('the annotations of a file field', () => {
  const binary = {
    type: 'string',
    format: 'binary',
    contentMediaType: 'application/octet-stream',
  };
  const documented = (field: z.ZodType) => {
    const doc = new OpenApiGenerator({}).generate([
      {
        method: 'POST',
        path: '/upload',
        definition: {
          handler: (ctx) => ctx.response.send(),
          schema: { body: z.object({ field }) },
        },
      },
    ]);
    const content = doc.paths['/upload']?.post?.requestBody?.content;
    return { schema: content?.['application/json']?.schema, components: doc.components?.schemas };
  };

  it.each([
    ['description', { description: 'A portrait' }],
    ['title', { title: 'Portrait' }],
    ['examples', { examples: ['me.png'] }],
    ['deprecated', { deprecated: true }],
    ['an extension', { 'x-order': 2 }],
  ])('writes %s', (_, meta) => {
    expect(documented(file().meta(meta)).schema?.properties?.['field']).toEqual({
      ...binary,
      ...meta,
    });
  });

  it.each([
    ['type', { type: 'object' }],
    ['format', { format: 'date' }],
    ['contentMediaType', { contentMediaType: 'image/png' }],
  ])('stays a binary string whatever its %s says', (_, meta) => {
    const field = file().meta({ ...meta, title: 'Portrait' } as z.GlobalMeta);
    expect(documented(field).schema?.properties?.['field']).toEqual({
      ...binary,
      title: 'Portrait',
    });
  });

  it('names its component after the id and leaves the id out', () => {
    expect(documented(file().meta({ id: 'Portrait', title: 'A' })).components).toEqual({
      Portrait: { ...binary, title: 'A' },
    });
  });

  it('merges the annotations of a copy, and drops a value JSON cannot carry', () => {
    const field = file()
      .meta({ title: 'Portrait', hint: () => 1 } as z.GlobalMeta)
      .describe('A copy');
    expect(documented(field).schema?.properties?.['field']).toEqual({
      ...binary,
      title: 'Portrait',
      description: 'A copy',
    });
  });
});
