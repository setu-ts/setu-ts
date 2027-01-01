/* eslint-disable require-await */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, none, ok, PLUGIN_PRIORITY, some } from '../../src/index.ts';
import type {
  IScheduler,
  RetryOptions,
  ScheduledJob,
  ScheduleOptions,
  SchedulerBackoff,
  SchedulerJobHandler,
} from '../../src/index.ts';
import type {
  ISpan,
  ITelemetryService,
  SpanAttributeValue,
  SpanKind,
  SpanOptions,
  SpanStatus,
} from '../../src/index.ts';
import type {
  HttpStatusHint,
  ProblemTypeInit,
  RouteSchema,
  RouteSecurityMetadata,
  SecurityRequirement,
} from '../../src/index.ts';
import {
  HTTP_STATUS_HINT,
  httpStatusHintOf,
  SECURITY_METADATA,
  securityMetadataOf,
  withHttpStatusHint,
  withSecurityMetadata,
} from '../../src/index.ts';
import type {
  BackoffStrategy,
  BulkheadPolicy,
  CircuitBreakerPolicy,
  CircuitState,
  HardenedCall,
  ICircuitBreaker,
  IResiliencePolicy,
  IResilienceService,
  ResilientCall,
  RetryPolicy,
  WrapOptions,
} from '../../src/index.ts';
import type {
  AuthorizationCoverage,
  AuthorizationDecisionObservation,
  AuthorizationDecisionReason,
  AuthorizationDecisionStep,
  AuthorizationDiagnosticsBatch,
  AuthorizationSourceState,
  IAuthorizationDiagnosticsSource,
  ITraceDiagnosticsSource,
  TraceCoverage,
  TraceDiagnosticsBatch,
  TraceInstrumentationKind,
  TraceLinkRelationship,
  TraceObservation,
  TraceOutcome,
  TraceParentVisibility,
  TraceSamplerDescription,
  TraceSourceState,
} from '../../src/index.ts';

describe('@setu-ts/common barrel', () => {
  it('should export the capability token constants', () => {
    expect(CAPABILITIES.LOGGER).toBe('logger');
    expect(PLUGIN_PRIORITY.NORMAL).toBe(500);
  });

  it('should export the utility constructors', () => {
    expect(ok(1).success).toBe(true);
    expect(some(1).present).toBe(true);
    expect(none().present).toBe(false);
  });

  it('should export scheduler types', () => {
    // Compile-time verification that scheduler types resolve from barrel
    const _scheduler: IScheduler = {} as IScheduler;
    const _job: ScheduledJob<string> = {
      id: '',
      name: '',
      data: '',
      attempts: 0,
      signal: new AbortController().signal,
    };
    const _handler: SchedulerJobHandler<string> = () => {};
    const _options: ScheduleOptions<string> = {};
    const _retry: RetryOptions = { limit: 1, delayMs: 100, backoff: 'fixed' };
    const _backoff: SchedulerBackoff = 'fixed';
    expect(_scheduler).toBeDefined();
    expect(_job).toBeDefined();
    expect(_handler).toBeDefined();
    expect(_options).toBeDefined();
    expect(_retry).toBeDefined();
    expect(_backoff).toBe('fixed');
  });

  it('should have SCHEDULER capability token', () => {
    expect(CAPABILITIES.SCHEDULER).toBe('scheduler');
  });

  it('should export telemetry types', () => {
    // Compile-time verification that telemetry types resolve from barrel
    const _status: SpanStatus = 'ok';
    const _kind: SpanKind = 'internal';
    const _attr: SpanAttributeValue = 'value';
    const _opts: SpanOptions = { kind: 'server' };
    const _span: ISpan = {
      setAttribute: () => _span,
      setAttributes: () => _span,
      setStatus: () => {},
      recordException: () => {},
      end: () => {},
      spanContext: () => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: '01' }),
    };
    const _fakeSpan: ISpan = {
      setAttribute: () => _fakeSpan,
      setAttributes: () => _fakeSpan,
      setStatus: () => {},
      recordException: () => {},
      end: () => {},
      spanContext: () => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: '01' }),
    };
    const _service: ITelemetryService = {
      withSpan: async <T>(_name: string, fn: (span: ISpan) => Promise<T>): Promise<T> =>
        fn(_fakeSpan),
    };
    expect(_status).toBe('ok');
    expect(_kind).toBe('internal');
    expect(_attr).toBe('value');
    expect(_opts.kind).toBe('server');
    expect(_span).toBeDefined();
    expect(_service).toBeDefined();
  });

  it('should export resilience types and the RESILIENCE token', () => {
    // Compile-time verification that resilience types resolve from the barrel.
    const _backoff: BackoffStrategy = 'exponential';
    const _cb: CircuitBreakerPolicy = { threshold: 5, windowMs: 1000, resetTimeoutMs: 5000 };
    const _rate: CircuitBreakerPolicy = {
      failureRateThreshold: 50,
      minimumCalls: 20,
      windowMs: 10_000,
      resetTimeoutMs: 5000,
    };
    expect(_rate.threshold).toBeUndefined();
    const _retry: RetryPolicy = { limit: 3, delayMs: 100, backoff: 'fixed' };
    const _bulkhead: BulkheadPolicy = { maxConcurrent: 10 };
    const _opts: WrapOptions = { circuitBreaker: true, retry: _retry, timeoutMs: 2000 };
    // An implementor must accept the signal parameter: `fn` sits in a
    // contravariant position, so a zero-argument `() => Promise<T>` no longer
    // satisfies the contract even though a zero-argument CALLER still does
    // (asserted below).
    const _service: IResilienceService = {
      wrap:
        <T>(fn: ResilientCall<T>): HardenedCall<T> =>
        (signal?: AbortSignal) =>
          fn(signal ?? new AbortController().signal),
      policy: (): IResiliencePolicy => ({
        execute: <T>(fn: ResilientCall<T>): Promise<T> => fn(new AbortController().signal),
      }),
    };
    const _policy: IResiliencePolicy = _service.policy();
    const _state: CircuitState = 'half-open';
    const _breaker: ICircuitBreaker = {
      state: _state,
      execute: <T>(fn: ResilientCall<T>): Promise<T> => fn(new AbortController().signal),
    };
    // Backward compatibility: a pre-cancellation caller passing a
    // zero-argument function, and awaiting the result with no argument, still
    // type-checks against the widened signature.
    const _legacyCall: HardenedCall<string> = _service.wrap(() => Promise.resolve('ok'));
    const _legacyAssignable: () => Promise<string> = _legacyCall;
    expect(_backoff).toBe('exponential');
    expect(_cb.threshold).toBe(5);
    expect(_retry.limit).toBe(3);
    expect(_bulkhead.maxConcurrent).toBe(10);
    expect(_opts.timeoutMs).toBe(2000);
    expect(_service).toBeDefined();
    expect(_policy).toBeDefined();
    expect(_legacyAssignable).toBeDefined();
    expect(_breaker.state).toBe('half-open');
    expect(CAPABILITIES.RESILIENCE).toBe('resilience');
  });

  it('should export the OpenAPI security requirement contracts', () => {
    const _bearer: SecurityRequirement = { bearerAuth: [] };
    const _scoped: SecurityRequirement = { oauth2: ['read:todos', 'write:todos'] };

    // `security` is optional on RouteSchema, so an existing schema still
    // type-checks without it…
    const _untouched: RouteSchema = { tags: ['Todos'], summary: 'List todos' };
    const declared: RouteSchema = { operationId: 'listTodos', description: 'Lists every todo.' };
    expect(declared.operationId).toBe('listTodos');
    expect(declared.description).toBe('Lists every todo.');
    // …and an empty array is expressible, which is how a route documents
    // itself as public against a document-level requirement.
    const _public: RouteSchema = { security: [] };
    const _protected: RouteSchema = { security: [_bearer] };

    expect(_scoped.oauth2).toEqual(['read:todos', 'write:todos']);
    expect(_untouched.security).toBeUndefined();
    expect(_public.security).toEqual([]);
    expect(_protected.security).toEqual([{ bearerAuth: [] }]);
  });

  it('should export the route security metadata brand', () => {
    // M56's lesson: a re-export file is "fully covered" merely by being
    // loaded, so a dropped export leaves every other test green.
    const _metadata: RouteSecurityMetadata = { authenticated: true };
    const branded = withSecurityMetadata(async (_ctx, next) => {
      await next();
    }, _metadata);

    expect(typeof SECURITY_METADATA).toBe('symbol');
    expect(securityMetadataOf(branded)).toEqual({ authenticated: true });
  });

  it('should export the HTTP status hint brand', () => {
    // Same reason as above: `@setu-ts/database-plugin` and
    // `@setu-ts/exceptions` reach these through the barrel and nowhere else,
    // so dropping one here would break the M89b path with every unit test in
    // both packages still green.
    const problem: ProblemTypeInit = {
      type: 'https://iana.org/assignments/http-problem-types#quota-exceeded',
      title: 'Quota Exceeded',
      extensions: { 'violated-policies': ['default'] },
    };
    const hint: HttpStatusHint = {
      status: 501,
      title: 'Not Implemented',
      detail: 'Raw queries are not supported by this adapter.',
      problem,
    };
    const branded = withHttpStatusHint(new Error('the full diagnostic'), hint);

    expect(typeof HTTP_STATUS_HINT).toBe('symbol');
    expect(httpStatusHintOf(branded)).toEqual(hint);
  });
});

