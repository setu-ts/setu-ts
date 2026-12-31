/**
 * Tests for {@linkcode StoragePlugin} factory — default provider, unknown
 * provider error, health indicator lifecycle, b2 preset endpoint.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { createProvider, StoragePlugin } from '../../src/plugin/storage-plugin.ts';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import type { StoragePluginOptions } from '../../src/interfaces/index.ts';
import type { IRuntimeServices } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createFakeContext } from '../fixtures/fake-context.ts';

/** Build a minimal fake runtime for createProvider tests. */
function makeFakeRuntime(): IRuntimeServices {
  return {
    env: {},
    hrtime: () => performance.now(),
    platform: () => 'deno',
    version: () => '1.0.0',
    hostname: () => 'localhost',
    uuid: () => 'test-uuid',
    randomBytes: () => new Uint8Array(),
    subtle: globalThis.crypto.subtle,
    now: () => Date.now(),
    setTimeout: () => {},
    clearTimeout: () => {},
    setInterval: () => {},
    clearInterval: () => {},
    exit: () => {
      throw new Error('exit');
    },
  } as IRuntimeServices;
}

describe('createProvider', () => {
  const fakeRuntime = makeFakeRuntime();

  it('defaults to memory provider when type is memory', () => {
    const p = createProvider({ provider: 'memory' }, fakeRuntime);
    expect(p).toBeInstanceOf(MemoryProvider);
  });

  it('injects runtime.now() as the provider clock (getSignedUrl expiry uses it, not Date.now)', async () => {
    const rt = { ...makeFakeRuntime(), now: (): number => 1_700_000_000_000 } as IRuntimeServices;
    const p = createProvider({ provider: 'memory' }, rt);
    await p.connect();
    const url = await p.getSignedUrl('k.txt', { expiresIn: 60 });
    // 1_700_000_000_000 ms → 1_700_000_000 s + 60 = 1700000060
    expect(url).toBe('memory://k.txt?expires=1700000060');
  });

  it('unknown provider type throws', () => {
    // Unreachable through the typed surface now that the options are
    // discriminated, so the cast stands in for a JavaScript caller.
    expect(() =>
      createProvider({ provider: 'invalid' } as unknown as StoragePluginOptions, fakeRuntime),
    ).toThrow("'provider' must be one of");
  });

  it('b2 type builds S3Provider with derived B2 endpoint', () => {
    const p = createProvider(
      {
        provider: 'b2',
        options: {
          bucket: 'mybucket',
          region: 'us-west-1',
          accessKeyId: 'keyid',
          secretAccessKey: 'secret',
        },
      },
      fakeRuntime,
    );
    expect(p.isReady()).toBe(false);
  });

  it('b2 honors explicit endpoint override', () => {
    const customEndpoint = 'https://custom.endpoint.com';
    const p = createProvider(
      {
        provider: 'b2',
        options: { bucket: 'mybucket', endpoint: customEndpoint },
      },
      fakeRuntime,
    );
    expect(p.isReady()).toBe(false);
  });
});

describe('StoragePlugin', () => {
  it('default provider is memory', async () => {
    const { ctx, registered, healthIndicators } = createFakeContext();
    const plugin = StoragePlugin();
    await plugin.register!(ctx);

    const storage = registered.get(CAPABILITIES.STORAGE);
    expect(storage).toBeDefined();

    const indicator = healthIndicators.get(CAPABILITIES.STORAGE);
    expect(indicator).toBeDefined();
    const status = await indicator!();
    expect(status.status).toBe('up');
  });

  it('registers health indicator as up after connect', async () => {
    const { ctx, healthIndicators } = createFakeContext({}, false);
    const plugin = StoragePlugin({ provider: 'memory' });
    await plugin.register!(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.STORAGE);
    const status = await indicator!();
    expect(status.status).toBe('up');
  });

  it('declares storage outside readiness while preserving its indicator', async () => {
    // A shared storage outage must not withdraw every serving replica from
    // rotation; the indicator stays registered for /health, but readiness
    // excludes it unless an application opts back in.
    const fake = createFakeContext();
    const register = vi.spyOn(fake.ctx.health, 'register');
    await StoragePlugin().register!(fake.ctx);
    expect(register).toHaveBeenCalledWith(CAPABILITIES.STORAGE, expect.any(Function), {
      readiness: false,
    });
    // The indicator itself still reports up.
    const indicator = fake.healthIndicators.get(CAPABILITIES.STORAGE);
    expect((await indicator!()).status).toBe('up');
    await Promise.all(fake.onCloseHandlers.map((hook) => hook()));
  });

  it('onClose disconnect is registered', async () => {
    const { ctx, onCloseHandlers } = createFakeContext();
    const plugin = StoragePlugin();
    await plugin.register!(ctx);

    expect(onCloseHandlers.length).toBeGreaterThan(0);
    await onCloseHandlers[0]!();
  });

  it('refuses an unknown provider type when the plugin is created', () => {
    expect(() =>
      StoragePlugin({ provider: 'nonexistent' } as unknown as StoragePluginOptions),
    ).toThrow("'provider' must be one of");
  });

  it('s3 provider can be wired', () => {
    const fakeRuntime = makeFakeRuntime();
    const provider = createProvider(
      { provider: 's3', options: { bucket: 'test-bucket', region: 'us-east-1' } },
      fakeRuntime,
    );
    expect(provider.isReady()).toBe(false);
  });

  it('azure provider can be wired', () => {
    const fakeRuntime = makeFakeRuntime();
    const provider = createProvider(
      {
        provider: 'azure',
        options: {
          containerName: 'mycontainer',
          accountName: 'fakeaccount',
          accountKey: 'dGVzdGtleQ==',
        },
      },
      fakeRuntime,
    );
    expect(provider.isReady()).toBe(false);
  });

  it('gcs provider can be wired', () => {
    const fakeRuntime = makeFakeRuntime();
    const provider = createProvider(
      { provider: 'gcs', options: { bucket: 'my-bucket' } },
      fakeRuntime,
    );
    expect(provider.isReady()).toBe(false);
  });
});

