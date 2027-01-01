/**
 * Schema-refused values are explained to the client, and every request error
 * carries a code.
 *
 * Every error here comes from the REAL `graphql` package, through the
 * plugin's own service and executors — not from hand-made error objects.
 */

import { describe, expect, it } from 'vitest';
import type { IServiceRegistry, IWebSocketConnection } from '@setu-ts/common';
import { adaptGraphqlModule, GraphqlService } from '../../src/index.ts';
import { executeGraphql } from '../../src/execution/executor.ts';
import { subscribeGraphql } from '../../src/execution/subscribe.ts';
import { DocumentCache } from '../../src/execution/document-cache.ts';
import type { GraphqlRuntime, GraphqlSchemaLike } from '../../src/interfaces/graphql-runtime.ts';

const registry: IServiceRegistry = {
  register: () => {},
  registerFactory: () => {},
  get: () => {
    throw new Error('not registered');
  },
  getAll: () => [],
  has: () => false,
  unregister: () => true,
};

/** A schema with one field per case, built with the real graphql module. */
async function refusalSchema(): Promise<{
  runtime: GraphqlRuntime;
  schema: GraphqlSchemaLike;
  graphql: typeof import('graphql');
} | null> {
  let graphql: typeof import('graphql');
  try {
    graphql = await import('graphql');
  } catch {
    return null;
  }
  const runtime = adaptGraphqlModule(graphql);
  const schema = graphql.buildSchema(`
    type Query {
      a(n: Int): String
      d(d: D): String
      ds(d: D!): String
      g(g: D): String
      c(c: Color): String
      w(w: W): String
      double(n: Int!): String
      defaulted(n: Int! = 1): String
      listed(x: [Int!]): String
      boom: String!
      deep: Deep
    }
    type Deep { leaf: String }
    scalar D
    enum Color { RED GREEN }
    input W { q: Int }
    type Subscription { tick(n: Int): String }
  `) as unknown as GraphqlSchemaLike;
  return { runtime, schema, graphql };
}

/** A D scalar whose parsers throw a plain `Error('app text')`. */
function plainTextScalar(graphql: typeof import('graphql')): unknown {
  return new graphql.GraphQLScalarType({
    name: 'D',
    parseValue() {
      throw new Error('app text');
    },
    parseLiteral() {
      throw new Error('app text');
    },
  });
}

function attachScalar(schema: GraphqlSchemaLike, graphql: typeof import('graphql')): void {
  const scalar = schema.getType('D') as {
    parseValue?: (value: unknown) => unknown;
    parseLiteral?: (node: unknown, variables?: Record<string, unknown> | null) => unknown;
  };
  const throwing = plainTextScalar(graphql) as {
    parseValue: (value: unknown) => unknown;
    parseLiteral: (node: unknown) => unknown;
  };
  scalar.parseValue = throwing.parseValue;
  scalar.parseLiteral = throwing.parseLiteral;
}

