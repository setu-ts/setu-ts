import { describe, expect, it, vi } from 'vitest';

import {
  adaptAwsModule,
  AwsSecretsManagerProvider,
  type AwsSdkModule,
} from '../../src/providers/aws-secrets-manager.ts';
import {
  adaptGcpModule,
  type GcpSdkModule,
  GcpSecretManagerProvider,
} from '../../src/providers/gcp-secret-manager.ts';
import type { IAwsSecretsClient, IGcpSecretsClient } from '../../src/interfaces/index.ts';

/**
 * The `endpoint` option, per provider (M99d §3.4/§3.4a).
 *
 * The load-bearing assertion is the KEY each SDK is actually handed, because
 * the two SDKs do not agree on it: AWS's config object takes `endpoint`, while
 * google-gax's `ClientOptions` declares `apiEndpoint` and has NO `endpoint`
 * member. Worse, gax's `ClientStubOptions` carries an index signature, so a
 * verbatim `endpoint` would type-check, construct, and be ignored at runtime —
 * the client would talk to the production endpoint with no diagnostic. Each
 * provider therefore asserts its own key is present with the unmodified value
 * AND the other key is ABSENT, so forwarding the wrong member fails here rather
 * than being silently dropped.
 */

/** A fake AWS SDK module that records the constructor config it is handed. */
function recordingAwsModule(store: Map<string, string>): {
  configs: Record<string, unknown>[];
  mod: AwsSdkModule;
} {
  const configs: Record<string, unknown>[] = [];
  class GetCmd {
    readonly type = 'get';
    constructor(readonly input: { SecretId: string }) {}
  }
  class PutCmd {
    readonly type = 'put';
    constructor(readonly input: { SecretId: string; SecretString: string }) {}
  }
  class Client {
    constructor(config: Record<string, unknown>) {
      configs.push(config);
    }
    send(cmd: unknown): Promise<{ SecretString?: string | undefined }> {
      const c = cmd as GetCmd | PutCmd;
      if (c.type === 'get') {
        return Promise.resolve({ SecretString: store.get(c.input.SecretId) });
      }
      store.set(c.input.SecretId, (c as PutCmd).input.SecretString);
      return Promise.resolve({});
    }
  }
  return {
    configs,
    mod: {
      SecretsManagerClient: Client,
      GetSecretValueCommand: GetCmd,
      PutSecretValueCommand: PutCmd,
    } as unknown as AwsSdkModule,
  };
}

/** A fake GCP SDK module that records the constructor argument it is handed. */
function recordingGcpModule(store: Map<string, string>): {
  configs: (Record<string, unknown> | undefined)[];
  mod: GcpSdkModule;
} {
  const configs: (Record<string, unknown> | undefined)[] = [];
  class Client {
    constructor(options?: Record<string, unknown>) {
      configs.push(options);
    }
    accessSecretVersion(request: {
      name: string;
    }): Promise<[{ payload?: { data?: string | Uint8Array | null } }]> {
      const short = request.name.split('/secrets/')[1].split('/versions/')[0];
      const value = store.get(short);
      if (value === undefined) {
        return Promise.resolve([{ payload: { data: null } }]);
      }
      return Promise.resolve([{ payload: { data: new TextEncoder().encode(value) } }]);
    }
    addSecretVersion(request: { parent: string; payload: { data: Uint8Array } }): Promise<unknown> {
      const short = request.parent.split('/secrets/')[1];
      store.set(short, new TextDecoder().decode(request.payload.data));
      return Promise.resolve({});
    }
  }
  return { configs, mod: { SecretManagerServiceClient: Client } as unknown as GcpSdkModule };
}

describe('AwsSecretsManagerProvider endpoint (M99d)', () => {
  it('passes no endpoint key when the option is absent', () => {
    const { configs, mod } = recordingAwsModule(new Map([['k', 'v']]));
    adaptAwsModule(mod, { region: 'us-east-1' });
    expect(configs).toHaveLength(1);
    expect(configs[0].endpoint).toBeUndefined();
    // The GCP SDK's key must not leak into the AWS config under either spelling.
    expect(configs[0].apiEndpoint).toBeUndefined();
  });

  it('passes the endpoint VALUE unmodified under the AWS `endpoint` key', () => {
    const { configs, mod } = recordingAwsModule(new Map());
    adaptAwsModule(mod, { endpoint: 'http://localhost:4566' });
    expect(configs).toHaveLength(1);
    expect(configs[0].endpoint).toBe('http://localhost:4566');
    expect(configs[0].apiEndpoint).toBeUndefined();
  });

  it('ignores the endpoint when a client is injected', async () => {
    const client: IAwsSecretsClient = {
      getSecretValue: () => Promise.resolve('injected'),
      putSecretValue: () => Promise.resolve(),
    };
    const provider = new AwsSecretsManagerProvider({ client, endpoint: 'http://localhost:4566' });
    await provider.connect();
    // The injected facade is used, not the lazy module — the endpoint never
    // reaches a constructed client.
    expect(await provider.get('any')).toBe('injected');
    await provider.disconnect();
  });
});