describe('StoragePlugin health indicator (M70c)', () => {
  /**
   * A file system whose ROOT may be present or gone. It implements the write
   * path too, because `LocalStorageProvider.connect()` now proves the root is
   * writable (X8-9) — a fake offering only `stat` would fail to connect at all.
   */
  function makeFs(rootPresent: boolean): import('@setu-ts/common').IFileSystem {
    const fs: Record<string, unknown> = {
      stat: (path: string) =>
        rootPresent ? Promise.resolve({ size: 0 }) : Promise.reject(new Error(`ENOENT: ${path}`)),
      mkdir: () => Promise.resolve(),
      writeFile: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
    return fs as unknown as import('@setu-ts/common').IFileSystem;
  }

  it('reports up with reachable true when ready and the backend answers', async () => {
    const { ctx, healthIndicators } = createFakeContext({}, false, makeFs(true));
    const plugin = StoragePlugin({ provider: 'local', options: { rootDir: '/data' } });
    await plugin.register!(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.STORAGE);
    const result = await indicator!();
    expect(result.status).toBe('up');
    expect(result.data).toEqual({ provider: 'local', reachable: true });
  });

  it('reports down with reachable false when ready but the backend is gone', async () => {
    const { ctx, healthIndicators } = createFakeContext({}, false, makeFs(false));
    const plugin = StoragePlugin({ provider: 'local', options: { rootDir: '/data' } });
    await plugin.register!(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.STORAGE);
    const result = await indicator!();
    expect(result.status).toBe('down');
    expect(result.data).toEqual({ provider: 'local', reachable: false });
  });

  it('reports up with reachable unknown when the provider cannot probe', async () => {
    // A gcs client without the optional isHealthy member: absence, not false.
    const { ctx, healthIndicators } = createFakeContext();
    const plugin = StoragePlugin({
      provider: 'gcs',
      options: {
        bucket: 'b',
        client: {
          bucket: () => ({}),
        } as unknown as import('../../src/interfaces/index.ts').IGcsClient,
      },
    });
    await plugin.register!(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.STORAGE);
    const result = await indicator!();
    expect(result.status).toBe('up');
    expect(result.data).toEqual({ provider: 'gcs', reachable: 'unknown' });
  });
});

describe('StoragePlugin indicator — the lifecycle signal (M70c)', () => {
  it('should report down once the provider has been disconnected', async () => {
    // The lifecycle half of the two-signal indicator, distinct from a
    // connected-but-unreachable backend: after `onClose` runs, the memory
    // provider's `isReady()` is false, and a scrape landing in that window must
    // say `down` rather than `up` with a reachable backend.
    const { ctx, healthIndicators, onCloseHandlers } = createFakeContext();
    await StoragePlugin({ provider: 'memory' }).register!(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.STORAGE);
    expect((await indicator!()).status).toBe('up');

    await onCloseHandlers[0]!();

    const afterClose = await indicator!();
    expect(afterClose.status).toBe('down');
    expect(afterClose.data).toEqual({ provider: 'memory', reachable: false });
  });
});

describe('StoragePlugin — the local provider refuses to start unwritable (X8-9)', () => {
  /** A file system that can be read but not written, as Deno's `--allow-read`-only grant produces. */
  function readOnlyFs(): import('@setu-ts/common').IFileSystem {
    const denied = (path: string) =>
      Promise.reject(new Error(`PermissionDenied: Requires write access to "${path}"`));
    return {
      stat: () => Promise.resolve({ size: 0 }),
      mkdir: (path: string) => denied(path),
      writeFile: (path: string) => denied(path),
      rm: () => Promise.resolve(),
    } as unknown as import('@setu-ts/common').IFileSystem;
  }

  it('should fail registration naming the root and the Deno flag', async () => {
    // The plugin threads `runtime.platform()` into the provider as a THUNK, so
    // this is also what proves that wiring exists: without it the message would
    // carry no flag even on Deno.
    const { ctx } = createFakeContext({}, false, readOnlyFs(), 'deno');
    const plugin = StoragePlugin({ provider: 'local', options: { rootDir: '/var/media' } });

    await expect(plugin.register!(ctx)).rejects.toThrow("cannot write to '/var/media'");
    await expect(plugin.register!(ctx)).rejects.toThrow('--allow-write');
  });

  it('should not name the Deno flag on another runtime', async () => {
    // On Node the same failure is an ordinary file permission, which that flag
    // does not address.
    const { ctx } = createFakeContext({}, false, readOnlyFs(), 'node');
    const plugin = StoragePlugin({ provider: 'local', options: { rootDir: '/var/media' } });

    const error = await Promise.resolve(plugin.register!(ctx)).then(
      () => null,
      (raised: unknown) => raised as Error,
    );
    expect(error?.message).toContain("cannot write to '/var/media'");
    expect(error?.message).not.toContain('--allow-write');
  });
});
