/**
 * GraphiQL carries the request's CSP nonce on every script, style and
 * stylesheet link, and no nonce attribute without one.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { CspNonceSlot } from '@setu-ts/common';
import { CSP_NONCE_STATE_KEY } from '@setu-ts/common';
import * as graphqlModule from 'graphql';

import { GraphqlPlugin } from '../../src/plugin/graphql-plugin.ts';
import type { GraphqlModuleLike } from '../../src/interfaces/graphql-runtime.ts';
import type { GraphqlPluginOptions } from '../../src/interfaces/options.ts';

/** Builds an app whose middleware publishes a nonce slot the way http-security-plugin does. */
async function makeApp(nonce: string | undefined) {
  const app = createApplication();
  app.register(RuntimePlugin());
  app.register(
    GraphqlPlugin({
      graphqlModule: graphqlModule as unknown as GraphqlModuleLike,
      typeDefs: 'type Query { hello: String }',
      resolvers: { Query: { hello: () => 'hi' } },
      graphiql: true,
    } as unknown as GraphqlPluginOptions),
  );
  if (nonce !== undefined) {
    app.middleware.add(async (ctx, next) => {
      const slot: CspNonceSlot = { value: nonce, read: false };
      ctx.state.set(CSP_NONCE_STATE_KEY, slot);
      await next();
    });
  }
  await app.start();
  return app;
}

describe('GraphiQL nonce', () => {
  it('should put the nonce on every script, style and stylesheet link', async () => {
    const app = await makeApp('Zm9vYmFy');
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/graphql',
        headers: { accept: 'text/html' },
      });
      const html = res.body ?? '';
      const tags = html.match(/<(script|style|link)\b[^>]*>/g) ?? [];
      expect(tags).toHaveLength(7);
      for (const tag of tags) expect(tag).toContain(' nonce="Zm9vYmFy"');
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    } finally {
      await app.stop();
    }
  });

  it('should write no nonce attribute without a CSP nonce', async () => {
    const app = await makeApp(undefined);
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/graphql',
        headers: { accept: 'text/html' },
      });
      expect(res.body).toContain('<script crossorigin');
      expect(res.body).not.toContain(' nonce="');
    } finally {
      await app.stop();
    }
  });
});
