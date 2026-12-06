/**
 * Drives the REAL `npm:@launchdarkly/node-server-sdk` import performed by
 * `loadLaunchDarklyModule`, so the production load path is exercised rather
 * than only the injected module seam.
 *
 * Guarded: when the package cannot be resolved (offline CI, no npm cache) the
 * loader must still fail with a descriptive `LaunchDarklyModuleError` rather
 * than a silent or opaque one — which is itself the assertion.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import {
  LaunchDarklyModuleError,
  loadLaunchDarklyModule,
} from '../../src/providers/launchdarkly-module.ts';
import { LaunchDarklyProvider } from '../../src/providers/launchdarkly-provider.ts';

describe('loadLaunchDarklyModule (guarded real import)', () => {
  it('either resolves the real SDK module or fails descriptively', async () => {
    let module: { init: unknown } | undefined;
    let error: Error | undefined;

    try {
      module = await loadLaunchDarklyModule();
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
    }

    if (module !== undefined) {
      // The real package resolved: `init` must be the synchronous factory the
      // provider calls. This is the fact the whole provider design rests on.
      expect(typeof module.init).toBe('function');
      return;
    }

    expect(error).toBeInstanceOf(LaunchDarklyModuleError);
    expect(error?.message).toContain('@launchdarkly/node-server-sdk');
  });

  it('reports a client built through the real module surface as a client', async () => {
    let module: Awaited<ReturnType<typeof loadLaunchDarklyModule>> | undefined;
    try {
      module = await loadLaunchDarklyModule();
    } catch {
      // Package unavailable — the descriptive-failure path is asserted above.
      return;
    }

    // Build against an offline configuration so no network call is made: the
    // SDK's `init` is synchronous and returns immediately either way.
    const client = module.init('sdk-key-not-used', { offline: true, sendEvents: false });
    try {
      expect(typeof client.initialized).toBe('function');
      expect(typeof client.boolVariation).toBe('function');
      expect(typeof client.allFlagsState).toBe('function');
      expect(typeof client.on).toBe('function');
      expect(typeof client.close).toBe('function');
    } finally {
      client.close();
    }
  });
});

describe('LaunchDarkly real SDK — TestData (guarded real import)', () => {
  it('answers a tenant rule through the multi-context', async () => {
    let integrations: typeof import('@launchdarkly/node-server-sdk/integrations') | undefined;
    try {
      integrations = await import('@launchdarkly/node-server-sdk/integrations');
    } catch {
      // Package unavailable — the descriptive-failure path is asserted above.
      return;
    }

    const td = new integrations.TestData();
    await td.update(
      td
        .flag('tenant-acme')
        .ifMatch('tenant', 'key', 'acme')
        .thenReturn(true)
        .fallthroughVariation(false),
    );

    const provider = new LaunchDarklyProvider({
      sdkKey: 'sdk-key-not-used',
      ldOptions: { updateProcessor: td.getFactory(), sendEvents: false, diagnosticOptOut: true },
    });
    await provider.start();
    try {
      expect(
        await provider.isEnabledAsync('tenant-acme', { userId: 'dave', tenantId: 'acme' }),
      ).toBe(true);
      expect(
        await provider.isEnabledAsync('tenant-acme', { userId: 'dave', tenantId: 'other' }),
      ).toBe(false);
    } finally {
      await provider.stop();
    }
  });

  it('evaluates mallory as mallory when a reserved key attribute names alice', async () => {
    let integrations: typeof import('@launchdarkly/node-server-sdk/integrations') | undefined;
    try {
      integrations = await import('@launchdarkly/node-server-sdk/integrations');
    } catch {
      return;
    }

    const td = new integrations.TestData();
    // Off for alice only, on for everyone else. The fallback is `false`, so an
    // answer of `true` for mallory can only come from a real evaluation of
    // mallory — never from the fallback, and never from alice's targeting.
    await td.update(
      td.flag('not-alice').variationForContext('user', 'alice', false).fallthroughVariation(true),
    );

    const provider = new LaunchDarklyProvider({
      sdkKey: 'sdk-key-not-used',
      fallbackValue: false,
      ldOptions: { updateProcessor: td.getFactory(), sendEvents: false, diagnosticOptOut: true },
    });
    await provider.start();
    try {
      const steered = { userId: 'mallory', attributes: { key: 'alice' } };
      // Positive control: alice's own context is targeted off.
      expect(await provider.isEnabledAsync('not-alice', { userId: 'alice' })).toBe(false);
      // The reserved `key` attribute does not turn mallory into alice.
      expect(await provider.isEnabledAsync('not-alice', steered)).toBe(true);
      // The sync read answers from the refilled snapshot once it lands — a
      // value the fallback cannot produce.
      await vi.waitFor(() => {
        expect(provider.isEnabled('not-alice', steered)).toBe(true);
      });
      await vi.waitFor(() => {
        expect(provider.isEnabled('not-alice', { userId: 'alice' })).toBe(false);
      });
    } finally {
      await provider.stop();
    }
  });
});
