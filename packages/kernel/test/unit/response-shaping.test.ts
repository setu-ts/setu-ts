/**
 * Dispatch installs the route's precomputed shaper, and every error
 * path bypasses it.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { ResponseSchemaError, writeUnshapedJson } from '@setu-ts/common';

import { ResponseBuilder } from '../../src/context/response.ts';
import type { ResponseShaper } from '../../src/context/response.ts';

/** A shaper that rejects the body, as a failed validation does. */
function failingShaper(): ResponseShaper {
  return () => {
    throw new ResponseSchemaError('GET /x', 200, []);
  };
}

describe('ResponseBuilder response shaping', () => {
  it('shapes the JSON body with the current status', () => {
    const builder = new ResponseBuilder();
    const statuses: number[] = [];
    builder.setResponseShaper((status, body) => {
      statuses.push(status);
      return { ...(body as Record<string, unknown>), shaped: true };
    });
    builder.json({ id: 1 });
    builder.status(201);
    expect(builder.snapshot().status).toBe(201);
    expect(statuses).toEqual([200, 201]);
    expect(builder.snapshot().body).toBe(JSON.stringify({ id: 1, shaped: true }));
    expect(statuses).toEqual([200, 201]);
  });

  it('keeps the last shaped body for a status the shaper does not declare', () => {
    const builder = new ResponseBuilder();
    const declared = new Set([200, 201]);
    // Like the kernel's shaper: an undeclared status returns the body unchanged.
    const shaper = Object.assign(
      (status: number, body: unknown) =>
        declared.has(status) ? { ...(body as Record<string, unknown>), secret: undefined } : body,
      { declares: (status: number) => declared.has(status) },
    );
    builder.setResponseShaper(shaper);
    builder.json({ id: 1, secret: 's' });
    builder.status(500);
    expect(builder.snapshot().body).toBe(JSON.stringify({ id: 1 }));
    builder.status(201);
    expect(builder.snapshot().body).toBe(JSON.stringify({ id: 1 }));
  });

  it('keeps a failed re-check when the status then moves to an undeclared one', () => {
    const builder = new ResponseBuilder();
    const shaper = Object.assign(
      (status: number, body: unknown) => {
        if (status === 201) throw new ResponseSchemaError('GET /x', 201, []);
        return body;
      },
      { declares: (status: number) => status === 200 || status === 201 },
    );
    builder.setResponseShaper(shaper);
    builder.json({ id: 1 });
    builder.status(201);
    builder.status(500);
    expect(builder.snapshot().body).toBeNull();
    expect(() => builder.assertResponseShape()).toThrow(ResponseSchemaError);
  });

  it('passes the body through when no shaper is installed', () => {
    const builder = new ResponseBuilder();
    builder.json({ raw: true });
    expect(builder.snapshot().body).toBe(JSON.stringify({ raw: true }));
  });

  it('throws at json() and preserves the previous body', () => {
    const builder = new ResponseBuilder();
    builder.text('fallback');
    builder.setResponseShaper(failingShaper());
    expect(() => builder.json({ next: true })).toThrow(ResponseSchemaError);
    expect(builder.snapshot().body).toBe('fallback');
  });

  it('keeps a live stream when json() fails shaping', () => {
    const builder = new ResponseBuilder();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    builder.stream(stream);
    builder.setResponseShaper(failingShaper());
    expect(() => builder.json({ next: true })).toThrow(ResponseSchemaError);
    expect(builder.snapshot()).toMatchObject({ streaming: true, body: stream });
    expect(cancel).not.toHaveBeenCalled();
  });

  it('clears the kept JSON and a failed status check when the shaper is removed', () => {
    const builder = new ResponseBuilder();
    builder.setResponseShaper((status, body) =>
      status === 200 ? body : failingShaper()(status, body),
    );
    builder.json({ valid: true });
    builder.status(201);
    expect(() => builder.assertResponseShape()).toThrow(ResponseSchemaError);
    builder.setResponseShaper(undefined);
    builder.status(503);
    expect(() => builder.assertResponseShape()).not.toThrow();
  });

  it('discards a failed status check when an error writer replaces the body', () => {
    const builder = new ResponseBuilder();
    builder.setResponseShaper((status, body) =>
      status === 200 ? body : failingShaper()(status, body),
    );
    builder.json({ valid: true });
    builder.status(201);
    expect(() => builder.assertResponseShape()).toThrow(ResponseSchemaError);
    expect(builder.snapshot()).toMatchObject({ status: 201, body: null });
    writeUnshapedJson(builder, 500, { error: 'fallback' });
    expect(builder.snapshot()).toMatchObject({ status: 500, body: '{"error":"fallback"}' });
    expect(() => builder.assertResponseShape()).not.toThrow();
  });

  it('writes an unshaped JSON body through the respondWithError seam', () => {
    const builder = new ResponseBuilder();
    builder.setResponseShaper(() => ({ shaped: true }));
    builder.writeUnshapedJson({ error: 'Bad Request' });
    expect(builder.snapshot().body).toBe(JSON.stringify({ error: 'Bad Request' }));
    // The shaped path still applies the shaper.
    builder.json({ id: 1 });
    expect(builder.snapshot().body).toBe(JSON.stringify({ shaped: true }));
  });
});
