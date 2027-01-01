import { describe, expect, it } from 'vitest';
import { HashiCorpVaultProvider } from '../../src/providers/vault.ts';
import { SecretProviderUnavailableError } from '../../src/errors.ts';
import { SecretsService } from '../../src/services/secrets-service.ts';
import type { IVaultHttp } from '../../src/interfaces/index.ts';

/** A KV v2 read answer carrying one field at version 1. */
function versionedResponse(fields: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ data: { data: fields, metadata: { version: 1 } } }), {
    status: 200,
  });
}

describe('Vault 5xx is an outage', () => {
  for (const status of [500, 503, 599, 403, 404]) {
    it(`read/write HTTP ${status}`, async () => {
      const provider = new HashiCorpVaultProvider({
        address: 'http://vault.test',
        token: 'test',
        http: () => Promise.resolve(new Response('', { status })),
      });
      await provider.connect();
      if (status >= 500) {
        await expect(provider.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
        await expect(provider.set('k', 'v')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
      } else {
        if (status === 404) expect(await provider.get('k')).toBeNull();
        else await expect(provider.get('k')).rejects.toThrow(`HTTP ${status}`);
        const error = await provider.set('k', 'v').catch((error: unknown) => error);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(SecretProviderUnavailableError);
        expect(error).toMatchObject({ message: expect.stringContaining(`HTTP ${status}`) });
      }
      await provider.disconnect();
    });
  }
});

describe('Vault 429 is an outage, like a 5xx', () => {
  it('a 429 read rejects as an outage', async () => {
    const provider = new HashiCorpVaultProvider({
      address: 'http://vault.test',
      token: 'test',
      http: () => Promise.resolve(new Response(null, { status: 429 })),
    });
    await provider.connect();
    await expect(provider.get('k')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    await provider.disconnect();
  });

  it('a 429 on the read inside set rejects as an outage and sends no write', async () => {
    const methods: string[] = [];
    const provider = new HashiCorpVaultProvider({
      address: 'http://vault.test',
      token: 'test',
      http: (_url, init) => {
        methods.push(init?.method ?? 'GET');
        return Promise.resolve(new Response(null, { status: 429 }));
      },
    });
    await provider.connect();
    await expect(provider.set('k', 'v')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    expect(methods).toEqual(['GET']);
    await provider.disconnect();
  });

  it('a 429 write rejects as an outage', async () => {
    const provider = new HashiCorpVaultProvider({
      address: 'http://vault.test',
      token: 'test',
      http: (_url, init) =>
        Promise.resolve(
          init?.method === 'POST'
            ? new Response(null, { status: 429 })
            : versionedResponse({ value: 'old' }),
        ),
    });
    await provider.connect();
    await expect(provider.set('k', 'v')).rejects.toBeInstanceOf(SecretProviderUnavailableError);
    await provider.disconnect();
  });

  it('the service serves the expired value while Vault answers 429 and a refusal ends it', async () => {
    let now = 0;
    let status = 200;
    const http: IVaultHttp = () =>
      Promise.resolve(
        status === 200 ? versionedResponse({ value: 'kept' }) : new Response(null, { status }),
      );
    const provider = new HashiCorpVaultProvider({
      address: 'http://vault.test',
      token: 'test',
      http,
    });
    await provider.connect();
    const service = new SecretsService(provider, { cacheTtlSeconds: 60, clock: () => now });

    status = 200;
    expect(await service.get('db/main')).toBe('kept');

    now = 60_001; // the cache entry has expired; Vault now throttles
    status = 429;
    expect(await service.get('db/main')).toBe('kept');

    now = 70_001; // past the outage retry window; Vault now refuses
    status = 400;
    await expect(service.get('db/main')).rejects.toThrow('Vault read failed for db/main: HTTP 400');
    await provider.disconnect();
  });
});
