/**
 * A persisted query the cache store cannot take does not fail the request.
 *
 * A client's first request carries a query and its hash so the server can
 * register the query for later hash-only requests. The query is in the request,
 * so it runs whether or not the store takes it; the failure is reported once
 * through the plugin's logger, and the line names nothing the client sent.
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { ICacheStore, ILogger, IPlugin } from '@setu-ts/common';
import { GraphqlPlugin } from '../../src/index.ts';
import { APQ_WRITE_FAILED_LOG } from '../../src/apq/apq-resolver.ts';
import { persistedQueryHash } from '../../src/apq/persisted-query.ts';
import * as graphqlModule from 'graphql';
import type { GraphqlModuleLike } from '../../src/interfaces/graphql-runtime.ts';

const realModule = graphqlModule as unknown as GraphqlModuleLike;
const subtle = globalThis.crypto.subtle;

// A document unlike any log text, so a line carrying it is recognisable.
const QUERY = '{ helloDistinctiveDocument }';

/** A cache store that cannot take a persisted query; reads serve what was stored. */
class RefusingStore implements ICacheStore {
  failing: 'reject' | 'throw' | null = 'reject';
  sets = 0;
  readonly values = new Map<string, string>();

  get<T>(key: string): Promise<T | null> {
    const value = this.values.get(key);
    return Promise.resolve(value === undefined ? null : (value as T));
  }

  set<T>(key: string, value: T): Promise<void> {
    this.sets++;
    // A store's own error text may name the key, which carries the hash.
    if (this.failing === 'throw') throw new Error(`cannot write ${key}`);
    if (this.failing === 'reject') return Promise.reject(new Error(`cannot write ${key}`));
    this.values.set(key, String(value));
    return Promise.resolve();
  }

  delete(key: string): Promise<boolean> {
    return Promise.resolve(this.values.delete(key));
  }

  has(key: string): Promise<boolean> {
    return Promise.resolve(this.values.has(key));
  }

  clear(): Promise<void> {
    this.values.clear();
    return Promise.resolve();
  }
}

/** An `ILogger` that records each warn line with every argument it was given. */
function recordingLogger(): { logger: ILogger; warns: unknown[][] } {
  const warns: unknown[][] = [];
  const logger: ILogger = {
    level: 'warn',
    warn: (...args: unknown[]) => {
      warns.push(args);
    },
    fatal: () => {},
    error: () => {},
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return { logger, warns };
}

/** An application whose GraphQL plugin has APQ, a refusing cache store and a recording logger. */
async function boot(): Promise<{
  app: IKernelApplication;
  store: RefusingStore;
  warns: unknown[][];
}> {
  const store = new RefusingStore();
  const { logger, warns } = recordingLogger();
  const cachePlugin: IPlugin = {
    name: 'refusing-persisted-query-cache',
    version: '0.0.0',
    provides: [CAPABILITIES.CACHE],
    register: (ctx) => {
      ctx.services.register(CAPABILITIES.CACHE, store);
    },
  };
  const loggerPlugin: IPlugin = {
    name: 'recording-logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    register: (ctx) => {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      loggerPlugin,
      cachePlugin,
      GraphqlPlugin({
        graphqlModule: realModule,
        typeDefs: 'type Query { helloDistinctiveDocument: String }',
        resolvers: { Query: { helloDistinctiveDocument: () => 'Hello World' } },
        apq: {},
      }),
    ],
  });
  await app.start();
  return { app, store, warns };
}

/** The request a client sends to register a query: the query and its hash. */
async function registration(): Promise<{ body: string; hash: string }> {
  const hash = await persistedQueryHash(QUERY, subtle);
  return {
    hash,
    body: JSON.stringify({
      query: QUERY,
      variables: { who: 'reader' },
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    }),
  };
}

function post(app: IKernelApplication, body: string): ReturnType<IKernelApplication['inject']> {
  return app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

describe('GraphQL APQ with a cache store that cannot take a persisted query', () => {
  it.each(['reject', 'throw'] as const)(
    'the query still runs when the store would %s the write',
    async (failing) => {
      const { app, store, warns } = await boot();
      try {
        store.failing = failing;
        const { body, hash } = await registration();

        const res = await post(app, body);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ data: { helloDistinctiveDocument: 'Hello World' } });

        // The store was asked, and one fixed line was written: nothing the
        // client sent — query text, hash or variables — is in it.
        expect(store.sets).toBe(1);
        expect(warns).toEqual([[APQ_WRITE_FAILED_LOG]]);
        expect(JSON.stringify(warns)).not.toContain(QUERY);
        expect(JSON.stringify(warns)).not.toContain(hash);
        expect(JSON.stringify(warns)).not.toContain('reader');
      } finally {
        await app.stop();
      }
    },
  );

  it('writes the line once for a run of failures', async () => {
    const { app, store, warns } = await boot();
    try {
      const { body } = await registration();
      for (let i = 0; i < 3; i++) {
        expect((await post(app, body)).statusCode).toBe(200);
      }
      expect(store.sets).toBe(3);
      expect(warns.filter((line) => line[0] === APQ_WRITE_FAILED_LOG)).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });
});
