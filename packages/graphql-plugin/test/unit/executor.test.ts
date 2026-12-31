/**
 * Tests for execution/executor.ts
 *
 * Exercises the `checkOperation` operation-kind guard across both transport
 * arms (`'http'` and `'stream'`) and the `executeGraphql` pipeline.
 */

import { describe, expect, it } from 'vitest';
import {
  checkOperation,
  codedError,
  executeGraphql,
  toInternalError,
  toParseError,
} from '../../src/execution/executor.ts';
import { isExposable } from '../../src/security/mask-errors.ts';
import { DocumentCache } from '../../src/execution/document-cache.ts';
import type {
  GraphqlDefinitionNodeLike,
  GraphqlDocumentNodeLike,
  GraphqlRuntime,
  GraphqlSchemaLike,
} from '../../src/interfaces/graphql-runtime.ts';

/** Build a fake runtime with a controllable operation AST and parse/validate. */
function createRuntime(
  opts: {
    operation?: { operation: string } | null;
    /** When set, the SECOND `getOperationAST` call returns this (null included). */
    operationSecond?: { operation: string } | null;
    parseThrows?: boolean;
    validationErrors?: unknown[];
  } = {},
): GraphqlRuntime {
  let astCallCount = 0;
  return {
    parse: (_src: string) => {
      if (opts.parseThrows) throw new Error('syntax error');
      return { kind: 'Document', definitions: [] } as unknown as GraphqlDocumentNodeLike;
    },
    validate: () => (opts.validationErrors ?? []) as never,
    execute: () => Promise.resolve({ data: { ok: true } }),
    subscribe: () => Promise.resolve({ data: {} }),
    buildSchema: (_src: string) => ({}) as unknown as GraphqlSchemaLike,
    validateSchema: () => [],
    getOperationAST: () => {
      astCallCount++;
      if (astCallCount === 1) return (opts.operation ?? null) as GraphqlDefinitionNodeLike;
      // Distinguish "not provided" from "explicitly null": `null ?? x` would
      // otherwise coalesce back to `operation`.
      return (
        opts.operationSecond !== undefined ? opts.operationSecond : (opts.operation ?? null)
      ) as GraphqlDefinitionNodeLike;
    },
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

describe('codedError', () => {
  it('builds a coded error that serializes to {message,extensions:{code}}', () => {
    const err = codedError('nope', 'NOPE_CODE');
    expect(err.message).toBe('nope');
    expect(err.extensions).toEqual({ code: 'NOPE_CODE' });
    expect(err.toJSON()).toEqual({ message: 'nope', extensions: { code: 'NOPE_CODE' } });
  });
});

describe('toParseError', () => {
  it('passes through a graphql error message and locations, with the parse code', () => {
    const err = toParseError({
      message: 'Syntax Error: unexpected `}`',
      locations: [{ line: 1, column: 2 }],
    });
    expect(err.message).toBe('Syntax Error: unexpected `}`');
    expect(err.locations).toEqual([{ line: 1, column: 2 }]);
    expect(err.extensions).toEqual({ code: 'GRAPHQL_PARSE_FAILED' });
    expect(err.toJSON()).toEqual({
      message: 'Syntax Error: unexpected `}`',
      locations: [{ line: 1, column: 2 }],
      extensions: { code: 'GRAPHQL_PARSE_FAILED' },
    });
  });

  it('substitutes a default message when none is present', () => {
    const err = toParseError({ message: '' });
    expect(err.message).toBe('Parse error');
    expect(err.toJSON()).toEqual({
      message: 'Parse error',
      extensions: { code: 'GRAPHQL_PARSE_FAILED' },
    });
  });

  it('substitutes a default message for a non-error throw', () => {
    const err = toParseError('a bare string');
    expect(err.message).toBe('Parse error');
  });
});

describe('checkOperation', () => {
  it('refuses an unresolvable operation (OPERATION_RESOLUTION_FAILED)', () => {
    const runtime = createRuntime({ operation: null });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, { transport: 'http' });
    expect(check.refused).not.toBeNull();
    expect(check.refused?.status).toBe(400);
    expect(check.refused?.executed).toBe(false);
    const errors = check.refused?.result.errors ?? [];
    expect(errors[0]?.extensions?.code).toBe('OPERATION_RESOLUTION_FAILED');
  });

  it('http arm refuses a subscription (SUBSCRIPTIONS_NOT_SUPPORTED_OVER_HTTP)', () => {
    const runtime = createRuntime({ operation: { operation: 'subscription' } });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, { transport: 'http' });
    expect(check.refused?.status).toBe(400);
    expect(check.refused?.executed).toBe(false);
    expect(check.refused?.result.errors?.[0]?.extensions?.code).toBe(
      'SUBSCRIPTIONS_NOT_SUPPORTED_OVER_HTTP',
    );
  });

  it('http arm refuses a mutation over GET (METHOD_NOT_ALLOWED, 405)', () => {
    const runtime = createRuntime({ operation: { operation: 'mutation' } });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, {
      transport: 'http',
      method: 'GET',
    });
    expect(check.refused?.status).toBe(405);
    expect(check.refused?.executed).toBe(false);
    expect(check.refused?.result.errors?.[0]?.extensions?.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('http arm allows a query and reports its kind', () => {
    const runtime = createRuntime({ operation: { operation: 'query' } });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, { transport: 'http' });
    expect(check.refused).toBeNull();
    expect(check.refused === null ? check.operation : null).toBe('query');
  });

  it('http arm allows a mutation over POST and reports its kind', () => {
    const runtime = createRuntime({ operation: { operation: 'mutation' } });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, {
      transport: 'http',
      method: 'POST',
    });
    expect(check.refused).toBeNull();
    expect(check.refused === null ? check.operation : null).toBe('mutation');
  });

  it('stream arm allows a subscription and reports its kind', () => {
    const runtime = createRuntime({ operation: { operation: 'subscription' } });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, { transport: 'stream' });
    expect(check.refused).toBeNull();
    // The kind is what lets `subscribeGraphql` dispatch without a second
    // `getOperationAST` walk.
    expect(check.refused === null ? check.operation : null).toBe('subscription');
  });

  // A GET is what a cross-site top-level navigation sends, with SameSite=Lax
  // cookies, so the SSE `GET <path>/stream` must refuse a mutation too.
  it('stream arm refuses a mutation over GET with 405', () => {
    const runtime = createRuntime({ operation: { operation: 'mutation' } });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, {
      transport: 'stream',
      method: 'GET',
    });
    expect(check.refused?.status).toBe(405);
    expect(check.refused?.result.errors?.[0]?.extensions?.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('stream arm runs a mutation over POST and with no method', () => {
    const runtime = createRuntime({ operation: { operation: 'mutation' } });
    for (const method of ['POST', undefined] as const) {
      const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, {
        transport: 'stream',
        ...(method !== undefined && { method }),
      });
      expect(check.refused).toBeNull();
    }
  });

  it('stream arm does not refuse a subscription over GET', () => {
    const runtime = createRuntime({ operation: { operation: 'subscription' } });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, {
      transport: 'stream',
      method: 'GET',
    });
    expect(check.refused).toBeNull();
  });

  it('defaults an operation with no explicit kind to `query`', () => {
    const runtime = createRuntime({ operation: {} as { operation: string } });
    const check = checkOperation(runtime, {} as GraphqlDocumentNodeLike, { transport: 'http' });
    expect(check.refused).toBeNull();
    expect(check.refused === null ? check.operation : null).toBe('query');
  });

  it('passes operationName through to getOperationAST only when non-empty', () => {
    let seenName: unknown = 'untouched';
    const runtime = {
      getOperationAST: (_d: unknown, name: unknown) => {
        seenName = name;
        return { operation: 'query' };
      },
    } as unknown as GraphqlRuntime;
    checkOperation(runtime, {} as GraphqlDocumentNodeLike, {
      transport: 'http',
      operationName: 'MyQuery',
    });
    expect(seenName).toBe('MyQuery');

    checkOperation(runtime, {} as GraphqlDocumentNodeLike, {
      transport: 'http',
      operationName: '',
    });
    expect(seenName).toBeUndefined();
  });
});