describe('a value the schema refuses', () => {
  it('explains an Int refusal, answers 400, and writes no internal log', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({
      query: 'query($n:Int){a(n:$n)}',
      variables: { n: 'abc' },
    });

    expect(outcome.status).toBe(400);
    expect(outcome.result.data).toBeUndefined();
    expect(outcome.result.errors).toEqual([
      {
        message:
          'Variable "$n" got invalid value "abc"; Int cannot represent non-integer value: "abc"',
        locations: [{ line: 1, column: 7 }],
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ]);
    // The request error is not an internal error: nothing is logged.
    expect(logs).toEqual([]);

    const direct = await executeGraphql('query($n:Int){a(n:$n)}', {
      schema: built.schema,
      runtime: built.runtime,
      documentCache: new DocumentCache(10),
      validationRules: [],
      variableValues: { n: 'abc' },
    });
    expect(direct.status).toBe(400);
    expect(direct.executed).toBe(false);
  });

  it('explains an enum refusal', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({
      query: 'query($c:Color){c(c:$c)}',
      variables: { c: 'PURPLE' },
    });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe(
      'Variable "$c" got invalid value "PURPLE"; Value "PURPLE" does not exist in "Color" enum.',
    );
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'BAD_USER_INPUT' });
  });

  it('explains an extra input field', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({
      query: 'query($w:W){w(w:$w)}',
      variables: { w: { q: 1, extra: true } },
    });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe(
      'Variable "$w" got invalid value { q: 1, extra: true }; Field "extra" is not defined by type "W".',
    );
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'BAD_USER_INPUT' });
  });

  it('explains a missing variable', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({ query: 'query($n:Int!){a(n:$n)}' });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe(
      'Variable "$n" of required type "Int!" was not provided.',
    );
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'BAD_USER_INPUT' });
  });

  it('explains a null argument for a non-null argument, and writes no internal log', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({
      query: 'query($n: Int = 1) { double(n: $n) }',
      variables: { n: null },
    });

    expect(outcome.status).toBe(200);
    expect(outcome.result.data).toEqual({ double: null });
    expect(outcome.result.errors).toEqual([
      {
        message: 'Argument "n" of non-null type "Int!" must not be null.',
        locations: [{ line: 1, column: 32 }],
        path: ['double'],
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ]);
    expect(logs).toEqual([]);
  });

  it('explains a null argument when the argument has its own default', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({
      query: 'query($n: Int) { defaulted(n: $n) }',
      variables: { n: null },
    });

    expect(outcome.status).toBe(200);
    expect(outcome.result.data).toEqual({ defaulted: null });
    expect(outcome.result.errors).toEqual([
      {
        message: 'Argument "n" of non-null type "Int!" must not be null.',
        locations: [{ line: 1, column: 31 }],
        path: ['defaulted'],
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ]);
    expect(logs).toEqual([]);
  });

  it('explains a null @include argument below the root, and writes no internal log', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const deep = (
      built.schema.getQueryType() as unknown as {
        getFields: () => Record<string, { resolve: unknown }>;
      }
    ).getFields().deep;
    deep.resolve = () => ({});
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({
      query: 'query($b: Boolean = true) { deep { leaf @include(if: $b) } }',
      variables: { b: null },
    });

    expect(outcome.status).toBe(200);
    expect(outcome.result.data).toEqual({ deep: null });
    expect(outcome.result.errors).toEqual([
      {
        message: 'Argument "if" of non-null type "Boolean!" must not be null.',
        locations: [{ line: 1, column: 54 }],
        path: ['deep'],
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ]);
    expect(logs).toEqual([]);
  });

  it('strips a scalar parseValue plain Error from the message', async () => {
    const built = await refusalSchema();
    if (!built) return;
    attachScalar(built.schema, built.graphql);
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({
      query: 'query($d:D){d(d:$d)}',
      variables: { d: 'z' },
    });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe(
      'Variable "$d" got invalid value "z"; Expected type "D".',
    );
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'BAD_USER_INPUT' });
  });

  it('strips a scalar parseLiteral plain Error from the message', async () => {
    const built = await refusalSchema();
    if (!built) return;
    attachScalar(built.schema, built.graphql);
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({ query: '{ d(d: "z") }' });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe('Expected value of type "D", found "z"');
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'GRAPHQL_VALIDATION_FAILED' });
  });

  it.each([
    ['an object with a message', { message: 'app text' }],
    ['an object with an unreadable text', { message: 7, extensions: { sql: 'app text' } }],
    [
      'an Error with extensions',
      Object.assign(new Error('app text'), { extensions: { sql: 'app text' } }),
    ],
  ])('shows no part of %s that a scalar threw', async (_name, thrown) => {
    const built = await refusalSchema();
    if (!built) return;
    const scalar = built.schema.getType('D') as {
      parseValue?: () => unknown;
      parseLiteral?: () => unknown;
    };
    scalar.parseValue = scalar.parseLiteral = () => {
      throw thrown;
    };
    const logged: unknown[][] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (...entry) => void logged.push(entry) },
    });

    for (const [request, code] of [
      [{ query: 'query($d:D){d(d:$d)}', variables: { d: 'z' } }, 'BAD_USER_INPUT'],
      [{ query: '{ d(d: "z") }' }, 'GRAPHQL_VALIDATION_FAILED'],
    ] as const) {
      const outcome = await service.execute(request);
      expect(outcome.status).toBe(400);
      expect(outcome.result.errors?.[0]?.extensions).toEqual({ code });
      expect(JSON.stringify(outcome.result)).not.toContain('app text');
    }
    // Hidden from the client, so the operator gets it, as for a resolver's error.
    expect(logged.map(([message]) => message)).toEqual([
      'Internal GraphQL error',
      'Internal GraphQL error',
    ]);
    for (const [, error] of logged) {
      const chain: unknown[] = [];
      for (let link: unknown = error; link !== undefined && chain.length < 5;) {
        chain.push(link);
        link = (link as { originalError?: unknown }).originalError;
      }
      expect(chain).toContain(thrown);
    }
  });

  it('shows no secret a scalar threw for a non-null argument, and logs it', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const scalar = built.schema.getType('D') as {
      parseLiteral?: () => unknown;
    };
    scalar.parseLiteral = () => {
      throw new Error('scalar secret');
    };
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({ query: '{ ds(d: "z") }' });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe('Expected value of type "D!", found "z"');
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'GRAPHQL_VALIDATION_FAILED' });
    expect(JSON.stringify(outcome.result)).not.toContain('scalar secret');
    expect(logs).toEqual(['Internal GraphQL error']);
  });

  it('keeps a scalar GraphQLError message whole', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const scalar = built.schema.getType('D') as {
      parseValue?: (value: unknown) => unknown;
      parseLiteral?: (node: unknown) => unknown;
    };
    scalar.parseValue = () => {
      throw new built.graphql.GraphQLError('scalar says no');
    };
    scalar.parseLiteral = () => {
      throw new built.graphql.GraphQLError('scalar says no');
    };
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({
      query: 'query($g:D){g(g:$g)}',
      variables: { g: 'z' },
    });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe(
      'Variable "$g" got invalid value "z"; scalar says no',
    );
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'BAD_USER_INPUT' });
  });

  it('keeps the scalar text whole when masking is off', async () => {
    const built = await refusalSchema();
    if (!built) return;
    attachScalar(built.schema, built.graphql);
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: false,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({
      query: 'query($d:D){d(d:$d)}',
      variables: { d: 'z' },
    });

    expect(outcome.result.errors?.[0]?.message).toBe(
      'Variable "$d" got invalid value "z"; Expected type "D". app text',
    );
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'BAD_USER_INPUT' });
  });

  it('keeps a resolver GraphQLError without a code masked, and data: null a 200', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const boom = (
      built.schema.getQueryType() as unknown as {
        getFields: () => Record<string, { resolve: unknown }>;
      }
    ).getFields().boom;
    boom.resolve = () => {
      throw new built.graphql.GraphQLError('resolver GraphQLError');
    };
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({ query: '{ boom }' }, undefined, 'POST');

    expect(outcome.status).toBe(200);
    expect(outcome.result.data).toBeNull();
    expect(outcome.result.errors).toEqual([
      {
        message: 'Internal server error',
        path: ['boom'],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      },
    ]);
  });

  it('answers 400 for a subscription variable refusal, and keeps a path error a 200', async () => {
    const built = await refusalSchema();
    if (!built) return;

    const refused = await subscribeGraphql('subscription($n:Int){tick(n:$n)}', {
      schema: built.schema,
      runtime: built.runtime,
      documentCache: new DocumentCache(10),
      validationRules: [],
      variableValues: { n: 'abc' },
    });
    expect(refused.kind).toBe('error');
    if (refused.kind === 'error') {
      expect(refused.status).toBe(400);
      expect(refused.result.errors?.[0]?.message).toBe(
        'Variable "$n" got invalid value "abc"; Int cannot represent non-integer value: "abc"',
      );
    }

    // A subscription field that fails during setup reports a located error
    // with a `path`: still execution, still a 200.
    const schema2 = built.graphql.buildSchema(`
      type Query { a: String }
      type Subscription { tick: String }
    `) as unknown as GraphqlSchemaLike;
    const tick = (
      schema2.getSubscriptionType() as unknown as {
        getFields: () => Record<string, { subscribe: unknown }>;
      }
    ).getFields().tick;
    tick.subscribe = () => {
      throw new built.graphql.GraphQLError('no event source');
    };
    const located = await subscribeGraphql('subscription { tick }', {
      schema: schema2,
      runtime: built.runtime,
      documentCache: new DocumentCache(10),
      validationRules: [],
    });
    expect(located.kind).toBe('error');
    if (located.kind === 'error') {
      expect(located.status).toBe(200);
      expect(located.result.errors?.[0]?.path).toEqual(['tick']);
    }
  });

  it('codes the refusal BAD_USER_INPUT through the service subscribe path', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.subscribe({
      query: 'subscription($n:Int){tick(n:$n)}',
      variables: { n: 'abc' },
    });

    expect(outcome.kind).toBe('error');
    if (outcome.kind === 'error') {
      expect(outcome.status).toBe(400);
      expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'BAD_USER_INPUT' });
    }
  });
});

