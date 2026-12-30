import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, SecretNotFoundError } from '@setu-ts/common';
import type { ISecretManager } from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  AwsSecretsManagerProvider,
  AzureKeyVaultProvider,
  GcpSecretManagerProvider,
  HashiCorpVaultProvider,
  SecretsPlugin,
  SecretsService,
} from '../../src/index.ts';
import type {
  AwsSecretsManagerProviderOptions,
  AzureKeyVaultProviderOptions,
  CredentialsFileOptions,
  GcpSecretManagerProviderOptions,
  HashiCorpVaultProviderOptions,
  SecretsFieldKeysOptions,
  SecretsPluginOptions,
  AwsSecretsOptions,
  AzureSecretsOptions,
  CredentialsFileSecretsOptions,
  CustomSecretsOptions,
  EnvSecretsOptions,
  GcpSecretsOptions,
  VaultSecretsOptions,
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

/** A minimal valid `instance` manager for the control value. */
const managerForOptionValues = {
  get: (): Promise<string> => Promise.resolve('from-instance'),
  has: (): Promise<boolean> => Promise.resolve(true),
  rotate: (): Promise<void> => Promise.resolve(),
};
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
} satisfies Record<keyof Required<AwsSecretsManagerProviderOptions>, Case>;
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

function awsOptions(key: string, value: unknown): AwsSecretsManagerProviderOptions {
  return {
    ...(value !== undefined && key === 'accessKeyId' && { secretAccessKey: 'other' }),
    ...(value !== undefined && key === 'secretAccessKey' && { accessKeyId: 'other' }),
    [key]: value,
  };
}

cases<AwsSecretsManagerProviderOptions>(
  'AWS constructor',
  aws,
  (key, value) => new AwsSecretsManagerProvider(awsOptions(key, value)),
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
    instance: { kind: 'object', accept: [], control: managerForOptionValues },
  },
  (key, value) => SecretsPlugin({ [key]: value } as unknown as SecretsPluginOptions),
);

const providerTypes: Readonly<Record<string, SecretsProviderType>> = {
  prefix: 'env',
  configFallback: 'env',
  region: 'aws-secrets-manager',
  accessKeyId: 'aws-secrets-manager',
  secretAccessKey: 'aws-secrets-manager',
  endpoint: 'aws-secrets-manager',
  projectId: 'gcp',
  vaultUrl: 'azure',
  disableChallengeResourceVerification: 'azure',
  address: 'vault',
  token: 'vault',
  mount: 'vault',
  http: 'vault',
  requestTimeoutMs: 'vault',
  credentialsFile: 'credentials-file',
  instance: 'custom',
};

/** A minimal valid `'custom'` instance for the control value. */
const customInstance = {
  connect: (): Promise<void> => Promise.resolve(),
  disconnect: (): Promise<void> => Promise.resolve(),
  isReady: (): boolean => true,
  get: (): Promise<string | null> => Promise.resolve(null),
  set: (): Promise<void> => Promise.resolve(),
};

/** Every arm's option keys, as one table for the cases below. */
type AnyProviderOptions =
  | EnvSecretsOptions
  | AwsSecretsOptions
  | GcpSecretsOptions
  | AzureSecretsOptions
  | VaultSecretsOptions
  | CredentialsFileSecretsOptions
  | CustomSecretsOptions;

cases<AnyProviderOptions>(
  'Provider options',
  {
    cacheTtlSeconds: ttl,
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
    instance: { kind: 'object', accept: [], control: customInstance },
  } as Record<string, Case>,
  (key, value) => {
    const provider = providerTypes[key] ?? 'env';
    const options = provider === 'aws-secrets-manager' ? awsOptions(key, value) : { [key]: value };
    return SecretsPlugin({ provider, options } as unknown as SecretsPluginOptions);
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
      cacheTtlSeconds: 0,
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
    'aws-secrets-manager',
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
    const service = await setup({
      provider,
      options: { client: supplied },
    } as unknown as SecretsPluginOptions).start();
    await expect(service.get('present')).resolves.toBe('value');
    for (const value of [null, false, {}, 'value', 0]) {
      await expect(
        setup({
          provider,
          options: { client: value as never },
        } as unknown as SecretsPluginOptions).start(),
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
      setup({ provider: 'aws-secrets-manager', options: { ...pair, client: supplied } }).start(),
    ).resolves.toBeDefined();
    const options = { ...pair, client: supplied, [missing]: undefined } as AwsSecretsOptions;
    expect(() => SecretsPlugin({ provider: 'aws-secrets-manager', options })).toThrow(missing);
    expect(
      () => new AwsSecretsManagerProvider(options as AwsSecretsManagerProviderOptions),
    ).toThrow(missing);
  },
);

it('accepts zero and finite fractional cache TTL and refuses negative and infinite TTL', () => {
  for (const cacheTtlSeconds of [0, 0.5])
    expect(() => SecretsPlugin({ options: { cacheTtlSeconds } })).not.toThrow();
  for (const cacheTtlSeconds of [-1, Infinity])
    expect(() => SecretsPlugin({ options: { cacheTtlSeconds } })).toThrow('cacheTtlSeconds');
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
  class VaultOptions implements VaultSecretsOptions {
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
