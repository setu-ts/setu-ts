/**
 * Unit tests for header-name matching in `validateHeaders`: a schema key
 * written with capitals matches the header without regard to case, and the
 * record the schema validates carries the value under the key as written.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { validatedStateKey } from '@setu-ts/common';

import { createValidationMiddleware } from '../../src/middleware/validation-middleware.ts';
import { defaultFormatter } from '../../src/formatters/default-formatter.ts';
import { ValidationService } from '../../src/services/validation-service.ts';
import { createFakeContext } from '../fixtures/fake-runtime.ts';

const SERVICE = new ValidationService(defaultFormatter);

/** Validates the request headers with `schema` and answers the validated record. */
async function validatedHeaders(
  schema: unknown,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const { ctx, responseSnapshot } = createFakeContext({ request: { headers } });
  const middleware = createValidationMiddleware(schema, 'headers', SERVICE, defaultFormatter);
  await middleware(ctx, () => Promise.resolve());
  expect(responseSnapshot().status, JSON.stringify(headers)).toBe(200);
  return ctx.state.get(validatedStateKey('headers')) as Record<string, unknown>;
}

describe('validateHeaders — schema keys written with capitals', () => {
  it('carries the value under the key as written instead of the lowercase name', async () => {
    const value = await validatedHeaders(z.object({ 'X-Api-Key': z.string() }), {
      'x-api-key': 'secret',
    });
    expect(value).toEqual({ 'X-Api-Key': 'secret' });
    expect(Object.hasOwn(value, 'x-api-key')).toBe(false);
  });

  it('leaves an all-lowercase schema key unchanged', async () => {
    const value = await validatedHeaders(z.object({ 'x-api-key': z.string() }), {
      'x-api-key': 'secret',
    });
    expect(value).toEqual({ 'x-api-key': 'secret' });
  });

  it('gives both keys the value when they differ only in case', async () => {
    const value = await validatedHeaders(
      z.object({ 'X-Trace-Id': z.string(), 'X-TRACE-ID': z.string() }),
      { 'x-trace-id': 't-1' },
    );
    expect(value).toEqual({ 'X-Trace-Id': 't-1', 'X-TRACE-ID': 't-1' });
    expect(Object.hasOwn(value, 'x-trace-id')).toBe(false);
  });

  it('gives the lowercase key its value too when the schema also has a capitalised one', async () => {
    const value = await validatedHeaders(
      z.object({ 'x-id': z.string(), 'X-Id': z.string().optional() }),
      { 'x-id': '7' },
    );
    expect(value).toEqual({ 'x-id': '7', 'X-Id': '7' });
  });

  it('matches the keys of every option of a union', async () => {
    const schema = z.union([z.object({ 'X-Id': z.string() }), z.object({ 'X-Key': z.string() })]);
    expect(await validatedHeaders(schema, { 'x-id': '7' })).toEqual({ 'X-Id': '7' });
    expect(await validatedHeaders(schema, { 'x-key': 'k' })).toEqual({ 'X-Key': 'k' });
  });

  it('keeps the lowercase entry of a header no schema key matches', async () => {
    // A passthrough schema keeps what the record carries, so the assertion
    // reads the record the schema was given, not Zod's stripped output.
    const value = await validatedHeaders(z.looseObject({ 'X-Api-Key': z.string() }), {
      'x-api-key': 'secret',
      accept: 'application/json',
    });
    expect(value).toEqual({ 'X-Api-Key': 'secret', accept: 'application/json' });
  });

  it('matches headers of a schema found through wrappers', async () => {
    const value = await validatedHeaders(z.object({ 'Content-Type': z.string() }).readonly(), {
      'content-type': 'application/json',
    });
    expect(value).toEqual({ 'Content-Type': 'application/json' });
  });

  it('leaves a header absent that no schema key matches', async () => {
    const value = await validatedHeaders(z.looseObject({ 'X-Api-Key': z.string().optional() }), {
      accept: 'application/json',
    });
    expect(value).toEqual({ accept: 'application/json' });
    expect(Object.hasOwn(value, 'X-Api-Key')).toBe(false);
  });

  it('answers 400 when a matched header is missing', async () => {
    const { ctx, responseSnapshot } = createFakeContext({
      request: { headers: { accept: 'application/json' } },
    });
    const middleware = createValidationMiddleware(
      z.object({ 'X-Api-Key': z.string() }),
      'headers',
      SERVICE,
      defaultFormatter,
    );
    await middleware(ctx, () => Promise.resolve());
    expect(responseSnapshot().status).toBe(400);
  });
});
