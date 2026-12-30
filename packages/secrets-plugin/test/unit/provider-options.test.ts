import { describe, expect, it } from 'vitest';

import * as api from '../../src/index.ts';
import { SecretsPlugin } from '../../src/plugin/secrets-plugin.ts';
import { AwsSecretsManagerProvider } from '../../src/providers/aws-secrets-manager.ts';
import { PROVIDER_OPTION_KEYS } from '../../src/providers/options.ts';
import type {
  AwsSecretsOptions,
  EnvSecretsOptions,
  SecretProvider,
  SecretsPluginOptions,
  SecretsProviderType,
} from '../../src/interfaces/index.ts';

const awsClient = {
  getSecretValue: (): Promise<string | null> => Promise.resolve(null),
  putSecretValue: (): Promise<void> => Promise.resolve(),
};

const customInstance: SecretProvider = {
  connect: (): Promise<void> => Promise.resolve(),
  disconnect: (): Promise<void> => Promise.resolve(),
  isReady: (): boolean => true,
  get: (): Promise<string | null> => Promise.resolve(null),
  set: (): Promise<void> => Promise.resolve(),
};

describe('provider names', () => {
  it("refuses 'aws-kms' with a TypeError naming the new provider", () => {
    expect(() => SecretsPlugin({ provider: 'aws-kms' as never })).toThrow(TypeError);
    expect(() => SecretsPlugin({ provider: 'aws-kms' as never })).toThrow(
      "secrets-plugin: provider 'aws-kms' is now 'aws-secrets-manager'.",
    );
  });

  it('accepts the renamed aws-secrets-manager provider', () => {
    expect(() =>
      SecretsPlugin({ provider: 'aws-secrets-manager', options: { client: awsClient } }),
    ).not.toThrow();
  });

  it('exports AwsSecretsManagerProvider and no AwsKmsProvider alias', () => {
    expect(typeof api.AwsSecretsManagerProvider).toBe('function');
    expect(api.AwsSecretsManagerProvider).toBe(AwsSecretsManagerProvider);
    expect((api as Record<string, unknown>)['AwsKmsProvider']).toBeUndefined();
    expect((api as Record<string, unknown>)['AwsKmsProviderOptions']).toBeUndefined();
  });
});

