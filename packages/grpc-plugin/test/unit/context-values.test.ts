import { describe, expect, it } from 'vitest';
import { contextValuesOf } from '../../src/interfaces/context-values.ts';
import type { CallContextKey } from '../../src/interfaces/context-values.ts';

const own: CallContextKey<string> = { id: Symbol('own'), defaultValue: 'unset' };
const other: CallContextKey<string> = { id: Symbol('other'), defaultValue: 'default' };

describe('the context values of a call', () => {
  it('keeps its own entry and holds the others itself without a caller', () => {
    const values = contextValuesOf(own, 'request');
    expect(values.get(other)).toBe('default');
    expect(values.set(other, 'mine').get(other)).toBe('mine');
    expect(values.delete(other).get(other)).toBe('default');
    expect(values.set(own, 'replaced').delete(own).get(own)).toBe('request');
  });

  it("reads and writes the caller's own values, all but its own entry", () => {
    const caller = contextValuesOf<string>({ id: Symbol('seed'), defaultValue: '' }, '');
    caller.set(other, 'from the caller');
    const values = contextValuesOf(own, 'request', caller);
    expect(values.get(other)).toBe('from the caller');
    values.set(other, 'changed');
    expect(caller.get(other)).toBe('changed');
    values.delete(other);
    expect(caller.get(other)).toBe('default');
    expect(values.get(own)).toBe('request');
  });
});
