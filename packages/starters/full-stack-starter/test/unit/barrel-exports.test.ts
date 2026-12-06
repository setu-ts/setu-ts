/**
 * @module full-stack-starter barrel export tests
 */
import { describe, expect, it } from 'vitest';
import * as fullStackStarter from '../../src/index.ts';

describe('full-stack-starter / barrel exports', () => {
  it('exports exactly the documented runtime surface', () => {
    const exportedNames = Object.keys(fullStackStarter);
    expect(new Set(exportedNames)).toEqual(
      new Set([
        'createFullStackApp',
        'buildFullStackPlugins',
        'createFullStackAppFromConfig',
        'fullStackConfigOf',
        'FullStackConfigUnavailableError',
        'REQUEST_LOCALIZER',
      ]),
    );
  });

  it('createFullStackAppFromConfig is a function', () => {
    expect(typeof fullStackStarter.createFullStackAppFromConfig).toBe('function');
  });

  it('createsFullStackApp is a function', () => {
    expect(typeof fullStackStarter.createFullStackApp).toBe('function');
  });

  it('buildFullStackPlugins is a function', () => {
    expect(typeof fullStackStarter.buildFullStackPlugins).toBe('function');
  });

  it('FullStackStarterOptions is a type (undefined at runtime)', () => {
    const fullStackStarterAny = fullStackStarter as Record<string, unknown>;
    expect(fullStackStarterAny['FullStackStarterOptions']).toBeUndefined();
  });

  it('StarterComposition is a type (undefined at runtime)', () => {
    const fullStackStarterAny = fullStackStarter as Record<string, unknown>;
    expect(fullStackStarterAny['StarterComposition']).toBeUndefined();
  });
});
