import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createTestApplication } from './support/app.ts';

describe('application composition', () => {
  it('serves its smoke-test endpoint', async () => {
    const app = await createTestApplication();
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });
      assert.deepStrictEqual(response.statusCode, 200);
    } finally {
      await app.stop();
    }
  });
});
