/**
 * How a circuit breaker records each rejection: the one rule of the resilience
 * plugin's breaker and the SDK client's.
 *
 * @module
 */
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  breakerOutcomeOf,
  callbackAnswers,
  OutboundRequestRefusedError,
  withHttpStatusHint,
} from '../../src/index.ts';

/** The shape of the SDK's `HttpClientError`. */
const httpError = (status: number): Error =>
  Object.assign(new Error(`HTTP ${status}`), { name: 'HttpClientError', status });

/** The shape of Connect's `ConnectError`. */
const grpcError = (code: unknown): Error =>
  Object.assign(new Error('rpc'), { name: 'ConnectError', code });

const hinted = (status: number): Error =>
  withHttpStatusHint(new Error('hinted'), { status, title: 'T', detail: 'D' });

function abortedWith(reason?: unknown): AbortSignal {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
}

/** A refusal a SECOND copy of `@setu-ts/common` would throw: same name, no shared class. */
const foreignRefusal = (reason: unknown): object => ({
  name: 'OutboundRequestRefusedError',
  reason,
});

describe('a call that its time limit ended', () => {
  it('counts as a failure when the client reports a cancellation', async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const call = (signal: AbortSignal): Promise<unknown> =>
      new Promise((_, reject) => {
        get({ host: '127.0.0.1', port, signal }).on('error', reject);
      }).catch((error: unknown) => error);
    try {
      const limit = AbortSignal.timeout(20);
      const error = await call(limit);
      expect((error as Error).name).toBe('AbortError');
      expect(breakerOutcomeOf(error, { signal: limit })).toBe('failure');
      expect(breakerOutcomeOf(error)).toBe('failure');

      const left = new AbortController();
      const pending = call(left.signal);
      left.abort();
      expect(breakerOutcomeOf(await pending, { signal: left.signal })).toBe('ignore');
      expect(breakerOutcomeOf(await pending)).toBe('ignore');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('reads the limit from the signal when the error names no cause', () => {
    const signal = abortedWith(new DOMException('slow', 'TimeoutError'));
    for (const error of [grpcError(1), new DOMException('aborted', 'AbortError')]) {
      expect(breakerOutcomeOf(error, { signal })).toBe('failure');
    }
  });
});

describe('breakerOutcomeOf', () => {
  it.each([
    { name: 'a 503', error: httpError(503), outcome: 'failure' },
    { name: 'a 500', error: httpError(500), outcome: 'failure' },
    { name: 'a 499', error: httpError(499), outcome: 'success' },
    { name: 'a 404', error: httpError(404), outcome: 'success' },
    {
      name: 'a DOMException abort',
      error: new DOMException('aborted', 'AbortError'),
      outcome: 'ignore',
    },
    {
      name: 'a caller abort with a plain object',
      error: { name: 'AbortError' },
      outcome: 'ignore',
    },
    { name: 'a 3xx the client did not follow', error: httpError(302), outcome: 'success' },
    { name: 'a statusCode of 404', error: { statusCode: 404 }, outcome: 'success' },
    { name: 'a statusCode of 502', error: { statusCode: 502 }, outcome: 'failure' },
    { name: 'a status that is no HTTP status', error: { status: 1 }, outcome: 'failure' },
    { name: 'a status that is NaN', error: { status: Number.NaN }, outcome: 'failure' },
    { name: 'a 404 status hint', error: hinted(404), outcome: 'success' },
    { name: 'a 503 status hint', error: hinted(503), outcome: 'failure' },
    ...[3, 5, 6, 7, 8, 9, 10, 11, 16].map((code) => ({
      name: `gRPC code ${code}, a wrong request`,
      error: grpcError(code),
      outcome: 'success',
    })),
    ...[2, 4, 12, 13, 14, 15, undefined].map((code) => ({
      name: `gRPC code ${code}, a fault of the service`,
      error: grpcError(code),
      outcome: 'failure',
    })),
    { name: 'gRPC Canceled', error: grpcError(1), outcome: 'ignore' },
    ...['AbortError', 'ConnectError'].map((name) => ({
      name: `a time limit that ran out, reported as ${name} with its cause`,
      error: { name, code: 1, cause: new DOMException('slow', 'TimeoutError') },
      outcome: 'failure',
    })),
    {
      name: 'an error whose status throws when read',
      error: {
        get status(): never {
          throw new Error('unreadable');
        },
      },
      outcome: 'failure',
    },
    {
      name: 'an error whose name throws when read',
      error: {
        get name(): never {
          throw new Error('unreadable');
        },
      },
      outcome: 'failure',
    },
    { name: 'a transport TypeError', error: new TypeError('fetch failed'), outcome: 'failure' },
    { name: 'a thrown string', error: 'boom', outcome: 'failure' },
    { name: 'null', error: null, outcome: 'failure' },
    // A guarded fetch's refusal follows the origin's status, when the origin answered.
    {
      name: "a guard refusal after the origin answered ('redirect')",
      error: new OutboundRequestRefusedError('redirect', 'https://api.example.com', {
        status: 302,
      }),
      outcome: 'success',
    },
    {
      name: "a guard refusal after the origin answered ('response-too-large')",
      error: new OutboundRequestRefusedError('response-too-large', 'https://api.example.com'),
      outcome: 'success',
    },
    ...[
      { status: 503, outcome: 'failure' },
      { status: 500, outcome: 'failure' },
      { status: 404, outcome: 'success' },
      { status: 200, outcome: 'success' },
    ].map(({ status, outcome }) => ({
      name: `an oversized ${status} response the guard refused`,
      error: new OutboundRequestRefusedError('response-too-large', 'https://api.example.com', {
        status,
      }),
      outcome,
    })),
    {
      name: "a guard refusal from a second copy of its module ('redirect')",
      error: foreignRefusal('redirect'),
      outcome: 'success',
    },
    ...(['address', 'protocol', 'credentials', 'request-too-large'] as const).map((reason) => ({
      name: `a guard refusal before anything was sent ('${reason}')`,
      error: new OutboundRequestRefusedError(reason, 'https://api.example.com'),
      outcome: 'ignore',
    })),
    {
      name: "a guard refusal from a second copy of its module ('address')",
      error: foreignRefusal('address'),
      outcome: 'ignore',
    },
    {
      name: 'a guard refusal whose reason cannot be read',
      error: foreignRefusal(undefined),
      outcome: 'ignore',
    },
    {
      name: 'a guard refusal whose reason throws when read',
      error: {
        name: 'OutboundRequestRefusedError',
        get reason(): never {
          throw new Error('unreadable');
        },
      },
      outcome: 'ignore',
    },
    {
      name: 'an answered refusal whose status throws when read',
      error: {
        name: 'OutboundRequestRefusedError',
        reason: 'redirect',
        get status(): never {
          throw new Error('unreadable');
        },
      },
      outcome: 'success',
    },
    {
      name: 'a similarly named error is no refusal',
      error: { name: 'OutboundRequestRefusedError2', reason: 'address' },
      outcome: 'failure',
    },
  ])('$name is a $outcome', ({ error, outcome }) => {
    expect(breakerOutcomeOf(error)).toBe(outcome);
  });

  describe("the caller's signal", () => {
    it.each([
      { name: 'the default reason', signal: abortedWith() },
      { name: 'an error of its own', signal: abortedWith(new Error('tab closed')) },
      { name: 'a text', signal: abortedWith('client left') },
      { name: 'null', signal: abortedWith(null) },
      {
        name: 'a reason that cannot be read',
        signal: abortedWith({
          get name(): never {
            throw new Error('unreadable');
          },
        }),
      },
    ])('ignores a caller that left with $name', ({ signal }) => {
      expect(breakerOutcomeOf(signal.reason, { signal })).toBe('ignore');
      expect(breakerOutcomeOf(new TypeError('closed'), { signal })).toBe('ignore');
    });

    it('counts a call that ran into the time limit its caller set', () => {
      const reason = new DOMException('too slow', 'TimeoutError');
      expect(breakerOutcomeOf(reason, { signal: abortedWith(reason) })).toBe('failure');
    });

    it('changes nothing while the caller still waits', () => {
      const { signal } = new AbortController();
      expect(breakerOutcomeOf(new Error('down'), { signal })).toBe('failure');
      expect(breakerOutcomeOf(httpError(404), { signal })).toBe('success');
    });
  });

  describe('isFailure', () => {
    it('counts whatever it answers true for, a caller that left included', () => {
      const isFailure = (): boolean => true;
      expect(breakerOutcomeOf(httpError(404), { isFailure })).toBe('failure');
      expect(breakerOutcomeOf(new Error('x'), { signal: abortedWith(), isFailure })).toBe(
        'failure',
      );
    });

    it('never counts what it answers false for', () => {
      const isFailure = (): boolean => false;
      expect(breakerOutcomeOf(httpError(503), { isFailure })).toBe('success');
      expect(breakerOutcomeOf(new Error('x'), { signal: abortedWith(), isFailure })).toBe('ignore');
    });

    it.each([
      { name: 'a promise', isFailure: () => Promise.reject(new Error('late')) },
      { name: 'nothing', isFailure: () => undefined },
      {
        name: 'a throw',
        isFailure: () => {
          throw new Error('broken filter');
        },
      },
    ])('falls back to the default rule on $name', ({ isFailure }) => {
      const filter = isFailure as unknown as (error: unknown) => boolean;
      const warnings: string[] = [];
      const answers = callbackAnswers('test', 'isFailure', () => ({
        warn: (message) => warnings.push(message),
        debug: () => {},
      }));
      expect(breakerOutcomeOf(httpError(503), { isFailure: filter, answers })).toBe('failure');
      expect(breakerOutcomeOf(httpError(404), { isFailure: filter, answers })).toBe('success');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("'isFailure' callback must return a boolean");
    });

    it.each([true, false])('takes no decision from a thrown %s', (thrown) => {
      const isFailure = (): boolean => {
        throw thrown;
      };
      for (const answers of [undefined, callbackAnswers('test', 'isFailure')]) {
        expect(breakerOutcomeOf(httpError(503), { isFailure, answers })).toBe('failure');
        expect(breakerOutcomeOf(httpError(404), { isFailure, answers })).toBe('success');
      }
    });

    it('needs no answer reader', () => {
      const isFailure = (() => 'yes') as unknown as (error: unknown) => boolean;
      expect(breakerOutcomeOf(httpError(404), { isFailure })).toBe('success');
    });
  });
});
