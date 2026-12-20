/**
 * Unit tests for the one transfer-list rule (M149 I8): `assertTransferList`
 * checks an array of `ArrayBuffer`s with no duplicate and none detached, for
 * BOTH sides of the worker protocol — the host's `WorkerRunOptions.transfer`
 * (label `transfer`) and the worker's `transferable()` buffers (label
 * `transferable() buffers`). The case table lives here, once; each consuming
 * package keeps one wiring test proving its call site goes through this rule
 * (`packages/worker-pool-plugin/test/unit/transfer.test.ts` and
 * `packages/runtime/test/unit/worker-transfer.test.ts`).
 */
import { describe, expect, it } from 'vitest';

import { assertTransferList } from '../../src/index.ts';

/** The labels the two real callers pass; every message is built from one. */
const LABELS: readonly string[] = ['transfer', 'transferable() buffers'];

/** Non-array values a JavaScript caller can actually pass. */
const NON_ARRAY_LISTS: readonly [name: string, value: unknown][] = [
  ['a string', 'nope'],
  ['a number', 42],
  ['a plain object', { 0: new ArrayBuffer(4) }],
  ['null', null],
];

/** Non-`ArrayBuffer` elements; `SharedArrayBuffer` is shared, never moved. */
const NON_BUFFER_ELEMENTS: readonly [name: string, value: unknown][] = [
  ['a Uint8Array', new Uint8Array(4)],
  ['a SharedArrayBuffer', new SharedArrayBuffer(4)],
  ['a plain object', {}],
  ['null', null],
  ['a number', 7],
];

/** Detaches a buffer the way a real transfer does, so "detached" is a real state. */
function detach(buffer: ArrayBuffer): void {
  structuredClone(buffer, { transfer: [buffer] });
}

describe('assertTransferList', () => {
  it.each(NON_ARRAY_LISTS)('should refuse %s with RangeError naming the label', (_name, value) => {
    for (const label of LABELS) {
      expect(() => assertTransferList(value, label)).toThrow(
        `${label} must be an array of ArrayBuffer`,
      );
    }
  });

  it.each(NON_BUFFER_ELEMENTS)(
    'should refuse a non-ArrayBuffer element (%s) with RangeError naming the index',
    (_name, value) => {
      for (const label of LABELS) {
        expect(() => assertTransferList([new ArrayBuffer(4), value], label)).toThrow(
          `${label}[1] must be an ArrayBuffer`,
        );
      }
    },
  );

  it('should refuse the same buffer listed twice with RangeError', () => {
    const buffer = new ArrayBuffer(8);
    for (const label of LABELS) {
      expect(() => assertTransferList([buffer, buffer], label)).toThrow(
        `${label}[1] duplicates an earlier entry`,
      );
    }
  });

  it('should refuse an already detached buffer with RangeError', () => {
    const buffer = new ArrayBuffer(8);
    detach(buffer);
    expect(buffer.detached).toBe(true);
    for (const label of LABELS) {
      expect(() => assertTransferList([buffer], label)).toThrow(`${label}[0] is already detached`);
    }
  });

  it('should accept a zero-length buffer that is not detached', () => {
    // Detachment is proven by `.detached`, not by size: an empty buffer is a
    // valid transfer and must not be refused as "detached".
    const buffer = new ArrayBuffer(0);
    expect(() => assertTransferList([buffer], 'transfer')).not.toThrow();
  });

  it('should accept an empty list', () => {
    expect(assertTransferList([], 'transfer')).toEqual([]);
  });

  it('should return a copy the caller cannot mutate through', () => {
    const buffer = new ArrayBuffer(4);
    const list = [buffer];

    const validated = assertTransferList(list, 'transfer');

    expect(validated).not.toBe(list);
    expect(validated).toEqual([buffer]);
    // Mutating the caller's array after validation cannot change the list a
    // caller posts — the pool and `transferable()` both post this copy.
    list.push(new ArrayBuffer(4));
    expect(validated).toHaveLength(1);
  });

  it('should refuse a forged or proxied buffer with RangeError, not the getter TypeError', () => {
    const forged: unknown = Object.setPrototypeOf({}, ArrayBuffer.prototype);
    const proxied: unknown = new Proxy(new ArrayBuffer(4), {});

    expect(() => assertTransferList([forged], 'transfer')).toThrow(
      new RangeError('transfer[0] must be an ArrayBuffer'),
    );
    expect(() => assertTransferList([new ArrayBuffer(1), proxied], 'transfer')).toThrow(
      new RangeError('transfer[1] must be an ArrayBuffer'),
    );
    const ownProperty: unknown = Object.setPrototypeOf({ detached: false }, ArrayBuffer.prototype);
    const trapped: unknown = new Proxy(new ArrayBuffer(4), {
      get: (target, key) => (key === 'detached' ? false : Reflect.get(target, key)),
    });
    expect(() => assertTransferList([ownProperty], 'transfer')).toThrow(RangeError);
    expect(() => assertTransferList([trapped], 'transfer')).toThrow(RangeError);
  });
});
