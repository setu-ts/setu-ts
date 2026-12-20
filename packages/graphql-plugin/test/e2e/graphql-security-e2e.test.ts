/**
 * End-to-end tests for GraphQL plugin security features.
 *
 * These tests exercise the production-default path for:
 * - Depth limit enforcement (maxDepth)
 * - Error masking (maskInternalErrors)
 */

import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { GraphqlPlugin } from '../../src/index.ts';
import { describe, expect, it } from 'vitest';

describe('GraphQL security', () => {
  describe('depth limit', () => {
    it('rejects queries exceeding maxDepth with 200 under JSON media type', async () => {
      const typeDefs = `
        type Query {
          nested: Nested
        }
        type Nested {
          level1: Nested
          value: String
        }
      `;
      const resolvers = {
        Query: {
          nested: () => ({ level1: { level1: { value: 'deep' } } }),
        },
        Nested: {
          level1: () => ({ value: 'nested' }),
          value: () => 'nested',
        },
      };

      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, maxDepth: 2 })],
      });

      await app.start({ port: 0 });

      // Query with depth 3: nested { level1 { level1 { value } } }
      const deepQuery = '{ nested { level1 { level1 { value } } } }';
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: deepQuery }),
      });
      const json = (await res.json()) as { errors?: Array<{ message?: string }>; data?: unknown };

      // Under JSON media type, validation errors (including depth limit) return 200 (B1 watershed)
      expect(res.statusCode).toBe(200);
      expect(json.errors?.[0]?.message?.includes('too deep')).toBe(true);

      await app.stop();
    });

    it('rejects queries exceeding maxDepth with 400 under graphql-response media type', async () => {
      const typeDefs = `
        type Query {
          nested: Nested
        }
        type Nested {
          level1: Nested
          value: String
        }
      `;
      const resolvers = {
        Query: {
          nested: () => ({ level1: { level1: { value: 'deep' } } }),
        },
        Nested: {
          level1: () => ({ value: 'nested' }),
          value: () => 'nested',
        },
      };

      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, maxDepth: 2 })],
      });

      await app.start({ port: 0 });

      // Query with depth 3: nested { level1 { level1 { value } } }
      const deepQuery = '{ nested { level1 { level1 { value } } } }';
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({ query: deepQuery }),
      });
      const json = (await res.json()) as { errors?: Array<{ message?: string }>; data?: unknown };

      // Under graphql-response media type, validation errors return 400
      expect(res.statusCode).toBe(400);
      expect(json.errors?.[0]?.message?.includes('too deep')).toBe(true);

      await app.stop();
    });

    it('allows queries within maxDepth with 200', async () => {
      const typeDefs = `
        type Query {
          nested: Nested
        }
        type Nested {
          level1: String
        }
      `;
      const resolvers = {
        Query: {
          nested: () => ({ level1: 'nested' }),
        },
      };

      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, maxDepth: 2 })],
      });

      await app.start({ port: 0 });

      const shallowQuery = '{ nested { level1 } }';
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: shallowQuery }),
      });
      const json = (await res.json()) as {
        errors?: unknown;
        data?: { nested?: { level1?: string } };
      };

      expect(res.statusCode).toBe(200);
      expect(json.data?.nested?.level1).toBe('nested');

      await app.stop();
    });
  });

  describe('depth limit through fragments', () => {
    const typeDefs = `
      type Query {
        root: Node
      }
      type Node {
        child: Node
        id: ID
      }
    `;

    // The seven-chained-fragment spelling of the inline form:
    // `{ root { child { … { id } } } }` — root + 7 children + id = depth 9.
    const chainedQuery = `
      query { root { ...A } }
      fragment A on Node { child { ...B } }
      fragment B on Node { child { ...C } }
      fragment C on Node { child { ...D } }
      fragment D on Node { child { ...E } }
      fragment E on Node { child { ...F } }
      fragment F on Node { child { ...G } }
      fragment G on Node { child { id } }
    `;

    it('refuses a query nested through seven chained fragments and runs no resolver', async () => {
      let rootCalls = 0;
      let childCalls = 0;
      let idCalls = 0;
      const resolvers = {
        Query: {
          root: () => {
            rootCalls++;
            return { id: 'root' };
          },
        },
        Node: {
          child: () => {
            childCalls++;
            return { id: 'child' };
          },
          id: () => {
            idCalls++;
            return 'id';
          },
        },
      };

      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, maxDepth: 3 })],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: chainedQuery }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }> };

        expect(json.errors?.[0]?.message?.includes('too deep')).toBe(true);
        // The depth rule fires in validation, before execution — no resolver ran.
        expect(rootCalls).toBe(0);
        expect(childCalls).toBe(0);
        expect(idCalls).toBe(0);
      } finally {
        await app.stop();
      }
    });

    it('answers a 2,000-fragment chain with the token limit off with the too-deep error, not a 500', async () => {
      // 2,000 overflows the old recursive depth walk but stays inside the call
      // stack of graphql's own recursive NoFragmentCycles rule, which the full
      // validation pass still runs. At 5,000 both rules overflow in the request
      // context, so the depth error can never be produced there. The token
      // limit is disabled here because at its default this document would be
      // refused at parse — this test measures the DEPTH walk.
      const fragments = Array.from({ length: 2000 }, (_, i) =>
        i === 1999
          ? `fragment F${i} on Node { child { id } }`
          : `fragment F${i} on Node { child { ...F${i + 1} } }`,
      ).join('\n');
      const query = `query { root { ...F0 } }\n${fragments}`;

      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers: {}, maxTokens: 0 })],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }> };

        // Validation rejected it normally (JSON media type reports 200); a stack
        // overflow would instead surface as a masked 500.
        expect(res.statusCode).toBe(200);
        expect(json.errors?.[0]?.message?.includes('Query is too deep')).toBe(true);
      } finally {
        await app.stop();
      }
    });

    it('serves the default introspection query, whose introspection fields are not depth-counted', async () => {
      const { getIntrospectionQuery } = await import('graphql');

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs: 'type Query { hello: String }', resolvers: {} }),
        ],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: getIntrospectionQuery() }),
        });
        const json = (await res.json()) as { data?: { __schema?: unknown }; errors?: unknown };

        expect(json.errors).toBeUndefined();
        expect(json.data?.__schema).toBeDefined();
      } finally {
        await app.stop();
      }
    });
  });

  describe('token limit (D9)', () => {
    const typeDefs = `
      type Query {
        root: Node
      }
      type Node {
        child: Node
        id: ID
      }
    `;

    /**
     * A 2,000-fragment chain: `root { ...F0 }`, F<i> selecting `child {
     * ...F<i+1> }`, the last selecting `child { id }`. About 22,000 tokens,
     * over the 15,000 default.
     */
    function fragmentChain(length: number): string {
      const fragments = Array.from({ length }, (_, i) =>
        i === length - 1
          ? `fragment F${i} on Node { child { id } }`
          : `fragment F${i} on Node { child { ...F${i + 1} } }`,
      ).join('\n');
      return `query { root { ...F0 } }\n${fragments}`;
    }

    it('counts a 2,000-fragment chain without overflowing, answering 400 not 500', async () => {
      let resolverCalls = 0;
      const resolvers = {
        Query: {
          root: () => {
            resolverCalls += 1;
            return { id: 'root' };
          },
        },
        Node: {
          child: () => {
            resolverCalls += 1;
            return { id: 'child' };
          },
          id: () => {
            resolverCalls += 1;
            return 'id';
          },
        },
      };
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          // The token limit is off so the document reaches validation; the
          // maxNodes counter is what the old recursive walk overflowed.
          // The depth limit is off too, so only the node counter can refuse it.
          GraphqlPlugin({ typeDefs, resolvers, maxNodes: 500, maxTokens: 0, maxDepth: 0 }),
        ],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: {
            'content-type': 'application/json',
            accept: 'application/graphql-response+json',
          },
          body: JSON.stringify({ query: fragmentChain(2000) }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }> };

        // The old recursive counter overflowed the call stack here, which threw
        // out of validation and answered 500. A normal validation error is 400
        // under the strict media type.
        expect(res.statusCode).toBe(400);
        expect(json.errors?.length ?? 0).toBeGreaterThan(0);
        expect(json.errors?.[0]?.message).toMatch(/Maximum node count/);
        expect(resolverCalls).toBe(0);
      } finally {
        await app.stop();
      }
    });

    it('refuses a document over 15,000 tokens at the defaults with a 400 parse error', async () => {
      let resolverCalls = 0;
      const resolvers = {
        Query: {
          root: () => {
            resolverCalls += 1;
            return { id: 'root' };
          },
        },
        Node: {
          child: () => {
            resolverCalls += 1;
            return { id: 'child' };
          },
          id: () => {
            resolverCalls += 1;
            return 'id';
          },
        },
      };
      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers })],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: {
            'content-type': 'application/json',
            accept: 'application/graphql-response+json',
          },
          body: JSON.stringify({ query: fragmentChain(2000) }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }> };

        // The parser refuses it before validation runs, so no resolver can have
        // run and the error is the ordinary 400 parse error.
        expect(res.statusCode).toBe(400);
        expect(json.errors?.[0]?.message).toMatch(/tokens/);
        expect(resolverCalls).toBe(0);
      } finally {
        await app.stop();
      }
    });

    it('serves the standard introspection query within the default token budget', async () => {
      const { getIntrospectionQuery } = await import('graphql');

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs: 'type Query { hello: String }', resolvers: {} }),
        ],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: getIntrospectionQuery() }),
        });
        const json = (await res.json()) as { data?: { __schema?: unknown }; errors?: unknown };

        expect(res.statusCode).toBe(200);
        expect(json.errors).toBeUndefined();
        expect(json.data?.__schema).toBeDefined();
      } finally {
        await app.stop();
      }
    });
  });

  describe('nesting limit and stack-overflow guard (D10)', () => {
    const typeDefs = `
      type Query {
        root: Node
      }
      type Node {
        child: Node
        id: ID
      }
    `;

    /** `root { child { child { … id } } }` with `levels` child levels. */
    function nestedSelection(levels: number): string {
      return `root { ${'child { '.repeat(levels)}id${' }'.repeat(levels)} }`;
    }

    it('refuses two 1,000-level copies at the defaults with the nesting error, not a 500', async () => {
      const query = `{ ${nestedSelection(1000)} ${nestedSelection(1000)} }`;
      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers: {} })],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }> };

        expect(res.statusCode).not.toBe(500);
        expect(json.errors).toHaveLength(1);
        expect(json.errors?.[0]?.message).toBe('Document nesting exceeds 200 levels');
      } finally {
        await app.stop();
      }
    });

    it('with the nesting limit off, never returns a 500 or the engine stack message', async () => {
      const query = `{ ${nestedSelection(1000)} ${nestedSelection(1000)} }`;
      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers: {}, maxNestingDepth: 0 })],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query }),
        });
        const text = res.body ?? '';

        expect(res.statusCode).not.toBe(500);
        expect(text).not.toContain('Maximum call stack');
        // `0` really turned the nesting check off: the default would answer this.
        expect(text).not.toContain('Document nesting exceeds');
      } finally {
        await app.stop();
      }
    });

    it('answers a real parser stack overflow with the fixed error when both limits are off', async () => {
      // graphql's parser recurses per nesting level; with no token or nesting
      // bound, 20,000 levels exhaust the call stack inside the real parse.
      const query = `{ ${nestedSelection(20_000)} }`;
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs, resolvers: {}, maxNestingDepth: 0, maxTokens: 0 }),
        ],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }> };

        expect(res.statusCode).not.toBe(500);
        expect(json.errors?.[0]?.message).toBe('Document is too complex to process');
      } finally {
        await app.stop();
      }
    });

    it('does not refuse a 150-level nesting for nesting at the defaults', async () => {
      const query = `{ ${nestedSelection(150)} }`;
      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers: {} })],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }> };

        // 152 open braces is under the default 200, so the nesting check passes;
        // `maxDepth` (default 10) may still refuse it, which is a different error.
        expect(res.statusCode).not.toBe(500);
        const messages = (json.errors ?? []).map((error) => error.message ?? '');
        expect(messages.some((message) => message.includes('Document nesting exceeds'))).toBe(
          false,
        );
      } finally {
        await app.stop();
      }
    });
  });

  describe('nested variables (D10)', () => {
    const typeDefs = `
      input Filter {
        and: [Filter!]
        id: ID
      }
      type Query {
        count(filter: Filter): Int
      }
    `;
    const query = 'query ($f: Filter) { count(filter: $f) }';

    /** `{ and: [ { and: [ … ] } ] }` with `levels` levels. */
    function nestedFilter(levels: number): Record<string, unknown> {
      let value: Record<string, unknown> = { id: '1' };
      for (let i = 0; i < levels; i++) value = { and: [value] };
      return value;
    }

    /**
     * The same value as `nestedFilter` written as JSON text: building it as a
     * string keeps the test's own `JSON.stringify` (itself recursive) out of
     * the depths the server is being probed at.
     */
    function nestedFilterJson(levels: number): string {
      return `${'{"and":['.repeat(levels)}{"id":"1"}${']}'.repeat(levels)}`;
    }

    async function send(
      options: Record<string, unknown>,
      variables: Record<string, unknown> | string,
    ): Promise<{ status: number; text: string }> {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs, resolvers: { Query: { count: () => 1 } }, ...options }),
        ],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body:
            typeof variables === 'string'
              ? `{"query":${JSON.stringify(query)},"variables":{"f":${variables}}}`
              : JSON.stringify({ query, variables }),
        });
        return { status: res.statusCode, text: res.body ?? '' };
      } finally {
        await app.stop();
      }
    }

    it('refuses 2,000-level variables at the defaults with the nesting error', async () => {
      const { status, text } = await send({}, { f: nestedFilter(2000) });
      expect(status).not.toBe(500);
      expect(text).toContain('Variables nesting exceeds 200 levels');
    });

    it('never shows the engine stack message when the nesting limit is off', async () => {
      // 20,000 levels overflow graphql's coercion on Node and on Bun; the
      // masked internal error proves the overflow happened and was hidden.
      const { status, text } = await send({ maxNestingDepth: 0 }, nestedFilterJson(20_000));
      expect(status).not.toBe(500);
      expect(text).not.toContain('Maximum call stack');
      expect(text).toContain('Internal server error');
    });

    it('serves shallow nested variables at the defaults', async () => {
      const { status, text } = await send({}, { f: nestedFilter(20) });
      expect(status).toBe(200);
      expect(text).toContain('"count":1');
    });
  });

  describe('error masking', () => {
    it('masks internal errors when maskInternalErrors=true', async () => {
      const typeDefs = `
        type Query {
          error: String
        }
      `;
      const resolvers = {
        Query: {
          error: () => {
            throw new Error('Internal server details');
          },
        },
      };

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs, resolvers, maskInternalErrors: true }),
        ],
      });

      await app.start({ port: 0 });

      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ error }' }),
      });
      const json = (await res.json()) as { errors?: Array<{ message?: string }>; data?: unknown };

      expect(json.errors?.[0]?.message).toBe('Internal server error');

      await app.stop();
    });

    it.each([
      [
        'an Error carrying a path array',
        () =>
          Object.assign(new Error('cannot reach postgres://u:canary-pw@db/app'), {
            path: ['error'],
          }),
      ],
      [
        'a revoked Proxy',
        () => {
          const { proxy, revoke } = Proxy.revocable({}, {});
          revoke();
          return proxy;
        },
      ],
    ])('masks %s thrown by a resolver, at the default', async (_what, make) => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({
            typeDefs: 'type Query { error: String }',
            resolvers: {
              Query: {
                error: () => {
                  throw make();
                },
              },
            },
          }),
        ],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ error }' }),
        });
        const text = res.body ?? '';
        expect(text).toContain('Internal server error');
        expect(text).not.toContain('canary-pw');
        expect(text).not.toContain('revoked');
      } finally {
        await app.stop();
      }
    });

    it('exposes internal errors when maskInternalErrors=false', async () => {
      const typeDefs = `
        type Query {
          error: String
        }
      `;
      const resolvers = {
        Query: {
          error: () => {
            throw new Error('Internal server details');
          },
        },
      };

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs, resolvers, maskInternalErrors: false }),
        ],
      });

      await app.start({ port: 0 });

      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ error }' }),
      });
      const json = (await res.json()) as { errors?: Array<{ message?: string }>; data?: unknown };

      expect(json.errors?.[0]?.message).toBe('Internal server details');

      await app.stop();
    });

    it('masked and unmasked responses differ', async () => {
      const typeDefs = `
        type Query {
          error: String
        }
      `;
      const resolvers = {
        Query: {
          error: () => {
            throw new Error('Internal server details');
          },
        },
      };

      // Test with masking ON
      const appMasked = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs, resolvers, maskInternalErrors: true }),
        ],
      });
      await appMasked.start({ port: 0 });

      const maskedRes = await appMasked.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ error }' }),
      });
      const maskedJson = (await maskedRes.json()) as {
        errors?: Array<{ message?: string }>;
        data?: unknown;
      };
      const maskedMsg = maskedJson.errors?.[0]?.message;

      await appMasked.stop();

      // Test with masking OFF
      const appUnmasked = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs, resolvers, maskInternalErrors: false }),
        ],
      });
      await appUnmasked.start({ port: 0 });

      const unmaskedRes = await appUnmasked.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ error }' }),
      });
      const unmaskedJson = (await unmaskedRes.json()) as {
        errors?: Array<{ message?: string }>;
        data?: unknown;
      };
      const unmaskedMsg = unmaskedJson.errors?.[0]?.message;

      await appUnmasked.stop();

      expect(maskedMsg).toBe('Internal server error');
      expect(unmaskedMsg).toBe('Internal server details');
      expect(maskedMsg).not.toBe(unmaskedMsg);
    });
  });

  // -------------------------------------------------------------------------
  // X32-6 — breadth limit
  // -------------------------------------------------------------------------

  describe('node budget (X32-6)', () => {
    const typeDefs = `
      type Query {
        user: User
      }
      type User {
        id: ID
        name: String
      }
    `;
    const resolvers = {
      Query: { user: () => ({ id: '1', name: 'ada' }) },
    };

    /** 200 aliases of the same field at depth 2 — the X32-6 shape. */
    function aliasBomb(count: number): string {
      const aliases = Array.from({ length: count }, (_, i) => `a${i}: user { id name }`);
      return `{ ${aliases.join(' ')} }`;
    }

    it('refuses an alias bomb through the REAL validator when maxNodes is set', async () => {
      // The unit tests drive the rule directly; only this proves the plugin
      // option reaches `validate()` at all.
      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, maxNodes: 100 })],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: aliasBomb(200) }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }>; data?: unknown };

        // A validation error under the JSON media type is 200 (the B1
        // watershed), same as the depth limiter above.
        expect(res.statusCode).toBe(200);
        expect(json.errors?.[0]?.message).toContain('Maximum node count is 100');
        expect(json.data).toBeUndefined();
      } finally {
        await app.stop();
      }
    });

    it('serves the SAME query when maxNodes is unset — the released default', async () => {
      // Default-off, so no released application starts refusing a document it
      // used to serve. This is the discriminating half.
      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers })],
      });
      await app.start({ port: 0 });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: aliasBomb(200) }),
        });
        const json = (await res.json()) as { errors?: unknown; data?: Record<string, unknown> };

        expect(res.statusCode).toBe(200);
        expect(json.errors).toBeUndefined();
        expect(Object.keys(json.data ?? {})).toHaveLength(200);
      } finally {
        await app.stop();
      }
    });

    it('a bundled document is judged by its LARGEST operation, not the sum', async () => {
      // Qodo review finding: summing refused a document whose SELECTED operation
      // was within budget. Each operation here costs 3 (user + id + name) against
      // a budget of 4; summed they are 6. The sibling `maxDepth` already behaved
      // per-operation, so the two limiters disagreed about what a "query" is.
      const bundled = `
        query A { user { id name } }
        query B { user { id name } }
      `;
      const app = createApplication({
        plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, maxNodes: 4 })],
      });
      await app.start({ port: 0 });
      try {
        for (const operationName of ['A', 'B']) {
          const res = await app.inject({
            method: 'POST',
            url: '/graphql',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: bundled, operationName }),
          });
          const json = (await res.json()) as { errors?: unknown; data?: unknown };
          expect(json.errors).toBeUndefined();
          expect(json.data).toBeDefined();
        }

        // The bound still binds: an operation that alone exceeds the budget is
        // refused whichever operation the caller selects, which is the policy —
        // no operation in the document may exceed it.
        const withBig = `
          query Small { user { id } }
          query Big { ${Array.from({ length: 10 }, (_, i) => `a${i}: user { id name }`).join(' ')} }
        `;
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: withBig, operationName: 'Small' }),
        });
        const json = (await res.json()) as { errors?: Array<{ message?: string }> };
        expect(json.errors?.[0]?.message).toContain('Maximum node count is 4');
      } finally {
        await app.stop();
      }
    });

    it('depth and breadth are independent limits', async () => {
      // A narrow query well within `maxNodes` is served, and a wide one within
      // `maxDepth` is refused — so neither limiter is standing in for the other.
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          GraphqlPlugin({ typeDefs, resolvers, maxDepth: 10, maxNodes: 10 }),
        ],
      });
      await app.start({ port: 0 });
      try {
        const narrow = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ user { id name } }' }),
        });
        const narrowJson = (await narrow.json()) as { data?: unknown; errors?: unknown };
        expect(narrowJson.errors).toBeUndefined();
        expect(narrowJson.data).toBeDefined();

        const wide = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: aliasBomb(20) }),
        });
        const wideJson = (await wide.json()) as { errors?: Array<{ message?: string }> };
        expect(wideJson.errors?.[0]?.message).toContain('Maximum node count is 10');
      } finally {
        await app.stop();
      }
    });
  });
});