describe('GcpSecretManagerProvider endpoint (M99d)', () => {
  it('passes no constructor argument when the option is absent', () => {
    const { configs, mod } = recordingGcpModule(new Map([['k', 'v']]));
    adaptGcpModule(mod, { projectId: 'p' });
    expect(configs).toHaveLength(1);
    expect(configs[0]).toBeUndefined();
  });

  it('translates the endpoint to the SDK `apiEndpoint` key, not `endpoint`', () => {
    const { configs, mod } = recordingGcpModule(new Map());
    adaptGcpModule(mod, { projectId: 'p', endpoint: 'secretmanager.private.example' });
    expect(configs).toHaveLength(1);
    expect(configs[0]).toEqual({ apiEndpoint: 'secretmanager.private.example' });
    // The wrong key would type-check against gax's index signature and be
    // ignored at runtime; asserting its absence is what catches that.
    expect(configs[0]?.endpoint).toBeUndefined();
  });

  it('ignores the endpoint when a client is injected', async () => {
    const client: IGcpSecretsClient = {
      accessSecretVersion: () => Promise.resolve('injected'),
      addSecretVersion: () => Promise.resolve(),
    };
    const provider = new GcpSecretManagerProvider({
      projectId: 'p',
      client,
      endpoint: 'secretmanager.private.example:8443',
    });
    await provider.connect();
    // The injected facade is used, not the lazy module — the endpoint never
    // reaches a constructed client.
    expect(await provider.get('any')).toBe('injected');
    await provider.disconnect();
  });

  // google-gax builds its address as `servicePath + ':' + port`, so a
  // `host:port` forwarded whole as `apiEndpoint` became `host:port:443` —
  // unreachable, and reported only at the first call. The value is split.
  it('splits `host:port` into `apiEndpoint` and a numeric `port`', () => {
    const { configs, mod } = recordingGcpModule(new Map());
    adaptGcpModule(mod, { projectId: 'p', endpoint: 'localhost:8085' });
    expect(configs[0]).toEqual({ apiEndpoint: 'localhost', port: 8085 });
  });

  it('splits a bracketed IPv6 host from its port', () => {
    const { configs, mod } = recordingGcpModule(new Map());
    adaptGcpModule(mod, { projectId: 'p', endpoint: '[::1]:8443' });
    expect(configs[0]).toEqual({ apiEndpoint: '[::1]', port: 8443 });
  });

  const REFUSED = [
    'http://localhost:4443',
    'https://secretmanager.googleapis.com',
    'host/path',
    'host:',
    'host:0',
    'host:70000',
    'host:80:443',
    '',
  ];
  for (const endpoint of REFUSED) {
    it(`refuses ${JSON.stringify(endpoint)} before constructing a client`, () => {
      const { configs, mod } = recordingGcpModule(new Map());
      expect(() => adaptGcpModule(mod, { projectId: 'p', endpoint })).toThrow(
        `options.endpoint must be 'host' or 'host:port' with no URL scheme; got '${endpoint}'`,
      );
      expect(configs).toHaveLength(0);
    });
  }
});

describe('the guarded SDK imports (M113d §3.1)', () => {
  it('loadAwsModule rejects with OptionalDependencyUnavailableError when absent', async () => {
    const { loadAwsModule } = await import('../../src/providers/aws-secrets-manager.ts');
    vi.doMock('@aws-sdk/client-secrets-manager', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadAwsModule();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@aws-sdk/client-secrets-manager');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@aws-sdk/client-secrets-manager');
    }
  });

  it('loadAzureModule rejects with OptionalDependencyUnavailableError when a package is absent', async () => {
    const { loadAzureModule } = await import('../../src/providers/azure-key-vault.ts');
    vi.doMock('@azure/keyvault-secrets', () => {
      throw new Error('Cannot find package');
    });
    vi.doMock('@azure/identity', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadAzureModule();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@azure/keyvault-secrets');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@azure/keyvault-secrets');
      vi.doUnmock('@azure/identity');
    }
  });

  it('loadGcpModule rejects with OptionalDependencyUnavailableError when absent', async () => {
    const { loadGcpModule } = await import('../../src/providers/gcp-secret-manager.ts');
    vi.doMock('@google-cloud/secret-manager', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadGcpModule();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@google-cloud/secret-manager');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@google-cloud/secret-manager');
    }
  });
});

describe('loadAzureModule — the identity branch (M113d §3.1)', () => {
  it('names @azure/identity when the identity import is the one that failed', async () => {
    const { loadAzureModule } = await import('../../src/providers/azure-key-vault.ts');
    // keyvault-secrets resolves; identity rejects with a message naming it, so
    // the dependency named in the error is the identity package.
    vi.doMock('@azure/keyvault-secrets', () => ({
      SecretClient: class {},
    }));
    vi.doMock('@azure/identity', () => {
      throw new Error("Cannot find package '@azure/identity'");
    });
    try {
      let caught: unknown;
      try {
        await loadAzureModule();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@azure/identity');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@azure/keyvault-secrets');
      vi.doUnmock('@azure/identity');
    }
  });
});
