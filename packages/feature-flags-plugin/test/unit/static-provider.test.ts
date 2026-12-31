/**
 * Tests for `StaticProvider` — immutable inline flags.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { StaticProvider } from '../../src/providers/static-provider.ts';
import type { FlagDefinition } from '../../src/interfaces/index.ts';

describe('StaticProvider', () => {
  it('type is "static"', () => {
    const provider = new StaticProvider({});
    expect(provider.type).toBe('static');
  });

  it('isEnabled reflects the inline map', () => {
    const flags: Record<string, FlagDefinition> = {
      'on-flag': { enabled: true },
      'off-flag': { enabled: false },
    };
    const provider = new StaticProvider(flags);
    expect(provider.isEnabled('on-flag')).toBe(true);
    expect(provider.isEnabled('off-flag')).toBe(false);
  });

  it('unknown flag → false', () => {
    const provider = new StaticProvider({});
    expect(provider.isEnabled('nonexistent')).toBe(false);
  });

  it('start resolves without effect', async () => {
    const provider = new StaticProvider({});
    await expect(provider.start()).resolves.toBeUndefined();
  });

  it('stop resolves without effect', async () => {
    const provider = new StaticProvider({});
    await expect(provider.stop()).resolves.toBeUndefined();
  });

  it('does not expose status()', () => {
    const provider = new StaticProvider({});
    expect('status' in provider).toBe(false);
  });

  it('allowlist on enabled flag', () => {
    const flags: Record<string, FlagDefinition> = {
      flag: { enabled: true, users: ['user1'], percentage: 50 },
    };
    const provider = new StaticProvider(flags);
    expect(provider.isEnabled('flag', { userId: 'user1' })).toBe(true);
  });

  it('refuses a definition with an unknown key, naming the flag, the key and the allowed keys', () => {
    expect(() => new StaticProvider({ beta: { enabled: true, rollout: 50 } } as never)).toThrow(
      TypeError,
    );
    expect(() => new StaticProvider({ beta: { enabled: true, rollout: 50 } } as never)).toThrow(
      `feature-flags-plugin: 'options.flags["beta"]' has unknown key 'rollout'; ` +
        `allowed keys are 'enabled', 'percentage', 'users', 'tenants'.`,
    );
  });

  it('treats an unknown key whose value is undefined as absent', () => {
    const provider = new StaticProvider({
      beta: { enabled: true, rollout: undefined } as never,
    });
    expect(provider.isEnabled('beta')).toBe(true);
  });

  it('prints an unknown key with no control characters and at most 100 characters', () => {
    let message = '';
    try {
      new StaticProvider({ beta: { enabled: true, ['bad\nkey']: 1 } } as never);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(`unknown key 'bad?key'`);
    expect(message).not.toContain('\n');
    let longMessage = '';
    try {
      new StaticProvider({ beta: { enabled: true, ['k'.repeat(120)]: 1 } } as never);
    } catch (error) {
      longMessage = (error as Error).message;
    }
    expect(longMessage).toContain(`'${'k'.repeat(100)}'`);
    expect(longMessage).not.toContain('k'.repeat(101));
  });

  it('refuses an empty users list, saying to leave the list out or name somebody', () => {
    expect(() => new StaticProvider({ beta: { enabled: true, users: [] } })).toThrow(TypeError);
    expect(() => new StaticProvider({ beta: { enabled: true, users: [] } })).toThrow(
      `'options.flags["beta"].users' must name at least one id; leave the list out or name somebody.`,
    );
  });

  it('refuses an empty tenants list, saying to leave the list out or name somebody', () => {
    expect(() => new StaticProvider({ beta: { enabled: true, tenants: [] } })).toThrow(TypeError);
    expect(() => new StaticProvider({ beta: { enabled: true, tenants: [] } })).toThrow(
      `'options.flags["beta"].tenants' must name at least one id; leave the list out or name somebody.`,
    );
  });
});
