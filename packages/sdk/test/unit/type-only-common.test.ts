/**
 * The SDK's `common` imports stay type-only, with
 * four allowed exceptions: value imports from the dependency-free leaf modules
 * `@setu-ts/common/breaker-window` (the circuit-breaker trip rule),
 * `@setu-ts/common/checks` (the shared option and callback checks),
 * `@setu-ts/common/retry-delay` (the shared retry-delay schedule) and
 * `@setu-ts/common/trace-headers` (the W3C trace/baggage header codec), whose
 * `traceHeaders` replaced the interceptor's local W3C mirror. The
 * outbound HTTP collector is a deliberate local copy
 * precisely so the browser-portable SDK carries no other `common` runtime
 * code. Both a source scan and the module graph are checked, so a value import
 * cannot slip in either way.
 *
 * @module
 */

import { denoBinary, run as runProcess } from '../../../../test/node-helpers.ts';
import * as nodeFs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const SRC = new URL('../../src/', import.meta.url);
/** The `common` subpaths the SDK may import values from, and their leaf source files. */
const ALLOWED_VALUE_SPECIFIERS: Readonly<Record<string, string>> = {
  '@setu-ts/common/checks': 'packages/common/src/checks.ts',
  '@setu-ts/common/breaker-window': 'packages/common/src/services/breaker-window.ts',
  '@setu-ts/common/retry-delay': 'packages/common/src/services/retry-delay.ts',
  '@setu-ts/common/trace-headers': 'packages/common/src/trace-headers.ts',
};
const ALLOWED_SPECIFIER_NAMES = Object.keys(ALLOWED_VALUE_SPECIFIERS);
/** Maps `@setu-ts/*` and the subpaths to source, so `deno info` sees `src`, not unbuilt `dist`. */
const LANE_CONFIG = new URL('../../../../test/deno-lane/lane.config.json', import.meta.url);

async function sourceFiles(dir: URL): Promise<URL[]> {
  const files: URL[] = [];
  for await (const entry of await nodeFs.opendir(dir)) {
    const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(child)));
    } else if (entry.name.endsWith('.ts')) {
      files.push(child);
    }
  }
  return files;
}

describe('@setu-ts/sdk — common imports are type-only except the dependency-free leaves', () => {
  it('every import from @setu-ts/common is `import type`, except the allowed leaves', async () => {
    const offenders: string[] = [];
    let seen = 0;
    let allowed = 0;
    for (const file of await sourceFiles(SRC)) {
      const text = await nodeFs.readFile(file, 'utf8');
      for (const match of text.matchAll(/^\s*(import|export)\b([^;]*?)from\s+'([^']+)'/gms)) {
        const specifier = match[3]!;
        if (!specifier.includes('@setu-ts/common')) {
          continue;
        }
        seen++;
        if (/^\s*(import|export)\s+type\b/.test(match[0])) {
          continue;
        }
        if (specifier in ALLOWED_VALUE_SPECIFIERS) {
          allowed++;
          continue;
        }
        offenders.push(`${file.pathname}: ${specifier}`);
      }
    }
    // Positive controls: the scan really sees the SDK's common imports, and the
    // allowed value imports are really there.
    expect(seen).toBeGreaterThanOrEqual(5);
    expect(allowed).toBeGreaterThanOrEqual(ALLOWED_SPECIFIER_NAMES.length);
    expect(offenders).toEqual([]);
  });

  it('the only module-graph edges into common carrying runtime code are the allowed leaves', async () => {
    const output = await runProcess(denoBinary(), {
      args: [
        'info',
        '--json',
        '--no-lock',
        '--config',
        LANE_CONFIG.pathname,
        new URL('index.ts', SRC).pathname,
      ],
      stdout: 'piped',
      stderr: 'piped',
    });
    expect(output.success).toBe(true);
    const graph = JSON.parse(new TextDecoder().decode(output.stdout)) as {
      modules: {
        specifier: string;
        dependencies?: {
          specifier: string;
          code?: { specifier?: string };
          type?: unknown;
        }[];
      }[];
    };
    const sdkModules = graph.modules.filter((module) =>
      module.specifier.includes('/packages/sdk/src/'),
    );
    let commonEdges = 0;
    const runtimeEdges: string[] = [];
    const resolvedRuntime = new Set<string>();
    for (const module of sdkModules) {
      for (const dependency of module.dependencies ?? []) {
        if (dependency.specifier.includes('@setu-ts/common')) {
          commonEdges++;
          if (dependency.code !== undefined) {
            runtimeEdges.push(dependency.specifier);
            resolvedRuntime.add(dependency.code.specifier ?? '');
          }
        }
      }
    }
    expect(commonEdges).toBeGreaterThanOrEqual(5);
    // Positive control: the leaves' value imports are seen as runtime edges,
    // and no OTHER runtime edge into common exists.
    expect(runtimeEdges.length).toBeGreaterThanOrEqual(ALLOWED_SPECIFIER_NAMES.length);
    expect(new Set(runtimeEdges)).toEqual(new Set(ALLOWED_SPECIFIER_NAMES));
    expect([...resolvedRuntime]).toHaveLength(ALLOWED_SPECIFIER_NAMES.length);
    for (const leaf of resolvedRuntime) {
      const allowedFile = Object.values(ALLOWED_VALUE_SPECIFIERS).find((file) =>
        leaf.endsWith(file),
      );
      expect(allowedFile).toBeDefined();
      const leafModule = graph.modules.find((module) => module.specifier === leaf);
      expect(leafModule).toBeDefined();
      // Each leaf is a leaf: a runtime code edge from the leaf into any other
      // module (common or otherwise) would make the SDK carry it too.
      const leafRuntimeDeps = (leafModule!.dependencies ?? []).filter(
        (dependency) => dependency.code !== undefined,
      );
      expect(leafRuntimeDeps).toEqual([]);
    }
  });
});
