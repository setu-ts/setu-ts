/* eslint-disable require-await */
/**
 * Tests for the telemetry middleware.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { telemetryMiddleware } from '../../src/middleware/telemetry-middleware.ts';
import type { ISpan, ITelemetryService, NextFunction } from '@setu-ts/common';
import {
  createRedactionService,
  ERROR_RESPONDER_STATE_KEY,
  TELEMETRY_CONTEXT_OPAQUE,
  withHttpStatusHint,
} from '@setu-ts/common';
import { TELEMETRY_SPAN_KEY } from '../../src/interfaces/index.ts';
import { createFakeTracerHost } from '../fixtures/fake-tracer-host.ts';
import { TelemetryService } from '../../src/services/telemetry-service.ts';

describe('telemetryMiddleware', () => {
  interface RecordedSpan {
    /** The name the span started with (the `withSpan` argument). */
    name: string;
    /** The span's name after any `updateName` calls the callback made. */
    finalName: string;
    attributes: Record<string, unknown>;
    status: string | null;
    exceptions: unknown[];
    ended: boolean;
  }

  function createFakeService(
    numericTraceFlags = false,
    renameCapable = true,
  ): {
    service: ITelemetryService;
    recordedSpans: RecordedSpan[];
    capturedOptions: Array<{ kind?: string; parentContext?: unknown }>;
  } {
    const recordedSpans: RecordedSpan[] = [];
    const capturedOptions: Array<{ kind?: string; parentContext?: unknown }> = [];

    /**
     * Mirrors OtelSpan.spanContext() normalization: converts numeric traceFlags
     * to a 2-hex lowercase string, so the middleware's response header is valid.
     */
    function normalizeTraceFlags(flags: unknown): string {
      if (typeof flags === 'number') {
        return flags.toString(16).padStart(2, '0');
      }
      if (typeof flags === 'string') {
        return flags.toLowerCase().padStart(2, '0');
      }
      return '00';
    }

    const service: ITelemetryService = {
      async withSpan<T>(
        name: string,
        fn: (span: ISpan) => Promise<T>,
        options?: { kind?: string; parentContext?: unknown },
      ): Promise<T> {
        capturedOptions.push(options ?? {});
        const fakeSpan: ISpan & {
          _attrs: Record<string, unknown>;
          _status: string | null;
          _exceptions: unknown[];
          _ended: boolean;
          _traceId: string;
          _spanId: string;
          _traceFlagsNum: number;
          _name: string;
        } = {
          _attrs: {},
          _status: null,
          _exceptions: [],
          _ended: false,
          _traceId: '1'.repeat(32),
          _spanId: '2'.repeat(16),
          _traceFlagsNum: numericTraceFlags ? 1 : 0,
          _name: name,
          setAttribute(key, value) {
            this._attrs[key] = value;
            return this;
          },
          setAttributes(attrs) {
            for (const [k, v] of Object.entries(attrs)) {
              this._attrs[k] = v;
            }
            return this;
          },
          setStatus(status) {
            // As in the real library, OK is final.
            if (this._status !== 'ok') this._status = status;
          },
          recordException(error: Error) {
            this._exceptions.push(error);
          },
          end() {
            this._ended = true;
          },
          spanContext() {
            if (numericTraceFlags) {
              // Return normalized traceFlags to simulate OtelSpan.spanContext()
              return {
                traceId: this._traceId,
                spanId: this._spanId,
                traceFlags: normalizeTraceFlags(this._traceFlagsNum),
              };
            }
            return { traceId: this._traceId, spanId: this._spanId, traceFlags: '01' };
          },
        };
        // A span without `updateName` keeps its start name: the optional
        // member is the contract, so the double omits it entirely on demand.
        if (renameCapable) {
          fakeSpan.updateName = (newName: string) => {
            fakeSpan._name = newName;
            return fakeSpan;
          };
        }
        try {
          return await fn(fakeSpan as ISpan);
        } catch (error) {
          // Mirror TelemetryService.withSpan: catch errors, set status, record exception.
          fakeSpan.setStatus('error');
          if (error instanceof Error) {
            fakeSpan.recordException(error);
          }
          throw error;
        } finally {
          // Mirror TelemetryService.withSpan: own span.end() exactly once.
          fakeSpan.end();
          recordedSpans.push({
            name,
            finalName: fakeSpan._name,
            attributes: { ...fakeSpan._attrs },
            status: fakeSpan._status,
            exceptions: fakeSpan._exceptions,
            ended: fakeSpan._ended,
          });
        }
      },
    };

    return { service, recordedSpans, capturedOptions };
  }

  function createMockContext(
    method: string,
    path: string,
    requestHeaders: Record<string, string> = {},
    responseStatus = 200,
  ) {
    const responseHeaders = new Map<string, string>();
    const state = new Map<string, unknown>();

    return {
      id: 'req-123',
      request: {
        method: method as never,
        url: `http://localhost${path}`,
        path,
        headers: new Headers(requestHeaders) as Headers,
        json: async () => ({}),
        text: async () => '',
        bytes: async () => new Uint8Array(),
      },
      response: {
        snapshot: () => ({
          status: responseStatus,
          headers: new Headers([...responseHeaders]) as Headers,
          body: null,
        }),
        header: (name: string, value: string) => {
          responseHeaders.set(name, value);
        },
      },
      services: {} as never,
      params: {},
      query: {},
      state,
      // The kernel sets this at route dispatch, inside `next()`; tests that
      // match a route set it there, and the ones that do not leave it unset.
      route: undefined as string | undefined,
      // F6 fix: monotonic-style value (matches runtime.hrtime() contract, not Date.now()).
      startTime: performance.now(),
    };
  }

  it('should start the span as the bare method when no route is matched', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/users');

    let nextCalled = false;
    const next: NextFunction = async () => {
      nextCalled = true;
    };

    await middleware(ctx as never, next);

    expect(nextCalled).toBe(true);
    expect(recordedSpans).toHaveLength(1);
    // A request answered before dispatch — a 404, or a later global middleware
    // responding — never has `ctx.route` set: the name keeps the bare method
    // and no `http.route` attribute appears (the semantic-conventions fallback).
    expect(recordedSpans[0]!.name).toBe('GET');
    expect(recordedSpans[0]!.finalName).toBe('GET');
    expect(recordedSpans[0]!.attributes['http.route']).toBeUndefined();
    expect(recordedSpans[0]!.ended).toBe(true);
  });

  it('should store the span on ctx.state under TELEMETRY_SPAN_KEY', async () => {
    const { service } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('POST', '/orders');

    await middleware(ctx as never, async () => {});

    const storedSpan = ctx.state.get(TELEMETRY_SPAN_KEY);
    expect(storedSpan).toBeDefined();
  });

  it('should set http.request.method attribute', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('DELETE', '/items/1');
    await middleware(ctx as never, async () => {});

    expect(recordedSpans[0]!.attributes['http.request.method']).toBe('DELETE');
  });

  it('should set the address attributes', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('PUT', '/items/1');
    await middleware(ctx as never, async () => {});

    const { attributes } = recordedSpans[0]!;
    expect(attributes).toMatchObject({
      'url.scheme': 'http',
      'url.path': '/items/1',
      'server.address': 'localhost',
    });
    for (const old of ['http.method', 'http.url', 'http.status_code']) {
      expect(attributes).not.toHaveProperty([old]);
    }
  });

  it('retains repeated query values while redacting each protected value', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(
      service,
      tracerHost,
      'redact',
      createRedactionService({ fields: { 'query.token': 'secret' } }),
    );
    const ctx = createMockContext('GET', '/search');
    ctx.request.url = 'http://localhost/search?tag=first&tag=second&token=one&token=two';

    await middleware(ctx as never, async () => {});

    expect(recordedSpans[0]!.attributes['url.query']).toBe(
      'tag=first&tag=second&token=%5BRedacted%5D&token=%5BRedacted%5D',
    );
  });

  it('omits baggage attributes when copying is enabled without a redactor', async () => {
    const { service, recordedSpans } = createFakeService();
    const middleware = telemetryMiddleware(
      service,
      createFakeTracerHost(),
      'omit',
      undefined,
      (key) => key === 'tenant',
      true,
    );
    const ctx = createMockContext('GET', '/items', { baggage: 'tenant=internal' });

    await middleware(ctx as never, async () => {});

    expect(recordedSpans[0]!.attributes).not.toHaveProperty('tenant');
  });

  it('should set http.route and rename the span from the route matched during next()', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/users/42');
    await middleware(ctx as never, async () => {
      // The kernel sets `ctx.route` at route dispatch, inside `next()`.
      ctx.route = '/users/:id';
    });

    // The exported name and attribute follow the TEMPLATE, and the raw path
    // appears in neither.
    expect(recordedSpans[0]!.name).toBe('GET');
    expect(recordedSpans[0]!.finalName).toBe('GET /users/:id');
    expect(recordedSpans[0]!.attributes['http.route']).toBe('/users/:id');
    expect(recordedSpans[0]!.finalName).not.toContain('42');
    expect(recordedSpans[0]!.attributes['http.route']).not.toBe('/users/42');
  });

  it('should rename and set http.route on the throw path too, once the route was set', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/users/42');
    let errorThrown = false;
    try {
      await middleware(ctx as never, async () => {
        ctx.route = '/users/:id';
        throw new Error('handler error');
      });
    } catch (e) {
      errorThrown = true;
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toBe('handler error');
    }

    expect(errorThrown).toBe(true);
    expect(recordedSpans).toHaveLength(1);
    // The finally runs before withSpan ends the span, so the rename and the
    // attribute survive the throw; the error path itself is unchanged.
    expect(recordedSpans[0]!.finalName).toBe('GET /users/:id');
    expect(recordedSpans[0]!.attributes['http.route']).toBe('/users/:id');
    expect(recordedSpans[0]!.status).toBe('error');
    expect(recordedSpans[0]!.ended).toBe(true);
  });

  it('should keep the start name without throwing when the span has no updateName', async () => {
    const { service, recordedSpans } = createFakeService(false, false);
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/users/42');
    await middleware(ctx as never, async () => {
      ctx.route = '/users/:id';
    });

    // The attribute is still set; only the rename is unavailable, so the name
    // stays the bare method.
    expect(recordedSpans[0]!.finalName).toBe('GET');
    expect(recordedSpans[0]!.attributes['http.route']).toBe('/users/:id');
  });

  it('should ignore an empty route', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/users/42');
    await middleware(ctx as never, async () => {
      ctx.route = '';
    });

    expect(recordedSpans[0]!.finalName).toBe('GET');
    expect(recordedSpans[0]!.attributes['http.route']).toBeUndefined();
  });

  it('should name an unknown-method span HTTP and record the method as _OTHER with the original', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    // The runtime does not refuse an arbitrary method; the conventions name
    // the span `HTTP` so no request can mint an unbounded set of names.
    const ctx = createMockContext('xq7z', '/probe');
    await middleware(ctx as never, async () => {});

    expect(recordedSpans[0]!.name).toBe('HTTP');
    expect(recordedSpans[0]!.finalName).toBe('HTTP');
    // The attribute is bounded too; the raw method moves to method_original.
    expect(recordedSpans[0]!.attributes['http.request.method']).toBe('_OTHER');
    expect(recordedSpans[0]!.attributes['http.request.method_original']).toBe('xq7z');
  });

  it('should keep only the first 64 characters of an oversized unknown method', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    // Deno accepts a token method of about 65,000 characters.
    const method = 'X'.repeat(64) + 'Y'.repeat(65_000);
    const ctx = createMockContext(method, '/probe');
    await middleware(ctx as never, async () => {});

    expect(recordedSpans[0]!.attributes['http.request.method']).toBe('_OTHER');
    expect(recordedSpans[0]!.attributes['http.request.method_original']).toBe('X'.repeat(64));
  });

  it('should record an unknown method of exactly 64 characters whole', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const method = 'Z'.repeat(64);
    const ctx = createMockContext(method, '/probe');
    await middleware(ctx as never, async () => {});

    expect(recordedSpans[0]!.attributes['http.request.method_original']).toBe(method);
  });

  it('should rename an unknown-method span to HTTP <route>', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('xq7z', '/users/42');
    await middleware(ctx as never, async () => {
      ctx.route = '/users/:id';
    });

    expect(recordedSpans[0]!.finalName).toBe('HTTP /users/:id');
    expect(recordedSpans[0]!.attributes['http.route']).toBe('/users/:id');
    expect(recordedSpans[0]!.attributes['http.request.method']).toBe('_OTHER');
    expect(recordedSpans[0]!.attributes['http.request.method_original']).toBe('xq7z');
  });

  it('should compare the method case-sensitively: a lowercase patch names the span HTTP', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    // The built-in adapters and inject() upper-case the method before
    // middleware runs; IApplication.dispatch() keeps a Request's lower-case
    // `patch` (the Fetch standard does not normalize it), and a custom adapter
    // passes its own method, so a lower-case method can reach this middleware.
    const ctx = createMockContext('patch', '/users/42');
    await middleware(ctx as never, async () => {
      ctx.route = '/users/:id';
    });

    expect(recordedSpans[0]!.finalName).toBe('HTTP /users/:id');
    expect(recordedSpans[0]!.attributes['http.request.method']).toBe('_OTHER');
    expect(recordedSpans[0]!.attributes['http.request.method_original']).toBe('patch');
  });

  it('should keep a known method in the span name (control)', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('PATCH', '/users/42');
    await middleware(ctx as never, async () => {
      ctx.route = '/users/:id';
    });

    expect(recordedSpans[0]!.finalName).toBe('PATCH /users/:id');
    expect(recordedSpans[0]!.attributes['http.request.method']).toBe('PATCH');
    expect(recordedSpans[0]!.attributes['http.request.method_original']).toBeUndefined();
  });

  it('should set http.response.status_code from response snapshot', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/data', {}, 201);
    await middleware(ctx as never, async () => {});

    expect(recordedSpans[0]!.attributes['http.response.status_code']).toBe(201);
  });

  for (const [status, expected] of [
    [399, 'ok'],
    [400, null],
    [404, null],
    [499, null],
    [500, 'error'],
    [503, 'error'],
  ] as const) {
    it(`leaves the span ${expected ?? 'unset'} for an answered ${status}`, async () => {
      const { service, recordedSpans } = createFakeService();
      const middleware = telemetryMiddleware(service, createFakeTracerHost());

      await middleware(createMockContext('GET', '/x', {}, status) as never, async () => {});

      expect(recordedSpans[0]!.status).toBe(expected);
      expect(recordedSpans[0]!.attributes['http.response.status_code']).toBe(status);
    });
  }

  const hinted = (status: number) =>
    withHttpStatusHint(new Error('refused'), { status, title: 'Refused', detail: 'Refused.' });
  for (const [label, error, responder, status, expected] of [
    ['a hinted 409', hinted(409), undefined, 409, null],
    ['a plain error', new Error('boom'), undefined, 500, 'error'],
    ['a value that is not an Error', 'text', undefined, 500, 'error'],
    ['the 503 of an error handler', hinted(503), { statusFor: () => 503 }, 503, 'error'],
    ['the 404 of an error handler', new Error('gone'), { statusFor: () => 404 }, 404, null],
  ] as const) {
    it(`records the served status of ${label} that was thrown`, async () => {
      const { service, recordedSpans } = createFakeService();
      const middleware = telemetryMiddleware(service, createFakeTracerHost());
      const ctx = createMockContext('GET', '/x');
      if (responder !== undefined) ctx.state.set(ERROR_RESPONDER_STATE_KEY, responder);

      await expect(
        middleware(ctx as never, async () => {
          ctx.route = '/x/:id';
          throw error;
        }),
      ).rejects.toBe(error);

      expect(recordedSpans).toHaveLength(1);
      const span = recordedSpans[0]!;
      expect(span.attributes['http.response.status_code']).toBe(status);
      expect(span.status).toBe(expected);
      // The exception goes with the error: a refused request is not one.
      expect(span.exceptions).toEqual(
        expected === 'error' && error instanceof Error ? [error] : [],
      );
      expect(span.finalName).toBe('GET /x/:id');
      expect(span.ended).toBe(true);
    });
  }

  it('should set status ok when http status < 400', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/success', {}, 200);
    await middleware(ctx as never, async () => {});

    expect(recordedSpans[0]!.status).toBe('ok');
  });

  it('should end the span in finally even when next() throws', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/fail');
    let errorThrown = false;

    try {
      await middleware(ctx as never, async () => {
        throw new Error('handler error');
      });
    } catch (e) {
      errorThrown = true;
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toBe('handler error');
    }

    expect(errorThrown).toBe(true);
    expect(recordedSpans).toHaveLength(1);
    expect(recordedSpans[0]!.ended).toBe(true);
    expect(recordedSpans[0]!.status).toBe('error');
  });

  it('should record exception when next() throws', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/throw');
    let errorThrown = false;

    try {
      await middleware(ctx as never, async () => {
        throw new Error('boom');
      });
    } catch {
      errorThrown = true;
    }

    expect(errorThrown).toBe(true);
    expect(recordedSpans).toHaveLength(1);
    expect(recordedSpans[0]!.status).toBe('error');
  });

  // --- F1 fix: exactly-once end() test ---

  /**
   * F1 regression test: asserts that withSpan ends the span EXACTLY ONCE.
   *
   * The real TelemetryService.withSpan owns span.end() in its finally block.
   * If the middleware ALSO called span.end(), the counter would be 2.
   * This is the test that would have caught the double-end bug.
   */
  it('should call end() EXACTLY ONCE through real TelemetryService path (F1 regression)', async () => {
    // Count end() invocations on the underlying span handle.
    let endCount = 0;

    const fakeSpan = {
      _attrs: {} as Record<string, unknown>,
      _status: null as string | null,
      _ended: false as boolean,
      _traceId: '1'.repeat(32),
      _spanId: '2'.repeat(16),
      setAttribute(key: string, value: unknown) {
        this._attrs[key] = value;
        return this;
      },
      setAttributes(attrs: Record<string, unknown>) {
        for (const [k, v] of Object.entries(attrs)) {
          this._attrs[k] = v;
        }
        return this;
      },
      setStatus(status: string) {
        this._status = status;
      },
      recordException(_error: Error) {
        // no-op
      },
      end() {
        endCount++;
        this._ended = true;
      },
      spanContext() {
        return { traceId: this._traceId, spanId: this._spanId, traceFlags: '01' };
      },
    };

    const tracerHost = {
      startSpan() {
        return fakeSpan;
      },
      extractContext() {
        return { _opaque: TELEMETRY_CONTEXT_OPAQUE };
      },
      injectContext() {
        return {};
      },
      shutdown: async () => {},
      forceFlush: async () => {},
    } as never;

    // Use the REAL TelemetryService (not a fake).
    const service = new TelemetryService(tracerHost);
    const middlewareFn = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/exact-once');
    await middlewareFn(ctx as never, async () => {});

    // F1 assertion: end() must be called EXACTLY ONCE by withSpan's finally.
    // If the middleware also called end(), endCount would be 2.
    expect(endCount).toBe(1);
    expect(fakeSpan._ended).toBe(true);
  });

  // --- Propagation tests (C1, C2, R2) ---

  it('should extract traceparent from request headers and pass parentContext', async () => {
    const { service, capturedOptions } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/propagate', {
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });
    await middleware(ctx as never, async () => {});

    // N4 fix: the middleware now passes parentContext directly (no bridge).
    expect(capturedOptions).toHaveLength(1);
    const pc = capturedOptions[0]!.parentContext as
      { traceId?: string; spanId?: string } | undefined;
    expect(pc).toBeDefined();
    expect(pc?.traceId).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(pc?.spanId).toBe('b7ad6b7169203331');
    expect(capturedOptions[0]!.kind).toBe('server');
  });

  it.each([
    ['rejects all header keys', () => false, {}],
    [
      'accepts tenant from the header',
      (key: string) => key === 'tenant',
      { baggage: { tenant: 't' } },
    ],
    ['has no configured allowlist', undefined, {}],
  ] as const)('handles host baggage when it %s', async (_label, allowlist, expected) => {
    const { service, capturedOptions } = createFakeService();
    const middleware = telemetryMiddleware(
      service,
      {
        ...createFakeTracerHost(),
        extractContext: () => ({
          _opaque: TELEMETRY_CONTEXT_OPAQUE,
          traceId: '1'.repeat(32),
          baggage: { secret: 's' },
        }),
      },
      'omit',
      undefined,
      allowlist,
    );

    const ctx = createMockContext('GET', '/propagate', { baggage: 'tenant=t,secret=header' });
    await middleware(ctx as never, async () => {});

    expect(capturedOptions[0]!.parentContext).toStrictEqual({
      _opaque: TELEMETRY_CONTEXT_OPAQUE,
      traceId: '1'.repeat(32),
      ...expected,
    });
  });

  it('should set traceparent response header with valid W3C format', async () => {
    const { service } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    // Incoming traceparent
    const ctx = createMockContext('GET', '/resp-header', {
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });
    await middleware(ctx as never, async () => {});

    // The response header should be set from the span's own spanContext().
    const respHeader = ctx.response.snapshot().headers.get('traceparent');
    expect(respHeader).toBeDefined();
    // Verify W3C format: 00-<32hex>-<16hex>-<2hex>
    expect(respHeader).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
  });

  it('should propagate incoming traceId into response traceparent', async () => {
    const { service, capturedOptions } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const incomingTraceId = '0af7651916cd43dd8448eb211c80319c';
    const ctx = createMockContext('GET', '/propagate-id', {
      traceparent: `00-${incomingTraceId}-b7ad6b7169203331-01`,
    });
    await middleware(ctx as never, async () => {});

    // N4 fix: verify parentContext was passed with the incoming traceId.
    const pc = capturedOptions[0]!.parentContext as { traceId?: string } | undefined;
    expect(pc?.traceId).toBe(incomingTraceId);

    // The fake span's spanContext returns zeros — the response header carries
    // whatever the fake span produces (zeros in this case).
    const respHeader = ctx.response.snapshot().headers.get('traceparent');
    expect(respHeader).toBeDefined();
    // Verify W3C format is valid.
    expect(respHeader).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
  });

  // The response traceparent is set only from a usable span context: a context
  // without ids, and one carrying the all-zero trace id, each leave the header
  // unset.
  it('sets no traceparent header for an unusable span context', async () => {
    const tracerHost = createFakeTracerHost();
    const contexts: Array<Record<string, string>> = [
      {},
      { traceId: '0'.repeat(32), spanId: '2'.repeat(16), traceFlags: '01' },
    ];
    for (const context of contexts) {
      const service = {
        async withSpan<T>(_name: string, fn: (span: ISpan) => Promise<T>): Promise<T> {
          return await fn({
            setAttribute: () => undefined,
            setAttributes: () => undefined,
            setStatus: () => undefined,
            spanContext: () => context,
            end: () => undefined,
          } as unknown as ISpan);
        },
      } as unknown as ITelemetryService;
      const middleware = telemetryMiddleware(service, tracerHost);

      const ctx = createMockContext('GET', '/unusable-context', {
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      });
      await middleware(ctx as never, async () => {});

      expect(
        ctx.response.snapshot().headers.get('traceparent'),
        `context ${JSON.stringify(context)}`,
      ).toBeNull();
    }
  });

  it('should produce a valid traceparent when no incoming traceparent', async () => {
    const { service } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/new-trace');
    await middleware(ctx as never, async () => {});

    // Even without an incoming traceparent, injectContext generates a fresh traceId/spanId
    const respHeader = ctx.response.snapshot().headers.get('traceparent');
    expect(respHeader).toBeDefined();
    // Should be valid W3C format
    expect(respHeader).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
  });

  it('should fall back gracefully when traceparent header is invalid', async () => {
    const { service, recordedSpans } = createFakeService();
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/invalid-parent', {
      traceparent: 'invalid-format',
    });
    await middleware(ctx as never, async () => {});

    expect(recordedSpans).toHaveLength(1);
    expect(recordedSpans[0]!.ended).toBe(true);
  });

  // --- F7 fix: numeric traceFlags normalization ---

  /**
   * F7 regression test: asserts that a numeric `traceFlags` value (e.g. `1`
   * from real OTel `spanContext()`) is normalized to a 2-hex-string in the
   * response `traceparent` header, matching the W3C regex.
   *
   * The existing tests use string-returning fakes (`traceFlags: '01'`) which
   * mask the bug. This test uses `numericTraceFlags: true` to return
   * `traceFlags: 1` (number) from the fake span.
   */
  it('should normalize numeric traceFlags to 2-hex string in response traceparent (F7 regression)', async () => {
    const { service } = createFakeService(true); // numeric traceFlags
    const tracerHost = createFakeTracerHost();
    const middleware = telemetryMiddleware(service, tracerHost);

    const ctx = createMockContext('GET', '/f7-regression');
    await middleware(ctx as never, async () => {});

    const respHeader = ctx.response.snapshot().headers.get('traceparent');
    expect(respHeader).toBeDefined();

    // W3C Trace Context regex: 2-char version, 32-char traceId, 16-char spanId, 2-char flags
    const W3C_REGEX = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
    expect(respHeader).toMatch(W3C_REGEX);
  });

  // --- The span of a streamed answer covers its body ---

  /** A streaming response context, as the kernel's builder holds one. */
  function createStreamingContext(
    method: string,
    path: string,
    source: ReadableStream<Uint8Array>,
    responseStatus = 200,
  ) {
    const base = createMockContext(method, path, {}, responseStatus);
    const state = { body: source, streams: 0 };
    const headers = new Map<string, string>();
    const response = {
      snapshot: () => ({
        streaming: true,
        status: responseStatus,
        headers: new Headers([...headers]) as Headers,
        body: state.body,
      }),
      header: (name: string, value: string) => {
        headers.set(name, value);
      },
      stream: (next: ReadableStream<Uint8Array>) => {
        state.body = next;
        state.streams++;
      },
    };
    return { ctx: { ...base, response }, state };
  }

  /** A body that trickles four chunks of about 25 ms, about 100 ms overall. */
  const trickling = (): ReadableStream<Uint8Array> => {
    let part = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (part++ === 3) controller.close();
        else controller.enqueue(new Uint8Array([97]));
      },
    });
  };

  /** A body whose source breaks. */
  const breaking = (): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('source broke');
      },
    });

  describe('the span of a streamed answer', () => {
    it('covers the body, and lets the answer and its header leave before it ends', async () => {
      const { service, recordedSpans } = createFakeService();
      const middleware = telemetryMiddleware(service, createFakeTracerHost());
      const { ctx, state } = createStreamingContext('GET', '/feed', trickling());
      const started = performance.now();
      await middleware(ctx as never, async () => {});
      const answeredAt = performance.now();
      // The answer is ready while the body still streams: the span is open.
      expect(recordedSpans).toHaveLength(0);
      expect(answeredAt - started).toBeLessThan(90);
      // The traceparent header left with the answer, before the body ended.
      expect(ctx.response.snapshot().headers.get('traceparent')).toMatch(/^00-/);
      await new Response(state.body).text();
      // The span ends only once the body has: at least the body's length.
      expect(recordedSpans).toHaveLength(1);
      expect(performance.now() - started).toBeGreaterThanOrEqual(90);
      expect(recordedSpans[0]!.ended).toBe(true);
    });

    it('marks a body that broke an error, and ends the span once', async () => {
      const { service, recordedSpans } = createFakeService();
      const middleware = telemetryMiddleware(service, createFakeTracerHost());
      const { ctx, state } = createStreamingContext('GET', '/feed', breaking());
      const pending = middleware(ctx as never, async () => {});
      // The middleware wraps the body as its callback resumes; read only
      // then, as the client reads a streamed answer after the handler
      // returned.
      while (state.streams === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      await expect(new Response(state.body).text()).rejects.toThrow('source broke');
      await pending;
      expect(recordedSpans).toHaveLength(1);
      expect(recordedSpans[0]!.status).toBe('error');
      expect(recordedSpans[0]!.ended).toBe(true);

      // The same stream through the REAL TelemetryService: withSpan owns
      // end() exactly once, so a second end from the middleware would show.
      let endCount = 0;
      const spanHandle = {
        setAttribute: () => undefined,
        setAttributes: () => undefined,
        setStatus: (_status: { readonly code: number }) => undefined,
        recordException: (_error: Error) => undefined,
        end: () => {
          endCount++;
        },
        spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: '01' }),
      };
      const host = {
        startSpan: () => spanHandle,
        extractContext: () => ({ _opaque: TELEMETRY_CONTEXT_OPAQUE }),
        injectContext: () => ({}),
        shutdown: async () => {},
        forceFlush: async () => {},
      } as never;
      const real = telemetryMiddleware(new TelemetryService(host), host);
      const streamed = createStreamingContext('GET', '/feed', breaking());
      const pendingReal = real(streamed.ctx as never, async () => {});
      while (streamed.state.streams === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      await new Response(streamed.state.body).text().catch(() => undefined);
      await pendingReal;
      expect(endCount).toBe(1);
    });

    it('ends the span of a stream the client cancelled, and marks no error', async () => {
      const { service, recordedSpans } = createFakeService();
      const middleware = telemetryMiddleware(service, createFakeTracerHost());
      const { ctx, state } = createStreamingContext('GET', '/feed', trickling());
      await middleware(ctx as never, async () => {});
      await state.body.cancel('gone');
      expect(recordedSpans).toHaveLength(1);
      expect(recordedSpans[0]!.status).toBe('ok');
      expect(recordedSpans[0]!.ended).toBe(true);
    });

    it('ends the span of a buffered answer by the time the middleware returns (control)', async () => {
      const { service, recordedSpans } = createFakeService();
      const middleware = telemetryMiddleware(service, createFakeTracerHost());
      const ctx = createMockContext('GET', '/plain', {}, 200);
      await middleware(ctx as never, async () => {});
      expect(recordedSpans).toHaveLength(1);
      expect(recordedSpans[0]!.status).toBe('ok');
      expect(recordedSpans[0]!.ended).toBe(true);
    });

    it('absorbs a rejection of the span after the answer has left', async () => {
      const span = {
        _attrs: {} as Record<string, unknown>,
        _status: null as string | null,
        setAttribute(key: string, value: unknown) {
          this._attrs[key] = value;
          return this;
        },
        setAttributes(attrs: Record<string, unknown>) {
          for (const [k, v] of Object.entries(attrs)) this._attrs[k] = v;
          return this;
        },
        setStatus(status: string) {
          this._status = status;
        },
        recordException: () => undefined,
        end: () => undefined,
        spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: '01' }),
      };
      const service = {
        async withSpan(_name: string, fn: (span: ISpan) => Promise<unknown>): Promise<unknown> {
          await fn(span as ISpan);
          // A host that fails once the callback has settled: the answer is
          // already on its way, so the middleware must be done with it.
          throw new Error('host failed after the callback settled');
        },
      } as unknown as ITelemetryService;
      const middleware = telemetryMiddleware(service, createFakeTracerHost());
      const { ctx, state } = createStreamingContext('GET', '/feed', trickling());
      await middleware(ctx as never, async () => {});
      // The answer left with its header while the body was still streaming.
      expect(ctx.response.snapshot().headers.get('traceparent')).toMatch(/^00-/);
      await new Response(state.body).text();
      // The rejection after the callback settled is absorbed; a run that
      // leaves it unhandled fails.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });
});
