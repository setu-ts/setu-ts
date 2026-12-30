/**
 * `introspection` and `graphiql` follow the runtime environment when they are
 * not set: off in production, on elsewhere. An explicit value always wins.
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { IPluginContext, RouteHandler } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { GraphqlPlugin } from '../../src/index.ts';

const schema = {
  typeDefs: 'type Query { hello: String }',
  resolvers: { Query: { hello: () => 'world' } },
};

/** What an application with this environment and these options serves. */
async function served(
  env: Record<string, unknown>,
  options: { introspection?: boolean; graphiql?: boolean },
): Promise<{ introspection: boolean; graphiql: boolean }> {
  const app = createApplication({
    // The Workers platform takes its environment as an option.
    plugins: [
      RuntimePlugin({ platform: 'cloudflare-workers', env }),
      GraphqlPlugin({ ...schema, ...options }),
    ],
  });
  await app.start();
  try {
    const query = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
    });
    const page = await app.inject({
      method: 'GET',
      url: '/graphql',
      headers: { accept: 'text/html' },
    });
    const type = page.headers.get('content-type') ?? '';
    return {
      introspection: (query.json() as { errors?: unknown }).errors === undefined,
      graphiql: page.statusCode === 200 && type.includes('text/html'),
    };
  } finally {
    await app.stop();
  }
}

describe('the defaults of introspection and graphiql', () => {
  it.each([
    ['production', { NODE_ENV: 'production' }, false],
    ['development', { NODE_ENV: 'development' }, true],
    ['no NODE_ENV', {}, true],
  ])('follow the environment: %s', async (_name, env, expected) => {
    expect(await served(env, {})).toEqual({ introspection: expected, graphiql: expected });
  });

  it('give way to an explicit value, each option on its own', async () => {
    const production = { NODE_ENV: 'production' };
    expect(await served(production, { introspection: true })).toEqual({
      introspection: true,
      graphiql: false,
    });
    expect(await served(production, { graphiql: true })).toEqual({
      introspection: false,
      graphiql: true,
    });
    expect(await served({}, { introspection: false, graphiql: false })).toEqual({
      introspection: false,
      graphiql: false,
    });
  });

  it('are on when no runtime is registered', async () => {
    let page: RouteHandler | undefined;
    let service: { execute(params: { query: string }): Promise<{ status: number }> } | undefined;
    await GraphqlPlugin(schema).register({
      router: {
        post: () => {},
        get: (_path: string, handler: RouteHandler) => {
          page = handler;
        },
      },
      health: { register: () => {} },
      services: {
        has: () => false,
        register: (token: string, value: unknown) => {
          if (token === CAPABILITIES.GRAPHQL) service = value as typeof service;
        },
      },
    } as unknown as IPluginContext);
    expect(page).toBeDefined();
    const answer = await service!.execute({ query: '{ __schema { queryType { name } } }' });
    expect(answer.status).toBe(200);
  });
});
