/**
 * Health-indicator names the installed plugins already claim (M70g — register row A1).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import {
  findPluginIndicatorClaim,
  findPluginNameClaim,
  PLUGIN_CLAIMS,
  PLUGIN_HEALTH_INDICATORS,
} from '../../../src/utils/plugin-claims.ts';
import { findNameConflict } from '../../../src/utils/name-conflicts.ts';

describe('findPluginIndicatorClaim', () => {
  it('reports the plugin that claims the name', () => {
    expect(findPluginIndicatorClaim('database', new Set(['database-plugin']))).toBe(
      'database-plugin',
    );
    expect(findPluginIndicatorClaim('static-files', new Set(['static-plugin']))).toBe(
      'static-plugin',
    );
    // A plugin may claim more than one name (M107/M108: the outbox and inbox indicators).
    expect(findPluginIndicatorClaim('messaging', new Set(['messaging-plugin']))).toBe(
      'messaging-plugin',
    );
    expect(findPluginIndicatorClaim('outbox', new Set(['messaging-plugin']))).toBe(
      'messaging-plugin',
    );
    expect(findPluginIndicatorClaim('inbox', new Set(['messaging-plugin']))).toBe(
      'messaging-plugin',
    );
  });

  it('reports nothing when the claiming plugin is not installed', () => {
    // The whole point of reading the detected set: a name is only taken if the
    // plugin that takes it is actually in the project.
    expect(findPluginIndicatorClaim('database', new Set())).toBe(undefined);
    expect(findPluginIndicatorClaim('database', new Set(['cache-plugin']))).toBe(undefined);
  });

  it('reports nothing for a name no plugin claims', () => {
    expect(findPluginIndicatorClaim('billing-schema', new Set(['database-plugin']))).toBe(
      undefined,
    );
  });

  it('records only kebab-case identifiers, since that is all a name can derive to', () => {
    for (const [pkg, names] of PLUGIN_HEALTH_INDICATORS) {
      expect(pkg.endsWith('-plugin')).toBe(true);
      for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9-]*$/);
    }
  });
});

describe('findNameConflict against an installed plugin', () => {
  const empty = { artifacts: {}, modules: [] as readonly string[] };

  it('refuses a health indicator whose name a plugin already registers', () => {
    const conflict = findNameConflict(
      'health-indicator',
      'database',
      new Set(['database-plugin']),
      empty.artifacts,
      empty.modules,
    );

    expect(conflict?.claimedBy).toBe('the installed plugin @setu-ts/database-plugin');
    expect(conflict?.resource).toContain('database');
    // The consequence names the failure the developer would otherwise meet at boot.
    expect(conflict?.consequence).toContain('app.start()');
    expect(conflict?.remedy).toContain('@setu-ts/database-plugin');
  });

  it('allows the name when that plugin is absent', () => {
    expect(
      findNameConflict('health-indicator', 'database', new Set(), empty.artifacts, empty.modules),
    ).toBe(undefined);
  });

  it('does not apply the plugin table to any other schematic', () => {
    // `setu g service cache` is fine in a project with `cache-plugin`: a service
    // token and a health-indicator name are different namespaces.
    expect(
      findNameConflict(
        'service',
        'cache',
        new Set(['cache-plugin']),
        empty.artifacts,
        empty.modules,
      ),
    ).toBe(undefined);
  });
});

describe('findPluginNameClaim', () => {
  it('reports an installed package by plugin name and by capability', () => {
    for (const name of ['mail-plugin', 'mail', 'mail-events']) {
      expect(findPluginNameClaim(name, new Set(['mail-plugin']))).toEqual({
        claimedBy: 'the installed plugin @setu-ts/mail-plugin',
        optional: false,
        remedy: 'remove @setu-ts/mail-plugin from the project',
      });
      expect(findPluginNameClaim(name, new Set(['kernel', 'cache-plugin']))).toBe(undefined);
    }
  });

  it('marks a capability only an option adds', () => {
    expect(findPluginNameClaim('jwt', new Set(['auth-plugin']))?.optional).toBe(true);
    expect(findPluginNameClaim('authentication', new Set(['auth-plugin']))?.optional).toBe(false);
  });

  it('reports what a starter registers, set or not', () => {
    const logger = findPluginNameClaim('logger', new Set(['rest-starter']));
    expect(logger?.claimedBy).toContain('createRestApp');
    expect(logger?.optional).toBe(false);
    const session = findPluginNameClaim('session', new Set(['microservice-starter']));
    expect(session?.claimedBy).toContain('createMicroserviceApp');
    expect(session?.optional).toBe(true);
    expect(session?.remedy).toContain('session option');
  });

  it('reserves the names every application holds', () => {
    for (const name of ['runtime', 'http-adapter', 'message-handlers'])
      expect(findPluginNameClaim(name, new Set())).toBeDefined();
    expect(findPluginNameClaim('billing', new Set(PLUGIN_CLAIMS.keys()))).toBe(undefined);
  });
});

describe('findNameConflict for a generated plugin', () => {
  const conflict = (name: string, ...packages: string[]) =>
    findNameConflict('plugin', name, new Set(packages), {}, []);

  it('says the application would not start', () => {
    expect(conflict('cache', 'cache-plugin')?.consequence).toBe(
      'the kernel refuses a duplicate plugin name or capability, so the application would not start',
    );
    expect(conflict('jwt', 'auth-plugin')?.consequence).toMatch(/once the option .* is set$/);
    expect(conflict('billing', 'auth-plugin', 'cache-plugin')).toBe(undefined);
  });
});
