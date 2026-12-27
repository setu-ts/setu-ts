/**
 * Every answer of the GraphQL GET and POST routes names `Accept` in `Vary`.
 *
 * The answer's media type, the status of an error, and whether a GET without a
 * query serves the GraphiQL page or JSON all follow the request's `Accept`, so
 * a cache needs the name to keep the formats apart. Each row below is one answer through a real kernel application; a
 * second pass runs the same rows with a middleware that already set `Vary:
 * Origin`, which must be kept.
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication, InjectRequest } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { GraphqlPlugin } from '../../src/index.ts';
import * as graphqlModule from 'graphql';
import type { GraphqlModuleLike } from '../../src/interfaces/graphql-runtime.ts';
import type { GraphqlPluginOptions } from '../../src/interfaces/options.ts';

const realModule = graphqlModule as unknown as GraphqlModuleLike;

const typeDefs = `
  type Query { hello: String }
  type Mutation { doSomething: String }
`;

const resolvers = {
  Query: { hello: () => 'Hello World' },
  Mutation: { doSomething: () => 'Done' },
};

const JSON_TYPE = 'application/json';
const GRAPHQL_RESPONSE_TYPE = 'application/graphql-response+json';

/** One answer the routes give, and what identifies it on the wire. */
interface Answer {
  readonly name: string;
  readonly request: Pick<InjectRequest, 'method' | 'headers' | 'body'> & { url?: string };
  readonly status: number;
  /** A substring the answer's media type contains. */
  readonly contentType: string;
  /** The `Allow` header, for the answer that sends one. */
  readonly allow?: string;
  /** The largest batch the application accepts; `5` unless stated. */
  readonly maxBatchSize?: number;
}

const QUERY = encodeURIComponent('{ hello }');

const ANSWERS: readonly Answer[] = [
  {
    name: 'POST result as application/json',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: JSON_TYPE },
      body: JSON.stringify({ query: '{ hello }' }),
    },
    status: 200,
    contentType: JSON_TYPE,
  },
  {
    name: 'POST result as application/graphql-response+json',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: GRAPHQL_RESPONSE_TYPE },
      body: JSON.stringify({ query: '{ hello }' }),
    },
    status: 200,
    contentType: GRAPHQL_RESPONSE_TYPE,
  },
  {
    name: 'POST validation error answers 200 under application/json',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: JSON_TYPE },
      body: JSON.stringify({ query: '{ unknownField }' }),
    },
    status: 200,
    contentType: JSON_TYPE,
  },
  {
    name: 'POST validation error answers 400 under application/graphql-response+json',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: GRAPHQL_RESPONSE_TYPE },
      body: JSON.stringify({ query: '{ unknownField }' }),
    },
    status: 400,
    contentType: GRAPHQL_RESPONSE_TYPE,
  },
  {
    name: 'POST 415 for a media type other than application/json',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': 'text/plain', accept: JSON_TYPE },
      body: '{ hello }',
    },
    status: 415,
    contentType: JSON_TYPE,
  },
  {
    name: 'POST 400 for a body that is not JSON',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: JSON_TYPE },
      body: 'not valid json',
    },
    status: 400,
    contentType: JSON_TYPE,
  },
  {
    name: 'POST 400 for a body that is not a JSON object',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: JSON_TYPE },
      body: JSON.stringify('a bare string'),
    },
    status: 400,
    contentType: JSON_TYPE,
  },
  {
    name: 'POST batch of results',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: JSON_TYPE },
      body: JSON.stringify([{ query: '{ hello }' }, { query: '{ hello }' }]),
    },
    status: 200,
    contentType: JSON_TYPE,
  },
  {
    name: 'POST batch refused while batching is disabled',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: JSON_TYPE },
      body: JSON.stringify([{ query: '{ hello }' }]),
    },
    status: 400,
    contentType: JSON_TYPE,
    maxBatchSize: 0,
  },
  {
    name: 'POST persisted query whose hash does not match its query',
    request: {
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': JSON_TYPE, accept: JSON_TYPE },
      body: JSON.stringify({
        query: '{ hello }',
        extensions: { persistedQuery: { version: 1, sha256Hash: 'not-the-hash' } },
      }),
    },
    status: 200,
    contentType: JSON_TYPE,
  },
  {
    name: 'GET result',
    request: { method: 'GET', url: `/graphql?query=${QUERY}`, headers: {} },
    status: 200,
    contentType: JSON_TYPE,
  },
  {
    name: 'GET 405 for a mutation',
    request: {
      method: 'GET',
      url: `/graphql?query=${encodeURIComponent('mutation { doSomething }')}`,
      headers: {},
    },
    status: 405,
    contentType: JSON_TYPE,
    allow: 'POST',
  },
  {
    name: 'GET validation error answers 400 under application/graphql-response+json',
    request: {
      method: 'GET',
      url: `/graphql?query=${encodeURIComponent('{ unknownField }')}`,
      headers: { accept: GRAPHQL_RESPONSE_TYPE },
    },
    status: 400,
    contentType: GRAPHQL_RESPONSE_TYPE,
  },
  {
    name: 'GET 400 for a query parameter that is not usable',
    request: {
      method: 'GET',
      url: `/graphql?query=${QUERY}&variables=${encodeURIComponent('not json')}`,
      headers: {},
    },
    status: 400,
    contentType: JSON_TYPE,
  },
  {
    name: 'GET 400 without a query for a client that accepts JSON',
    request: { method: 'GET', url: '/graphql', headers: { accept: JSON_TYPE } },
    status: 400,
    contentType: JSON_TYPE,
  },
  {
    name: 'GET GraphiQL page without a query for a client that accepts HTML',
    request: { method: 'GET', url: '/graphql', headers: { accept: 'text/html' } },
    status: 200,
    contentType: 'text/html',
  },
];