describe('request error codes', () => {
  it('gives a syntax error GRAPHQL_PARSE_FAILED', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({ query: '{ a ' });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe('Syntax Error: Expected Name, found <EOF>.');
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'GRAPHQL_PARSE_FAILED' });
    expect(outcome.result.errors?.[0]?.locations).toEqual([{ line: 1, column: 5 }]);
  });

  it('gives a validation error GRAPHQL_VALIDATION_FAILED and answers repeats from unmutated cache', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const first = await service.execute({ query: '{ nope }' });
    expect(first.result.errors?.[0]?.extensions).toEqual({ code: 'GRAPHQL_VALIDATION_FAILED' });
    expect(first.result.errors?.[0]?.message).toBe('Cannot query field "nope" on type "Query".');

    // A repeat request is answered from the cache with the same coded answer,
    // built from a fresh copy: the cached original is never mutated to carry
    // the code, so each answer gets its own error object.
    const second = await service.execute({ query: '{ nope }' });
    expect(second.result.errors?.[0]?.extensions).toEqual({ code: 'GRAPHQL_VALIDATION_FAILED' });
    expect(second.result.errors?.[0]).not.toBe(first.result.errors?.[0]);
  });

  it('gives a nesting refusal GRAPHQL_PARSE_FAILED with the nesting message', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      maxNestingDepth: 3,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({ query: '{ deep { leaf { leaf { leaf } } } }' });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe('Document nesting exceeds 3 levels');
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'GRAPHQL_PARSE_FAILED' });
  });

  it('gives a too-complex document the fixed message and GRAPHQL_PARSE_FAILED', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      maxNestingDepth: 0,
      maxTokens: 0,
      serviceRegistry: registry,
    });

    let deep = '{ a';
    for (let i = 1; i < 6000; i++) deep += ' { a';
    deep += ' }'.repeat(6000);

    const outcome = await service.execute({ query: deep });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe('Document is too complex to process');
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'GRAPHQL_PARSE_FAILED' });
  });

  it('keeps an application rule code', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      validationRules: [
        (context: { reportError(error: unknown): void }) => ({
          Field() {
            context.reportError(
              new built.graphql.GraphQLError('custom rule says no', {
                extensions: { code: 'CUSTOM_RULE_CODE' },
              }),
            );
          },
        }),
      ],
      serviceRegistry: registry,
    });

    const outcome = await service.execute({ query: '{ a }' });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe('custom rule says no');
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'CUSTOM_RULE_CODE' });
  });

  it('gives the depth-limit refusal its own message and a validation code', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 1,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({ query: '{ deep { leaf } }' });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).toBe(
      'Query is too deep. Maximum depth is 1, but query has depth of 2',
    );
    expect(outcome.result.errors?.[0]?.extensions).toEqual({ code: 'GRAPHQL_VALIDATION_FAILED' });
  });
});

