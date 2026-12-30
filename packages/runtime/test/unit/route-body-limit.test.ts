/**
 * `IRequest.routeMaxBodyBytes` on the served request: the route's limit replaces
 * the server's `maxBodyBytes`, the first assignment replaces and a later one can
 * only lower the effective bound, and the getter reports the route's limit.
 *
 * @module
 */
import type { IRequest } from '@setu-ts/common';
import { describe, expect, it } from 'vitest';
import { RequestBodyTooLargeError } from '../../src/index.ts';
import { mapWebRequestToFrameworkRequest } from '../../src/adapters/shared/fetch-mapping.ts';

const post = (body: string): Request =>
  new Request('http://a.test/upload', { method: 'POST', body });

/** Assigns the limit as the kernel does: the contract's member is read-only to handlers. */
function assignLimit(request: IRequest, limit: number | undefined): void {
  Reflect.set(request, 'routeMaxBodyBytes', limit);
}

describe('routeMaxBodyBytes on a served request', () => {
  it('is absent until the kernel assigns it, and the server bound applies', async () => {
    const request = mapWebRequestToFrameworkRequest(post('hello'), 2);
    expect(request.routeMaxBodyBytes).toBeUndefined();
    await expect(request.bytes()).rejects.toThrow(RequestBodyTooLargeError);
  });

  it('the first assignment replaces the server bound upward', async () => {
    const request = mapWebRequestToFrameworkRequest(post('hello'), 2);
    assignLimit(request, 10);
    expect(request.routeMaxBodyBytes).toBe(10);
    expect((await request.bytes()).byteLength).toBe(5);
  });

  it('the first assignment replaces the server bound downward', async () => {
    const request = mapWebRequestToFrameworkRequest(post('hello'), 100);
    assignLimit(request, 3);
    expect(request.routeMaxBodyBytes).toBe(3);
    await expect(request.bytes()).rejects.toThrow(RequestBodyTooLargeError);
  });

  it('a refusal names whichever limit was in force, by either reader', async () => {
    const refusals = async (serverLimit: number, routeLimit?: number): Promise<string[]> => {
      const read = async (run: (request: IRequest) => Promise<unknown>): Promise<string> => {
        const request = mapWebRequestToFrameworkRequest(post('hello'), serverLimit);
        if (routeLimit !== undefined) assignLimit(request, routeLimit);
        return await run(request).then(
          () => 'accepted',
          (error: Error) => error.message,
        );
      };
      return [
        await read((request) => request.bytes()),
        await read((request) => new Response(request.bodyStream!()).arrayBuffer()),
      ];
    };
    for (const message of await refusals(100, 2)) {
      expect(message).toContain("the route's maxBodyBytes");
    }
    for (const message of await refusals(2)) {
      expect(message).toContain('RuntimePlugin({ maxBodyBytes })');
    }
  });

  it('a later assignment can only lower the effective bound', async () => {
    const request = mapWebRequestToFrameworkRequest(post('x'.repeat(15)), 100);
    assignLimit(request, 10);
    assignLimit(request, 20);
    // The getter reports the route's (latest) limit, but the bound stays 10.
    expect(request.routeMaxBodyBytes).toBe(20);
    await expect(request.bytes()).rejects.toThrow(RequestBodyTooLargeError);
  });

  it('a later assignment of undefined keeps the present bound', async () => {
    const request = mapWebRequestToFrameworkRequest(post('x'.repeat(15)), 100);
    assignLimit(request, 10);
    assignLimit(request, undefined);
    expect(request.routeMaxBodyBytes).toBeUndefined();
    await expect(request.bytes()).rejects.toThrow(RequestBodyTooLargeError);
  });

  it('a route limit bounds even when the server has none', async () => {
    const request = mapWebRequestToFrameworkRequest(post('hello'));
    assignLimit(request, 3);
    await expect(request.bytes()).rejects.toThrow(RequestBodyTooLargeError);
    const ok = mapWebRequestToFrameworkRequest(post('hello'));
    assignLimit(ok, 5);
    expect((await ok.bytes()).byteLength).toBe(5);
  });

  it('bounds text(), json() and formData() by the effective bound', async () => {
    const text = mapWebRequestToFrameworkRequest(post('hello'), 100);
    assignLimit(text, 3);
    await expect(text.text()).rejects.toThrow(RequestBodyTooLargeError);

    const json = mapWebRequestToFrameworkRequest(post('"hello"'), 100);
    assignLimit(json, 3);
    await expect(json.json()).rejects.toThrow(RequestBodyTooLargeError);

    const form = mapWebRequestToFrameworkRequest(
      new Request('http://a.test/upload', {
        method: 'POST',
        body: 'a=hello',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      }),
      100,
    );
    assignLimit(form, 3);
    await expect(form.formData!()).rejects.toThrow(RequestBodyTooLargeError);
  });

  it('bounds the default bodyStream() by the effective bound', async () => {
    const request = mapWebRequestToFrameworkRequest(post('hello'), 100);
    assignLimit(request, 3);
    const stream = request.bodyStream!();
    const reader = stream.getReader();
    let failed: unknown;
    try {
      while (!(await reader.read()).done);
    } catch (error) {
      failed = error;
    }
    expect(failed).toBeInstanceOf(RequestBodyTooLargeError);
  });

  it('an explicit bodyStream({ maxBytes }) still wins over the route limit', async () => {
    const request = mapWebRequestToFrameworkRequest(post('hello'), 100);
    assignLimit(request, 3);
    const stream = request.bodyStream!({ maxBytes: 10 });
    expect(await new Response(stream).text()).toBe('hello');
  });

  it('an already memoized body is not read again after a later assignment', async () => {
    const request = mapWebRequestToFrameworkRequest(post('hello'), 100);
    assignLimit(request, 10);
    const first = await request.bytes();
    assignLimit(request, 1);
    // The buffered read already happened; the cached bytes are returned as-is.
    expect(await request.bytes()).toBe(first);
  });

  it('the route limit still refuses with a Workers FixedLengthStream global present', async () => {
    const globals = globalThis as typeof globalThis & { FixedLengthStream?: unknown };
    const original = globals.FixedLengthStream;
    globals.FixedLengthStream = class FixedLengthStream {
      constructor(_length: number) {}
      get readable(): ReadableStream<Uint8Array> {
        return new ReadableStream<Uint8Array>();
      }
      get writable(): WritableStream<Uint8Array> {
        return new WritableStream<Uint8Array>();
      }
    };
    try {
      const request = mapWebRequestToFrameworkRequest(post('x'.repeat(20)), 100);
      assignLimit(request, 5);
      const reader = request.bodyStream!().getReader();
      let failed: unknown;
      try {
        while (!(await reader.read()).done);
      } catch (error) {
        failed = error;
      }
      expect(failed).toBeInstanceOf(RequestBodyTooLargeError);
    } finally {
      if (original === undefined) delete globals.FixedLengthStream;
      else globals.FixedLengthStream = original;
    }
  });
});
