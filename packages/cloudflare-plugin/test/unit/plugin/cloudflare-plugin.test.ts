import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * The plugin descriptor itself — everything observable before `register()` runs.
 *
 * `provides` is computed from the options rather than declared statically, and
 * the kernel's duplicate-provider index reads it, so getting it wrong turns a
 * startup error into a load-order coin flip.
 */

import { describe, expect, it } from 'vitest';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { IPluginContext, IServiceRegistry } from '@setu-ts/common';
import { MockServiceRegistry } from '@setu-ts/testing';

import { CloudflarePlugin } from '../../../src/index.ts';
import { FakeKv } from '../../fakes.ts';

const ENV = { CACHE_KV: {}, UPLOADS: {} };

describe('CloudflarePlugin descriptor', () => {
  it('names itself after the package and runs in the HIGH band', () => {
    const plugin = CloudflarePlugin({ env: ENV });

    expect(plugin.name).toBe('cloudflare-plugin');
    // HIGH, so bindings exist before ordinary capability plugins register.
    expect(plugin.priority).toBe(PLUGIN_PRIORITY.HIGH);
    expect(plugin.optionalDependencies).toEqual(['logger']);
  });

  it('provides only the bindings token when no capability arm is configured', () => {
    expect(CloudflarePlugin({ env: ENV }).provides).toEqual([CAPABILITIES.CLOUDFLARE]);
  });

  it('claims the bare cache token for the default instance', () => {
    const plugin = CloudflarePlugin({ env: ENV, cache: { binding: 'CACHE_KV' } });
    expect(plugin.provides).toEqual([CAPABILITIES.CLOUDFLARE, 'cache']);
  });

  it('claims the bare storage token for the default instance', () => {
    const plugin = CloudflarePlugin({ env: ENV, storage: { binding: 'UPLOADS' } });
    expect(plugin.provides).toEqual([CAPABILITIES.CLOUDFLARE, 'storage']);
  });

  it('derives a namespaced token for a named instance', () => {
    const plugin = CloudflarePlugin({
      env: ENV,
      cache: { binding: 'CACHE_KV', name: 'edge' },
      storage: { binding: 'UPLOADS', name: 'assets' },
    });
    expect(plugin.provides).toEqual([CAPABILITIES.CLOUDFLARE, 'cache.edge', 'storage.assets']);
  });

  it("treats an explicit 'default' name as the bare token", () => {
    const plugin = CloudflarePlugin({ env: ENV, cache: { binding: 'CACHE_KV', name: 'default' } });
    expect(plugin.provides).toEqual([CAPABILITIES.CLOUDFLARE, 'cache']);
  });

  it('rejects an instance name the token grammar forbids', () => {
    // createCapabilityToken enforces lowercase kebab-case; a colon is illegal.
    expect(() => CloudflarePlugin({ env: ENV, cache: { binding: 'K', name: 'Edge:1' } })).toThrow(
      TypeError,
    );
  });

  it('claims the bare realtime-backplane token for the default instance', () => {
    const plugin = CloudflarePlugin({ env: ENV, durableObject: { binding: 'REALTIME' } });
    expect(plugin.provides).toEqual([CAPABILITIES.CLOUDFLARE, CAPABILITIES.REALTIME_BACKPLANE]);
  });

  it('derives a namespaced realtime-backplane token for a named instance', () => {
    const plugin = CloudflarePlugin({
      env: ENV,
      durableObject: { binding: 'REALTIME', name: 'chat' },
    });
    expect(plugin.provides).toEqual([CAPABILITIES.CLOUDFLARE, 'realtime-backplane.chat']);
  });

  it('provides nothing extra when the durableObject arm is omitted', () => {
    expect(CloudflarePlugin({ env: ENV }).provides).not.toContain(CAPABILITIES.REALTIME_BACKPLANE);
  });
});

/**
 * The minimal context `register()` needs for the cache arm: the registry, a
 * platform-reporting runtime, and the health sink.
 */
function fakeCtx(): { ctx: IPluginContext; services: IServiceRegistry } {
  const services = new MockServiceRegistry();
  const runtime = {
    platform: (): string => 'node',
    now: (): number => 1_700_000_000_000,
  };
  const ctx = {
    services,
    runtime,
    health: { register: (): void => {} },
  } as unknown as IPluginContext;
  return { ctx, services };
}

describe('CloudflarePlugin registration — cache defaultTtlSeconds', () => {
  it('refuses cache.defaultTtlSeconds: NaN at registration', () => {
    const plugin = CloudflarePlugin({
      env: { CACHE_KV: new FakeKv() },
      cache: { binding: 'CACHE_KV', defaultTtlSeconds: NaN },
    });
    const { ctx } = fakeCtx();
    expect(() => plugin.register(ctx)).toThrow(
      'cache TTL must be a finite number of seconds or omitted, got NaN',
    );
  });
});
