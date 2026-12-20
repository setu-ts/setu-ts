/**
 * The `/docs` route carries the request's CSP nonce on every script, style and
 * stylesheet link, for local and CDN assets.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { CspNonceSlot } from '@setu-ts/common';
import { CSP_NONCE_STATE_KEY } from '@setu-ts/common';

import { OpenApiPlugin } from '../../src/plugin/openapi-plugin.ts';

describe.each(['cdn', 'self'] as const)('Swagger UI nonce (%s assets)', (assets) => {
  it('should join the request nonce into every script, style and link of /docs', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), OpenApiPlugin({ swagger: { assets } })],
    });
    let n = 0;
    app.middleware.add(async (ctx, next) => {
      const slot: CspNonceSlot = { value: `bm9uY2U${n++}`, read: false };
      ctx.state.set(CSP_NONCE_STATE_KEY, slot);
      await next();
    });
    await app.start();
    try {
      for (const expected of ['bm9uY2U0', 'bm9uY2U1']) {
        const res = await app.inject({ method: 'GET', url: '/docs' });
        const tags = (res.body ?? '').match(/<(script|style|link)\b[^>]*>/g) ?? [];
        expect(tags).toHaveLength(5);
        for (const tag of tags) expect(tag).toContain(` nonce="${expected}"`);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
      }
    } finally {
      await app.stop();
    }
  });
});