describe('cacheTtlSeconds', () => {
  it('refuses cacheTtl, giving the new name and no value', () => {
    expect(() =>
      SecretsPlugin({
        options: { cacheTtl: 'do-not-print-me' } as unknown as EnvSecretsOptions,
      }),
    ).toThrow(TypeError);
    expect(() =>
      SecretsPlugin({
        options: { cacheTtl: 'do-not-print-me' } as unknown as EnvSecretsOptions,
      }),
    ).toThrow(/cacheTtlSeconds/);
    let message = '';
    try {
      SecretsPlugin({
        options: { cacheTtl: 'do-not-print-me' } as unknown as EnvSecretsOptions,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('do-not-print-me');
    expect(message).not.toContain("'cacheTtl':");
  });

  it('refuses a numeric cacheTtl without quoting the number', () => {
    let message = '';
    try {
      SecretsPlugin({ options: { cacheTtl: 424242 } as unknown as EnvSecretsOptions });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('cacheTtlSeconds');
    expect(message).not.toContain('424242');
  });

  it('accepts cacheTtlSeconds as undefined, zero and a fraction, and refuses negative and infinite values', () => {
    expect(() => SecretsPlugin({ options: { cacheTtlSeconds: undefined } })).not.toThrow();
    expect(() => SecretsPlugin({ options: { cacheTtlSeconds: 0 } })).not.toThrow();
    expect(() => SecretsPlugin({ options: { cacheTtlSeconds: 0.5 } })).not.toThrow();
    expect(() => SecretsPlugin({ options: { cacheTtlSeconds: -1 } })).toThrow('cacheTtlSeconds');
    expect(() => SecretsPlugin({ options: { cacheTtlSeconds: Infinity } })).toThrow(
      'cacheTtlSeconds',
    );
  });

  it('does not refuse cacheTtl when its value is undefined', () => {
    expect(() =>
      SecretsPlugin({
        options: { cacheTtl: undefined } as unknown as EnvSecretsOptions,
      }),
    ).not.toThrow();
  });
});

describe('one allowed-keys table per provider', () => {
  it('lists cacheTtlSeconds and staleOnOutage for every provider', () => {
    for (const [provider, keys] of Object.entries(PROVIDER_OPTION_KEYS)) {
      expect(keys, provider).toContain('cacheTtlSeconds');
      expect(keys, provider).toContain('staleOnOutage');
    }
  });

  it.each(Object.keys(PROVIDER_OPTION_KEYS) as SecretsProviderType[])(
    'refuses every foreign key for %s, naming the key, provider and allowed keys',
    (provider) => {
      const allowed = PROVIDER_OPTION_KEYS[provider];
      for (const [other, keys] of Object.entries(PROVIDER_OPTION_KEYS) as [
        SecretsProviderType,
        readonly string[],
      ][]) {
        if (other === provider) continue;
        for (const key of keys) {
          if (allowed.includes(key)) continue;
          expect(
            () =>
              SecretsPlugin({
                provider,
                options: { [key]: 'sentinel-value' },
              } as unknown as SecretsPluginOptions),
            `${provider} / ${key}`,
          ).toThrow(TypeError);
          let message = '';
          try {
            SecretsPlugin({
              provider,
              options: { [key]: 'sentinel-value' },
            } as unknown as SecretsPluginOptions);
          } catch (error) {
            message = (error as Error).message;
          }
          expect(message, `${provider} / ${key}`).toContain(`'${key}'`);
          expect(message, `${provider} / ${key}`).toContain(`provider '${provider}'`);
          for (const name of allowed) {
            expect(message, `${provider} / ${key}`).toContain(`'${name}'`);
          }
          expect(message, `${provider} / ${key}`).not.toContain('sentinel-value');
        }
      }
    },
  );

  it.each(Object.keys(PROVIDER_OPTION_KEYS) as SecretsProviderType[])(
    'does not refuse a foreign key whose value is undefined for %s',
    (provider) => {
      const allowed = PROVIDER_OPTION_KEYS[provider];
      const foreign = Object.entries(PROVIDER_OPTION_KEYS)
        .flatMap(([, keys]) => keys)
        .find((key) => !allowed.includes(key));
      expect(foreign).toBeDefined();
      let message = '';
      try {
        SecretsPlugin({
          provider,
          options: { [foreign!]: undefined },
        } as unknown as SecretsPluginOptions);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toContain('unknown option');
    },
  );

  it('refuses a wholly unknown options key', () => {
    expect(() =>
      SecretsPlugin({
        options: { bogus: 'sentinel-value' } as unknown as EnvSecretsOptions,
      }),
    ).toThrow(TypeError);
    expect(() =>
      SecretsPlugin({
        options: { bogus: 'sentinel-value' } as unknown as EnvSecretsOptions,
      }),
    ).toThrow(/'bogus'.*provider 'env'/);
  });

  it('prints a long, control-character key bounded to 100 characters', () => {
    const key = `${'x'.repeat(150)}\nbad`;
    let message = '';
    try {
      SecretsPlugin({ options: { [key]: 1 } as unknown as EnvSecretsOptions });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('\n');
    expect(message).not.toContain('x'.repeat(101));
    const quoted = message.match(/'([^']*)' for provider/)?.[1];
    expect(quoted).toBe('x'.repeat(100));
  });

  it('escapes a control character in a printed key', () => {
    expect(() => SecretsPlugin({ options: { 'a\nb': 1 } as unknown as EnvSecretsOptions })).toThrow(
      "unknown option 'a\\u000ab' for provider 'env'",
    );
  });

  it('refuses unknown keys beside provider, options and fieldKeys, naming the key and provider', () => {
    expect(() =>
      SecretsPlugin({ provider: 'env', bogus: 1 } as unknown as SecretsPluginOptions),
    ).toThrow(TypeError);
    let message = '';
    try {
      SecretsPlugin({
        provider: 'aws-secrets-manager',
        bogus: 'sentinel-value',
      } as unknown as SecretsPluginOptions);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("'bogus'");
    expect(message).toContain("provider 'aws-secrets-manager'");
    expect(message).toContain("'provider'");
    expect(message).toContain("'options'");
    expect(message).toContain("'fieldKeys'");
    expect(message).not.toContain('sentinel-value');
  });

  it('does not refuse a top-level unknown key whose value is undefined', () => {
    expect(() =>
      SecretsPlugin({ bogus: undefined } as unknown as SecretsPluginOptions),
    ).not.toThrow();
  });

  it('accepts a correct options object for each arm', () => {
    expect(() => SecretsPlugin()).not.toThrow();
    expect(() => SecretsPlugin({ options: { prefix: 'APP_' } })).not.toThrow();
    expect(() =>
      SecretsPlugin({
        provider: 'aws-secrets-manager',
        options: { region: 'us-east-1', client: awsClient },
      }),
    ).not.toThrow();
    expect(() =>
      SecretsPlugin({
        provider: 'gcp',
        options: {
          projectId: 'p',
          client: {
            accessSecretVersion: () => Promise.resolve(null),
            addSecretVersion: () => Promise.resolve(),
          },
        },
      }),
    ).not.toThrow();
    expect(() =>
      SecretsPlugin({
        provider: 'azure',
        options: {
          vaultUrl: 'https://vault.example',
          client: {
            getSecret: () => Promise.resolve(null),
            setSecret: () => Promise.resolve(),
          },
        },
      }),
    ).not.toThrow();
    expect(() =>
      SecretsPlugin({
        provider: 'vault',
        options: { address: 'https://vault.example', token: 'test-token-1' },
      }),
    ).not.toThrow();
    expect(() =>
      SecretsPlugin({
        provider: 'credentials-file',
        options: { credentialsFile: { path: './keys' } },
      }),
    ).not.toThrow();
    expect(() =>
      SecretsPlugin({ provider: 'custom', options: { instance: customInstance } }),
    ).not.toThrow();
  });

  it('accepts cacheTtlSeconds and staleOnOutage on a non-env arm', () => {
    expect(() =>
      SecretsPlugin({
        provider: 'aws-secrets-manager',
        options: {
          client: awsClient,
          cacheTtlSeconds: 0,
          staleOnOutage: false,
        } satisfies AwsSecretsOptions,
      }),
    ).not.toThrow();
  });
});

describe('reads stay once, by ordinary property access', () => {
  it('reads prefix, cacheTtlSeconds and staleOnOutage exactly once', () => {
    const reads = { prefix: 0, cacheTtlSeconds: 0, staleOnOutage: 0 };
    const options = {
      get prefix(): string {
        reads.prefix += 1;
        return 'APP_';
      },
      get cacheTtlSeconds(): number {
        reads.cacheTtlSeconds += 1;
        return 60;
      },
      get staleOnOutage(): boolean {
        reads.staleOnOutage += 1;
        return false;
      },
    };
    SecretsPlugin({ options });
    expect(reads).toEqual({ prefix: 1, cacheTtlSeconds: 1, staleOnOutage: 1 });
  });

  it('reads a foreign key once, to refuse it', () => {
    let reads = 0;
    const options = {
      get region(): string {
        reads += 1;
        return 'us-east-1';
      },
    };
    expect(() => SecretsPlugin({ options: options as unknown as EnvSecretsOptions })).toThrow(
      TypeError,
    );
    expect(reads).toBe(1);
  });

  it('honours an inherited prefix', () => {
    const options = Object.create({ prefix: 'APP_' }) as EnvSecretsOptions;
    expect(() => SecretsPlugin({ options })).not.toThrow();
  });
});
