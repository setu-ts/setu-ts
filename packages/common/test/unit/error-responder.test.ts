/**
 * Tests for the request-scoped error responder seam (M70f).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import type { HandlerResult, IResponse } from '../../src/http.ts';
import {
  ERROR_RESPONDER_STATE_KEY,
  type ErrorResponderTarget,
  type ErrorResponseInit,
  respondWithError,
} from '../../src/errors/error-responder.ts';

/** A minimal response builder that records the terminal call. */
function makeResponse() {
  const recorded = {
    status: 0,
    contentType: '' as string,
    body: undefined as Uint8Array | undefined,
  };
  const response: IResponse = {
    status(code: number) {
      recorded.status = code;
      return response;
    },
    setHeaders(headers: Readonly<Record<string, string>>): IResponse {
      for (const name of Object.keys(headers)) response.header(name, headers[name]!);
      return response;
    },
    header(name: string, value: string) {
      if (name === 'content-type') {
        recorded.contentType = value;
      }
      return response;
    },
    appendHeader() {
      return response;
    },
    json(body: unknown) {
      // Mirrors ResponseBuilder.json(): sets the content-type itself.
      recorded.body = new TextEncoder().encode(JSON.stringify(body));
      recorded.contentType = 'application/json; charset=utf-8';
      return {} as HandlerResult;
    },
    text(body: string) {
      recorded.body = new TextEncoder().encode(body);
      return {} as HandlerResult;
    },
    html(body: string) {
      recorded.body = new TextEncoder().encode(body);
      // Mirrors the kernel builder, which sets this header — a double that
      // omitted it could pass a test the real builder would fail.
      recorded.contentType = 'text/html; charset=utf-8';
      return {} as HandlerResult;
    },
    send(body?: Uint8Array) {
      recorded.body = body;
      return {} as HandlerResult;
    },
    redirect() {
      return {} as HandlerResult;
    },
    stream() {
      return {} as HandlerResult;
    },
    snapshot() {
      return { streaming: false, status: recorded.status, headers: new Headers(), body: null };
    },
  };
  return { response, recorded };
}

/** Builds a target over a fresh state map. */
function target(responder?: unknown): { t: ErrorResponderTarget; state: Map<string, unknown> } {
  const state = new Map<string, unknown>();
  if (responder !== undefined) {
    state.set(ERROR_RESPONDER_STATE_KEY, responder);
  }
  const { response } = makeResponse();
  const t: ErrorResponderTarget = { state, response, request: { path: '/x' } };
  return { t, state };
}

