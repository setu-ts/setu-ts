/** Rules that hold for the document of any schemas, checked on seeded random ones. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { OpenApiGenerator } from '../../src/index.ts';
import type { OpenApiDocument, OpenApiSchemaObject } from '../../src/index.ts';
import { brokenReferences } from '../fixtures/document-references.ts';
import { randomRoutes } from '../fixtures/random-schemas.ts';

const SEEDS = 1_500;
const PREFIX = '#/components/schemas/';

/** A document node with its references followed; what stands beside one wins. */
function follow(document: OpenApiDocument, node: OpenApiSchemaObject): OpenApiSchemaObject {
  const { $ref, ...own } = node;
  if ($ref === undefined) return own;
  const target = document.components?.schemas?.[$ref.slice(PREFIX.length)];
  return { ...(target === undefined ? {} : follow(document, target)), ...own };
}

/** The described or titled places below a schema that the document says something else about. */
function lostAnnotations(
  document: OpenApiDocument,
  schema: unknown,
  node: OpenApiSchemaObject | undefined,
  path = '',
  depth = 5,
): string[] {
  if (depth === 0) return [];
  if (node === undefined) return [`${path} is missing`];
  const written: { title?: unknown; description?: unknown } & OpenApiSchemaObject = follow(
    document,
    node,
  );
  const { title, description } = (schema as z.ZodType).meta() ?? {};
  const lost: string[] = [];
  if (title !== undefined && written.title !== title) lost.push(`${path}: title ${title}`);
  if (description !== undefined && written.description !== description)
    lost.push(`${path}: description ${description}`);
  if (schema instanceof z.ZodObject)
    for (const [key, child] of Object.entries(schema.shape))
      lost.push(
        ...lostAnnotations(document, child, written.properties?.[key], `${path}/${key}`, depth - 1),
      );
  return lost;
}

describe('documents of random schemas', () => {
  const documents = Array.from({ length: SEEDS }, (_, seed) => {
    const routes = randomRoutes(seed);
    const document = new OpenApiGenerator({ title: 't', version: '1' }).generate(routes);
    return { seed, routes, document };
  });

  it('hold no broken reference', () => {
    const broken = documents
      .map(({ seed, document }) => ({ seed, problems: brokenReferences(document) }))
      .filter(({ problems }) => problems.length > 0);
    expect(broken).toEqual([]);
  });

  it('hold no mark of the counting pass', () => {
    expect(JSON.stringify(documents.map(({ document }) => document))).not.toContain(
      'x-setu-sources',
    );
  });

  it('keep the title and the description of every use', () => {
    const lost = documents.flatMap(({ seed, routes, document }) =>
      routes.flatMap(({ path, definition }) => {
        const operation = document.paths[path]?.post;
        const body = definition.schema?.body;
        const sites = [
          ...(body === undefined
            ? []
            : [[body, operation?.requestBody?.content['application/json']?.schema] as const]),
          ...Object.entries(definition.schema?.response ?? {}).map(
            ([status, schema]) =>
              [
                schema,
                operation?.responses[status]?.content?.['application/json']?.schema,
              ] as const,
          ),
        ];
        return sites.flatMap(([schema, node]) =>
          lostAnnotations(document, schema, node, `seed ${seed} ${path}`),
        );
      }),
    );
    expect(lost).toEqual([]);
  });
});
