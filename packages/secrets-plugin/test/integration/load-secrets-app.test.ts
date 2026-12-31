/**
 * `loadSecrets` through a real kernel application: a manager built outside
 * the application is handed to it with `SecretsPlugin({ instance })`, and the
 * registry resolves that same object.
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, ISecretManager } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';

import { loadSecrets, SecretsPlugin } from '../../src/index.ts';
import type { SecretProvider } from '../../src/interfaces/index.ts';

/** A store counting its calls, so the tests assert on real provider traffic. */
class CountingStore implements SecretProvider {
  readonly store = new Map<string, string>();
  gets = 0;
  disconnects = 0;
  #ready = false;

  constructor(values: Record<string, string> = {}) {
    for (const [name, value] of Object.entries(values)) this.store.set(name, value);
  }

  connect(): Promise<void> {
    this.#ready = true;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.disconnects += 1;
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
    return Promise.resolve(this.store.get(name) ?? null);
  }

  set(name: string, value: string): Promise<void> {
    this.store.set(name, value);
    return Promise.resolve();
  }
}

/** A consumer plugin whose options carry a value another plugin loaded. */
function TokenConsumerPlugin(
  options: { readonly token: string },
  received: { token: string },
): IPlugin {
  return {
    name: 'token-consumer',
    version: '0.0.0',
    register(): void {
      received.token = options.token;
    },
  };
}

describe('loadSecrets through a real application', () => {
  it('feeds another plugin’s options and serves the same value from the registry with one provider call', async () => {
    const store = new CountingStore({ 'feature/token': 'test-token-1' });
    const manager = await loadSecrets(createRuntimeServices(), {
      provider: 'custom',
      options: { instance: store },
    });
    const received = { token: '' };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TokenConsumerPlugin({ token: await manager.get('feature/token') }, received),
        SecretsPlugin({ instance: manager }),
      ],
    });
    await app.start();
    try {
      expect(received.token).toBe('test-token-1');
      const secrets = app.services.get<ISecretManager>(CAPABILITIES.SECRETS);
      expect(secrets).toBe(manager);
      expect(await secrets.get('feature/token')).toBe('test-token-1');
      expect(store.gets).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('disconnects a manager registered in two applications when the first closes', async () => {
    const store = new CountingStore({ k: 'v' });
    const manager = await loadSecrets(createRuntimeServices(), {
      provider: 'custom',
      options: { instance: store },
    });
    const first = createApplication({
      plugins: [RuntimePlugin(), SecretsPlugin({ instance: manager })],
    });
    const second = createApplication({
      plugins: [RuntimePlugin(), SecretsPlugin({ instance: manager })],
    });
    await first.start();
    await second.start();
    try {
      expect(await manager.get('k')).toBe('v');
      await first.stop();
      // The FIRST close disconnects, with no reference counting.
      expect(store.disconnects).toBe(1);
      expect(store.isReady()).toBe(false);
      expect(second.services.get<ISecretManager>(CAPABILITIES.SECRETS)).toBe(manager);
    } finally {
      await second.stop();
    }
  });

  it('boots on a plain manager, answers reads and rotations, and closes nothing of its own', async () => {
    let rotations = 0;
    const foreign: ISecretManager = {
      get: (name: string): Promise<string> => Promise.resolve(`value-of-${name}`),
      has: (): Promise<boolean> => Promise.resolve(true),
      rotate: (): Promise<void> => {
        rotations += 1;
        return Promise.resolve();
      },
    };
    const app = createApplication({
      plugins: [RuntimePlugin(), SecretsPlugin({ instance: foreign })],
    });
    await app.start();
    try {
      const secrets = app.services.get<ISecretManager>(CAPABILITIES.SECRETS);
      expect(secrets).toBe(foreign);
      expect(await secrets.get('db/password')).toBe('value-of-db/password');
      await secrets.rotate('db/password', 'next');
      expect(rotations).toBe(1);
    } finally {
      await app.stop();
    }
  });
});
