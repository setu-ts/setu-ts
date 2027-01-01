/** The one rule for the status a client gets, shared by log, metrics and span. */
import { describe, expect, it } from 'vitest';
import {
  isClientAbort,
  servedStatusOf,
  setUpgradeIntent,
  withHttpStatusHint,
} from '../../src/index.ts';
import type { IResponse, IRequestContext } from '../../src/index.ts';

/** A minimal request context with just what the status rule reads. */
function contextWith(options: {
  signal?: AbortSignal;
  upgrade?: boolean;
  responder?: unknown;
  ended?: boolean;
  status?: number;
}): IRequestContext {
  const request = {
    method: 'GET',
    url: 'http://localhost/x',
    path: '/x',
    headers: new Headers(),
    json: (): Promise<never> => Promise.resolve({} as never),
    text: () => Promise.resolve(''),
    bytes: () => Promise.resolve(new Uint8Array()),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  if (options.upgrade === true) {
    setUpgradeIntent(request as never, {
      sink: { onOpen: () => {}, onMessage: () => {}, onClose: () => {}, onError: () => {} },
    });
  }
  const response = {
    ...(options.ended === undefined ? {} : { ended: options.ended }),
    snapshot: (): { status: number; headers: Headers; body: null } => ({
      status: options.status ?? 200,
      headers: new Headers(),
      body: null,
    }),
  };
  return {
    request: request as never,
    response: response as unknown as IResponse,
    state: new Map<string, unknown>(
      options.responder === undefined ? [] : [['exceptions:error-responder', options.responder]],
    ),
  } as unknown as IRequestContext;
}

const hinted = (status: number) =>
  withHttpStatusHint(new Error('refused'), { status, title: 'Refused', detail: 'Refused.' });

describe('servedStatusOf', () => {
  it('reads the thrown 4xx as the status the client gets', () => {
    expect(servedStatusOf(contextWith({}), { error: hinted(409) })).toBe(409);
  });

  it('reads the thrown 5xx as the status the client gets', () => {
    expect(servedStatusOf(contextWith({}), { error: new Error('disk full') })).toBe(500);
  });

  it('reads 499 when the thrown error is the abort of the client', () => {
    const client = new AbortController();
    client.abort(new Error('gone'));
    const ctx = contextWith({ signal: client.signal });
    expect(servedStatusOf(ctx, { error: client.signal.reason })).toBe(499);
  });

  it('keeps a real fault at 500 even when the client has left', () => {
    const client = new AbortController();
    client.abort(new Error('gone'));
    const ctx = contextWith({ signal: client.signal });
    expect(servedStatusOf(ctx, { error: new Error('disk full') })).toBe(500);
    expect(isClientAbort(ctx, new Error('disk full'))).toBe(false);
  });

  it('reads 499 for a client that left before the answer, with nothing thrown', () => {
    const client = new AbortController();
    client.abort();
    expect(servedStatusOf(contextWith({ signal: client.signal }))).toBe(499);
  });

  it('reads 101 for an accepted upgrade', () => {
    expect(servedStatusOf(contextWith({ upgrade: true, status: 200 }))).toBe(101);
  });

  it('reads the status of the thrown error for an upgrade that threw', () => {
    expect(servedStatusOf(contextWith({ upgrade: true }), { error: hinted(409) })).toBe(409);
  });

  it('reads 500 for a request nothing answered', () => {
    expect(servedStatusOf(contextWith({ ended: false, status: 200 }))).toBe(500);
  });

  it('reads the snapshot status of a response without an ended member', () => {
    expect(servedStatusOf(contextWith({ status: 204 }))).toBe(204);
  });

  it('uses the kernel fallback rule when no responder is in the state', () => {
    expect(servedStatusOf(contextWith({}), { error: hinted(409) })).toBe(409);
    expect(servedStatusOf(contextWith({}), { error: new Error('fault') })).toBe(500);
  });

  it('uses the kernel fallback rule for a responder without statusFor', () => {
    const responder = { respond: () => {} };
    const ctx = contextWith({ responder });
    expect(servedStatusOf(ctx, { error: hinted(409) })).toBe(409);
    expect(servedStatusOf(ctx, { error: new Error('fault') })).toBe(500);
  });

  it('reads the statusFor answer of the error responder', () => {
    const responder = { respond: () => {}, statusFor: () => 418 };
    expect(servedStatusOf(contextWith({ responder }), { error: new Error('fault') })).toBe(418);
  });
});

describe('isClientAbort', () => {
  it('is false while the client is still there, and for a fault after it left', () => {
    const client = new AbortController();
    expect(isClientAbort(contextWith({ signal: client.signal }), new Error('x'))).toBe(false);
    client.abort(new Error('gone'));
    expect(isClientAbort(contextWith({ signal: client.signal }), new Error('x'))).toBe(false);
    expect(isClientAbort(contextWith({ signal: client.signal }), client.signal.reason)).toBe(true);
  });
});
