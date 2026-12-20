import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createTestApp } from '@setu-ts/testing';
import { issueDemoToken } from '../token.ts';
import { createApp } from '../setu.config.ts';

describe('application composition', () => {
  it('serves its smoke-test endpoint', async () => {
    const app = await createTestApp({ app: await createApp() });
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });
      assert.deepStrictEqual(response.statusCode, 200);
    } finally {
      await app.stop();
    }
  });

  it('documents the per-route rate limit on a limited route', async () => {
    const app = await createTestApp({ app: await createApp() });
    try {
      const response = await app.inject({ method: 'GET', url: '/openapi.json' });
      const spec = response.json() as {
        paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
      };
      const tooMany = spec.paths['/items']?.['get']?.responses['429'] as
        { headers?: Record<string, unknown> } | undefined;
      assert.ok(tooMany, 'GET /items documents a 429');
      assert.ok(tooMany.headers?.['Retry-After'], 'the 429 documents Retry-After');
    } finally {
      await app.stop();
    }
  });

  it('counts a HEAD request in the GET bucket of the same route', async () => {
    const previous = process.env.MCP_RATE_MAX;
    process.env.MCP_RATE_MAX = '2';
    // Config snapshots the environment when the application is created.
    const app = await (async () => createTestApp({ app: await createApp() }))().finally(() => {
      if (previous === undefined) delete process.env.MCP_RATE_MAX;
      else process.env.MCP_RATE_MAX = previous;
    });
    try {
      const headers = { authorization: 'Bearer ' + (await issueDemoToken(app)) };
      const statuses: number[] = [];
      for (const method of ['GET', 'GET', 'HEAD'] as const) {
        statuses.push((await app.inject({ method, headers, url: '/items' })).statusCode);
      }
      assert.deepStrictEqual(statuses, [200, 200, 429]);
    } finally {
      await app.stop();
    }
  });
});
