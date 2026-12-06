/**
 * @module full-stack-starter integration tests — Problem Details schema in the
 * OpenAPI document
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { validateBody } from '@setu-ts/validation-plugin';
import {
  buildFullStackPlugins,
  createFullStackApp,
  createFullStackAppFromConfig,
} from '../../src/index.ts';

/** A schema that always fails, so the route short-circuits with a 400. */
const failingSchema = {
  safeParse(_data: unknown) {
    return {
      success: false as const,
      error: { issues: [{ path: ['name'], message: 'name is required' }] },
    };
  },
};

const PROBLEM_DETAILS = {
  description: 'Bad request',
  content: {
    'application/problem+json': {
      schema: { $ref: '#/components/schemas/ProblemDetails' },
    },
  },
};

/** The documented `POST /validate` responses and the document's components. */
async function documented(app: IKernelApplication): Promise<{
  responses: Record<string, unknown>;
  schemas: Record<string, unknown>;
}> {
  app.router.post('/validate', {
    middleware: [validateBody(failingSchema)],
    handler: (ctx) => ctx.response.text('ok'),
  });
  await app.start();
  try {
    const res = await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' });
    const doc = JSON.parse(res.body as string) as {
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
      components?: { schemas?: Record<string, unknown> };
    };
    return {
      responses: doc.paths['/validate']?.['post']?.responses ?? {},
      schemas: doc.components?.schemas ?? {},
    };
  } finally {
    await app.stop();
  }
}

describe('full-stack-starter / Problem Details document', () => {
  it('createFullStackApp documents the 400 as Problem Details', async () => {
    const { responses, schemas } = await documented(createFullStackApp());
    expect(responses['400']).toEqual(PROBLEM_DETAILS);
    expect(schemas['ProblemDetails']).toBeDefined();
  });

  it('buildFullStackPlugins alone documents no Problem Details body', async () => {
    const { responses, schemas } = await documented(
      createApplication({ plugins: buildFullStackPlugins() }),
    );
    expect(responses['400']).toEqual({ description: 'Bad request' });
    expect(schemas['ProblemDetails']).toBeUndefined();
  });

  it('createFullStackAppFromConfig documents the 400 as Problem Details', async () => {
    const { responses, schemas } = await documented(await createFullStackAppFromConfig(() => ({})));
    expect(responses['400']).toEqual(PROBLEM_DETAILS);
    expect(schemas['ProblemDetails']).toBeDefined();
  });
});
