import { tempDir } from '../../../../test/node-helpers.ts';
import * as nodeFsSync from 'node:fs';
import * as nodeFs from 'node:fs/promises';
/**
 * Real-load tests for `loadRequestHandler` — drives the entire loader chain
 * (import of local ESM module → .default unwrap → react-router import →
 * assembleHandler).
 *
 * @module
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SsrRequestHandler } from '../../src/interfaces/index.ts';
import { loadRequestHandler } from '../../src/handler/server-build.ts';

describe('loadRequestHandler — real import path', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await tempDir({ prefix: 'rr-plugin-test-' });
  });

  afterEach(() => {
    try {
      nodeFsSync.rmSync(tmpDir, { recursive: true });
    } catch {
      // ignore cleanup errors.
    }
  });

  it('loads a module with a default export and returns a callable handler', async () => {
    // Create a minimal ESM module that exports a ServerBuild-like shape as default.
    const moduleContent = `
export default {
  routes: {},
  entry: { module: { default: async () => {} } },
  assets: {},
  mode: 'production',
  serverManifest: {},
  bootstrapModules: [],
};
`;
    const modulePath = `${tmpDir}/server-build.mjs`;
    await nodeFs.writeFile(modulePath, moduleContent);

    const { handler, createLoadContext } = await loadRequestHandler(modulePath, 'production');

    expect(typeof handler).toBe('function');
    // The factory came from the REAL react-router@8 module, so the provider
    // it builds is an instance of the class the handler's instanceof tests.
    expect(typeof createLoadContext().set).toBe('function');
    // We proved the load chain works: module import (.default unwrap) + rr import
    // + assembleHandler all succeeded. Invoking the handler would fail because our
    // build is minimal and RR validates routes deeply, so we stop here for coverage.
  });

  it('uses buildMod itself when no .default export exists (namespace-only module)', async () => {
    // Export without `.default` — the entire module namespace becomes the build.
    // This covers the right side of the ?? operator: buildMod default ?? buildMod
    const moduleContent = `
export const routes = {};
export const mode = 'production';
export const entry = { module: { default: async () => {} } };
export const assets = {};
`;
    const modulePath = `${tmpDir}/namespace-build.mjs`;
    await nodeFs.writeFile(modulePath, moduleContent);

    const { handler, createLoadContext } = await loadRequestHandler(modulePath, 'production');

    expect(typeof handler).toBe('function');
    // The factory came from the REAL react-router@8 module, so the provider
    // it builds is an instance of the class the handler's instanceof tests.
    expect(typeof createLoadContext().set).toBe('function');
  });

  it('throws with meaningful message when the server build file cannot be loaded', async () => {
    const nonExistentPath = `${tmpDir}/does-not-exist.mjs`;

    await expect(loadRequestHandler(nonExistentPath, 'production')).rejects.toThrow(
      'Failed to load React Router server build',
    );
  });

  it('throws with meaningful message when react-router import fails', async () => {
    // Create a minimal valid server-build module.
    const moduleContent = `
export default {
  routes: {},
  entry: { module: { default: async () => {} } },
  assets: {},
  mode: 'production',
  serverManifest: {},
  bootstrapModules: [],
};
`;
    const modulePath = `${tmpDir}/server-build.mjs`;
    await nodeFs.writeFile(modulePath, moduleContent);

    // Use the optional rrImportHook parameter to simulate a failed react-router import.
    // This covers the catch block (lines 78-83) in server-build.ts where we throw about
    // the missing react-router package.
    await expect(
      loadRequestHandler(modulePath, 'production', {
        rrImportHook: (): Promise<Record<string, unknown>> => {
          throw new Error('Module not found: fake-react-router');
        },
      }),
    ).rejects.toThrow("Failed to import 'react-router'");
  });

  it('default loadRequestHandler path unwraps .default from module namespace', async () => {
    // Same as test 1 but verifies that assembleHandler receives the unwrapped .default.
    const moduleContent = `
export default {
  routes: {},
  entry: { module: { default: async () => {} } },
  assets: {},
  mode: 'production',
  serverManifest: {},
  bootstrapModules: [],
};
`;
    const modulePath = `${tmpDir}/server-build.mjs`;
    await nodeFs.writeFile(modulePath, moduleContent);

    // Use rrImportHook to capture what assembleHandler receives.
    let capturedBuild: unknown;
    const { handler } = await loadRequestHandler(modulePath, 'production', {
      rrImportHook: () =>
        Promise.resolve({
          matchRoutes: () => null,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          createRequestHandler: ((build: any, _mode: string) => {
            capturedBuild = build;
            return () => Promise.resolve(new Response('ok'));
          }) as unknown as (b: unknown, m: string) => SsrRequestHandler,
          RouterContextProvider: class {
            get() {}
            set() {}
          },
        }),
    });

    expect(handler).toBeDefined();
    // The assembled handler should receive the unwrapped .default (the object inside export default).
    expect(capturedBuild).toBeDefined();
    expect((capturedBuild as Record<string, unknown>)?.routes).toEqual({});
  });

  it('throws a version-naming error when the module has no RouterContextProvider', async () => {
    const moduleContent = `export default { routes: {}, entry: { module: {} }, assets: {} };`;
    const modulePath = `${tmpDir}/no-provider-build.mjs`;
    await nodeFs.writeFile(modulePath, moduleContent);

    // A pre-8 react-router exports no RouterContextProvider; failing loudly at
    // startup beats a 500 on every SSR request at runtime.
    await expect(
      loadRequestHandler(modulePath, 'production', {
        rrImportHook: () =>
          Promise.resolve({
            matchRoutes: () => null,
            createRequestHandler: () => () => Promise.resolve(new Response('ok')),
          }),
      }),
    ).rejects.toThrow("exposes no 'RouterContextProvider' export");
  });
});