/** An application accepting batches and persisted queries, optionally varying on `Origin`. */
async function boot(answer: Answer, varyOnOrigin: boolean): Promise<IKernelApplication> {
  const options: GraphqlPluginOptions = {
    graphqlModule: realModule,
    typeDefs,
    resolvers,
    apq: {},
    maxBatchSize: answer.maxBatchSize ?? 5,
  };
  const app = createApplication({ plugins: [RuntimePlugin(), GraphqlPlugin(options)] });
  if (varyOnOrigin) {
    app.middleware.add(async (ctx, next) => {
      ctx.response.header('Vary', 'Origin');
      await next();
    });
  }
  await app.start();
  return app;
}

/** Sends one answer's request and returns what identifies the answer on the wire. */
async function send(
  app: IKernelApplication,
  answer: Answer,
): Promise<{
  status: number;
  vary: string | null;
  contentType: string | null;
  allow: string | null;
}> {
  const res = await app.inject({ url: '/graphql', ...answer.request });
  return {
    status: res.statusCode,
    vary: res.headers.get('vary'),
    contentType: res.headers.get('content-type'),
    allow: res.headers.get('allow'),
  };
}

describe('GraphQL over HTTP names Accept in Vary', () => {
  it.each(ANSWERS)('carries Vary: Accept — $name', async (answer) => {
    const app = await boot(answer, false);
    try {
      const wire = await send(app, answer);
      // The row is the answer it names, so a wrong answer cannot pass unnamed.
      expect(wire.status).toBe(answer.status);
      expect(wire.contentType).toContain(answer.contentType);
      expect(wire.allow).toBe(answer.allow ?? null);
      expect(wire.vary).toBe('Accept');
    } finally {
      await app.stop();
    }
  });

  it.each(ANSWERS)('keeps a Vary another middleware set — $name', async (answer) => {
    const app = await boot(answer, true);
    try {
      const wire = await send(app, answer);
      expect(wire.status).toBe(answer.status);
      expect(wire.vary).toBe('Origin, Accept');
    } finally {
      await app.stop();
    }
  });
});
