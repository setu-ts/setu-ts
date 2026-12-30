/**
 * Tests for `MemoryProvider` — mutable in-process store.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import type { FlagDefinition } from '../../src/interfaces/index.ts';

describe('MemoryProvider', () => {
  it('type is "memory"', () => {
    const provider = new MemoryProvider();
    expect(provider.type).toBe('memory');
  });

  it('starts empty', () => {
    const provider = new MemoryProvider();
    expect(provider.isEnabled('any')).toBe(false);
  });

  it('setFlag / isEnabled reflects change', () => {
    const provider = new MemoryProvider();
    provider.setFlag('beta', { enabled: true });
    expect(provider.isEnabled('beta')).toBe(true);
  });

  it('removeFlag makes it unknown (false)', () => {
    const provider = new MemoryProvider({ beta: { enabled: true } });
    expect(provider.isEnabled('beta')).toBe(true);
    provider.removeFlag('beta');
    expect(provider.isEnabled('beta')).toBe(false);
  });

  it('replaceFlags mutates the full store', () => {
    const provider = new MemoryProvider({ a: { enabled: true } });
    expect(provider.isEnabled('a')).toBe(true);
    expect(provider.isEnabled('b')).toBe(false);
    provider.replaceFlags({ b: { enabled: true } });
    expect(provider.isEnabled('a')).toBe(false);
    expect(provider.isEnabled('b')).toBe(true);
  });

  it('write → read-back through isEnabled covers evaluateFlag path', () => {
    const provider = new MemoryProvider();
    const def: FlagDefinition = {
      enabled: true,
      users: ['user1'],
      percentage: 50,
    };
    provider.setFlag('targeted', def);
    // user1 is in the allowlist, so on ahead of the percentage
    expect(provider.isEnabled('targeted', { userId: 'user1' })).toBe(true);
    // "other" has bucket("targeted", "other") = 5340 (pinned from flag-evaluator),
    // which is >= the 5000 steps for 50% → false.
    expect(provider.isEnabled('targeted', { userId: 'other' })).toBe(false);
  });

  it('start / stop no-op', async () => {
    const provider = new MemoryProvider();
    await expect(provider.start()).resolves.toBeUndefined();
    await expect(provider.stop()).resolves.toBeUndefined();
  });

  it('does not expose status()', () => {
    const provider = new MemoryProvider();
    expect('status' in provider).toBe(false);
  });

  it('refuses a setFlag with an unknown key and changes nothing', () => {
    const provider = new MemoryProvider({ beta: { enabled: true } });
    expect(() => provider.setFlag('beta', { enabled: false, rollout: 50 } as never)).toThrow(
      TypeError,
    );
    expect(provider.isEnabled('beta')).toBe(true);
    expect(() => provider.setFlag('new', { enabled: true, extra: 1 } as never)).toThrow(
      `'flags["new"]' has unknown key 'extra'`,
    );
    expect(provider.isEnabled('new')).toBe(false);
  });

  it('refuses a setFlag with an empty users or tenants list and changes nothing', () => {
    const provider = new MemoryProvider({ beta: { enabled: true } });
    expect(() => provider.setFlag('beta', { enabled: true, users: [] })).toThrow(
      `'flags["beta"].users' must name at least one id; leave the list out or name somebody.`,
    );
    expect(() => provider.setFlag('beta', { enabled: true, tenants: [] })).toThrow(
      `'flags["beta"].tenants' must name at least one id; leave the list out or name somebody.`,
    );
    expect(provider.isEnabled('beta')).toBe(true);
  });

  it('refuses a malformed initial flag at construction', () => {
    expect(() => new MemoryProvider({ beta: { enabled: true, users: [] } })).toThrow(TypeError);
    expect(() => new MemoryProvider({ beta: { enabled: true, extra: 1 } } as never)).toThrow(
      `'options.flags["beta"]' has unknown key 'extra'`,
    );
  });
});
