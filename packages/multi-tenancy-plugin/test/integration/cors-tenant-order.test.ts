/**
 * CORS runs before tenant resolution, so a preflight is answered without a
 * tenant header and a tenant refusal still carries the CORS headers.
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HttpSecurityPlugin } from '@setu-ts/http-security-plugin';
import { MultiTenancyPlugin } from '../../src/index.ts';

const ORIGIN = 'https://app.example';

describe('CORS before tenant resolution', () => {
  it('answers preflight, missing-tenant, unknown-tenant and valid requests', async () => {
    let handlerRuns = 0;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        HttpSecurityPlugin({ cors: { origin: ORIGIN } }),
        MultiTenancyPlugin({ resolver: 'header', required: true, tenants: ['acme'] }),
      ],
    });
    app.router.get('/resource', (ctx) => {
      handlerRuns += 1;
      return ctx.response.json({ tenant: ctx.request.tenant?.id ?? null });
    });
    await app.start();
    try {
      const preflight = await app.inject({
        method: 'OPTIONS',
        url: 'http://api.example/resource',
        headers: {
          Origin: ORIGIN,
          'Access-Control-Request-Method': 'GET',
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);

      const missing = await app.inject({
        method: 'GET',
        url: 'http://api.example/resource',
        headers: { Origin: ORIGIN },
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.headers.get('access-control-allow-origin')).toBe(ORIGIN);

      const unknown = await app.inject({
        method: 'GET',
        url: 'http://api.example/resource',
        headers: { Origin: ORIGIN, 'x-tenant-id': 'initech' },
      });
      expect(unknown.statusCode).toBe(404);
      expect(unknown.headers.get('access-control-allow-origin')).toBe(ORIGIN);

      expect(handlerRuns).toBe(0);

      const valid = await app.inject({
        method: 'GET',
        url: 'http://api.example/resource',
        headers: { Origin: ORIGIN, 'x-tenant-id': 'acme' },
      });
      expect(valid.statusCode).toBe(200);
      expect(valid.headers.get('access-control-allow-origin')).toBe(ORIGIN);
      expect(JSON.parse(valid.body ?? '{}')).toEqual({ tenant: 'acme' });
      expect(handlerRuns).toBe(1);
    } finally {
      await app.stop();
    }
  });
});
