/**
 * Runtime services and `createAsyncContext` — every platform adapter
 * (Node, Bun, Deno, Cloudflare Workers) exposes the ambient-context factory
 * through the shared `mergeRuntimeServices` seam, and a value installed with
 * `run` is visible across an `await` inside it. The database-plugin's nested
 * `transaction()` join rides on this member, so its absence on a platform is
 * a silent loss of the join — these tests pin the wiring per platform.
 *
 * The Bun and Deno hosts are injected doubles: their DEFAULT hosts read the
 * `Bun`/`Deno` globals, which do not exist under the Node test runner. The
 * doubles are never asked for a filesystem member — construction reads none.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import { createNodeRuntimeServices, type NodeHost } from '../../src/adapters/node/node-runtime.ts';
import { createBunRuntimeServices, type BunHost } from '../../src/adapters/bun/bun-runtime.ts';
import { createDenoRuntimeServices, type DenoHost } from '../../src/adapters/deno/deno-runtime.ts';
import { createCloudflareRuntimeServices } from '../../src/adapters/workers/cf-runtime.ts';
import { createAsyncContext } from '../../src/services/async-context.ts';

/** A Node host double — construction reads none of its members. */
function createFakeNodeHost(): NodeHost {
  return {
    nodeVersion: 'v22.0.0',
    hostname: 'test-host',
    env: {},
    exit: (): never => {
      throw new Error('exit');
    },
    onSignal: () => {},
    readFile: () => Promise.reject(new Error('ENOENT')),
    realPath: () => Promise.reject(new Error('ENOENT')),
    writeFile: () => Promise.resolve(),
    stat: () => Promise.reject(new Error('ENOENT')),
    readdir: () => Promise.resolve([]),
    mkdir: () => Promise.resolve(),
    rm: () => Promise.resolve(),
  };
}

/** A Bun host double — construction reads none of its members. */
function createFakeBunHost(): BunHost {
  return {
    version: '1.1.0',
    hostname: 'test-host',
    env: {},
    exit: (): never => {
      throw new Error('exit');
    },
    onSignal: () => {},
    readFile: () => null,
    realPath: () => null,
    writeFile: () => {},
    stat: () => null,
    readdir: () => null,
    mkdir: () => false,
    rm: () => false,
  };
}

/** A Deno host double — construction reads none of its members. */
function createFakeDenoHost(): DenoHost {
  return {
    version: { deno: '2.7.5' },
    hostname: () => 'test-host',
    env: { toObject: () => ({}) },
    exit: (): never => {
      throw new Error('exit');
    },
    build: { os: 'linux' },
    addSignalListener: () => {},
    readFile: () => Promise.reject(new Error('ENOENT')),
    realPath: () => Promise.reject(new Error('ENOENT')),
    writeFile: () => Promise.resolve(),
    stat: () => Promise.reject(new Error('ENOENT')),
    readDir: async function* () {
      // The double is never consumed by these tests.
    },
    mkdir: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    resolveDns: (_query: string, _recordType: 'SRV' | 'A' | 'AAAA') => Promise.resolve([]),
    open: () => Promise.resolve({} as Deno.FsFile),
  };
}

/** Every platform adapter and how it is built under the Node test runner. */
const PLATFORMS: ReadonlyArray<{
  readonly name: string;
  readonly build: () => IRuntimeServices;
}> = [
  { name: 'node', build: () => createNodeRuntimeServices(createFakeNodeHost()) },
  { name: 'bun', build: () => createBunRuntimeServices(createFakeBunHost()) },
  { name: 'deno', build: () => createDenoRuntimeServices(createFakeDenoHost()) },
  { name: 'cloudflare-workers', build: () => createCloudflareRuntimeServices() },
];

describe('runtime services expose createAsyncContext', () => {
  for (const { name, build } of PLATFORMS) {
    it(`the ${name} runtime services expose the shared createAsyncContext factory`, () => {
      const services = build();
      expect(typeof services.createAsyncContext).toBe('function');
      // The wiring, not a re-implementation: every platform hands the SAME
      // AsyncLocalStorage-backed factory to mergeRuntimeServices.
      expect(services.createAsyncContext).toBe(createAsyncContext);
    });

    it(`the ${name} runtime's ambient context carries a value across an await`, async () => {
      const services = build();
      const context = services.createAsyncContext!<string>();
      expect(context.get()).toBeUndefined();
      const seen = await context.run('installed', async () => {
        // The value must survive the suspension, not only the synchronous
        // extent: that is what lets a nested transaction() join its caller.
        await Promise.resolve();
        return context.get();
      });
      expect(seen).toBe('installed');
      expect(context.get()).toBeUndefined();
    });
  }
});