describe('respondWithError', () => {
  it('writes the framework-default { error, detail? } body when no responder is present', () => {
    const { t, state } = target();
    const { response, recorded } = makeResponse();
    const target2: ErrorResponderTarget = { state, response, request: { path: '/x' } };
    respondWithError(target2, { status: 404, title: 'Not Found' });
    expect(recorded.status).toBe(404);
    expect(recorded.contentType).toBe('application/json; charset=utf-8');
    expect(new TextDecoder().decode(recorded.body!)).toBe('{"error":"Not Found"}');
    void t;
  });

  it('includes detail when the init carries one', () => {
    const { state } = target();
    const { response, recorded } = makeResponse();
    const target2: ErrorResponderTarget = { state, response, request: { path: '/x' } };
    respondWithError(target2, { status: 400, title: 'Bad Request', detail: 'nope' });
    expect(new TextDecoder().decode(recorded.body!)).toBe(
      '{"error":"Bad Request","detail":"nope"}',
    );
  });

  it('delegates to a conforming responder published under the key', () => {
    let called = 0;
    let gotInit: ErrorResponseInit | undefined;
    const responder = {
      respond(_t: ErrorResponderTarget, init: ErrorResponseInit) {
        called++;
        gotInit = init;
      },
    };
    const { state } = target(responder);
    const { response } = makeResponse();
    const target2: ErrorResponderTarget = { state, response, request: { path: '/x' } };
    respondWithError(target2, { status: 403, title: 'Forbidden' });
    expect(called).toBe(1);
    expect(gotInit).toEqual({ status: 403, title: 'Forbidden' });
  });

  it('ignores a non-conforming state value rather than throwing', () => {
    // A string under the key is not a responder — the fallback must be written.
    const { state } = target('not-a-responder');
    const { response, recorded } = makeResponse();
    const target2: ErrorResponderTarget = { state, response, request: { path: '/x' } };
    expect(() => respondWithError(target2, { status: 500, title: 'ISE' })).not.toThrow();
    expect(new TextDecoder().decode(recorded.body!)).toBe('{"error":"ISE"}');
  });

  it('ignores a null state value rather than throwing', () => {
    const { state } = target(null);
    const { response, recorded } = makeResponse();
    const target2: ErrorResponderTarget = { state, response, request: { path: '/x' } };
    expect(() => respondWithError(target2, { status: 500, title: 'ISE' })).not.toThrow();
    expect(new TextDecoder().decode(recorded.body!)).toBe('{"error":"ISE"}');
  });

  describe('dropping the replaced body headers', () => {
    /** A fake builder that holds headers and mirrors the kernel's drop member. */
    function makeDroppingResponse() {
      const headers = new Headers({
        etag: '"v1"',
        'cache-control': 'public, max-age=60',
        vary: 'Origin',
      });
      let dropped = 0;
      const response: IResponse & { dropBodyHeaders(): void } = {
        ...makeResponse().response,
        header(name: string, value: string) {
          headers.set(name, value);
          return response;
        },
        dropBodyHeaders(): void {
          dropped++;
          headers.delete('etag');
          headers.delete('cache-control');
        },
      };
      return { response, headers, calls: () => dropped };
    }

    it('drops through the builder member before delegating to a responder', () => {
      const state = new Map<string, unknown>();
      const { response, headers, calls } = makeDroppingResponse();
      let etagDuringRespond: string | null = 'not-called';
      const responder = {
        respond(_t: ErrorResponderTarget, _init: ErrorResponseInit): void {
          etagDuringRespond = headers.get('etag');
        },
      };
      state.set(ERROR_RESPONDER_STATE_KEY, responder);
      respondWithError({ state, response, request: { path: '/x' } }, { status: 500, title: 'ISE' });
      expect(calls()).toBe(1);
      expect(etagDuringRespond).toBeNull();
      expect(headers.has('cache-control')).toBe(false);
      expect(headers.get('vary')).toBe('Origin');
    });

    it('drops before writing the fallback body too', () => {
      const state = new Map<string, unknown>();
      const { response, headers, calls } = makeDroppingResponse();
      respondWithError({ state, response }, { status: 404, title: 'Not Found' });
      expect(calls()).toBe(1);
      expect(headers.has('etag')).toBe(false);
    });

    it('leaves a response without the member untouched', () => {
      const state = new Map<string, unknown>();
      const { response, recorded } = makeResponse();
      expect(() =>
        respondWithError({ state, response }, { status: 500, title: 'ISE' }),
      ).not.toThrow();
      expect(recorded.status).toBe(500);
    });
  });

  it('exposes a stable string state key', () => {
    expect(typeof ERROR_RESPONDER_STATE_KEY).toBe('string');
    expect(ERROR_RESPONDER_STATE_KEY.length).toBeGreaterThan(0);
  });
});

import {
  brandErrorResponder,
  ERROR_RESPONDER_BRAND,
  errorResponderOf,
} from '../../src/errors/error-responder.ts';
it('shares the branded responder by identity without leaking it through enumeration', () => {
  const middleware = () => {};
  const responder = { respond() {} };
  expect(errorResponderOf(middleware)).toBeUndefined();
  brandErrorResponder(middleware, responder);
  expect(errorResponderOf(middleware)).toBe(responder);
  expect(Object.keys(middleware)).toEqual([]);
  expect(Object.getOwnPropertyDescriptor(middleware, ERROR_RESPONDER_BRAND)?.writable).toBe(false);
});
