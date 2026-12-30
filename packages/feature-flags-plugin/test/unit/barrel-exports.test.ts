/**
 * Tests that every symbol declared in §4 is exported from the barrel.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import * as barrel from '../../src/index.ts';

describe('barrel exports', () => {
  it('exports FeatureFlagsPlugin', () => {
    expect(barrel.FeatureFlagsPlugin).toBeDefined();
    expect(typeof barrel.FeatureFlagsPlugin).toBe('function');
  });

  it('exports FeatureFlagService', () => {
    expect(barrel.FeatureFlagService).toBeDefined();
    expect(typeof barrel.FeatureFlagService).toBe('function');
  });

  it('exports createProvider', () => {
    expect(barrel.createProvider).toBeDefined();
    expect(typeof barrel.createProvider).toBe('function');
  });

  it('exports createFlagGuard', () => {
    expect(barrel.createFlagGuard).toBeDefined();
    expect(typeof barrel.createFlagGuard).toBe('function');
  });

  it('exports StaticProvider', () => {
    expect(barrel.StaticProvider).toBeDefined();
    expect(typeof barrel.StaticProvider).toBe('function');
    expect((barrel as Record<string, unknown>).ConfigProvider).toBeUndefined();
  });

  it('exports MemoryProvider', () => {
    expect(barrel.MemoryProvider).toBeDefined();
    expect(typeof barrel.MemoryProvider).toBe('function');
  });

  it('exports DatabaseProvider', () => {
    expect(barrel.DatabaseProvider).toBeDefined();
    expect(typeof barrel.DatabaseProvider).toBe('function');
  });
});

describe('barrel exports — LaunchDarkly', () => {
  it('exports LaunchDarklyProvider', () => {
    expect(barrel.LaunchDarklyProvider).toBeDefined();
    expect(typeof barrel.LaunchDarklyProvider).toBe('function');
  });

  it('exports toLaunchDarklyContext', () => {
    expect(typeof barrel.toLaunchDarklyContext).toBe('function');
  });

  it('exports the module seam and its error', () => {
    expect(typeof barrel.adaptLaunchDarklyModule).toBe('function');
    expect(typeof barrel.loadLaunchDarklyModule).toBe('function');
    expect(typeof barrel.LaunchDarklyModuleError).toBe('function');
  });
});