describe('errors from application code stay masked', () => {
  it('masks a resolver throw and an event-source throw', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const sourceSchema = built.graphql.buildSchema(`
      type Query { boom: String }
    `) as unknown as GraphqlSchemaLike;
    const queryField = (
      sourceSchema.getQueryType() as unknown as {
        getFields: () => Record<string, { resolve: unknown }>;
      }
    ).getFields().boom;
    queryField.resolve = () => {
      throw new Error('resolver exploded');
    };
    const throwingResolver = new GraphqlService(built.runtime, sourceSchema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });
    const resolverOutcome = await throwingResolver.execute({ query: '{ boom }' });
    expect(resolverOutcome.result.errors?.[0]).toEqual({
      message: 'Internal server error',
      path: ['boom'],
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
    });

    // A subscription event source that throws a plain Error: the stream ends
    // with one masked payload, never the raw message.
    const subSchema = built.graphql.buildSchema(`
      type Query { a: String }
      type Subscription { tick: String }
    `) as unknown as GraphqlSchemaLike;
    const tick = (
      subSchema.getSubscriptionType() as unknown as {
        getFields: () => Record<string, { subscribe: unknown; resolve: unknown }>;
      }
    ).getFields().tick;
    tick.subscribe = () => ({
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(new Error('event source exploded')),
        };
      },
    });
    const eventSource = new GraphqlService(built.runtime, subSchema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });
    const outcome = await eventSource.subscribe({ query: 'subscription { tick }' });
    expect(outcome.kind).toBe('stream');
    if (outcome.kind === 'stream') {
      const first = await outcome.stream[Symbol.asyncIterator]().next();
      expect(first.done).toBe(false);
      expect(first.value.errors?.[0]).toEqual({
        message: 'Internal server error',
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      });
    }
  });

  it('shows the refusal of a list argument whose variable is null', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });
    const outcome = await service.execute({
      query: 'query($v: Int = 1) { listed(x: [$v]) }',
      variables: { v: null },
    });
    expect(outcome.result.errors).toMatchObject([
      {
        message: 'Argument "x" has invalid value [$v].',
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ]);
  });

  it('masks a resolver Error whose message looks like an argument refusal', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const field = (
      built.schema.getQueryType() as unknown as {
        getFields: () => Record<string, { resolve: unknown }>;
      }
    ).getFields().a;
    field.resolve = () => {
      throw new Error('Argument "x" secret');
    };
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({ query: '{ a }' });

    expect(outcome.result.errors).toEqual([
      {
        message: 'Internal server error',
        path: ['a'],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      },
    ]);
    expect(JSON.stringify(outcome.result)).not.toContain('secret');
    expect(logs).toEqual(['Internal GraphQL error']);
  });

  it('masks a resolver GraphQLError without nodes whose message looks like an argument refusal', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const field = (
      built.schema.getQueryType() as unknown as {
        getFields: () => Record<string, { resolve: unknown }>;
      }
    ).getFields().a;
    field.resolve = () => {
      throw new built.graphql.GraphQLError('Argument "x" secret');
    };
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({ query: '{ a }' });

    expect(outcome.result.errors).toEqual([
      {
        message: 'Internal server error',
        path: ['a'],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      },
    ]);
    expect(JSON.stringify(outcome.result)).not.toContain('secret');
    expect(logs).toEqual(['Internal GraphQL error']);
  });

  it('masks a resolver GraphQLError with nodes whose message looks like an argument refusal', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const field = (
      built.schema.getQueryType() as unknown as {
        getFields: () => Record<string, { resolve: unknown }>;
      }
    ).getFields().a;
    field.resolve = (...args: unknown[]) => {
      throw new built.graphql.GraphQLError('Argument "x" secret', {
        nodes: (args[3] as { fieldNodes: never }).fieldNodes,
      });
    };
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({ query: '{ a }' });

    expect(outcome.result.errors).toEqual([
      {
        message: 'Internal server error',
        path: ['a'],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      },
    ]);
    expect(JSON.stringify(outcome.result)).not.toContain('secret');
    expect(logs).toEqual(['Internal GraphQL error']);
  });

  it('masks a non-null field that returns null', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const field = (
      built.schema.getQueryType() as unknown as {
        getFields: () => Record<string, { resolve: unknown }>;
      }
    ).getFields().boom;
    field.resolve = () => null;
    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      logger: { error: (message) => logs.push(message) },
    });

    const outcome = await service.execute({ query: '{ boom }' });

    expect(outcome.status).toBe(200);
    expect(outcome.result.data).toBeNull();
    expect(outcome.result.errors).toEqual([
      {
        message: 'Internal server error',
        path: ['boom'],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      },
    ]);
    expect(logs).toEqual(['Internal GraphQL error']);
  });

  it('masks a buildContext throw on the WebSocket transport', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const { createWsHandlers } = await import('../../src/transports/ws/graphql-ws-handler.ts');
    const { encodeFrame, GQL_CONNECTION_INIT, GQL_SUBSCRIBE } =
      await import('../../src/transports/ws/ws-protocol.ts');
    const { createFakeRuntime } = await import('../fixtures/fake-runtime.ts');

    const logs: string[] = [];
    const service = new GraphqlService(built.runtime, built.schema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
      buildContext: () => {
        throw new Error('context exploded');
      },
      logger: { error: (message) => logs.push(message) },
    });
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime, null, {
      error: (message) => logs.push(message),
    });
    const sent: string[] = [];
    const conn = {
      id: 'conn-1',
      data: new Map<string, unknown>(),
      isOpen: true,
      send: (data: string | Uint8Array) => {
        sent.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
      },
      sendJson: () => {},
      close: () => {},
    } as unknown as IWebSocketConnection;
    handlers.onOpen!(conn, {
      url: 'ws://localhost/graphql/ws',
      path: '/graphql/ws',
      query: {},
      headers: new Headers(),
    });
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: 'one', payload: { query: '{ a }' } }),
    );

    const errorFrames = sent.filter((frame) => frame.includes('"type":"error"'));
    expect(errorFrames).toHaveLength(1);
    expect(errorFrames[0]).toContain('Internal server error');
    expect(errorFrames[0]).toContain('INTERNAL_SERVER_ERROR');
    expect(errorFrames[0]).not.toContain('context exploded');
    expect(logs).toContain('GraphQL WebSocket subscribe failed');
    handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  });

  it('masks a resolver GraphQLError with a code but a 5xx hint', async () => {
    const built = await refusalSchema();
    if (!built) return;
    const { withHttpStatusHint } = await import('@setu-ts/common');
    const sourceSchema = built.graphql.buildSchema(`
      type Query { boom: String }
    `) as unknown as GraphqlSchemaLike;
    const queryField = (
      sourceSchema.getQueryType() as unknown as {
        getFields: () => Record<string, { resolve: unknown }>;
      }
    ).getFields().boom;
    queryField.resolve = () => {
      throw withHttpStatusHint(
        new built.graphql.GraphQLError('diagnostic detail', {
          extensions: { code: 'ORDER_GONE' },
        }),
        { status: 503, title: 'Unavailable', detail: 'Backend unavailable' },
      );
    };
    const service = new GraphqlService(built.runtime, sourceSchema, {
      endpoint: '/graphql',
      documentCacheSize: 10,
      maxDepth: 0,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: registry,
    });

    const outcome = await service.execute({ query: '{ boom }' });

    expect(outcome.result.errors?.[0]).toEqual({
      message: 'Internal server error',
      path: ['boom'],
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
    });
  });
});
