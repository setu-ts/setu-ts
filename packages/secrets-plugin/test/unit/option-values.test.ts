import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, SecretNotFoundError } from '@setu-ts/common';
import type { ISecretManager } from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  AwsKmsProvider,
  AzureKeyVaultProvider,
  GcpSecretManagerProvider,
  HashiCorpVaultProvider,
  SecretsPlugin,
  SecretsService,
} from '../../src/index.ts';
import type {
  AwsKmsProviderOptions,
  AzureKeyVaultProviderOptions,
  CredentialsFileOptions,
  GcpSecretManagerProviderOptions,
  HashiCorpVaultProviderOptions,
  SecretsFieldKeysOptions,
  SecretsPluginOptions,
  SecretsProviderOptions,
  SecretsProviderType,
} from '../../src/index.ts';
import type { SecretsServiceOptions } from '../../src/services/secrets-service.ts';
import { CredentialsFileProvider } from '../../src/providers/credentials-file.ts';
import { generateCredentialsKey, sealCredentials } from '../../src/index.ts';
import { EnvProvider } from '../../src/providers/env-provider.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

type Case =
  | { kind: Parameters<typeof refusedValues>[0]; accept: readonly string[]; control: unknown }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(key);
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const text = { kind: 'text', accept: ['undefined'], control: 'example' } as const;
const boolean = { kind: 'boolean', accept: ['undefined'], control: false } as const;
const record = { kind: 'record', accept: ['undefined'], control: {} } as const;
const object = { kind: 'object', accept: ['undefined'], control: {} } as const;
const func = { kind: 'func', accept: ['undefined'], control: () => new Response() } as const;
const client = { skip: 'Injected clients use each provider’s facade check.' } as const;
const timing = { skip: 'Injected runtime timing surface.' } as const;
const clock = { skip: 'Injected monotonic clock.' } as const;
const vaultToken = {
  skip: 'Vault token is a string or a function; covered by the vault token tests.',
} as const;
const ttl = { kind: 'number', accept: ['undefined'], control: 0.5 } as const;
const timeout = { kind: 'number', accept: ['undefined'], control: 0.5 } as const;
const aws = {
  region: text,
  accessKeyId: text,
  secretAccessKey: text,
  endpoint: text,
  requestTimeoutMs: timeout,
  client,
  timing,
} satisfies Record<keyof Required<AwsKmsProviderOptions>, Case>;
const gcp = {
  projectId: text,
  endpoint: text,
  requestTimeoutMs: timeout,
  client,
  timing,
} satisfies Record<keyof Required<GcpSecretManagerProviderOptions>, Case>;
const azure = {
  vaultUrl: text,
  disableChallengeResourceVerification: boolean,
  requestTimeoutMs: timeout,
  client,
  timing,
} satisfies Record<keyof Required<AzureKeyVaultProviderOptions>, Case>;
const vault = {
  address: text,
  token: vaultToken,
  mount: text,
  http: func,
  requestTimeoutMs: timeout,
  timing,
  clock,
  requestBound: boolean,
} satisfies Record<keyof Required<HashiCorpVaultProviderOptions>, Case>;

function awsOptions(key: string, value: unknown): AwsKmsProviderOptions {
  return {
    ...(value !== undefined && key === 'accessKeyId' && { secretAccessKey: 'other' }),
    ...(value !== undefined && key === 'secretAccessKey' && { accessKeyId: 'other' }),
    [key]: value,
  };
}

cases<AwsKmsProviderOptions>(
  'AWS constructor',
  aws,
  (key, value) => new AwsKmsProvider(awsOptions(key, value)),
);
cases<GcpSecretManagerProviderOptions>(
  'GCP constructor',
  gcp,
  (key, value) => new GcpSecretManagerProvider({ [key]: value }),
);
cases<AzureKeyVaultProviderOptions>(
  'Azure constructor',
  azure,
  (key, value) => new AzureKeyVaultProvider({ [key]: value }),
);
cases<HashiCorpVaultProviderOptions>(
  'Vault constructor',
  vault,
  (key, value) => new HashiCorpVaultProvider({ [key]: value }),
);

cases<SecretsPluginOptions>(
  'SecretsPlugin options',
  {
    provider: { kind: 'oneOf', accept: ['undefined'], control: 'vault' },
    options: object,
    fieldKeys: { ...object, control: { current: 'primary', keys: { primary: 'KEY' } } },
  },
  (key, value) => SecretsPlugin({ [key]: value }),
);

