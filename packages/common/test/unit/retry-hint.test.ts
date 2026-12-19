/**
 * The retry hint: the symbol-keyed brand through which the code that threw an
 * error tells retry predicates whether repeating the failed call can help.
 *
 * The reader is narrow on purpose — retry predicates decide from it, and the
 * gRPC client only checks an existing hint — so the tests pin the two
 * properties that keep it a channel and not a payload: the brand is invisible
 * to enumeration and serialization, and a hostile carrier reads as ABSENT
 * rather than throwing or changing value between reads.
 *
 * The cross-copy case is the reason the key is `Symbol.for` rather than
 * `Symbol()`: importing the module under a distinct URL makes Deno instantiate
 * its own module-level constants, which is the same situation as two copies of
 * this package resolved into one process (the `status-hint.test.ts` technique,
 * followed here).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import {
  RETRY_HINT,
  type RetryHint,
  retryHintOf,
  withRetryHint,
} from '../../src/errors/retry-hint.ts';

const secondCopy = (await import(
  '../../src/errors/retry-hint.ts?copy=2' as string
)) as typeof import('../../src/errors/retry-hint.ts');

/** The two decisions a library brands, one per side of the rule. */
const PERMANENT: RetryHint = { retryable: false };
const TRANSIENT: RetryHint = { retryable: true };

describe('retry hint', () => {
  it('round trips both decisions', () => {
    expect(retryHintOf(withRetryHint(new Error('down'), TRANSIENT))).toEqual(TRANSIENT);
    expect(retryHintOf(withRetryHint(new Error('no such order'), PERMANENT))).toEqual(PERMANENT);
  });

  it('should be invisible to enumeration and serialization', () => {
    // Non-enumerable and symbol-keyed, so a hinted error still serializes and
    // spreads exactly as it did — the brand is a channel for retry predicates,
    // not a payload a response ever carries.
    const error = withRetryHint(new Error('boom'), TRANSIENT);

    expect(Object.keys(error)).toEqual([]);
    expect(JSON.stringify({ ...error })).toBe('{}');
  });

  it('should return the SAME error reference, branded', () => {
    // Branding in place is what lets a rejection site write
    // `throw withRetryHint(error, hint)` as one statement.
    const error = new Error('boom');
    const returned = withRetryHint(error, PERMANENT);

    expect(returned).toBe(error);
  });

  it('should throw when branding a frozen error, as documented', () => {
    // The brand is a property defined on the error itself, so a non-extensible
    // one cannot carry it. Documented with `@throws` rather than swallowed:
    // a caller that must not lose the original error brands inside its own
    // try and rethrows the original on failure.
    const frozen = Object.freeze(new Error('boom'));

    expect(() => withRetryHint(frozen, PERMANENT)).toThrow(TypeError);
  });

  it('should read undefined from each value that cannot carry the decision', () => {
    // `catch` binds `unknown`, and a thrown string or null is legal
    // JavaScript, so the reader must not dereference them.
    expect(retryHintOf('a thrown string')).toBeUndefined();
    expect(retryHintOf(42)).toBeUndefined();
    expect(retryHintOf(undefined)).toBeUndefined();
    expect(retryHintOf(null)).toBeUndefined();
    expect(retryHintOf(new Error('unbranded'))).toBeUndefined();
  });

  it('should treat a non-boolean `retryable` as ABSENT', () => {
    // The key is global, so any package can stamp anything under it. Trusting
    // a truthy or numeric `retryable` would let a third party choose the
    // retry decision; a non-boolean reads as no hint, and the predicate then
    // falls back to the error's own status fields.
    for (const retryable of ['true', 1, 0, null, undefined, {}, []]) {
      const error = new Error('boom');
      Object.defineProperty(error, RETRY_HINT, {
        value: { retryable },
        configurable: true,
      });
      expect(retryHintOf(error), JSON.stringify(retryable)).toBeUndefined();
    }
  });

  it('should treat a non-object carrier as ABSENT', () => {
    for (const carrier of [42, 'hint', true, null]) {
      const error = new Error('boom');
      Object.defineProperty(error, RETRY_HINT, { value: carrier, configurable: true });
      expect(retryHintOf(error), String(carrier)).toBeUndefined();
    }
  });

  it('should read a throwing getter as ABSENT rather than throwing', () => {
    // The key is `Symbol.for`, so any package can define it — including as a
    // throwing getter. A predicate that reads the hint must not be able to
    // make the retry decision itself the fault. Both the carrier read and the
    // member read are covered, inside the ONE `try` the reader uses.
    const carrierThrows = new Error('boom');
    Object.defineProperty(carrierThrows, RETRY_HINT, {
      configurable: true,
      get() {
        throw new Error('hostile carrier getter');
      },
    });
    expect(retryHintOf(carrierThrows)).toBeUndefined();

    const memberThrows = new Error('boom');
    Object.defineProperty(memberThrows, RETRY_HINT, {
      configurable: true,
      value: {
        get retryable(): boolean {
          throw new Error('hostile member getter');
        },
      },
    });
    expect(retryHintOf(memberThrows)).toBeUndefined();
  });

  it('should read a STATEFUL getter exactly once, and freeze the snapshot', () => {
    // The snapshot is frozen, so a caller cannot mutate what the predicate
    // will act on. And `retryable` is read EXACTLY ONCE, so a getter that
    // changes value after the read cannot make the predicate act on a
    // decision the error never carried.
    let reads = 0;
    const error = new Error('boom');
    Object.defineProperty(error, RETRY_HINT, {
      configurable: true,
      value: {
        get retryable(): boolean {
          reads += 1;
          return reads === 1;
        },
      },
    });

    const hint = retryHintOf(error);

    expect(reads).toBe(1);
    expect(hint).toEqual({ retryable: true });
    expect(Object.isFrozen(hint)).toBe(true);
  });

  it('should use a GLOBAL symbol, so two copies of this package agree', () => {
    // `Symbol()` would miss on every read when two copies share a process —
    // silently, since a miss is indistinguishable from an unbranded error.
    expect(RETRY_HINT).toBe(Symbol.for('setu.retry.hint'));
  });

  it('really is a separate module copy', () => {
    // Vacuity guard for the test below: if the runtime ever deduplicated
    // these, the cross-copy assertion would prove nothing.
    expect(secondCopy.withRetryHint).not.toBe(withRetryHint);
    expect(secondCopy.RETRY_HINT).toBe(RETRY_HINT);
  });

  it('should be readable through a SEPARATE module instance of this package', () => {
    // The real cross-copy case: the grpc plugin brands through its copy of
    // `common` and the resilience plugin reads through its own. A local
    // `Symbol()` would make every one of those reads miss.
    const branded = secondCopy.withRetryHint(new Error('down'), PERMANENT);

    expect(retryHintOf(branded)).toEqual(PERMANENT);
  });
});
