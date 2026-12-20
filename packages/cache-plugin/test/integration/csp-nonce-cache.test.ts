/**
 * `cacheMiddleware` never stores a page that read the CSP nonce, and still
 * stores a response that did not.
 */
import { describe, expect, it } from 'vitest';
import type { CspNonceSlot, IPluginContext } from '@setu-ts/common';
import { CSP_NONCE_STATE_KEY, cspNonceOf } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { cacheMiddleware, CachePlugin } from '../../src/index.ts';

describe('cacheMiddleware and the CSP nonce', () => {
  it('does not store a page that read the nonce, and stores one that did not', async () => {
    const calls = { page: 0, data: 0 };
    let n = 0;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        CachePlugin({ store: 'memory' }),
        {
          name: 'nonce-routes',
          version: '1.0.0',
          register(ctx: IPluginContext): void {
            // Publishes a slot the way http-security-plugin's middleware does.
            ctx.middleware.add(
              async (c, next) => {
                const slot: CspNonceSlot = { value: `n${n++}`, read: false };
                c.state.set(CSP_NONCE_STATE_KEY, slot);
                await next();
              },
              { priority: 10, name: 'nonce' },
            );
            ctx.middleware.add(cacheMiddleware({ ttlSeconds: 60 }), {
              priority: 250,
              name: 'cache',
            });
            ctx.router.get('/page', (c) => {
              calls.page += 1;
              return c.response.text(`<script nonce="${cspNonceOf(c) ?? ''}"></script>`);
            });
            ctx.router.get('/data', (c) => {
              calls.data += 1;
              return c.response.json({ ok: true });
            });
          },
        },
      ],
    });
    await app.start();
    try {
      const first = await app.inject({ method: 'GET', url: '/page' });
      const second = await app.inject({ method: 'GET', url: '/page' });
      expect(calls.page).toBe(2);
      expect(first.body).not.toBe(second.body);
      expect(second.headers.get('cache-control')).toBe('private, no-store');

      await app.inject({ method: 'GET', url: '/data' });
      await app.inject({ method: 'GET', url: '/data' });
      expect(calls.data).toBe(1);
    } finally {
      await app.stop();
    }
  });
});
