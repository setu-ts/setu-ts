import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IConfig, IServiceRegistry, ISecretManager } from '@setu-ts/common';
import { AuthPluginConfigurationError } from '../../src/index.ts';
import { resolveSigningSecrets } from '../../src/signing/signing-secret.ts';

const A = 'first-signing-secret-at-least-32-bytes-long';
const B = 'second-signing-secret-at-least-32-bytes-long';

function registry(entries: {
  secrets?: Partial<ISecretManager>;
  config?: Record<string, unknown>;
}): IServiceRegistry {
  const map = new Map<string, unknown>();
  if (entries.secrets !== undefined) map.set(CAPABILITIES.SECRETS, entries.secrets);
  if (entries.config !== undefined) {
    const config: Pick<IConfig, 'get'> = {
      get: <T>(key: string): T => entries.config![key] as T,
    };
    map.set(CAPABILITIES.CONFIG, config);
  }
  return {
    has: (token: string) => map.has(token),
    get: (token: string) => map.get(token),
  } as unknown as IServiceRegistry;
}

describe('resolveSigningSecrets', () => {
  it('takes the option first, as one secret or a rotation list', () => {
    expect(resolveSigningSecrets({ secret: A }, registry({}), {}, undefined)).toEqual([A]);
    expect(resolveSigningSecrets({ secret: [A, B] }, registry({}), {}, undefined)).toEqual([A, B]);
  });

  it('reads the managed secret, splitting a comma-separated rotation list', async () => {
    const services = registry({
      secrets: { get: (name) => Promise.resolve(name === 'SIGNING_SECRET' ? `${A}, ${B}` : '') },
    });
    await expect(resolveSigningSecrets({}, services, {}, undefined)).resolves.toEqual([A, B]);
  });

  it('falls back to configuration, then the environment, when the manager has none or fails', async () => {
    const failing = registry({
      secrets: { get: () => Promise.reject(new Error('down')) },
      config: { SIGNING_SECRET: A },
    });
    await expect(resolveSigningSecrets({}, failing, {}, undefined)).resolves.toEqual([A]);
    const empty = registry({ secrets: { get: () => Promise.resolve('') } });
    await expect(
      resolveSigningSecrets({}, empty, { SIGNING_SECRET: B }, undefined),
    ).resolves.toEqual([B]);
    expect(
      resolveSigningSecrets(
        {},
        registry({ config: { SIGNING_SECRET: 7 } }),
        { SIGNING_SECRET: A },
        undefined,
      ),
    ).toEqual([A]);
  });

  it('reads under a custom name', () => {
    expect(
      resolveSigningSecrets({ secretName: 'LINKS_KEY' }, registry({}), { LINKS_KEY: A }, undefined),
    ).toEqual([A]);
    expect(() => resolveSigningSecrets({ secretName: '' }, registry({}), {}, undefined)).toThrow(
      /secretName/,
    );
    expect(() =>
      resolveSigningSecrets({ secretName: null as never }, registry({}), {}, undefined),
    ).toThrow(/secretName/);
  });

  it('refuses a missing, short or JWT-equal secret without printing a value', () => {
    expect(() => resolveSigningSecrets({}, registry({}), {}, undefined)).toThrow(
      /needs a signing secret. Set SIGNING_SECRET/,
    );
    expect(() => resolveSigningSecrets({ secret: [] }, registry({}), {}, undefined)).toThrow(
      AuthPluginConfigurationError,
    );
    let message = '';
    try {
      resolveSigningSecrets({ secret: [A, 'short-but-secret'] }, registry({}), {}, undefined);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/entry 1 is shorter than 32 bytes/);
    expect(message).not.toContain('short-but-secret');
    expect(() => resolveSigningSecrets({ secret: A }, registry({}), {}, A)).toThrow(
      /equals the JWT secret/,
    );
    expect(() =>
      resolveSigningSecrets({ secret: A }, registry({}), {}, new TextEncoder().encode(A)),
    ).toThrow(/equals the JWT secret/);
    expect(resolveSigningSecrets({ secret: A }, registry({}), {}, B)).toEqual([A]);
    expect(() =>
      resolveSigningSecrets({ secret: [7 as unknown as string] }, registry({}), {}, undefined),
    ).toThrow(/entry 0/);
  });

  it('rejects a short managed secret rather than falling back', async () => {
    const services = registry({ secrets: { get: () => Promise.resolve('too-short') } });
    await expect(
      resolveSigningSecrets({}, services, { SIGNING_SECRET: A }, undefined),
    ).rejects.toThrow(/shorter than 32/);
  });

  it('refuses a secret that is neither a string nor a list, and survives a manager that throws synchronously', async () => {
    expect(() =>
      resolveSigningSecrets({ secret: 7 as never }, registry({}), {}, undefined),
    ).toThrow(/must be a string or an array of strings/);
    const throwing = registry({
      secrets: {
        get: () => {
          throw new Error('manager down');
        },
      },
    });
    await expect(
      resolveSigningSecrets({}, throwing, { SIGNING_SECRET: A }, undefined),
    ).resolves.toEqual([A]);
  });
});