describe('executeGraphql', () => {
  it('returns a 400 parse-error outcome when the query does not parse', async () => {
    const runtime = createRuntime({ parseThrows: true, operation: { operation: 'query' } });
    const cache = new DocumentCache(10);
    const outcome = await executeGraphql('{ x }', {
      schema: {} as GraphqlSchemaLike,
      runtime,
      documentCache: cache,
      validationRules: [],
    });
    expect(outcome.status).toBe(400);
    expect(outcome.executed).toBe(false);
    expect(outcome.result.errors).toBeDefined();
  });

  it('passes { maxTokens } to the parser when the limit is positive', async () => {
    const parseCalls: unknown[][] = [];
    const runtime: GraphqlRuntime = {
      ...createRuntime({ operation: { operation: 'query' } }),
      parse: (...args: unknown[]) => {
        parseCalls.push(args);
        return { kind: 'Document', definitions: [] } as unknown as GraphqlDocumentNodeLike;
      },
    };
    const outcome = await executeGraphql('{ x }', {
      schema: {} as GraphqlSchemaLike,
      runtime,
      documentCache: new DocumentCache(10),
      validationRules: [],
      maxTokens: 50,
    });
    expect(outcome.status).toBe(200);
    expect(parseCalls).toEqual([['{ x }', { maxLexicalTokens: 50, maxTokens: 50 }]]);
  });

  it('passes no parser options when maxTokens is 0 or omitted', async () => {
    const makeRuntime = (calls: unknown[][]): GraphqlRuntime => ({
      ...createRuntime({ operation: { operation: 'query' } }),
      parse: (...args: unknown[]) => {
        calls.push(args);
        return { kind: 'Document', definitions: [] } as unknown as GraphqlDocumentNodeLike;
      },
    });

    const zeroCalls: unknown[][] = [];
    await executeGraphql('{ x }', {
      schema: {} as GraphqlSchemaLike,
      runtime: makeRuntime(zeroCalls),
      documentCache: new DocumentCache(10),
      validationRules: [],
      maxTokens: 0,
    });

    const omittedCalls: unknown[][] = [];
    await executeGraphql('{ x }', {
      schema: {} as GraphqlSchemaLike,
      runtime: makeRuntime(omittedCalls),
      documentCache: new DocumentCache(10),
      validationRules: [],
    });

    expect(zeroCalls).toHaveLength(1);
    expect(zeroCalls[0]).toHaveLength(1);
    expect(omittedCalls).toHaveLength(1);
    expect(omittedCalls[0]).toHaveLength(1);
  });
});