const providerTypes: Partial<Record<keyof Required<SecretsProviderOptions>, SecretsProviderType>> =
  {
    region: 'aws-kms',
    accessKeyId: 'aws-kms',
    secretAccessKey: 'aws-kms',
    endpoint: 'aws-kms',
    projectId: 'gcp',
    vaultUrl: 'azure',
    disableChallengeResourceVerification: 'azure',
    address: 'vault',
    token: 'vault',
    mount: 'vault',
    http: 'vault',
    requestTimeoutMs: 'vault',
    credentialsFile: 'credentials-file',
  };
cases<SecretsProviderOptions>(
  'Provider options',
  {
    cacheTtl: ttl,
    staleOnOutage: boolean,
    prefix: { ...text, accept: ['undefined', 'empty text'] },
    configFallback: boolean,
    region: text,
    accessKeyId: text,
    secretAccessKey: text,
    endpoint: text,
    projectId: text,
    vaultUrl: text,
    disableChallengeResourceVerification: boolean,
    address: text,
    token: vaultToken,
    mount: text,
    client,
    http: func,
    requestTimeoutMs: timeout,
    credentialsFile: { kind: 'object', accept: [], control: { path: './keys' } },
  },
  (key, value) => {
    const provider = providerTypes[key as keyof SecretsProviderOptions] ?? 'env';
    return SecretsPlugin({
      provider,
      options: (provider === 'aws-kms'
        ? awsOptions(key, value)
        : { [key]: value }) as SecretsProviderOptions,
    });
  },
);

cases<CredentialsFileOptions>(
  'Credentials file options',
  {
    path: text,
    contents: { ...text, accept: ['undefined', 'text with trailing format character'] },
    keyName: text,
  },
  (key, value) =>
    SecretsPlugin({
      provider: 'credentials-file',
      options: {
        credentialsFile: {
          ...(key === 'keyName' && { path: './keys' }),
          [key]: value,
        },
      },
    }),
);

cases<SecretsFieldKeysOptions>(
  'Field key options',
  {
    current: { ...text, accept: [], control: 'primary' },
    keys: { ...record, accept: [], control: { primary: 'KEY' } },
    blindIndex: text,
  },
  (key, value) =>
    SecretsPlugin({ fieldKeys: { current: 'primary', keys: { primary: 'KEY' }, [key]: value } }),
);

cases<SecretsServiceOptions>(
  'Service options',
  {
    cacheTtlSeconds: ttl,
    clock: { ...func, control: () => 0 },
    staleOnOutage: boolean,
    shareReads: boolean,
    onStale: func,
  },
  (key, value) => new SecretsService(new EnvProvider({}), { [key]: value }),
);

function setup(options: SecretsPluginOptions, env: Record<string, string> = {}) {
  const context = createFakeContext(env);
  const plugin = SecretsPlugin(options);
  return {
    start: async () => {
      await plugin.register(context.ctx);
      return context.ctx.services.get<ISecretManager>(CAPABILITIES.SECRETS);
    },
  };
}

it('reports missing environment keys through SecretNotFoundError', async () => {
  const env = await setup({ provider: 'env' }, { PRESENT: 'value' }).start();
  await expect(env.get('present')).resolves.toBe('value');
  await expect(env.get('absent')).rejects.toBeInstanceOf(SecretNotFoundError);
  await expect(env.has('absent')).resolves.toBe(false);
});

it('reports a Vault 404 as missing and preserves denied reads and invalid responses as errors', async () => {
  const http = vi.fn((url: string) => {
    if (url.endsWith('/missing')) return Promise.resolve(new Response('', { status: 404 }));
    if (url.endsWith('/denied')) return Promise.resolve(new Response('', { status: 403 }));
    if (url.endsWith('/invalid')) return Promise.resolve(Response.json({}));
    return Promise.resolve(Response.json({ data: { data: { value: 'value' } } }));
  });
  const service = await setup({
    provider: 'vault',
    options: {
      address: 'https://vault.example',
      token: 'token',
      mount: 'nested/secret',
      http,
      cacheTtl: 0,
    },
  }).start();
  await expect(service.get('present')).resolves.toBe('value');
  expect(http.mock.calls[0]?.[0]).toContain('/nested/secret/');
  await expect(service.get('missing')).rejects.toBeInstanceOf(SecretNotFoundError);
  await expect(service.has('missing')).resolves.toBe(false);
  await expect(service.get('denied')).rejects.toThrow('HTTP 403');
  await expect(service.has('denied')).rejects.toThrow('HTTP 403');
  await expect(service.get('invalid')).rejects.not.toBeInstanceOf(SecretNotFoundError);
});

