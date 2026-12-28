/**
 * Tests for graphql-service.ts
 */

import { describe, expect, it } from 'vitest';
import { GraphqlService } from '../../src/services/graphql-service.ts';
import { createWsHandlers } from '../../src/transports/ws/graphql-ws-handler.ts';
import {
  encodeFrame,
  GQL_COMPLETE,
  GQL_CONNECTION_INIT,
  GQL_SUBSCRIBE,
} from '../../src/transports/ws/ws-protocol.ts';
import { createFakeRuntime as createFakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import type {
  GraphqlDocumentNodeLike,
  GraphqlRuntime,
  GraphqlSchemaLike,
} from '../../src/interfaces/graphql-runtime.ts';
import type {
  GraphqlConnectionInfo,
  GraphqlOperationContext,
  IRequestContext,
  IServiceRegistry,
  IWebSocketConnection,
} from '@setu-ts/common';

const mockServiceRegistry: IServiceRegistry = {
  register: () => {},
  registerFactory: () => {},
  get: () => {
    throw new Error('not registered');
  },
  getAll: () => [],
  has: () => false,
  unregister: () => true,
};

describe('GraphqlService', () => {
  const createFakeRuntime = (): GraphqlRuntime =>
    ({
      // The document carries a real operation node, because the operation guard
      // resolves the kind off the AST the parse produced.
      parse: (_src: string) => ({
        kind: 'Document',
        definitions: [
          {
            kind: 'OperationDefinition',
            operation: 'query',
            selectionSet: { kind: 'SelectionSet', selections: [] },
          },
        ],
      }),
      validate: (_schema: unknown, _document: unknown, rules: unknown[]) => {
        const errors: Array<{ message: string }> = [];
        const mockContext = {
          reportError: (error: { message: string }) => errors.push(error),
        };
        for (const rule of rules) {
          if (typeof rule === 'function') {
            try {
              const visitor = rule(mockContext as never);
              if (visitor && typeof visitor === 'object' && typeof visitor.Field === 'function') {
                try {
                  // Pass empty ancestors to avoid depth-limit rule throwing on undefined
                  visitor.Field(undefined, undefined, undefined, []);
                } catch (e) {
                  // Custom rules may throw to signal validation errors
                  errors.push({ message: (e as Error).message });
                }
              }
            } catch {
              // Built-in rules may throw; ignore
            }
          }
        }
        return errors as never;
      },
      execute: () => Promise.resolve({ data: { hello: 'world' } }),
      subscribe: () => Promise.resolve({ data: {} }),
      buildSchema: (_src: string) => ({
        getQueryType: () => ({ name: 'Query', getFields: () => ({}), getInterfaces: () => [] }),
        getMutationType: () => null,
        getSubscriptionType: () => null,
        getType: (name: string) => ({ name }),
        getPossibleTypes: () => [],
        getDirectives: () => [],
        getDirective: () => null,
        toAST: () => ({}),
      }),
      validateSchema: () => [],
      getOperationAST: (document: GraphqlDocumentNodeLike) => document.definitions[0] ?? null,
      GraphQLError: class extends Error {
        override name = 'GraphQLError';
        toJSON() {
          return { message: this.message };
        }
      },
      NoSchemaIntrospectionCustomRule: {},
      specifiedRules: [],
    }) as GraphqlRuntime;

  const createFakeSchema = (): GraphqlSchemaLike =>
    ({
      getQueryType: () => ({
        name: 'Query',
        getFields: () => ({ hello: { name: 'hello', type: { name: 'String' }, args: [] } }),
        getInterfaces: () => [],
      }),
      getMutationType: () => null,
      getSubscriptionType: () => null,
      getType: (name: string) => ({ name }),
      getPossibleTypes: () => [],
      getDirectives: () => [],
      getDirective: () => null,
      toAST: () => ({}),
    }) as GraphqlSchemaLike;

  describe('maxNodes option domain (M90a review)', () => {
    const build = (maxNodes: number) =>
      new GraphqlService(createFakeRuntime(), createFakeSchema(), {
        serviceRegistry: mockServiceRegistry,
        endpoint: '/graphql',
        documentCacheSize: 100,
        maxDepth: 10,
        maxNodes,
        introspection: true,
        maskInternalErrors: true,
      });

    // `NaN` is the one that matters: `maxNodes <= 0` is false so the rule is
    // built, then `count > NaN` is false for every document, so the breadth
    // limit reads as configured and enforces nothing. `Number()` of an unset
    // env var is exactly `NaN`. Validated in the SERVICE rather than the plugin
    // factory because `GraphqlService` is barrel-exported and both entry points
    // must agree.
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      it(`refuses maxNodes: ${String(bad)} by name`, () => {
        expect(() => build(bad)).toThrow(/maxNodes must be a non-negative integer/);
      });
    }

    it('accepts 0 — the documented way to disable the breadth limit', () => {
      expect(() => build(0)).not.toThrow();
    });

    it('accepts a positive budget', () => {
      expect(() => build(500)).not.toThrow();
    });
  });

  describe('maxTokens option domain (M143u D9)', () => {
    const build = (maxTokens: number) =>
      new GraphqlService(createFakeRuntime(), createFakeSchema(), {
        serviceRegistry: mockServiceRegistry,
        endpoint: '/graphql',
        documentCacheSize: 100,
        maxDepth: 10,
        maxTokens,
        introspection: true,
        maskInternalErrors: true,
      });

    // Same hazard as `maxNodes`: `NaN` is not a usable bound, yet it would make
    // the token limit read as configured and enforce nothing. `Number()` of an
    // unset env var is exactly `NaN`; `Infinity`, a negative, and a fractional
    // value cannot bound a token count either. `0` disables the limit and is
    // accepted.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      it(`refuses maxTokens: ${String(bad)} by name`, () => {
        expect(() => build(bad)).toThrow(/maxTokens must be a non-negative integer/);
      });
    }

    it('accepts 0 — the documented way to disable the token limit', () => {
      expect(() => build(0)).not.toThrow();
    });

    it('accepts a positive budget', () => {
      expect(() => build(15000)).not.toThrow();
    });
  });

  describe('maxNestingDepth option domain (M143u D10)', () => {
    const build = (maxNestingDepth: number) =>
      new GraphqlService(createFakeRuntime(), createFakeSchema(), {
        serviceRegistry: mockServiceRegistry,
        endpoint: '/graphql',
        documentCacheSize: 100,
        maxDepth: 10,
        maxNestingDepth,
        introspection: true,
        maskInternalErrors: true,
      });

    // Same hazard as `maxTokens`: `NaN` is not a usable bound, yet it would make
    // the nesting limit read as configured and enforce nothing. `Infinity`, a
    // negative, and a fractional value cannot bound nesting either. `0`
    // disables the limit and is accepted.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      it(`refuses maxNestingDepth: ${String(bad)} by name`, () => {
        expect(() => build(bad)).toThrow(/maxNestingDepth must be a non-negative integer/);
      });
    }

    it('accepts 0 — the documented way to disable the nesting limit', () => {
      expect(() => build(0)).not.toThrow();
    });
  });

  describe('the token and nesting limits reach the subscribe path (M143u D10)', () => {
    /** A fake runtime whose `parse` records its arguments. */
    function recordingRuntime(calls: unknown[][]): GraphqlRuntime {
      return {
        ...createFakeRuntime(),
        parse: (...args: unknown[]) => {
          calls.push(args);
          return {
            kind: 'Document',
            definitions: [
              {
                kind: 'OperationDefinition',
                operation: 'query',
                selectionSet: { kind: 'SelectionSet', selections: [] },
              },
            ],
          };
        },
      } as unknown as GraphqlRuntime;
    }

    function serviceWith(runtime: GraphqlRuntime, maxNestingDepth?: number): GraphqlService {
      return new GraphqlService(runtime, createFakeSchema(), {
        serviceRegistry: mockServiceRegistry,
        endpoint: '/graphql',
        documentCacheSize: 100,
        maxDepth: 10,
        ...(maxNestingDepth !== undefined && { maxNestingDepth }),
        introspection: true,
        maskInternalErrors: true,
      });
    }

    it('passes both parser keys on subscribe and refuses nesting before parse', async () => {
      const parseCalls: unknown[][] = [];
      const service = serviceWith(recordingRuntime(parseCalls));
      const outcome = await service.subscribe({ query: '{ hello }' });

      expect(outcome.kind).toBe('single');
      expect(parseCalls).toEqual([['{ hello }', { maxLexicalTokens: 15000, maxTokens: 15000 }]]);

      // The nesting option is read on the subscribe path too: a document over
      // the service's limit is refused without `parse` being called.
      const nestedCalls: unknown[][] = [];
      const bounded = serviceWith(recordingRuntime(nestedCalls), 1);
      const refused = await bounded.subscribe({ query: '{ a { b } }' });

      expect(refused.kind).toBe('error');
      if (refused.kind === 'error') {
        expect(refused.result.errors?.[0]?.message).toBe('Document nesting exceeds 1 levels');
      }
      expect(nestedCalls).toHaveLength(0);
    });
  });

  describe('maxDepth option domain', () => {
    const build = (maxDepth: number) =>
      new GraphqlService(createFakeRuntime(), createFakeSchema(), {
        serviceRegistry: mockServiceRegistry,
        endpoint: '/graphql',
        documentCacheSize: 100,
        maxDepth,
        introspection: true,
        maskInternalErrors: true,
      });

    // Same hazard as `maxNodes`: `depth > NaN` is false for every document, so
    // the rule is built and enforces nothing. `Number()` of an unset env var is
    // exactly `NaN`; `Infinity`, a negative, and a fractional value cannot bound
    // a depth either. `0` disables the rule deliberately and is accepted.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      it(`refuses maxDepth: ${String(bad)} by name`, () => {
        expect(() => build(bad)).toThrow(/maxDepth must be a non-negative integer/);
      });
    }

    it('accepts 0 — the documented way to disable the depth limit', () => {
      expect(() => build(0)).not.toThrow();
    });
  });

  it('has endpoint property', () => {
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
    });

    expect(service.endpoint).toBe('/graphql');
  });

  it('reports cached document count', () => {
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
    });

    expect(service.cachedDocumentCount).toBe(0);
  });

  it('clears cache', () => {
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
    });

    (service as GraphqlService & { clearCache(): void }).clearCache();
    expect(service.cachedDocumentCount).toBe(0);
  });

  it('builds context from buildContext option', async () => {
    let capturedContext: unknown;
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      buildContext: (input) => {
        capturedContext = input;
        return { custom: 'value' };
      },
    });

    await service.execute({ query: '{ hello }' });

    expect(capturedContext).toBeDefined();
  });

  it('uses default context when buildContext is absent', async () => {
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
    });

    const result = await service.execute({ query: '{ hello }' });

    expect(result.status).toBe(200);
    expect(result.result.data).toEqual({ hello: 'world' });
  });

  it('uses custom validation rules', async () => {
    let customRuleCalled = false;
    const customRule = () => {
      customRuleCalled = true;
      return {};
    };

    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      validationRules: [customRule],
    });

    await service.execute({ query: '{ hello }' });

    // Custom rule must be invoked by the runtime's validate
    expect(customRuleCalled).toBe(true);
  });

  it('custom validation rules have observable effect on execution', async () => {
    const rejectRule = () => {
      return {
        Field: () => {
          throw new Error('rejected by custom rule');
        },
      };
    };

    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      validationRules: [rejectRule],
    });

    const result = await service.execute({ query: '{ hello }' });

    // Custom rule should cause validation to fail
    expect(result.status).toBe(400);
    expect(result.result.errors).toBeDefined();
    expect(result.result.errors!.length).toBeGreaterThan(0);
  });

  it('disables introspection when option is false', async () => {
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: false,
      maskInternalErrors: true,
    });

    const result = await service.execute({ query: '{ hello }' });

    expect(result.status).toBe(200);
  });

  it('uses custom formatError function', async () => {
    const formatError = (error: unknown) => ({
      message: 'Custom formatted error',
      original: error,
    });

    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      formatError,
    });

    const result = await service.execute({ query: '{ hello }' });

    expect(result.status).toBe(200);
  });

  it('uses rootValue option', async () => {
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      rootValue: { custom: 'root' },
    });

    const result = await service.execute({ query: '{ hello }' });

    expect(result.status).toBe(200);
  });

  it('handles empty validation rules array', async () => {
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      validationRules: [],
    });

    const result = await service.execute({ query: '{ hello }' });

    expect(result.status).toBe(200);
  });

  it('uses default formatError when not provided', async () => {
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
    });

    const result = await service.execute({ query: '{ hello }' });

    expect(result.status).toBe(200);
  });

  it('builds context with requestContext when provided', async () => {
    let capturedContext: unknown;
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      buildContext: (input) => {
        capturedContext = input;
        return { custom: 'value' };
      },
    });

    const mockRequestContext = {
      services: { test: 'service' },
      request: { url: 'http://test.com' },
    };

    await service.execute({ query: '{ hello }' }, mockRequestContext as unknown as IRequestContext);

    expect(capturedContext).toBeDefined();
  });

  it('hands the request context to buildContext, its signal reachable', async () => {
    let captured: unknown;
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      buildContext: (input) => {
        captured = input;
        return { custom: 'value' };
      },
    });
    const signal = new AbortController().signal;
    const requestContext = {
      services: mockServiceRegistry,
      request: { url: 'http://test.com', method: 'POST', signal },
      signal,
    } as unknown as IRequestContext;

    await service.execute({ query: '{ hello }' }, requestContext);

    const input = captured as {
      services: unknown;
      requestContext?: IRequestContext;
      connection?: unknown;
    };
    expect(input.requestContext).toBe(requestContext);
    expect(input.requestContext?.signal).toBe(signal);
    expect(input.connection).toBeUndefined();
  });

  it('omits requestContext from the buildContext input when execute is called without one', async () => {
    let captured: unknown;
    const service = new GraphqlService(createFakeRuntime(), createFakeSchema(), {
      serviceRegistry: mockServiceRegistry,
      endpoint: '/graphql',
      documentCacheSize: 100,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      buildContext: (input) => {
        captured = input;
        return { custom: 'value' };
      },
    });

    await service.execute({ query: '{ hello }' });

    expect(captured).toBeDefined();
    expect('requestContext' in (captured as Record<string, unknown>)).toBe(false);
  });

  describe('subscribe', () => {
    /** Fake runtime whose operation kind and parse behavior are controllable. */
    function createSubscribeRuntime(opts: {
      operation?: 'query' | 'mutation' | 'subscription';
      parseThrows?: boolean;
      subscribeStream?: AsyncIterable<unknown>;
    }): GraphqlRuntime {
      return {
        parse: (_src: string) => {
          if (opts.parseThrows) throw new Error('syntax error');
          return {
            kind: 'Document',
            definitions: [
              {
                kind: 'OperationDefinition',
                operation: opts.operation ?? 'query',
                selectionSet: { kind: 'SelectionSet', selections: [] },
              },
            ],
          };
        },
        validate: () => [],
        execute: () => Promise.resolve({ data: { hello: 'world' } }),
        subscribe: () =>
          Promise.resolve(
            opts.subscribeStream ??
              (async function* () {
                yield { data: { tick: 0 } };
              })(),
          ),
        buildSchema: (_src: string) =>
          ({
            getQueryType: () => ({ name: 'Query', getFields: () => ({}), getInterfaces: () => [] }),
            getMutationType: () => null,
            getSubscriptionType: () => ({ name: 'Subscription' }),
            getType: () => null,
            getPossibleTypes: () => [],
            getDirectives: () => [],
            getDirective: () => null,
            toAST: () => ({}),
          }) as never,
        validateSchema: () => [],
        getOperationAST: (document: { definitions: Array<{ operation?: string }> }) =>
          document.definitions[0] ?? null,
        GraphQLError: class extends Error {
          override name = 'GraphQLError';
          toJSON() {
            return { message: this.message };
          }
        },
        NoSchemaIntrospectionCustomRule: {},
        specifiedRules: [],
      } as unknown as GraphqlRuntime;
    }

    function makeService(
      runtime: GraphqlRuntime,
      opts: {
        buildContext?: (input: unknown) => unknown;
        logger?: { info: (msg: string) => void; error: (msg: string, err?: unknown) => void };
      } = {},
    ) {
      return new GraphqlService(runtime, createFakeSchema(), {
        serviceRegistry: mockServiceRegistry,
        endpoint: '/graphql',
        documentCacheSize: 100,
        maxDepth: 10,
        introspection: true,
        maskInternalErrors: true,
        ...(opts.buildContext ? { buildContext: opts.buildContext as never } : {}),
        ...(opts.logger ? { logger: opts.logger } : {}),
      });
    }

    it('returns a single outcome for a query', async () => {
      const service = makeService(createSubscribeRuntime({ operation: 'query' }));
      const outcome = await service.subscribe({ query: '{ hello }' });
      expect(outcome.kind).toBe('single');
      if (outcome.kind === 'single') {
        expect(outcome.result.data).toEqual({ hello: 'world' });
      }
    });

    it('returns a stream outcome for a subscription', async () => {
      const service = makeService(createSubscribeRuntime({ operation: 'subscription' }));
      const outcome = await service.subscribe({ query: 'subscription { tick }' });
      expect(outcome.kind).toBe('stream');
      if (outcome.kind === 'stream') {
        const first = await outcome.stream[Symbol.asyncIterator]().next();
        expect(first.value).toEqual({ data: { tick: 0 } });
      }
    });

    it('returns an error outcome when the query fails to parse', async () => {
      const service = makeService(
        createSubscribeRuntime({ operation: 'query', parseThrows: true }),
      );
      const outcome = await service.subscribe({ query: '{ bad' });
      expect(outcome.kind).toBe('error');
      if (outcome.kind === 'error') {
        expect(outcome.result.errors).toBeDefined();
      }
    });

    // Only a POST may run a mutation on the SSE path: GET is what a cross-site
    // navigation sends, and the rule fails closed for any other verb.
    for (const method of ['GET', 'HEAD'] as const) {
      it(`refuses a mutation whose request context arrived over ${method} (405)`, async () => {
        const service = makeService(createSubscribeRuntime({ operation: 'mutation' }));
        const requestContext = {
          services: mockServiceRegistry,
          request: { method },
        } as unknown as IRequestContext;
        const outcome = await service.subscribe(
          { query: 'mutation { transfer }' },
          { requestContext },
        );
        expect(outcome.kind).toBe('error');
        expect(outcome.status).toBe(405);
      });
    }

    it('runs a mutation over POST, and on WebSocket where no request context exists', async () => {
      const service = makeService(createSubscribeRuntime({ operation: 'mutation' }));
      const requestContext = {
        services: mockServiceRegistry,
        request: { method: 'POST' },
      } as unknown as IRequestContext;
      const connection: GraphqlConnectionInfo = {
        id: 'c1',
        headers: new Headers(),
        query: {},
        data: new Map(),
      };
      for (const context of [{ requestContext }, { connection }]) {
        const outcome = await service.subscribe({ query: 'mutation { transfer }' }, context);
        expect(outcome.kind).toBe('single');
      }
    });

    // execute() applies the same rule when a caller passes a request context but
    // no method: an app route forwarding a GET cannot run a mutation.
    for (const method of ['GET', 'HEAD', 'PUT'] as const) {
      it(`execute refuses a mutation whose request context arrived over ${method} (405)`, async () => {
        const service = makeService(createSubscribeRuntime({ operation: 'mutation' }));
        const requestContext = {
          services: mockServiceRegistry,
          request: { method },
        } as unknown as IRequestContext;
        const outcome = await service.execute({ query: 'mutation { transfer }' }, requestContext);
        expect(outcome.status).toBe(405);
        expect(outcome.result.errors?.[0]?.extensions?.code).toBe('METHOD_NOT_ALLOWED');
      });
    }

    // An explicit method is normalized the same fail-closed way: a JavaScript
    // caller forwarding a raw method string cannot slip a mutation past it.
    for (const explicit of ['', 'get', 'HEAD', 'post']) {
      it(`execute refuses a mutation for an explicit malformed method ${JSON.stringify(explicit)}`, async () => {
        const service = makeService(createSubscribeRuntime({ operation: 'mutation' }));
        const requestContext = {
          services: mockServiceRegistry,
          request: { method: 'GET' },
        } as unknown as IRequestContext;
        const outcome = await service.execute(
          { query: 'mutation { transfer }' },
          requestContext,
          explicit as 'GET' | 'POST',
        );
        expect(outcome.status).toBe(405);
      });
    }

    it('execute runs a mutation over POST, with an explicit method, or with no request', async () => {
      const service = makeService(createSubscribeRuntime({ operation: 'mutation' }));
      const context = (method: string) =>
        ({ services: mockServiceRegistry, request: { method } }) as unknown as IRequestContext;
      for (const outcome of [
        await service.execute({ query: 'mutation { transfer }' }, context('POST')),
        // An explicit method wins over the one derived from the request.
        await service.execute({ query: 'mutation { transfer }' }, context('GET'), 'POST'),
        // A server-side call with no request is not method-checked.
        await service.execute({ query: 'mutation { transfer }' }),
      ]) {
        expect(outcome.status).toBe(200);
        expect(outcome.result.errors).toBeUndefined();
      }
    });

    it('builds WS-shaped context: services from the registry, user/tenant from conn.data', async () => {
      let captured: { services?: unknown; user?: unknown; tenant?: unknown } = {};
      const service = makeService(createSubscribeRuntime({ operation: 'subscription' }), {
        buildContext: (input) => {
          captured = input as typeof captured;
          return { marker: 'ctx' };
        },
      });
      const data = new Map<string, unknown>([
        ['user', 'alice'],
        ['tenant', 't1'],
      ]);
      const connection: GraphqlConnectionInfo = {
        id: 'c1',
        headers: new Headers(),
        query: {},
        data,
      };
      const context: GraphqlOperationContext = { connection };

      await service.subscribe({ query: 'subscription { tick }' }, context);

      // The plugin-level registry is handed to the WS path's context.
      expect(captured.services).toBe(mockServiceRegistry);
      // A custom buildContext receives the connection so it can read identity.
      expect((captured as { connection?: GraphqlConnectionInfo }).connection).toBe(connection);
    });

    it('omits requestContext from the buildContext input on the WS path', async () => {
      let captured: unknown;
      const service = makeService(createSubscribeRuntime({ operation: 'subscription' }), {
        buildContext: (input) => {
          captured = input;
          return { marker: 'ctx' };
        },
      });
      const connection: GraphqlConnectionInfo = {
        id: 'c1',
        headers: new Headers(),
        query: {},
        data: new Map(),
      };

      await service.subscribe({ query: 'subscription { tick }' }, { connection });

      // Absence, not undefined: a resolver reading `input.requestContext`
      // over WS must not see a plausible object.
      expect('requestContext' in (captured as Record<string, unknown>)).toBe(false);
    });

    it('uses the default context (services from registry) when no buildContext, on the WS path', async () => {
      let subscribedContext: unknown;
      const runtime = createSubscribeRuntime({ operation: 'subscription' });
      (runtime as unknown as { subscribe: (args: unknown) => Promise<unknown> }).subscribe = (
        args: unknown,
      ) => {
        const ctx = args as { contextValue?: unknown };
        subscribedContext = ctx.contextValue;
        return Promise.resolve(
          (async function* () {
            yield { data: { tick: 0 } };
          })(),
        );
      };
      const service = makeService(runtime);
      const principal = { id: 'bob' };
      const connection: GraphqlConnectionInfo = {
        id: 'c1',
        headers: new Headers(),
        query: {},
        data: new Map([['user', principal]]),
      };

      await service.subscribe({ query: 'subscription { tick }' }, { connection });

      // X6-6: the WS context carries `connection` and a principal `user` from
      // conn.data, and OMITS `requestContext` (absent, not undefined).
      const ctx = subscribedContext as {
        services: unknown;
        user?: { id: string };
        connection?: GraphqlConnectionInfo;
        requestContext?: unknown;
      };
      expect(ctx.services).toBe(mockServiceRegistry);
      expect(ctx.user).toEqual(principal);
      expect(ctx.connection).toBe(connection);
      expect('requestContext' in ctx).toBe(false);
    });

    it('X6-6: HTTP with an authenticated principal and tenant surfaces both on the context', async () => {
      let subscribedContext: unknown;
      const runtime = createSubscribeRuntime({ operation: 'query' });
      (runtime as unknown as { execute: (args: unknown) => Promise<unknown> }).execute = (
        args: unknown,
      ) => {
        const ctx = args as { contextValue?: unknown };
        subscribedContext = ctx.contextValue;
        return Promise.resolve({ data: { hello: 'world' } });
      };
      const service = makeService(runtime);
      const principal = { id: 'u1', roles: ['admin'] };
      const tenant = { id: 't1' };
      const requestContext = {
        services: mockServiceRegistry,
        request: { url: 'http://test.com', user: principal, tenant },
      } as never;

      await service.execute({ query: '{ hello }' }, requestContext);

      const ctx = subscribedContext as {
        user?: unknown;
        tenant?: unknown;
        connection?: unknown;
      };
      expect(ctx.user).toEqual(principal);
      expect(ctx.tenant).toEqual(tenant);
      // Still the HTTP shape: no connection member.
      expect('connection' in ctx).toBe(false);
    });

    describe('the masked stream releases its source', () => {
      /** A source that counts releases and whose next() waits until resolved. */
      function countingSource(options: { failWith?: unknown; finish?: boolean } = {}) {
        let releases = 0;
        let settle: ((r: IteratorResult<{ data: unknown }>) => void) | undefined;
        let fail: ((e: unknown) => void) | undefined;
        const iterator: AsyncIterator<{ data: unknown }> = {
          next: () => {
            if (options.failWith !== undefined) return Promise.reject(options.failWith);
            if (options.finish === true) return Promise.resolve({ done: true, value: undefined });
            return new Promise((resolve, reject) => {
              settle = resolve;
              fail = reject;
            });
          },
          return: () => {
            releases += 1;
            settle?.({ done: true, value: undefined });
            return Promise.resolve({ done: true, value: undefined });
          },
        };
        return {
          source: { [Symbol.asyncIterator]: () => iterator },
          releases: () => releases,
          fail: (e: unknown) => fail?.(e),
        };
      }

      async function streamOf(
        source: AsyncIterable<unknown>,
        logged: Array<{ msg: string; err: unknown }> = [],
      ): Promise<AsyncIterator<unknown>> {
        const runtime = createSubscribeRuntime({ operation: 'subscription' });
        (runtime as unknown as { subscribe: () => Promise<unknown> }).subscribe = () =>
          Promise.resolve(source);
        const logger = {
          info: () => {},
          error: (msg: string, err?: unknown) => logged.push({ msg, err }),
        };
        const outcome = await makeService(runtime, { logger }).subscribe({
          query: 'subscription { tick }',
        });
        if (outcome.kind !== 'stream') throw new Error(`expected a stream, got ${outcome.kind}`);
        return outcome.stream[Symbol.asyncIterator]();
      }

      it('delivers concurrent next() calls in source order', async () => {
        const settles: Array<(r: IteratorResult<{ data: unknown }>) => void> = [];
        let pulls = 0;
        const source = {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              pulls += 1;
              return new Promise<IteratorResult<{ data: unknown }>>((resolve) => {
                settles.push(resolve);
              });
            },
            return: () => Promise.resolve({ done: true as const, value: undefined }),
          }),
        };
        const stream = await streamOf(source);
        const first = stream.next();
        const second = stream.next();
        await new Promise((r) => setTimeout(r, 1));
        // Serialized: the second pull has not reached the source yet.
        expect(pulls).toBe(1);
        settles[0]?.({ done: false, value: { data: { n: 1 } } });
        await new Promise((r) => setTimeout(r, 1));
        settles[1]?.({ done: false, value: { data: { n: 2 } } });

        expect(await first).toEqual({ done: false, value: { data: { n: 1 } } });
        expect(await second).toEqual({ done: false, value: { data: { n: 2 } } });
      });

      it('makes every return() wait for the one source close', async () => {
        let closes = 0;
        let finishClose: (() => void) | undefined;
        const source = {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<{ data: unknown }>>(() => {}),
            return: () => {
              closes += 1;
              return new Promise<IteratorResult<unknown>>((resolve) => {
                finishClose = () => resolve({ done: true, value: undefined });
              });
            },
          }),
        };
        const stream = await streamOf(source);
        let secondDone = false;
        const firstReturn = stream.return?.();
        const secondReturn = stream.return?.().then(() => {
          secondDone = true;
        });
        await new Promise((r) => setTimeout(r, 1));
        expect(secondDone).toBe(false);
        finishClose?.();
        await firstReturn;
        await secondReturn;
        expect(secondDone).toBe(true);
        expect(closes).toBe(1);
      });

      it('when returned before the first next()', async () => {
        const counting = countingSource();
        const stream = await streamOf(counting.source);
        await stream.return?.();
        expect(counting.releases()).toBe(1);
      });

      it('when returned while a next() is pending, and the pending next() ends', async () => {
        const counting = countingSource();
        const stream = await streamOf(counting.source);
        const pending = stream.next();
        await stream.return?.();
        expect(counting.releases()).toBe(1);
        await expect(pending).resolves.toEqual({ done: true, value: undefined });
      });

      it('once, after a source failure becomes the final masked payload', async () => {
        const counting = countingSource({ failWith: new Error('db said: secret') });
        const stream = await streamOf(counting.source);
        const first = await stream.next();
        expect(first.done).toBe(false);
        expect(JSON.stringify(first.value)).not.toContain('secret');
        expect(await stream.next()).toEqual({ done: true, value: undefined });
        await stream.return?.();
        expect(counting.releases()).toBe(1);
      });

      it('keeps the masked final payload when the source fails and its release fails too', async () => {
        const logged: Array<{ msg: string; err: unknown }> = [];
        const source = {
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error('resolver boom')),
            return: () => Promise.reject(new Error('close failed')),
          }),
        };
        const stream = await streamOf(source, logged);

        const first = await stream.next();
        expect(first.done).toBe(false);
        expect(JSON.stringify(first.value)).toContain('Internal server error');
        expect(logged.map((l) => l.msg)).toEqual([
          'Internal GraphQL error',
          'GraphQL subscription release failed',
        ]);
        expect(await stream.next()).toEqual({ done: true, value: undefined });
      });

      it('drops the value an async-generator source delivers after return()', async () => {
        let resolveTick: (() => void) | undefined;
        let releases = 0;
        async function* generatorSource(): AsyncGenerator<{ data: unknown }> {
          try {
            await new Promise<void>((resolve) => {
              resolveTick = resolve;
            });
            yield { data: { tick: 'after-return' } };
          } finally {
            releases += 1;
          }
        }
        const stream = await streamOf(generatorSource());
        const pending = stream.next();
        await new Promise((r) => setTimeout(r, 1));
        const returned = stream.return?.();
        resolveTick?.();

        await expect(pending).resolves.toEqual({ done: true, value: undefined });
        await returned;
        expect(releases).toBe(1);
      });

      it('delivers no masked error when the source rejects its pending next() on return()', async () => {
        const logged: Array<{ msg: string; err: unknown }> = [];
        let reject: ((e: unknown) => void) | undefined;
        const source = {
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise<IteratorResult<{ data: unknown }>>((_resolve, rej) => {
                reject = rej;
              }),
            return: () => {
              reject?.(new Error('cancelled'));
              return Promise.resolve({ done: true as const, value: undefined });
            },
          }),
        };
        const stream = await streamOf(source, logged);
        const pending = stream.next();
        await stream.return?.();

        await expect(pending).resolves.toEqual({ done: true, value: undefined });
        expect(logged).toEqual([]);
      });

      it.each([
        ['fails', true],
        ['delivers a value', false],
      ] as const)(
        'returns a masked error when formatting throws after the source %s',
        async (_how, sourceFails) => {
          const logged: Array<{ msg: string; err: unknown }> = [];
          let releases = 0;
          const source = {
            [Symbol.asyncIterator]: () => ({
              next: () =>
                sourceFails
                  ? Promise.reject(new Error('resolver boom'))
                  : Promise.resolve({ done: false, value: { errors: [new Error('field')] } }),
              return: () => {
                releases += 1;
                return Promise.resolve({ done: true as const, value: undefined });
              },
            }),
          };
          const runtime = createSubscribeRuntime({ operation: 'subscription' });
          (runtime as unknown as { subscribe: () => Promise<unknown> }).subscribe = () =>
            Promise.resolve(source);
          const service = new GraphqlService(runtime, createFakeSchema(), {
            serviceRegistry: mockServiceRegistry,
            endpoint: '/graphql',
            documentCacheSize: 100,
            maxDepth: 10,
            introspection: true,
            maskInternalErrors: true,
            formatError: () => {
              throw new Error('formatError threw');
            },
            logger: {
              error: (msg: string, err?: unknown) => logged.push({ msg, err }),
            },
          });
          const outcome = await service.subscribe({ query: 'subscription { tick }' });
          if (outcome.kind !== 'stream') throw new Error('expected a stream');
          const stream = outcome.stream[Symbol.asyncIterator]();

          await expect(stream.next()).resolves.toMatchObject({
            done: false,
            value: { errors: [{ message: 'Internal server error' }] },
          });
          expect(releases).toBe(sourceFails ? 1 : 0);
          expect(logged.filter((entry) => entry.msg === 'Internal GraphQL error')).toHaveLength(1);
          expect(
            logged.filter((entry) => entry.msg === 'GraphQL error could not be formatted'),
          ).toHaveLength(1);
          await stream.return?.();
          expect(releases).toBe(1);
        },
      );

      it('ends at a consumer return() that arrives while a payload is formatted', async () => {
        const formatting = Promise.withResolvers<void>();
        const formatted = Promise.withResolvers<{ message: string }>();
        const runtime = createSubscribeRuntime({ operation: 'subscription' });
        (runtime as unknown as { subscribe: () => Promise<unknown> }).subscribe = () =>
          Promise.resolve({
            [Symbol.asyncIterator]: () => ({
              next: () => Promise.resolve({ done: false, value: { errors: [new Error('field')] } }),
              return: () => Promise.resolve({ done: true as const, value: undefined }),
            }),
          });
        const service = new GraphqlService(runtime, createFakeSchema(), {
          serviceRegistry: mockServiceRegistry,
          endpoint: '/graphql',
          documentCacheSize: 100,
          maxDepth: 10,
          introspection: true,
          maskInternalErrors: true,
          formatError: () => {
            formatting.resolve();
            return formatted.promise;
          },
        });
        const outcome = await service.subscribe({ query: 'subscription { tick }' });
        if (outcome.kind !== 'stream') throw new Error('expected a stream');
        const stream = outcome.stream[Symbol.asyncIterator]();
        const pending = stream.next();
        await formatting.promise;
        await stream.return?.();
        formatted.resolve({ message: 'late' });
        await expect(pending).resolves.toEqual({ done: true, value: undefined });
      });

      it('ends at a consumer return() that arrives while the failed source is releasing', async () => {
        let finishRelease: (() => void) | undefined;
        const source = {
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error('resolver boom')),
            return: () =>
              new Promise<IteratorResult<unknown>>((resolve) => {
                finishRelease = () => resolve({ done: true, value: undefined });
              }),
          }),
        };
        const stream = await streamOf(source);
        const pending = stream.next();
        await new Promise((r) => setTimeout(r, 1));
        // return() waits for the same source close the failure started.
        const returned = stream.return?.();
        finishRelease?.();
        await returned;

        await expect(pending).resolves.toEqual({ done: true, value: undefined });
      });

      /** A source that finishes at once and whose close fails after `finishClose()`. */
      function finishingSourceWithFailingClose(): {
        source: AsyncIterable<{ data: unknown }>;
        finishClose: () => void;
        closes: () => number;
      } {
        let closes = 0;
        let rejectClose: ((e: unknown) => void) | undefined;
        return {
          source: {
            [Symbol.asyncIterator]: () => ({
              next: () => Promise.resolve({ done: true as const, value: undefined }),
              return: () => {
                closes += 1;
                return new Promise<IteratorResult<{ data: unknown }>>((_resolve, reject) => {
                  rejectClose = reject;
                });
              },
            }),
          },
          finishClose: () => rejectClose?.(new Error('close failed')),
          closes: () => closes,
        };
      }

      it('logs the close failure of a stream that finished on its own once, and return() resolves', async () => {
        const logged: Array<{ msg: string; err: unknown }> = [];
        const finishing = finishingSourceWithFailingClose();
        const stream = await streamOf(finishing.source, logged);
        const pending = stream.next();
        await new Promise((r) => setTimeout(r, 1));
        // The stream started the close; a consumer return() arrives meanwhile.
        const returned = stream.return?.();
        finishing.finishClose();

        await expect(returned).resolves.toEqual({ done: true, value: undefined });
        await expect(pending).resolves.toEqual({ done: true, value: undefined });
        expect(await stream.return?.()).toEqual({ done: true, value: undefined });
        expect(logged.map((l) => l.msg)).toEqual(['GraphQL subscription release failed']);
        expect(finishing.closes()).toBe(1);
      });

      it('reports that close failure once over WebSocket when the client completes meanwhile', async () => {
        const logged: string[] = [];
        const finishing = finishingSourceWithFailingClose();
        const runtime = createSubscribeRuntime({ operation: 'subscription' });
        (runtime as unknown as { subscribe: () => Promise<unknown> }).subscribe = () =>
          Promise.resolve(finishing.source);
        const logger = {
          info: () => {},
          error: (msg: string) => logged.push(msg),
        };
        const handlers = createWsHandlers(
          makeService(runtime, { logger }),
          {},
          createFakeRuntimeServices().runtime,
          null,
          logger,
        );
        const conn = {
          id: 'conn-1',
          data: new Map<string, unknown>(),
          isOpen: true,
          send: () => {},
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
          encodeFrame({
            type: GQL_SUBSCRIBE,
            id: '1',
            payload: { query: 'subscription { tick }' },
          }),
        );
        await new Promise((r) => setTimeout(r, 1));
        await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: '1' }));
        finishing.finishClose();
        await new Promise((r) => setTimeout(r, 5));

        expect(logged).toEqual(['GraphQL subscription release failed']);
        expect(finishing.closes()).toBe(1);
      });

      it('still delivers the masked final payload when the logger itself throws', async () => {
        const runtime = createSubscribeRuntime({ operation: 'subscription' });
        const source = {
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error('resolver boom')),
            return: () => Promise.reject(new Error('close failed')),
          }),
        };
        (runtime as unknown as { subscribe: () => Promise<unknown> }).subscribe = () =>
          Promise.resolve(source);
        let calls = 0;
        const logger = {
          info: () => {},
          error: (msg: string) => {
            calls += 1;
            if (msg === 'GraphQL subscription release failed') throw new Error('logger down');
          },
        };
        const outcome = await makeService(runtime, { logger }).subscribe({
          query: 'subscription { tick }',
        });
        if (outcome.kind !== 'stream') throw new Error('expected a stream');
        const first = await outcome.stream[Symbol.asyncIterator]().next();

        expect(first.done).toBe(false);
        expect(JSON.stringify(first.value)).toContain('Internal server error');
        expect(calls).toBe(2);
      });

      it('once, when the source finishes', async () => {
        const counting = countingSource({ finish: true });
        const stream = await streamOf(counting.source);
        expect(await stream.next()).toEqual({ done: true, value: undefined });
        await stream.return?.();
        expect(counting.releases()).toBe(1);
      });
    });

    it('X6-6: a non-principal conn.data user is dropped rather than mistyped', async () => {
      let subscribedContext: unknown;
      const runtime = createSubscribeRuntime({ operation: 'subscription' });
      (runtime as unknown as { subscribe: (args: unknown) => Promise<unknown> }).subscribe = (
        args: unknown,
      ) => {
        const ctx = args as { contextValue?: unknown };
        subscribedContext = ctx.contextValue;
        return Promise.resolve(
          (async function* () {
            yield { data: { tick: 0 } };
          })(),
        );
      };
      const service = makeService(runtime);
      const connection: GraphqlConnectionInfo = {
        id: 'c1',
        headers: new Headers(),
        query: {},
        // An onConnect hook that stored a raw token string, not a principal:
        // the context must not carry it on a member typed IPrincipal.
        data: new Map<string, unknown>([
          ['user', 'raw-token'],
          ['tenant', 42],
        ]),
      };

      await service.subscribe({ query: 'subscription { tick }' }, { connection });

      const ctx = subscribedContext as {
        services: unknown;
        connection?: GraphqlConnectionInfo;
        user?: unknown;
        tenant?: unknown;
      };
      expect(ctx.connection).toBe(connection);
      expect(ctx.services).toBe(mockServiceRegistry);
      expect('user' in ctx).toBe(false);
      expect('tenant' in ctx).toBe(false);
    });

    it('X6-6: a WS principal AND tenant from conn.data both surface', async () => {
      let subscribedContext: unknown;
      const runtime = createSubscribeRuntime({ operation: 'subscription' });
      (runtime as unknown as { subscribe: (args: unknown) => Promise<unknown> }).subscribe = (
        args: unknown,
      ) => {
        const ctx = args as { contextValue?: unknown };
        subscribedContext = ctx.contextValue;
        return Promise.resolve(
          (async function* () {
            yield { data: { tick: 0 } };
          })(),
        );
      };
      const service = makeService(runtime);
      const principal = { id: 'carol' };
      const tenant = { id: 'acme' };
      const connection: GraphqlConnectionInfo = {
        id: 'c1',
        headers: new Headers(),
        query: {},
        data: new Map<string, unknown>([
          ['user', principal],
          ['tenant', tenant],
        ]),
      };

      await service.subscribe({ query: 'subscription { tick }' }, { connection });

      const ctx = subscribedContext as { user?: unknown; tenant?: unknown };
      expect(ctx.user).toEqual(principal);
      expect(ctx.tenant).toEqual(tenant);
    });

    it('X6-6: the HTTP context carries requestContext and omits connection', async () => {
      let subscribedContext: unknown;
      const runtime = createSubscribeRuntime({ operation: 'query' });
      (runtime as unknown as { execute: (args: unknown) => Promise<unknown> }).execute = (
        args: unknown,
      ) => {
        const ctx = args as { contextValue?: unknown };
        subscribedContext = ctx.contextValue;
        return Promise.resolve({ data: { hello: 'world' } });
      };
      const service = makeService(runtime);
      const requestContext = {
        services: mockServiceRegistry,
        request: { url: 'http://test.com' },
      } as never;

      await service.execute({ query: '{ hello }' }, requestContext);

      const ctx = subscribedContext as {
        services: unknown;
        requestContext?: unknown;
        connection?: unknown;
      };
      expect(ctx.requestContext).toBe(requestContext);
      expect('connection' in ctx).toBe(false);
    });

    it('falls back to the plugin registry when neither requestContext nor connection is supplied', async () => {
      let subscribedContext: unknown;
      const runtime = createSubscribeRuntime({ operation: 'query' });
      (runtime as unknown as { execute: (args: unknown) => Promise<unknown> }).execute = (
        args: unknown,
      ) => {
        const ctx = args as { contextValue?: unknown };
        subscribedContext = ctx.contextValue;
        return Promise.resolve({ data: { hello: 'world' } });
      };
      const service = makeService(runtime);

      await service.subscribe({ query: '{ hello }' });

      // NOT `{}`: `subscribe()` takes its context optionally, so a server-side
      // call passing only `params` lands here, and `DefaultGraphqlContext.services`
      // is typed `IServiceRegistry` so a resolver may call `.get()` without a
      // cast. Handing out `{}` made that call throw a masked `TypeError`.
      expect((subscribedContext as { services: unknown }).services).toBe(mockServiceRegistry);
    });

    // C4 regression: HTTP path must use requestContext.services, not the plugin registry.
    it('uses requestContext.services on the HTTP path (C4)', async () => {
      let subscribedContext: unknown;
      const requestServices = { 'request-scoped': true };
      const runtime = createSubscribeRuntime({ operation: 'query' });
      (runtime as unknown as { execute: (args: unknown) => Promise<unknown> }).execute = (
        args: unknown,
      ) => {
        const ctx = args as { contextValue?: unknown };
        subscribedContext = ctx.contextValue;
        return Promise.resolve({ data: { hello: 'world' } });
      };
      const service = makeService(runtime);

      const requestContext = {
        services: requestServices,
        request: { url: 'http://test.com' },
      } as never;

      await service.execute({ query: '{ hello }' }, requestContext);

      const ctx = subscribedContext as { services: unknown };
      // C4: HTTP path must hand resolvers the REQUEST-SCOPED services, not the plugin registry.
      expect(ctx.services).toBe(requestServices);
      expect(ctx.services).not.toBe(mockServiceRegistry);
    });

    it('honors a non-default maskInternalErrors identically to execute', async () => {
      const runtime = createSubscribeRuntime({ operation: 'query', parseThrows: true });
      const service = new GraphqlService(runtime, createFakeSchema(), {
        serviceRegistry: mockServiceRegistry,
        endpoint: '/graphql',
        documentCacheSize: 100,
        maxDepth: 10,
        introspection: true,
        maskInternalErrors: true,
      });
      const outcome = await service.subscribe({ query: '{ bad' });
      expect(outcome.kind).toBe('error');
    });
  });
});