describe('maxNestingDepth (M143u D10)', () => {
  /** A fake runtime whose `parse` records its arguments. */
  function recordingRuntime(
    calls: unknown[][],
    opts: { operation?: { operation: string } | null } = {},
  ): GraphqlRuntime {
    return {
      ...createRuntime({ operation: opts.operation ?? { operation: 'query' } }),
      parse: (...args: unknown[]) => {
        calls.push(args);
        return { kind: 'Document', definitions: [] } as unknown as GraphqlDocumentNodeLike;
      },
    };
  }

  it('refuses a document over the nesting limit before calling parse', async () => {
    const parseCalls: unknown[][] = [];
    const outcome = await executeGraphql('{ a { b { c { d } } } }', {
      schema: {} as GraphqlSchemaLike,
      runtime: recordingRuntime(parseCalls),
      documentCache: new DocumentCache(10),
      validationRules: [],
      maxNestingDepth: 3,
    });

    expect(outcome.status).toBe(400);
    expect(outcome.executed).toBe(false);
    expect(outcome.result.errors).toHaveLength(1);
    expect(outcome.result.errors?.[0]?.message).toBe('Document nesting exceeds 3 levels');
    expect(parseCalls).toHaveLength(0);
  });

  it('refuses variables nested over the limit before calling parse', async () => {
    const parseCalls: unknown[][] = [];
    const outcome = await executeGraphql('{ a }', {
      schema: {} as GraphqlSchemaLike,
      runtime: recordingRuntime(parseCalls),
      documentCache: new DocumentCache(10),
      validationRules: [],
      maxNestingDepth: 3,
      variableValues: { v: { w: { x: {} } } },
    });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors).toHaveLength(1);
    expect(outcome.result.errors?.[0]?.message).toBe('Variables nesting exceeds 3 levels');
    expect(parseCalls).toHaveLength(0);
  });

  it('checks variables on a cached document too', async () => {
    const parseCalls: unknown[][] = [];
    const options = {
      schema: {} as GraphqlSchemaLike,
      runtime: recordingRuntime(parseCalls),
      documentCache: new DocumentCache(10),
      validationRules: [],
      maxNestingDepth: 3,
    };
    const first = await executeGraphql('{ a }', options);
    expect(first.status).toBe(200);

    const second = await executeGraphql('{ a }', {
      ...options,
      variableValues: { v: { w: { x: {} } } },
    });
    expect(second.result.errors?.[0]?.message).toBe('Variables nesting exceeds 3 levels');
    expect(parseCalls).toHaveLength(1);
  });

  it('does not check variables when maxNestingDepth is 0', async () => {
    const parseCalls: unknown[][] = [];
    const outcome = await executeGraphql('{ a }', {
      schema: {} as GraphqlSchemaLike,
      runtime: recordingRuntime(parseCalls),
      documentCache: new DocumentCache(10),
      validationRules: [],
      maxNestingDepth: 0,
      variableValues: { v: { w: { x: {} } } },
    });

    expect(outcome.status).toBe(200);
  });

  it('calls parse when maxNestingDepth is 0 (the limit is disabled)', async () => {
    const parseCalls: unknown[][] = [];
    const outcome = await executeGraphql('{ a { b { c { d } } } }', {
      schema: {} as GraphqlSchemaLike,
      runtime: recordingRuntime(parseCalls),
      documentCache: new DocumentCache(10),
      validationRules: [],
      maxNestingDepth: 0,
    });

    expect(outcome.status).toBe(200);
    expect(parseCalls).toHaveLength(1);
  });

  it('treats a RangeError whose message is not a string as an ordinary parse failure', async () => {
    const odd = new RangeError('x');
    Object.defineProperty(odd, 'message', { value: 42 });
    const runtime = {
      ...createRuntime({ operation: { operation: 'query' } }),
      parse: () => {
        throw odd;
      },
    } as unknown as GraphqlRuntime;
    const outcome = await executeGraphql('{ x }', {
      schema: {} as GraphqlSchemaLike,
      runtime,
      documentCache: new DocumentCache(10),
      validationRules: [],
    });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors?.[0]?.message).not.toBe('Document is too complex to process');
  });

  it('answers a RangeError from parse with the fixed client error', async () => {
    const runtime = {
      ...createRuntime({ operation: { operation: 'query' } }),
      parse: () => {
        throw new RangeError('Maximum call stack size exceeded');
      },
    } as unknown as GraphqlRuntime;
    const outcome = await executeGraphql('{ x }', {
      schema: {} as GraphqlSchemaLike,
      runtime,
      documentCache: new DocumentCache(10),
      validationRules: [],
    });

    expect(outcome.status).toBe(400);
    expect(outcome.result.errors).toHaveLength(1);
    expect(outcome.result.errors?.[0]?.message).toBe('Document is too complex to process');
    expect(JSON.stringify(outcome.result.errors?.[0]?.toJSON())).not.toContain(
      'Maximum call stack',
    );
  });

  it('keeps the existing parse-error message for a non-RangeError throw', async () => {
    const runtime = createRuntime({ parseThrows: true, operation: { operation: 'query' } });
    const outcome = await executeGraphql('{ x }', {
      schema: {} as GraphqlSchemaLike,
      runtime,
      documentCache: new DocumentCache(10),
      validationRules: [],
    });

    expect(outcome.result.errors?.[0]?.message).toBe('syntax error');
  });

  it('answers a RangeError from validate with the fixed error and does not cache it', async () => {
    let validateCalls = 0;
    const runtime = {
      ...createRuntime({ operation: { operation: 'query' } }),
      validate: () => {
        validateCalls += 1;
        throw new RangeError('Maximum call stack size exceeded');
      },
    } as unknown as GraphqlRuntime;
    const cache = new DocumentCache(10);
    const options = {
      schema: {} as GraphqlSchemaLike,
      runtime,
      documentCache: cache,
      validationRules: [],
    };

    const first = await executeGraphql('{ x }', options);
    expect(first.result.errors?.[0]?.message).toBe('Document is too complex to process');
    expect(cache.size).toBe(0);

    // The failure was not cached: a second call validates again.
    const second = await executeGraphql('{ x }', options);
    expect(second.result.errors?.[0]?.message).toBe('Document is too complex to process');
    expect(validateCalls).toBe(2);
  });

  it('re-throws a RangeError from validate that is not a stack overflow', async () => {
    // An application rule's own bug (here `new Date(NaN).toISOString()`) must
    // reach the handler's error log, not be answered as "too complex".
    const runtime = {
      ...createRuntime({ operation: { operation: 'query' } }),
      validate: () => {
        throw new RangeError('Invalid time value');
      },
    } as unknown as GraphqlRuntime;

    await expect(
      executeGraphql('{ x }', {
        schema: {} as GraphqlSchemaLike,
        runtime,
        documentCache: new DocumentCache(10),
        validationRules: [],
      }),
    ).rejects.toThrow('Invalid time value');
  });

  it('answers a parse RangeError that is not a stack overflow with its parse-error message', async () => {
    const runtime = {
      ...createRuntime({ operation: { operation: 'query' } }),
      parse: () => {
        throw new RangeError('Invalid array length');
      },
    } as unknown as GraphqlRuntime;

    const outcome = await executeGraphql('{ x }', {
      schema: {} as GraphqlSchemaLike,
      runtime,
      documentCache: new DocumentCache(10),
      validationRules: [],
    });

    expect(outcome.result.errors?.[0]?.message).toBe('Invalid array length');
  });

  it('re-throws a non-RangeError from validate unchanged', async () => {
    const runtime = {
      ...createRuntime({ operation: { operation: 'query' } }),
      validate: () => {
        throw new TypeError('x');
      },
    } as unknown as GraphqlRuntime;

    await expect(
      executeGraphql('{ x }', {
        schema: {} as GraphqlSchemaLike,
        runtime,
        documentCache: new DocumentCache(10),
        validationRules: [],
      }),
    ).rejects.toThrow('x');
  });
});

