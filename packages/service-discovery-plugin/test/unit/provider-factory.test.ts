/**
 * Unit tests for the provider factory.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { createProvider } from '../../src/providers/provider-factory.ts';
import { resolveOptions } from '../../src/options.ts';
import { StaticProvider } from '../../src/providers/static-provider.ts';
import { ConsulProvider } from '../../src/providers/consul-provider.ts';
import { KubernetesProvider } from '../../src/providers/kubernetes-provider.ts';
import { DnsProvider } from '../../src/providers/dns-provider.ts';
import { DiscoveryUnavailableError } from '../../src/errors.ts';
import type { DiscoveryProvider } from '../../src/interfaces/index.ts';
import type { DnsResolverOptions, IFileSystem } from '@setu-ts/common';
import { createFakeDns, createFakeHttp, createFakeRuntime } from '../fixtures/fakes.ts';

const noopFs = {
  readFile: () => Promise.resolve(new Uint8Array()),
  writeFile: () => Promise.resolve(),
  stat: () => Promise.reject(new Error('unused')),
  readdir: () => Promise.resolve([] as readonly string[]),
  mkdir: () => Promise.resolve(),
  rm: () => Promise.resolve(),
} as IFileSystem;

describe('chosen DNS resolver', () => {
  it.each([
    [0, 0],
    [2.1, 3],
    [2000, 2000],
    [2147483646.5, 2147483647],
  ])(
    'passes resolveTimeoutMs %s as integer %s and uses the returned resolver',
    async (bound, integer) => {
      const seen: DnsResolverOptions[] = [];
      const runtime = {
        ...createFakeRuntime({ dns: createFakeDns({ a: ['10.0.0.1'] }) }),
        createDnsResolver(options: DnsResolverOptions) {
          seen.push(options);
          return createFakeDns({ a: ['10.0.0.2'] });
        },
      };
      const options = {
        provider: 'dns',
        mode: 'a',
        port: 9000,
        servers: ['127.0.0.1:7853'],
        resolveTimeoutMs: bound,
      } as const;
      expect(
        (await createProvider(options, resolveOptions(options), runtime).resolve('billing'))[0]
          .host,
      ).toBe('10.0.0.2');
      expect(seen).toEqual([{ servers: options.servers, timeoutMs: integer }]);
    },
  );
  it('uses runtime.dns without creating a resolver when servers is omitted', async () => {
    const runtime = {
      ...createFakeRuntime({ dns: createFakeDns({ a: ['10.0.0.1'] }) }),
      createDnsResolver: () => {
        throw new Error('must not create');
      },
    };
    const options = { provider: 'dns', mode: 'a', port: 80 } as const;
    expect(
      (await createProvider(options, resolveOptions(options), runtime).resolve('billing'))[0].host,
    ).toBe('10.0.0.1');
  });
  it('uses a chosen resolver even without runtime.dns', async () => {
    const runtime = { ...createFakeRuntime(), createDnsResolver: () => createFakeDns({}) };
    const options = { provider: 'dns', mode: 'srv', servers: ['::1'] } as const;
    expect(
      await createProvider(options, resolveOptions(options), runtime).resolve('billing'),
    ).toEqual([]);
  });
  it('looks up the SRV targets with the chosen servers', async () => {
    const chosen = createFakeDns({
      srv: [{ host: 'a.internal.', port: 8080, priority: 1, weight: 4 }],
      a: ['10.0.0.7', '10.0.0.8'],
    });
    const runtime = { ...createFakeRuntime({ dns: chosen }), createDnsResolver: () => chosen };
    const resolve = async (extra: object): Promise<unknown[]> => {
      const options = { provider: 'dns', mode: 'srv', ...extra } as const;
      const provider = createProvider(options, resolveOptions(options), runtime);
      return (await provider.resolve('billing')).map(({ host, weight }) => [host, weight]);
    };
    expect(await resolve({ servers: ['::1'] })).toEqual([
      ['10.0.0.7', 2],
      ['10.0.0.8', 2],
    ]);
    // A certificate names the host, and without `servers` the host resolves the name itself.
    expect(await resolve({ servers: ['::1'], secure: true })).toEqual([['a.internal', 4]]);
    expect(await resolve({})).toEqual([['a.internal', 4]]);
  });

  it('refuses servers without the runtime factory, even with a default resolver', () => {
    const options = { provider: 'dns', mode: 'srv', servers: ['::1'] } as const;
    const runtime = createFakeRuntime({ dns: createFakeDns({}) });
    expect(() => createProvider(options, resolveOptions(options), runtime)).toThrow(
      DiscoveryUnavailableError,
    );
    expect(() => createProvider(options, resolveOptions(options), runtime)).toThrow('servers');
  });
});

describe('createProvider — arms', () => {
  it('builds a StaticProvider for the static arm', () => {
    const options = { provider: 'static', services: {} } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());
    expect(provider).toBeInstanceOf(StaticProvider);
  });

  it('builds a ConsulProvider for the consul arm', () => {
    const options = { provider: 'consul', address: 'http://consul:8500' } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());
    expect(provider).toBeInstanceOf(ConsulProvider);
  });

  it('builds a KubernetesProvider for the kubernetes arm', () => {
    const options = {
      provider: 'kubernetes',
      namespace: 'default',
      apiServer: 'https://api',
      token: 't',
    } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());
    expect(provider).toBeInstanceOf(KubernetesProvider);
  });

  it('builds a DnsProvider for the dns arm', () => {
    const options = { provider: 'dns', mode: 'srv' } as const;
    const runtime = createFakeRuntime({ dns: createFakeDns({}) });
    const provider = createProvider(options, resolveOptions(options), runtime);
    expect(provider).toBeInstanceOf(DnsProvider);
  });

  it("returns the custom arm's provider identically", () => {
    const own: DiscoveryProvider = {
      kind: 'own',
      resolve: () => Promise.resolve([]),
      watch: () => Promise.resolve(() => {}),
    };
    const options = { provider: 'custom', discovery: own } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());
    expect(provider).toBe(own);
  });
});

describe('createProvider — the http seam', () => {
  it('the http option overrides the default seam for consul', async () => {
    const http = createFakeHttp([{ text: '[]' }]);
    const options = { provider: 'consul', address: 'http://consul:8500', http } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());

    await provider.resolve('billing');
    expect(http.calls).toHaveLength(1);
  });

  it('the http option overrides the default seam for kubernetes', async () => {
    const http = createFakeHttp([{ text: '{"items":[]}' }]);
    const options = {
      provider: 'kubernetes',
      namespace: 'default',
      apiServer: 'https://api',
      token: 't',
      http,
    } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());

    await provider.resolve('billing');
    expect(http.calls).toHaveLength(1);
  });
});

describe('createProvider — kubernetes API server resolution', () => {
  it('derives the in-cluster API server from the environment', async () => {
    const http = createFakeHttp([{ text: '{"items":[]}' }]);
    const runtime = createFakeRuntime({
      env: { KUBERNETES_SERVICE_HOST: '10.96.0.1', KUBERNETES_SERVICE_PORT: '443' },
    });
    const options = { provider: 'kubernetes', namespace: 'default', token: 't', http } as const;
    const provider = createProvider(options, resolveOptions(options), runtime);

    await provider.resolve('billing');
    expect(http.calls[0].url).toContain('https://10.96.0.1:443/apis/discovery.k8s.io/v1');
  });

  it('refuses an in-cluster address that does not parse (V12-52)', () => {
    const runtime = createFakeRuntime({
      env: {
        KUBERNETES_SERVICE_HOST: 'u:canary-pw-52@10.96.0.1',
        KUBERNETES_SERVICE_PORT: '99999',
      },
    });
    const options = { provider: 'kubernetes', namespace: 'default', token: 't' } as const;
    let caught: unknown;
    try {
      createProvider(options, resolveOptions(options), runtime);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DiscoveryUnavailableError);
    expect(String(caught)).not.toContain('canary');
  });

  it('defaults the port to 443 when only the host is set', async () => {
    const http = createFakeHttp([{ text: '{"items":[]}' }]);
    const runtime = createFakeRuntime({ env: { KUBERNETES_SERVICE_HOST: '10.96.0.1' } });
    const options = { provider: 'kubernetes', namespace: 'default', token: 't', http } as const;
    const provider = createProvider(options, resolveOptions(options), runtime);

    await provider.resolve('billing');
    expect(http.calls[0].url).toContain('https://10.96.0.1:443/');
  });

  it('strips a trailing slash from an explicit apiServer', async () => {
    const http = createFakeHttp([{ text: '{"items":[]}' }]);
    const options = {
      provider: 'kubernetes',
      namespace: 'default',
      apiServer: 'https://api//',
      token: 't',
      http,
    } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());

    await provider.resolve('billing');
    expect(http.calls[0].url).toContain('https://api/apis/');
  });

  it('throws when neither apiServer nor KUBERNETES_SERVICE_HOST is available', () => {
    const options = { provider: 'kubernetes', namespace: 'default', token: 't' } as const;
    expect(() => createProvider(options, resolveOptions(options), createFakeRuntime())).toThrow(
      DiscoveryUnavailableError,
    );
    expect(() => createProvider(options, resolveOptions(options), createFakeRuntime())).toThrow(
      'KUBERNETES_SERVICE_HOST',
    );
  });

  it('throws when an empty KUBERNETES_SERVICE_HOST is set', () => {
    const runtime = createFakeRuntime({ env: { KUBERNETES_SERVICE_HOST: '' } });
    const options = { provider: 'kubernetes', namespace: 'default', token: 't' } as const;
    expect(() => createProvider(options, resolveOptions(options), runtime)).toThrow(
      DiscoveryUnavailableError,
    );
  });

  it('throws when there is neither a token nor a file system to read one from', () => {
    const options = {
      provider: 'kubernetes',
      namespace: 'default',
      apiServer: 'https://api',
    } as const;
    expect(() => createProvider(options, resolveOptions(options), createFakeRuntime())).toThrow(
      'IRuntimeServices.fs',
    );
  });

  it('accepts a file system in place of an explicit token', () => {
    const runtime = createFakeRuntime({ fs: noopFs });
    const options = {
      provider: 'kubernetes',
      namespace: 'default',
      apiServer: 'https://api',
    } as const;
    expect(createProvider(options, resolveOptions(options), runtime)).toBeInstanceOf(
      KubernetesProvider,
    );
  });
});

describe('createProvider — dns without a resolver', () => {
  it('throws naming Workers and the alternative arms', () => {
    const options = { provider: 'dns', mode: 'srv' } as const;
    const runtime = createFakeRuntime();
    expect(() => createProvider(options, resolveOptions(options), runtime)).toThrow(
      DiscoveryUnavailableError,
    );
    expect(() => createProvider(options, resolveOptions(options), runtime)).toThrow(
      'Cloudflare Workers',
    );
  });

  it('threads the a-mode port through to the provider', async () => {
    const options = { provider: 'dns', mode: 'a', port: 9000 } as const;
    const runtime = createFakeRuntime({ dns: createFakeDns({ a: ['10.0.0.1'] }) });
    const provider = createProvider(options, resolveOptions(options), runtime);

    expect((await provider.resolve('billing'))[0].port).toBe(9000);
  });
});

describe('createProvider — optional options reach the provider', () => {
  it('threads the consul token, datacenter, and secure flag through', async () => {
    const http = createFakeHttp([
      {
        text:
          '[{"Node":{"Address":"10.0.0.9"},' +
          '"Service":{"ID":"b1","Service":"billing","Port":8080}}]',
      },
    ]);
    const options = {
      provider: 'consul',
      address: 'http://consul:8500',
      token: 'secret',
      datacenter: 'dc2',
      secure: true,
      http,
    } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());

    const instances = await provider.resolve('billing');
    expect(http.calls[0].url).toContain('dc=dc2');
    expect(http.calls[0].init?.headers).toEqual({ 'X-Consul-Token': 'secret' });
    expect(instances[0].secure).toBe(true);
  });

  it('threads the kubernetes portName and secure flag through', async () => {
    const body = JSON.stringify({
      items: [
        {
          endpoints: [{ addresses: ['10.1.0.1'] }],
          ports: [
            { name: 'http', port: 8080 },
            { name: 'grpc', port: 9090 },
          ],
        },
      ],
    });
    const http = createFakeHttp([{ text: body }]);
    const options = {
      provider: 'kubernetes',
      namespace: 'default',
      apiServer: 'https://api',
      token: 't',
      portName: 'grpc',
      secure: true,
      http,
    } as const;
    const provider = createProvider(options, resolveOptions(options), createFakeRuntime());

    const [only] = await provider.resolve('billing');
    // Without portName reaching the provider this would throw on multi-port.
    expect(only.port).toBe(9090);
    expect(only.secure).toBe(true);
  });

  it('threads the dns domainTemplate and secure flag through', async () => {
    let queried = '';
    const runtime = createFakeRuntime({
      dns: {
        resolveSrv: (hostname: string) => {
          queried = hostname;
          return Promise.resolve([{ host: 'a.internal', port: 8080, priority: 0, weight: 1 }]);
        },
        resolveHost: () => Promise.resolve([]),
      },
    });
    const options = {
      provider: 'dns',
      mode: 'srv',
      domainTemplate: '_grpc._tcp.{service}.mesh',
      secure: true,
    } as const;
    const provider = createProvider(options, resolveOptions(options), runtime);

    const [only] = await provider.resolve('billing');
    expect(queried).toBe('_grpc._tcp.billing.mesh');
    expect(only.secure).toBe(true);
  });
});

describe('createProvider — URL credentials (V12-52)', () => {
  it('refuses a consul address with userinfo, without naming it', () => {
    const options = { provider: 'consul', address: 'http://ops:canary-pw-52@consul:8500' } as const;
    expect(() => createProvider(options, resolveOptions(options), createFakeRuntime())).toThrow(
      new DiscoveryUnavailableError(
        'The Consul address must be an absolute URL without credentials ' +
          '(user:password@host); pass the ACL token through the token option.',
      ),
    );
  });

  it('refuses a kubernetes apiServer with userinfo, without naming it', () => {
    const options = {
      provider: 'kubernetes',
      namespace: 'default',
      apiServer: 'https://kuser:canary-pw-52@api',
      token: 't',
    } as const;
    let caught: unknown;
    try {
      createProvider(options, resolveOptions(options), createFakeRuntime());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DiscoveryUnavailableError);
    expect((caught as Error).message).toBe(
      'The Kubernetes API server URL (apiServer, or KUBERNETES_SERVICE_HOST and ' +
        'KUBERNETES_SERVICE_PORT) must be an absolute URL without credentials ' +
        '(user:password@host); pass the service-account token through the token option.',
    );
    expect(String(caught)).not.toContain('canary');
  });
});
