import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices, ISecretManager } from '@setu-ts/common';

import { CredentialsFileError } from '../../src/index.ts';
import type { AwsSdkModule } from '../../src/providers/aws-secrets-manager.ts';
import { adaptAwsModule } from '../../src/providers/aws-secrets-manager.ts';
import { CredentialsFileProvider } from '../../src/providers/credentials-file.ts';
import type { GcpSdkModule } from '../../src/providers/gcp-secret-manager.ts';
import {
  adaptGcpModule,
  GcpSecretManagerProvider,
} from '../../src/providers/gcp-secret-manager.ts';
import {
  generateCredentialsKey,
  loadSecrets,
  sealCredentials,
  SecretsPlugin,
} from '../../src/index.ts';
import { createFakeConfig } from '../fixtures/fake-config.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

const subtle = globalThis.crypto.subtle;
const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));

/** A runtime double carrying the env map and Web Crypto the providers read. */
function createRuntimeDouble(env: Record<string, string | undefined> = {}): IRuntimeServices {
  const runtime = {
    platform: (): string => 'node',
    env,
    fs: undefined,
    subtle,
    hrtime: (): number => 0,
    setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
    clearTimeout: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  return runtime as unknown as IRuntimeServices;
}

/** A GCP SDK module whose client answers every read with the given payload. */
function fakeGcpModule(payload: { data?: string | Uint8Array | null }): GcpSdkModule {
  return {
    SecretManagerServiceClient: class {
      accessSecretVersion(): Promise<[{ payload?: { data?: string | Uint8Array | null } }]> {
        return Promise.resolve([{ payload }]);
      }
      addSecretVersion(): Promise<unknown> {
        return Promise.resolve({});
      }
      listSecrets(): Promise<unknown> {
        return Promise.resolve([]);
      }
    } as unknown as GcpSdkModule['SecretManagerServiceClient'],
  };
}

/** An AWS SDK module whose client answers every read with the given response. */
function fakeAwsResponse(response: {
  SecretString?: string | undefined;
  SecretBinary?: Uint8Array | undefined;
}): AwsSdkModule {
  class GetCmd {
    constructor(readonly input: { SecretId: string }) {}
  }
  class PutCmd {
    constructor(readonly input: { SecretId: string; SecretString: string }) {}
  }
  class Client {
    send(): Promise<{
      SecretString?: string | undefined;
      SecretBinary?: Uint8Array | undefined;
    }> {
      return Promise.resolve(response);
    }
  }
  return {
    SecretsManagerClient: Client,
    GetSecretValueCommand: GetCmd,
    PutSecretValueCommand: PutCmd,
  } as unknown as AwsSdkModule;
}

/** An AWS SDK module whose client rejects every read with the given error. */
function fakeAwsError(error: Error | undefined): AwsSdkModule {
  class GetCmd {
    constructor(readonly input: { SecretId: string }) {}
  }
  class PutCmd {
    constructor(readonly input: { SecretId: string; SecretString: string }) {}
  }
  class Client {
    send(): Promise<never> {
      return Promise.reject(error);
    }
  }
  return {
    SecretsManagerClient: Client,
    GetSecretValueCommand: GetCmd,
    PutSecretValueCommand: PutCmd,
  } as unknown as AwsSdkModule;
}

/** Seals one credential under a fresh key. */
async function sealedFile(
  values: Record<string, string> = { A: 'one' },
): Promise<{ key: string; text: string }> {
  const key = generateCredentialsKey({ randomBytes });
  return { key, text: await sealCredentials(subtle, key, values, randomBytes) };
}

describe('values the providers cannot serve', () => {
  it('refuses GCP bytes that are not valid UTF-8, naming the secret without a cause', async () => {
    const bytes = new Uint8Array([0xff, 0xfe, 0x00]);
    const facade = adaptGcpModule(fakeGcpModule({ data: bytes }), { projectId: 'project' });
    const error: unknown = await facade
      .accessSecretVersion('api/key')
      .catch((problem: unknown) => problem);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("'api/key' is not text");
    expect((error as Error).message).toContain('not valid UTF-8');
    // No byte of the value is printed, not even replaced.
    expect((error as Error).message).not.toContain('\uFFFD');
    expect((error as Error).message).not.toContain('0xff');
    expect((error as Error).cause).toBeUndefined();
    const provider = new GcpSecretManagerProvider({ client: facade });
    await provider.connect();
    await expect(provider.get('api/key')).rejects.toThrow(
      /^GcpSecretManagerProvider get failed: the secret 'api\/key' is not text/,
    );
  });

  it('names a GCP secret with control characters in printable form', async () => {
    const facade = adaptGcpModule(fakeGcpModule({ data: new Uint8Array([0xff]) }), {
      projectId: 'project',
    });
    const message = await facade.accessSecretVersion('api\nkey').then(
      (_value: string | null) => '',
      (problem: unknown) => (problem as Error).message,
    );
    expect(message).toContain('api\\u000akey');
    expect(message).not.toContain('api\nkey');
  });

  it('still decodes GCP bytes that are valid UTF-8', async () => {
    const facade = adaptGcpModule(fakeGcpModule({ data: new TextEncoder().encode('text-value') }), {
      projectId: 'project',
    });
    expect(await facade.accessSecretVersion('api/key')).toBe('text-value');
  });

  it('refuses an AWS secret that has only SecretBinary, naming the secret', async () => {
    const facade = adaptAwsModule(
      fakeAwsResponse({ SecretBinary: new Uint8Array([0x00, 0x01]) }),
      {},
    );
    const error = await facade.getSecretValue('api/key').then(
      (_value: string | null) => null,
      (problem: unknown) => problem,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("'api/key' is binary");
    expect((error as Error).message).toContain('SecretBinary');
  });

  it.each(['marked for deletion', 'MARKED FOR DELETION', 'Marked for Deletion'])(
    'reads an AWS secret whose error says it is %s as absent',
    async (phrase) => {
      const error = Object.assign(
        new Error(
          `An error occurred (InvalidRequestException) when calling GetSecretValue: ${phrase}`,
        ),
        { name: 'InvalidRequestException' },
      );
      const facade = adaptAwsModule(fakeAwsError(error), {});
      expect(await facade.getSecretValue('api/key')).toBeNull();
    },
  );

  it('keeps every other InvalidRequestException an error', async () => {
    const error = Object.assign(new Error('Invalid request: the stage is wrong'), {
      name: 'InvalidRequestException',
    });
    const facade = adaptAwsModule(fakeAwsError(error), {});
    await expect(facade.getSecretValue('api/key')).rejects.toThrow('Invalid request');
  });
});

describe('credentials-file key sources', () => {
  it('reads the key from the environment first', async () => {
    const { key, text } = await sealedFile();
    const wrong = generateCredentialsKey({ randomBytes });
    const provider = new CredentialsFileProvider(
      { contents: text },
      {
        env: { SETU_CREDENTIALS_KEY: key },
        config: createFakeConfig({ SETU_CREDENTIALS_KEY: wrong }),
        fs: undefined,
        subtle,
      },
    );
    await provider.connect();
    expect(await provider.get('A')).toBe('one');
  });

  it('falls back to the registered configuration when the environment has no key', async () => {
    const { key, text } = await sealedFile();
    const provider = new CredentialsFileProvider(
      { contents: text },
      {
        env: {},
        config: createFakeConfig({ SETU_CREDENTIALS_KEY: key }),
        fs: undefined,
        subtle,
      },
    );
    await provider.connect();
    expect(await provider.get('A')).toBe('one');
  });

  it('reads the configuration under the same variable name as the environment', async () => {
    const { key, text } = await sealedFile();
    const provider = new CredentialsFileProvider(
      { contents: text, keyName: 'CUSTOM_KEY_NAME' },
      {
        env: {},
        config: createFakeConfig({ CUSTOM_KEY_NAME: key }),
        fs: undefined,
        subtle,
      },
    );
    await provider.connect();
    expect(await provider.get('A')).toBe('one');
  });

  it('counts an empty environment text as not set and falls back to the configuration', async () => {
    const { key, text } = await sealedFile();
    const provider = new CredentialsFileProvider(
      { contents: text },
      {
        env: { SETU_CREDENTIALS_KEY: '' },
        config: createFakeConfig({ SETU_CREDENTIALS_KEY: key }),
        fs: undefined,
        subtle,
      },
    );
    await provider.connect();
    expect(await provider.get('A')).toBe('one');
  });

  it.each([
    ['a config value that is not text', createFakeConfig({ SETU_CREDENTIALS_KEY: 42 }), {}],
    ['an empty config text', createFakeConfig({ SETU_CREDENTIALS_KEY: '' }), {}],
    ['neither source', createFakeConfig({ OTHER: 'x' }), {}],
  ])('refuses the file when %s holds the key', async (_title, config, env) => {
    const { text } = await sealedFile();
    const provider = new CredentialsFileProvider(
      { contents: text },
      { env, config, fs: undefined, subtle },
    );
    const error = await provider.connect().then(
      () => null,
      (problem: unknown) => problem,
    );
    expect(error).toBeInstanceOf(CredentialsFileError);
    expect((error as CredentialsFileError).reason).toBe('key');
    expect((error as Error).message).toContain('SETU_CREDENTIALS_KEY is not set');
  });

  it('keeps the environment-only behaviour when no configuration is registered', async () => {
    const { key, text } = await sealedFile();
    const provider = new CredentialsFileProvider(
      { contents: text },
      { env: { SETU_CREDENTIALS_KEY: key }, fs: undefined, subtle },
    );
    await provider.connect();
    expect(await provider.get('A')).toBe('one');
    const missing = new CredentialsFileProvider(
      { contents: text },
      { env: {}, fs: undefined, subtle },
    );
    await expect(missing.connect()).rejects.toThrow('SETU_CREDENTIALS_KEY is not set');
  });

  it('loadSecrets hands its config option to the credentials-file provider', async () => {
    const { key, text } = await sealedFile();
    const manager = await loadSecrets(createRuntimeDouble(), {
      provider: 'credentials-file',
      options: { credentialsFile: { contents: text } },
      config: createFakeConfig({ SETU_CREDENTIALS_KEY: key }),
    });
    expect(await manager.get('A')).toBe('one');
  });

  it('reads the file key from the registered configuration through the plugin', async () => {
    const { key, text } = await sealedFile();
    const { ctx, registered } = createFakeContext(
      {},
      false,
      true,
      createFakeConfig({ SETU_CREDENTIALS_KEY: key }),
    );
    (ctx.runtime as { subtle: SubtleCrypto }).subtle = subtle;
    await SecretsPlugin({
      provider: 'credentials-file',
      options: { credentialsFile: { contents: text } },
    }).register(ctx);
    const service = registered.get(CAPABILITIES.SECRETS) as ISecretManager;
    expect(await service.get('A')).toBe('one');
  });
});
