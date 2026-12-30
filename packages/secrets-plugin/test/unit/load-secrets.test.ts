import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IFieldKeyring, IRuntimeServices, ISecretManager } from '@setu-ts/common';

import { loadSecrets, SecretProviderUnavailableError, SecretsPlugin } from '../../src/index.ts';
import type {
  IVaultHttp,
  SecretProvider,
  SecretsPluginOptions,
} from '../../src/interfaces/index.ts';
import { createFakeConfig } from '../fixtures/fake-config.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

/**
 * A runtime double carrying every member `loadSecrets` and the providers it
 * builds read: the env map, Web Crypto, a monotonic clock and the timer pair.
 */
function createRuntimeDouble(
  env: Record<string, string | undefined> = {},
  overrides: { readonly platform?: () => string } = {},
): IRuntimeServices {
  const runtime = {
    platform: overrides.platform ?? ((): string => 'node'),
    env,
    fs: undefined,
    subtle: globalThis.crypto.subtle,
    hrtime: (): number => 0,
    setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
    clearTimeout: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  return runtime as unknown as IRuntimeServices;
}

/** A store counting every call, so tests assert on real provider traffic. */
class CountingStore implements SecretProvider {
  readonly store = new Map<string, string>();
  readonly calls: string[] = [];
  gets = 0;
  disconnects = 0;
  #ready = false;
  nextConnectError: Error | undefined;

  constructor(values: Record<string, string> = {}) {
    for (const [name, value] of Object.entries(values)) this.store.set(name, value);
  }

  connect(): Promise<void> {
    this.calls.push('connect');
    if (this.nextConnectError !== undefined) {
      const failure = this.nextConnectError;
      this.nextConnectError = undefined;
      return Promise.reject(failure);
    }
    this.#ready = true;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.disconnects += 1;
    this.calls.push('disconnect');
    this.#ready = false;
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.#ready;
  }

  isHealthy(): Promise<boolean> {
    return Promise.resolve(this.#ready);
  }

  get(name: string): Promise<string | null> {
    this.gets += 1;
    this.calls.push(`get:${name}`);
    return Promise.resolve(this.store.get(name) ?? null);
  }

  set(name: string, value: string): Promise<void> {
    this.store.set(name, value);
    return Promise.resolve();
  }
}

/** A store without the optional probe, so the indicator has no reachability answer. */
function bareStore(values: Record<string, string> = {}): SecretProvider {
  const store = new Map<string, string>(Object.entries(values));
  let ready = false;
  return {
    connect: (): Promise<void> => {
      ready = true;
      return Promise.resolve();
    },
    disconnect: (): Promise<void> => {
      ready = false;
      return Promise.resolve();
    },
    isReady: (): boolean => ready,
    get: (name: string): Promise<string | null> => Promise.resolve(store.get(name) ?? null),
    set: (name: string, value: string): Promise<void> => {
      store.set(name, value);
      return Promise.resolve();
    },
  };
}

describe('loadSecrets', () => {
  it('reads options one way as SecretsPlugin.register does', async () => {
    const config = createFakeConfig({ APP_FALLBACK: 'config-value' });
    const env = { APP_TOKEN: 'env-value' };

    const { ctx, registered } = createFakeContext(env, false, true, config);
    await SecretsPlugin({ provider: 'env', options: { prefix: 'APP_' } }).register(ctx);
    const fromPlugin = registered.get(CAPABILITIES.SECRETS) as ISecretManager;

    const fromLoader = await loadSecrets(createRuntimeDouble(env), {
      provider: 'env',
      options: { prefix: 'APP_' },
      config,
    });

    expect(await fromPlugin.get('token')).toBe('env-value');
    expect(await fromLoader.get('token')).toBe('env-value');
    expect(await fromPlugin.get('fallback')).toBe('config-value');
    expect(await fromLoader.get('fallback')).toBe('config-value');
  });

  it('refuses fieldKeys like an unknown key', async () => {
    const error: unknown = await loadSecrets(createRuntimeDouble(), {
      provider: 'env',
      fieldKeys: { current: 'primary', keys: { primary: 'FIELD_KEY' } },
    } as never).catch((problem: unknown) => problem);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain("unknown option 'fieldKeys'");
    expect((error as Error).message).toContain("'provider', 'options', 'config'");
  });

  it('consults config only for the env provider', async () => {
    const config = createFakeConfig({ ONLY_IN_CONFIG: 'config-value' });
    const envManager = await loadSecrets(createRuntimeDouble(), {
      provider: 'env',
      options: {},
      config,
    });
    expect(await envManager.has('only-in-config')).toBe(true);

    const customManager = await loadSecrets(createRuntimeDouble(), {
      provider: 'custom',
      options: { instance: new CountingStore() },
      config,
    });
    expect(await customManager.has('only-in-config')).toBe(false);
  });

  it('disconnects the provider and rejects with the original error when connect fails', async () => {
    const store = new CountingStore();
    const failure = new Error('connect refused');
    store.nextConnectError = failure;
    await expect(
      loadSecrets(createRuntimeDouble(), { provider: 'custom', options: { instance: store } }),
    ).rejects.toBe(failure);
    expect(store.calls).toContain('disconnect');
  });

  it('rejects with the original error when disconnecting fails too', async () => {
    const store = new CountingStore();
    const failure = new Error('connect refused');
    store.nextConnectError = failure;
    store.disconnect = (): Promise<void> => Promise.reject(new Error('disconnect failed'));
    await expect(
      loadSecrets(createRuntimeDouble(), { provider: 'custom', options: { instance: store } }),
    ).rejects.toBe(failure);
  });

  it('returns two independent managers for two calls', async () => {
    const runtime = createRuntimeDouble();
    const managerOne = await loadSecrets(runtime, {
      provider: 'custom',
      options: { instance: new CountingStore({ k: 'first-value' }) },
    });
    const managerTwo = await loadSecrets(runtime, {
      provider: 'custom',
      options: { instance: new CountingStore({ k: 'second-value' }) },
    });
    expect(managerOne).not.toBe(managerTwo);
    expect(await managerOne.get('k')).toBe('first-value');
    expect(await managerTwo.get('k')).toBe('second-value');
    await managerOne.rotate('k', 'rotated-value');
    expect(await managerTwo.get('k')).toBe('second-value');
  });

  it('shares one provider read between concurrent gets', async () => {
    const store = new CountingStore({ k: 'v' });
    const manager = await loadSecrets(createRuntimeDouble(), {
      provider: 'custom',
      options: { instance: store },
    });
    await Promise.all([manager.get('k'), manager.get('k')]);
    expect(store.gets).toBe(1);
  });

  it('does not share reads on a request-bound runtime', async () => {
    const store = new CountingStore({ k: 'v' });
    const manager = await loadSecrets(
      createRuntimeDouble({}, { platform: () => 'cloudflare-workers' }),
      {
        provider: 'custom',
        options: { instance: store },
      },
    );
    await Promise.all([manager.get('k'), manager.get('k')]);
    expect(store.gets).toBe(2);
  });
});

describe('SecretsPlugin({ instance })', () => {
  it('registers the instance itself and refuses provider or options beside it', async () => {
    const manager = await loadSecrets(createRuntimeDouble({ K: 'v' }), { provider: 'env' });
    const { ctx, registered } = createFakeContext({ K: 'v' });
    await SecretsPlugin({ instance: manager }).register(ctx);
    const service = registered.get(CAPABILITIES.SECRETS) as ISecretManager;
    expect(service).toBe(manager);
    expect(await service.get('k')).toBe('v');

    expect(() =>
      SecretsPlugin({ instance: manager, provider: 'env' } as unknown as SecretsPluginOptions),
    ).toThrow(TypeError);
    expect(() =>
      SecretsPlugin({ instance: manager, provider: 'env' } as unknown as SecretsPluginOptions),
    ).toThrow(/never both/);
    expect(() =>
      SecretsPlugin({
        instance: manager,
        options: { prefix: 'APP_' },
      } as unknown as SecretsPluginOptions),
    ).toThrow(/never both/);
  });

  it('keeps a loaded manager’s health check and disconnects its provider on close', async () => {
    const store = new CountingStore({ k: 'v' });
    const manager = await loadSecrets(createRuntimeDouble(), {
      provider: 'custom',
      options: { instance: store },
    });
    const { ctx, registered, healthIndicators, onCloseHandlers } = createFakeContext();
    await SecretsPlugin({ instance: manager }).register(ctx);
    expect(registered.get(CAPABILITIES.SECRETS)).toBe(manager);
    const health = healthIndicators.get(CAPABILITIES.SECRETS)!;
    expect(await health()).toEqual({ status: 'up', data: { provider: 'custom', reachable: true } });
    expect(onCloseHandlers).toHaveLength(1);
    await onCloseHandlers[0]();
    expect(store.disconnects).toBe(1);
    expect(await health()).toEqual({
      status: 'down',
      data: { provider: 'custom', reachable: false },
    });
  });

  it('logs an outage of a loaded manager through the application', async () => {
    const store = new CountingStore({ k: 'v' });
    let now = 0;
    const runtime = createRuntimeDouble();
    (runtime as { hrtime: () => number }).hrtime = () => now;
    const manager = await loadSecrets(runtime, {
      provider: 'custom',
      options: { instance: store, cacheTtlSeconds: 1 },
    });
    const { ctx } = createFakeContext();
    const warnings: string[] = [];
    (ctx as { logger: unknown }).logger = {
      debug: (): void => {},
      warn: (message: string): void => {
        warnings.push(message);
      },
    };
    await SecretsPlugin({ instance: manager }).register(ctx);
    expect(await manager.get('k')).toBe('v');
    now = 1001;
    store.get = (): Promise<never> =>
      Promise.reject(new SecretProviderUnavailableError('Store', new Error('down')));
    expect(await manager.get('k')).toBe('v');
    expect(warnings).toEqual([
      "SecretsPlugin: the provider is unreachable; using the last value of 'k'.",
    ]);
  });

  it('refuses an unknown key beside instance', async () => {
    const manager = await loadSecrets(createRuntimeDouble());
    expect(() => SecretsPlugin({ instance: manager, bogus: 1 } as never)).toThrow(
      "unknown option 'bogus' beside 'instance'; allowed options: 'instance', 'fieldKeys'.",
    );
  });

  it('reports a loaded manager without a probe as up with reachable unknown', async () => {
    const manager = await loadSecrets(createRuntimeDouble(), {
      provider: 'custom',
      options: { instance: bareStore({ k: 'v' }) },
    });
    const { ctx, healthIndicators } = createFakeContext();
    await SecretsPlugin({ instance: manager }).register(ctx);
    expect(await healthIndicators.get(CAPABILITIES.SECRETS)!()).toEqual({
      status: 'up',
      data: { provider: 'custom', reachable: 'unknown' },
    });
  });

  it('accepts any manager with get, has and rotate, reporting reachable unknown and closing nothing', async () => {
    const foreign = {
      get: (name: string): Promise<string> => Promise.resolve(`value-of-${name}`),
      has: (): Promise<boolean> => Promise.resolve(true),
      rotate: (): Promise<void> => Promise.resolve(),
    };
    const { ctx, registered, healthIndicators, onCloseHandlers } = createFakeContext();
    await SecretsPlugin({ instance: foreign as unknown as ISecretManager }).register(ctx);
    const service = registered.get(CAPABILITIES.SECRETS) as ISecretManager;
    expect(service).toBe(foreign);
    expect(await service.get('token')).toBe('value-of-token');
    expect(await healthIndicators.get(CAPABILITIES.SECRETS)!()).toEqual({
      status: 'up',
      data: { provider: 'custom', reachable: 'unknown' },
    });
    expect(onCloseHandlers).toHaveLength(0);
  });

  it('refuses an instance missing get, has or rotate, naming each missing one', () => {
    expect(() =>
      SecretsPlugin({
        instance: {
          get: (): Promise<string> => Promise.resolve('v'),
          has: (): Promise<boolean> => Promise.resolve(true),
        } as unknown as ISecretManager,
      }),
    ).toThrow(TypeError);
    expect(() => SecretsPlugin({ instance: {} as unknown as ISecretManager })).toThrow(
      /'get'.*'has'.*'rotate'/,
    );
    expect(() => SecretsPlugin({ instance: 'manager' as unknown as ISecretManager })).toThrow(
      /ISecretManager/,
    );
  });

  it('builds the field keyring from an instance manager', async () => {
    const store = new CountingStore({ KEY_V1: 'a'.repeat(32) });
    const manager = await loadSecrets(createRuntimeDouble(), {
      provider: 'custom',
      options: { instance: store },
    });
    const { ctx, registered } = createFakeContext();
    (ctx.runtime as { subtle: SubtleCrypto }).subtle = globalThis.crypto.subtle;
    const plugin = SecretsPlugin({
      instance: manager,
      fieldKeys: { current: 'v1', keys: { v1: 'KEY_V1' } },
    });
    expect(plugin.provides).toContain(CAPABILITIES.FIELD_KEYRING);
    await plugin.register(ctx);
    const keyring = registered.get(CAPABILITIES.FIELD_KEYRING) as IFieldKeyring;
    expect(keyring.currentKeyId).toBe('v1');
  });
});

describe('behaviour loadSecrets leaves as it is', () => {
  it('keeps the read cache', async () => {
    const store = new CountingStore({ k: 'v' });
    const manager = await loadSecrets(createRuntimeDouble(), {
      provider: 'custom',
      options: { instance: store },
    });
    expect(await manager.get('k')).toBe('v');
    expect(await manager.get('k')).toBe('v');
    expect(store.gets).toBe(1);
  });

  it('keeps rotation writing through and refreshing the cache', async () => {
    const store = new CountingStore({ k: 'old' });
    const manager = await loadSecrets(createRuntimeDouble(), {
      provider: 'custom',
      options: { instance: store },
    });
    expect(await manager.get('k')).toBe('old');
    await manager.rotate('k', 'new');
    expect(store.store.get('k')).toBe('new');
    expect(await manager.get('k')).toBe('new');
    expect(store.gets).toBe(1);
  });

  it('keeps the env provider fallback rules', async () => {
    const config = createFakeConfig({ PRESENT: 'config-value', NUMERIC: 42 });
    const manager = await loadSecrets(createRuntimeDouble({ PRESENT: 'env-value' }), {
      provider: 'env',
      options: {},
      config,
    });
    expect(await manager.get('present')).toBe('env-value');
    expect(await manager.get('only-in-config')).toBe('config-value');
    const numericOnly = await loadSecrets(createRuntimeDouble(), {
      provider: 'env',
      options: {},
      config: createFakeConfig({ NUMERIC: 42 }),
    });
    expect(await numericOnly.has('numeric')).toBe(false);
  });

  it('keeps the readiness indicator of the provider path', async () => {
    const { ctx, healthIndicators } = createFakeContext();
    await SecretsPlugin().register(ctx);
    expect(await healthIndicators.get(CAPABILITIES.SECRETS)!()).toEqual({
      status: 'up',
      data: { provider: 'env', reachable: true },
    });
  });

  it('keeps the fieldKeys rules', () => {
    expect(
      SecretsPlugin({ fieldKeys: { current: 'primary', keys: { primary: 'KEY' } } }).provides,
    ).toContain(CAPABILITIES.FIELD_KEYRING);
    expect(() =>
      SecretsPlugin({ fieldKeys: { current: 'bad id', keys: { 'bad id': 'KEY' } } }),
    ).toThrow(RangeError);
  });

  it('keeps the option refusals and their error classes', async () => {
    expect(() => SecretsPlugin({ provider: 'aws-kms' } as unknown as SecretsPluginOptions)).toThrow(
      "provider 'aws-kms' is now 'aws-secrets-manager'",
    );
    expect(() => SecretsPlugin({ provider: 'nope' } as unknown as SecretsPluginOptions)).toThrow(
      TypeError,
    );
    expect(() =>
      SecretsPlugin({ options: { cacheTtl: 60 } } as unknown as SecretsPluginOptions),
    ).toThrow("option 'cacheTtl' is now 'cacheTtlSeconds'");
    await expect(
      loadSecrets(createRuntimeDouble(), {
        provider: 'nope',
      } as never),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('keeps every Vault rule', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const http: IVaultHttp = (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, ...(init ? { init } : {}) });
      return Promise.resolve(
        new Response(JSON.stringify({ data: { data: { value: 's3cret' } } }), { status: 200 }),
      );
    };
    const manager = await loadSecrets(createRuntimeDouble(), {
      provider: 'vault',
      options: { address: 'https://vault.example.com/', token: 'test-token-1', http },
    });
    expect(await manager.get('database/password')).toBe('s3cret');
    // The KV v2 URL is built as before, with the token in its header.
    expect(calls[0]?.url).toBe('https://vault.example.com/v1/secret/data/database/password');
    expect((calls[0]?.init?.headers as Record<string, string>)['X-Vault-Token']).toBe(
      'test-token-1',
    );
  });
});
