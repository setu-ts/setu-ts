/**
 * The response double against the kernel's own builder: the same calls end in
 * the same status and content type, or are refused alike.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import type { IResponse } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { createTestContext } from '../../src/index.ts';

const CASES: readonly (readonly [string, (response: IResponse) => unknown])[] = [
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
];

describe('MockResponse and the kernel builder', () => {
  it.each(CASES)('agree on %s', async (_name, write) => {
    const outcome = (response: IResponse): unknown => {
      try {
        write(response);
      } catch (error) {
        return String(error);
      }
      const { status, headers } = response.snapshot();
      return { status, type: headers.get('content-type') };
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
