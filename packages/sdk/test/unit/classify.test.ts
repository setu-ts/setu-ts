/**
 * How each settled rejection is recorded by the per-origin circuit breaker.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { OutboundRequestRefusedError } from '@setu-ts/common';
import { classifyBreakerOutcome } from '../../src/circuit-breaker/classify.ts';
import { HttpClientError } from '../../src/errors.ts';

const httpError = (status: number): HttpClientError =>
  new HttpClientError(`HTTP ${status}`, status, new Headers(), null);

/** A refusal a SECOND copy of `@setu-ts/common` would throw: same name, no shared class. */
const foreignRefusal = (reason: unknown): object => ({
  name: 'OutboundRequestRefusedError',
  reason,
});

describe('classifyBreakerOutcome', () => {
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
    expect(classifyBreakerOutcome(error)).toBe(outcome);
  });
});
