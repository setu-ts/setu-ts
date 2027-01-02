/**
 * A decorated method that answers through `ctx.response` without returning
 * the result keeps that answer.
 *
 * @module
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { IRequestContext } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createTestApp } from '@setu-ts/testing';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';

import { ApiResponse, Controller, Ctx, DecoratorPlugin, Get, Params } from '../../src/index.ts';

@Controller('/answered')
class AnsweredController {
  @Get('/json')
  @Params(Ctx())
  json(ctx: IRequestContext): void {
    ctx.response.json({ id: 1 });
  }

  @Get('/html')
  @Params(Ctx())
  html(ctx: IRequestContext): void {
    ctx.response.html('<p>hi</p>');
  }

  @Get('/missing')
  @Params(Ctx())
  missing(ctx: IRequestContext): void {
    ctx.response.status(404).json({ error: 'gone' });
  }

  @ApiResponse({ status: 200, schema: z.object({ id: z.number() }) })
  @Get('/declared-good')
  @Params(Ctx())
  declaredGood(ctx: IRequestContext): void {
    ctx.response.json({ id: 2 });
  }

  @ApiResponse({ status: 200, schema: z.object({ id: z.number() }) })
  @Get('/declared-bad')
  @Params(Ctx())
  declaredBad(ctx: IRequestContext): void {
    ctx.response.json({ id: 'not-a-number' });
  }

  @Get('/silent')
  silent(): void {}

  @Get('/returned')
  @Params(Ctx())
  returned(ctx: IRequestContext): unknown {
    return ctx.response.json({ id: 3 });
  }
}

describe('an answer given through ctx.response without a return', () => {
  let app: IKernelApplication;

  beforeEach(async () => {
    app = await createTestApp({
      plugins: [
        RuntimePlugin(),
        ValidationPlugin(),
        DecoratorPlugin({ controllers: [AnsweredController] }),
      ],
    });
  });

  afterEach(async () => {
    await app.stop();
  });

  it('keeps a json() answer', async () => {
    const res = await app.inject({ method: 'GET', url: '/answered/json' });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.json()).toEqual({ id: 1 });
  });

  it('keeps an html() answer', async () => {
    const res = await app.inject({ method: 'GET', url: '/answered/html' });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.body).toBe('<p>hi</p>');
  });

  it('keeps a status(404).json() answer', async () => {
    const res = await app.inject({ method: 'GET', url: '/answered/missing' });
    expect(res.statusCode).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.json()).toEqual({ error: 'gone' });
  });

  it('keeps an answer on a route with a declared response schema', async () => {
    const res = await app.inject({ method: 'GET', url: '/answered/declared-good' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 2 });
  });

  it('still fails a body that breaks a declared response schema', async () => {
    const res = await app.inject({ method: 'GET', url: '/answered/declared-bad' });
    expect(res.statusCode).toBe(500);
  });

  it('still answers an empty body when the method never touches the response', async () => {
    const res = await app.inject({ method: 'GET', url: '/answered/silent' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBeNull();
  });

  it('is unchanged when the method returns the answer', async () => {
    const res = await app.inject({ method: 'GET', url: '/answered/returned' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 3 });
  });
});
