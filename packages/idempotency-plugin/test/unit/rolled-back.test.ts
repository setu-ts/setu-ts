/**
 * Unit tests for the rolled-back tracker: which thrown values a `within`
 * callback produced, and how far the middleware looks down a `cause` chain.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { markRolledBack, isRolledBackError } from '../../src/core/rolled-back.ts';

describe('markRolledBack / isRolledBackError', () => {
  it('remembers an object and answers for it', () => {
    const thrown = new Error('rolled back');
    expect(isRolledBackError(thrown)).toBe(false);
    markRolledBack(thrown);
    expect(isRolledBackError(thrown)).toBe(true);
  });

  it('ignores non-object thrown values', () => {
    markRolledBack('text');
    markRolledBack(42);
    markRolledBack(null);
    markRolledBack(undefined);
    expect(isRolledBackError('text')).toBe(false);
  });

  it('walks a cause chain down to five hops', () => {
    const thrown = new Error('thrown');
    markRolledBack(thrown);
    let current: unknown = thrown;
    for (let depth = 1; depth <= 5; depth++) {
      current = new Error(`wrapper ${depth}`, { cause: current });
      expect(isRolledBackError(current)).toBe(true);
    }
    const tooDeep = new Error('wrapper 6', { cause: current });
    expect(isRolledBackError(tooDeep)).toBe(false);
  });

  it('stops at a non-object cause', () => {
    const wrapper = new Error('wrapper', { cause: 'text cause' });
    expect(isRolledBackError(wrapper)).toBe(false);
  });

  it('answers false when reading a cause throws', () => {
    const hostile = {
      get cause(): never {
        throw new Error('cause getter');
      },
    };
    expect(isRolledBackError(hostile)).toBe(false);
  });

  it('answers false for a primitive and a causeless object', () => {
    expect(isRolledBackError(5)).toBe(false);
    expect(isRolledBackError({ other: true })).toBe(false);
  });
});