describe('toInternalError', () => {
  it('preserves the message and keeps originalError so masking applies', () => {
    const cause = new Error('connection string leaked');
    const err = toInternalError(cause);
    expect(err.message).toBe('connection string leaked');
    // `originalError` is the whole point: it is what makes `isExposable`
    // report false, so a throw escaping execute/subscribe is masked rather
    // than reaching the client verbatim.
    expect(err.originalError).toBe(cause);
    expect(isExposable(err)).toBe(false);
  });

  it('wraps a non-Error throw', () => {
    const err = toInternalError('string-thrown');
    expect(err.message).toBe('string-thrown');
    expect(err.originalError).toBeInstanceOf(Error);
    expect(isExposable(err)).toBe(false);
  });

  it('wraps a thrown value that cannot become text or be inspected', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const thrown of [Object.create(null), proxy]) {
      const err = toInternalError(thrown);
      expect(err.originalError).toBeInstanceOf(Error);
      expect(isExposable(err)).toBe(false);
    }
  });

  it('gives a general message when the message of an Error is no text or cannot be read', () => {
    const noText = Object.assign(new Error('x'), { message: undefined });
    const unreadable = Object.defineProperty(new Error('x'), 'message', {
      get: () => {
        throw new Error('no message');
      },
    });
    for (const thrown of [noText, unreadable]) {
      expect(toInternalError(thrown).message).toBe('Internal server error');
    }
  });

  it('falls back to a generic message for an empty-message Error', () => {
    const err = toInternalError(new Error(''));
    expect(err.message).toBe('Internal server error');
    expect(err.toJSON()).toEqual({ message: 'Internal server error' });
  });
});
