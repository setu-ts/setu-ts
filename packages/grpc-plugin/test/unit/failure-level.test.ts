/**
 * Handler failures that are hard to read: the level choice must not throw,
 * or the failure would not be logged at all.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { isCallerFailure } from '../../src/transports/failure-level.ts';

describe('isCallerFailure', () => {
  const left = AbortSignal.abort();
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const readsCode = (error: unknown): number | undefined =>
    error instanceof Error ? (error as { code?: number }).code : undefined;

  it.each([
    [
      'a throwing getter',
      Object.defineProperty(new Error('x'), 'code', {
        get: () => {
          throw new Error('getter');
        },
      }),
    ],
    ['a revoked proxy', revoked.proxy],
  ])("takes %s for the server's fault", (_name, error) => {
    expect(isCallerFailure(error, undefined, readsCode)).toBe(false);
    expect(isCallerFailure(error, left, readsCode)).toBe(false);
    expect(isCallerFailure(error, left, () => undefined)).toBe(false);
  });

  it('stops at a cause chain without an end', () => {
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(isCallerFailure(loop, left, () => undefined)).toBe(false);
  });

  it("knows the caller's own cancellation", () => {
    expect(isCallerFailure(left.reason, left, () => undefined)).toBe(true);
    expect(isCallerFailure(new Error('x', { cause: left.reason }), left, () => undefined)).toBe(
      true,
    );
    expect(isCallerFailure(left.reason, undefined, () => undefined)).toBe(false);
  });
});
