import { describe, expect, it } from 'vitest';
import { httpStatusHintOf, serializeError } from '@setu-ts/common';
import type { IRequest, ISessionService } from '@setu-ts/common';
import { InvalidPrincipalError } from '../../src/errors.ts';
import { SessionStrategy } from '../../src/strategies/session-strategy.ts';
import { AuthSessionStrategy } from '../../src/strategies/auth-session-strategy.ts';
import {
  AUTH_CHECK_TIMEOUT_MS,
  AuthCheckError,
  createAuthCheck,
  runAuthCheck,
} from '../../src/utils/auth-check.ts';
import { flush, manualTiming } from '../fixtures/scoped.ts';

describe('the bounded auth check', () => {
  it('answers what the call answers', async () => {
    expect(await runAuthCheck('x', () => 1)).toBe(1);
    expect(await runAuthCheck('x', () => Promise.resolve(null))).toBeNull();
  });

  it('names the source of a throw and a rejection, and keeps the cause', async () => {
    const cause = new Error('down');
    for (const call of [
      () => {
        throw cause;
      },
      () => Promise.reject(cause),
    ]) {
      const error = await runAuthCheck('the store', call).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(AuthCheckError);
      expect(error).toMatchObject({ source: 'the store', cause });
      expect((error as Error).message).not.toContain('down');
    }
  });

  it('keeps an unusable user apart from an outage', async () => {
    const error = new InvalidPrincipalError('the store', 'id');
    await expect(runAuthCheck('the store', () => Promise.reject(error))).rejects.toBe(error);
  });

  it('carries the 503 for a caller outside the request check, and no text of the cause', () => {
    const error = new AuthCheckError('the store', new Error('canary-77'));
    expect(httpStatusHintOf(error)?.status).toBe(503);
    expect(JSON.stringify(serializeError(error))).not.toContain('canary');
  });

  it('gives up on a call that never answers', async () => {
    const timing = manualTiming();
    let settled: unknown;
    void createAuthCheck(timing)('the store', () => new Promise(() => {})).catch(
      (error: unknown) => {
        settled = error;
      },
    );
    timing.advance(AUTH_CHECK_TIMEOUT_MS - 1);
    await flush();
    expect(settled).toBeUndefined();
    timing.advance(1);
    await flush();
    expect(settled).toBeInstanceOf(AuthCheckError);
    expect(timing.pending()).toBe(0);
  });
});

it('a session store that is down is not "no session"', async () => {
  const sessionService = {
    fromHeaders: () => Promise.reject(new Error('redis down')),
  } as unknown as ISessionService;
  const request = { headers: new Headers({ cookie: 'sid=1' }) } as unknown as IRequest;
  for (const strategy of [
    new SessionStrategy({ sessionService, toPrincipal: () => ({ id: 'u' }) }),
    new AuthSessionStrategy({ sessionService }),
  ]) {
    await expect(strategy.authenticate(request)).rejects.toMatchObject({
      source: 'the session store',
    });
  }
});
