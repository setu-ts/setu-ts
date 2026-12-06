/**
 * @module microservice-starter integration tests — Problem Details schema in the
 * OpenAPI document
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { validateBody } from '@setu-ts/validation-plugin';
import { buildMicroservicePlugins, createMicroserviceApp } from '../../src/index.ts';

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

/**
 * Adds the `/validate` route, starts the app, and returns the documented
 * `POST /validate` responses and the document's component schemas.
 *
 * @param app - The app to document.
 * @returns The 400 response as documented and the component schemas.
 */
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

describe('microservice-starter / Problem Details document', () => {
  it('createMicroserviceApp documents the 400 as Problem Details', async () => {
    const { responses, schemas } = await documented(createMicroserviceApp());
    expect(responses['400']).toEqual(PROBLEM_DETAILS);
    expect(schemas['ProblemDetails']).toBeDefined();
  });

  it('buildMicroservicePlugins alone documents no Problem Details body', async () => {
    const { responses, schemas } = await documented(
      createApplication({ plugins: buildMicroservicePlugins() }),
    );
    expect(responses['400']).toEqual({ description: 'Bad request' });
    expect(schemas['ProblemDetails']).toBeUndefined();
  });
});