const clients = [
  [
    'aws-kms',
    { getSecretValue: () => Promise.resolve('value'), putSecretValue: () => Promise.resolve() },
    'AWS',
  ],
  [
    'gcp',
    {
      accessSecretVersion: () => Promise.resolve('value'),
      addSecretVersion: () => Promise.resolve(),
    },
    'GCP',
  ],
  [
    'azure',
    { getSecret: () => Promise.resolve('value'), setSecret: () => Promise.resolve() },
    'Azure',
  ],
] as const;

it.each(clients)(
  '%s accepts the matching facade and rejects every supplied wrong facade',
  async (provider, supplied, display) => {
    const service = await setup({ provider, options: { client: supplied } }).start();
    await expect(service.get('present')).resolves.toBe('value');
    for (const value of [null, false, {}, 'value', 0]) {
      await expect(
        setup({ provider, options: { client: value as never } }).start(),
      ).rejects.toThrow(`Injected ${display} client`);
    }
  },
);

it.each(['accessKeyId', 'secretAccessKey'] as const)(
  'AWS accepts a credential pair and names the required %s',
  async (missing) => {
    const pair = { accessKeyId: 'id', secretAccessKey: 'key' };
    const supplied = {
      getSecretValue: () => Promise.resolve('value'),
      putSecretValue: () => Promise.resolve(),
    };
    await expect(
      setup({ provider: 'aws-kms', options: { ...pair, client: supplied } }).start(),
    ).resolves.toBeDefined();
    const options = { ...pair, client: supplied, [missing]: undefined } as SecretsProviderOptions;
    expect(() => SecretsPlugin({ provider: 'aws-kms', options })).toThrow(missing);
    expect(() => new AwsKmsProvider(options as AwsKmsProviderOptions)).toThrow(missing);
  },
);

it('accepts zero and finite fractional cache TTL and refuses negative and infinite TTL', () => {
  for (const cacheTtl of [0, 0.5])
    expect(() => SecretsPlugin({ options: { cacheTtl } })).not.toThrow();
  for (const cacheTtl of [-1, Infinity])
    expect(() => SecretsPlugin({ options: { cacheTtl } })).toThrow('cacheTtl');
});

it('answers missing credentials only after the file has been opened', async () => {
  const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
  const key = generateCredentialsKey({ randomBytes });
  const contents = await sealCredentials(crypto.subtle, key, { known: 'value' }, randomBytes);
  const provider = new CredentialsFileProvider(
    { contents },
    {
      env: { SETU_CREDENTIALS_KEY: key },
      fs: undefined,
      subtle: crypto.subtle,
    },
  );
  const service = new SecretsService(provider);
  await expect(service.get('known')).rejects.toThrow('requires an open file');
  await provider.connect();
  await expect(service.get('known')).resolves.toBe('value');
  await expect(service.get('missing')).rejects.toBeInstanceOf(SecretNotFoundError);
  await expect(service.has('missing')).resolves.toBe(false);
});

it('calls the cache clock on the supplied options instance', async () => {
  class CacheOptions implements SecretsServiceOptions {
    #time = 0;
    cacheTtlSeconds = 1;
    clock(): number {
      return this.#time;
    }
    advance(time: number): void {
      this.#time = time;
    }
  }
  const options = new CacheOptions();
  const env = { KEY: 'original' };
  const service = new SecretsService(new EnvProvider(env), options);
  expect(await service.get('key')).toBe('original');
  env.KEY = 'rotated';
  options.advance(999);
  expect(await service.get('key')).toBe('original');
  options.advance(1000);
  expect(await service.get('key')).toBe('rotated');
  options.advance(NaN);
  await expect(service.get('key')).rejects.toThrow('clock must return a finite number');
});

it('calls the Vault HTTP method on the supplied options instance', async () => {
  class VaultOptions implements SecretsProviderOptions {
    address = 'https://vault.example';
    token = 'token';
    #value = 'from-instance';
    http(): Promise<Response> {
      return Promise.resolve(Response.json({ data: { data: { value: this.#value } } }));
    }
  }
  const service = await setup({ provider: 'vault', options: new VaultOptions() }).start();
  await expect(service.get('secret')).resolves.toBe('from-instance');
});

it('answers false for an explicit provider absence and rejects an undefined provider result', async () => {
  const cause = new SecretNotFoundError('absent');
  const provider = new EnvProvider({});
  const service = new SecretsService(provider, { cacheTtlSeconds: 0 });
  vi.spyOn(provider, 'get')
    .mockRejectedValueOnce(cause)
    .mockResolvedValueOnce(undefined as never);
  await expect(service.has('absent')).resolves.toBe(false);
  await expect(service.get('undefined')).rejects.toThrow('provider must return a string');
});
