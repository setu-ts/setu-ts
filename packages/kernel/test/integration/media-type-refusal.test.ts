/**
 * `respondByAccept`'s `refuse` policy served as Problem Details.
 *
 * The body is asserted field by field: the offered types are the server's own
 * vocabulary, the request's `Accept` value never appears, and there is no
 * `message` member.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, ERROR_TYPE_BASE, respondByAccept } from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';
import { errorHandler } from '@setu-ts/exceptions';
import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** The fake runtime this file needs. */
function runtimePlugin(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
    },
  };
}

describe('respondByAccept refuse policy', () => {
  it('answers 406 Problem Details listing only the offered types', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }));
    app.router.get('/report', (ctx) =>
      respondByAccept(
        ctx,
        {
          'application/json': (c) => c.response.json({ format: 'json' }),
          'text/html': (c) => c.response.html('<html>report</html>'),
        },
        { onUnacceptable: 'refuse' },
      ),
    );
    await app.start();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/report',
        headers: { accept: 'image/png' },
      });
      expect(response.statusCode).toBe(406);
      expect(response.headers.get('content-type')?.startsWith('application/problem+json')).toBe(
        true,
      );
      expect(response.headers.get('vary')).toBe('Accept');
      // Field by field (RFC 9457 §3.1): no `message` member, and the refusal
      // carries only the endpoint's own vocabulary.
      const body = response.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        'detail',
        'instance',
        'offered',
        'status',
        'title',
        'type',
      ]);
      expect(body.type).toBe(`${ERROR_TYPE_BASE}/not-acceptable`);
      expect(body.title).toBe('Not Acceptable');
      expect(body.status).toBe(406);
      expect(body.detail).toBe('Acceptable media types: application/json, text/html.');
      expect(body.offered).toEqual(['application/json', 'text/html']);
      expect(JSON.stringify(body)).not.toContain('image/png');
    } finally {
      await app.stop();
    }
  });
});
