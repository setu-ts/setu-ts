import * as nodeFs from 'node:fs/promises';
/** Guards the realtime clients from loading the whole of `@setu-ts/common`. */

import { describe, expect, it } from 'vitest';

const MODULES = [
  'sse-contracts.ts',
  'sse-frame-parser.ts',
  'sse-client.ts',
  'websocket-contracts.ts',
  'realtime-client.ts',
  'reconnect-jitter.ts',
] as const;

/**
 * Every `import ... from '<specifier>'`, capturing whether it is type-only.
 *
 * The specifier is matched by SUBSTRING rather than exact text: this package
 * spells the dependency `jsr:@setu-ts/common@^0.3.0`, so a pattern
 * anchored on the bare `@setu-ts/common` would miss every import the SDK
 * actually writes and the guard would pass whatever was added.
 */
const IMPORT = /import\s+(type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/g;

/**
 * Lists non-type imports of the `@setu-ts/common` barrel in one module's
 * source. A leaf such as `@setu-ts/common/checks` loads only itself.
 */
export function valueImportsOfCommon(source: string): readonly string[] {
  const found: string[] = [];
  for (const match of source.matchAll(IMPORT)) {
    const [, typeOnly, specifier] = match;
    if (/@setu-ts\/common(@[^/]*)?$/.test(specifier ?? '') && typeOnly === undefined) {
      found.push(specifier);
    }
  }
  return found;
}

describe('SDK realtime module imports', () => {
  it('loads leaves of common only, never its barrel', async () => {
    for (const module of MODULES) {
      const source = await nodeFs.readFile(
        new URL(`../../src/realtime/${module}`, import.meta.url),
        'utf8',
      );
      expect(valueImportsOfCommon(source)).toEqual([]);
    }
  });

  it('detects a value import written the way this package spells the dependency', () => {
    // Without this case the guard passes vacuously: the realtime modules import
    // nothing from common today, so an always-false matcher looks identical to
    // a working one.
    expect(
      valueImportsOfCommon("import { CAPABILITIES } from 'jsr:@setu-ts/common@^0.3.0';"),
    ).toEqual(['jsr:@setu-ts/common@^0.3.0']);
    expect(
      valueImportsOfCommon("import type { IRequest } from 'jsr:@setu-ts/common@^0.3.0';"),
    ).toEqual([]);
  });
});