describe('@setu-ts/common barrel — M98g trace observation contracts', () => {
  it('exports the trace-diagnostics token', () => {
    expect(CAPABILITIES.TRACE_DIAGNOSTICS).toBe('trace-diagnostics');
  });

  it('compiles against the trace DTO, source and vocabulary surface', () => {
    // Static type surface: this function body type-checks only when every
    // name is exported from the barrel, and runs to prove the import lives.
    const consumer = (
      observation: TraceObservation,
      batch: TraceDiagnosticsBatch,
      source: ITraceDiagnosticsSource,
      coverage: TraceCoverage,
      state: TraceSourceState,
      kind: TraceInstrumentationKind,
      sampler: TraceSamplerDescription,
      link: TraceLinkRelationship,
      outcome: TraceOutcome,
      visibility: TraceParentVisibility,
    ): string =>
      `${observation.sequence}${batch.version}${coverage}${state}${kind}${sampler.kind}${link.spanId}${outcome}${visibility}${
        source !== null
      }`;
    expect(consumer.length).toBe(10);
  });
});

describe('@setu-ts/common barrel — M98h authorization observation contracts', () => {
  it('exports the authorization-diagnostics token', () => {
    expect(CAPABILITIES.AUTHORIZATION_DIAGNOSTICS).toBe('authorization-diagnostics');
  });

  it('compiles against the authorization DTO, source and vocabulary surface', () => {
    const consumer = (
      observation: AuthorizationDecisionObservation,
      batch: AuthorizationDiagnosticsBatch,
      source: IAuthorizationDiagnosticsSource,
      coverage: AuthorizationCoverage,
      state: AuthorizationSourceState,
      reason: AuthorizationDecisionReason,
      step: AuthorizationDecisionStep,
    ): string =>
      `${observation.sequence}${batch.version}${coverage}${state}${reason}${step.ruleAlias}${
        source !== null
      }`;
    expect(consumer.length).toBe(7);
  });
});
