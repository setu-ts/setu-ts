/**
 * The response double against the kernel's own builder: the same calls end in
 * the same status, headers and body, or are refused alike.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { respondWithError } from '@setu-ts/common';
import type { IResponse } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { createTestContext } from '../../src/index.ts';

type Case = readonly [string, (response: IResponse) => unknown];

/** Writes an error answer over whatever the response holds. */
function fail(response: IResponse): void {
  respondWithError({ state: new Map(), response }, { status: 409, title: 'Conflict' });
}

/** Writes an error answer with its own content type, as the error handlers do. */
function failAsProblem(response: IResponse): IResponse {
  response.status(409).header('content-type', 'application/problem+json').send(new Uint8Array(2));
  (response as { claimContentType?: () => void }).claimContentType?.();
  return response;
}

const CASES: readonly Case[] = [
  ['json', (r) => r.json({})],
  ['a type before json', (r) => r.header('Content-Type', 'application/hal+json').json({})],
  ['a type before text', (r) => r.header('content-type', 'text/csv').text('a')],
  ['a type before html', (r) => r.setHeaders({ 'content-type': 'text/x' }).html('a')],
  ['an appended type', (r) => r.appendHeader('content-type', 'text/csv').text('a')],
  ['text, then json', (r) => (r.text('a'), r.json({}))],
  ['bytes, then text', (r) => (r.send(new Uint8Array(1)), r.text('a'))],
  ['a type after text', (r) => (r.text('a'), r.header('content-type', 'text/csv'), r.text('b'))],
  ['status 600', (r) => r.status(600).json({})],
  ['status 199', (r) => r.status(199).json({})],
  ['status 200.5', (r) => r.status(200.5).json({})],
  ['redirect 99', (r) => r.redirect('/', 99)],
  ['redirect 303', (r) => r.redirect('/', 303)],
  ['an error after a type', (r) => fail(r.header('content-type', 'text/csv'))],
  ['an error after a body', (r) => (r.header('etag', '"1"').text('a'), fail(r))],
  ['an error after a redirect', (r) => (r.redirect('/x'), fail(r))],
  ['an error after an own location', (r) => (r.redirect('/x'), fail(r.header('location', '/x')))],
  ['a problem answer', (r) => failAsProblem(r)],
  ['json over a problem answer', (r) => failAsProblem(r).json({})],
  ['text over a problem answer', (r) => failAsProblem(r).text('a')],
  ['html over a problem answer', (r) => failAsProblem(r).html('a')],
  ['bytes over a problem answer', (r) => failAsProblem(r).send(new Uint8Array(1))],
  [
    'a type set after a problem answer',
    (r) => failAsProblem(r).header('content-type', 'application/problem+json').json({}),
  ],
  ...[
    'content-type',
    'content-length',
    'content-encoding',
    'content-language',
    'content-location',
    'content-disposition',
    'content-range',
    'content-digest',
    'repr-digest',
    'digest',
    'content-md5',
    'accept-ranges',
    'etag',
    'last-modified',
    'expires',
    'age',
    'cache-control',
    'cdn-cache-control',
    'vary',
    'retry-after',
    'set-cookie',
  ].map((name): Case => [`an error after ${name}`, (r) => fail(r.header(name, 'x=1'))]),
  ...[
    'private, no-store',
    'private, max-age=600',
    'max-age=600, PRIVATE',
    'private="set-cookie"',
    'private, x="unclosed',
    'x="a, private"',
  ].flatMap((value): Case[] =>
    ['cache-control', 'cdn-cache-control'].map((name) => [
      `an error after ${name}: ${value}`,
      (r) => fail(r.header(name, value)),
    ]),
  ),
];

describe('MockResponse and the kernel builder', () => {
  it.each(CASES)('agree on %s', async (_name, write) => {
    const outcome = (response: IResponse): unknown => {
      try {
        write(response);
      } catch (error) {
        return String(error);
      }
      const { status, headers, body } = response.snapshot();
      return { status, headers: Object.fromEntries(headers), body };
    };
    let real: unknown;
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.router.get('/', (ctx) => {
      real = outcome(ctx.response);
      return ctx.response.status(200).text('done');
    });
    await app.start();
    try {
      await app.inject({ method: 'GET', url: '/' });
    } finally {
      await app.stop();
    }
    expect(outcome(createTestContext().response)).toEqual(real);
    expect(real).toBeDefined();
  });
});
