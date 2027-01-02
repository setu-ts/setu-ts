/**
 * Unit tests for the Consul provider.
 *
 * The `Service.Address` fallback is the load-bearing case: Consul returns an
 * empty string for a service registered without an explicit address, and
 * omitting the node-address fallback yields `http://:8080`.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';

import { ConsulProvider } from '../../src/providers/consul-provider.ts';
import { DiscoveryUnavailableError } from '../../src/errors.ts';
import { createFakeHttp, createFakeRuntime, type FakeHttp } from '../fixtures/fakes.ts';

function setup(
  options: Partial<ConstructorParameters<typeof ConsulProvider>[0]> = {},
  http: FakeHttp = createFakeHttp(),
): { provider: ConsulProvider; http: FakeHttp } {
  const provider = new ConsulProvider(
    { address: 'http://consul:8500', waitSeconds: 30, ...options },
    http,
    createFakeRuntime(),
  );
  return { provider, http };
}

const entry = {
  Node: { Address: '10.0.0.9' },
  Service: {
    ID: 'billing-1',
    Service: 'billing',
    Address: '10.0.0.1',
    Port: 8080,
    Tags: ['primary'],
    Meta: { zone: 'eu-1' },
    Weights: { Passing: 7 },
  },
};

describe('ConsulProvider — URL and headers', () => {
  it('always sends passing=true', () => {
    const { provider } = setup();
    expect(provider.healthUrl('billing')).toBe(
      'http://consul:8500/v1/health/service/billing?passing=true',
    );
  });

  it('appends the datacenter when configured', () => {
    const { provider } = setup({ datacenter: 'dc2' });
    expect(provider.healthUrl('billing')).toBe(
      'http://consul:8500/v1/health/service/billing?passing=true&dc=dc2',
    );
  });

  it('adds index and wait for a blocking query', () => {
    const { provider } = setup({ waitSeconds: 45 });
    expect(provider.healthUrl('billing', 17)).toBe(
      'http://consul:8500/v1/health/service/billing?passing=true&index=17&wait=45s',
    );
  });

  it('strips a trailing slash from the agent address', () => {
    const { provider } = setup({ address: 'http://consul:8500///' });
    expect(provider.healthUrl('billing')).toBe(
      'http://consul:8500/v1/health/service/billing?passing=true',
    );
  });

  it('sends X-Consul-Token when configured', () => {
    const { provider } = setup({ token: 'secret' });
    expect(provider.headers()).toEqual({ 'X-Consul-Token': 'secret' });
  });

  it('omits the header key entirely when no token is configured', () => {
    const { provider } = setup();
    expect('X-Consul-Token' in provider.headers()).toBe(false);
  });
});

describe('ConsulProvider — response mapping', () => {
  it('maps a full entry', () => {
    const { provider } = setup({ secure: true });
    expect(provider.mapEntries([entry], 'billing')).toEqual([
      {
        id: 'billing-1',
        serviceName: 'billing',
        host: '10.0.0.1',
        port: 8080,
        secure: true,
        weight: 7,
        tags: ['primary'],
        metadata: { zone: 'eu-1' },
      },
    ]);
  });

  it('falls back to Node.Address when Service.Address is an empty string', () => {
    const { provider } = setup();
    const [only] = provider.mapEntries(
      [{ ...entry, Service: { ...entry.Service, Address: '' } }],
      'billing',
    );
    expect(only.host).toBe('10.0.0.9');
  });

  it('falls back to Node.Address when Service.Address is absent', () => {
    const { provider } = setup();
    const [only] = provider.mapEntries(
      [{ Node: { Address: '10.0.0.9' }, Service: { Service: 'billing', Port: 8080 } }],
      'billing',
    );
    expect(only.host).toBe('10.0.0.9');
    expect(only.id).toBe('10.0.0.9:8080');
  });

  it('a populated Service.Address wins over the node address', () => {
    const { provider } = setup();
    const [only] = provider.mapEntries([entry], 'billing');
    expect(only.host).toBe('10.0.0.1');
  });

  it('skips entries with no port and no resolvable host', () => {
    const { provider } = setup();
    expect(
      provider.mapEntries(
        [{ Service: { Service: 'billing' } }, { Service: { Service: 'billing', Port: 8080 } }, {}],
        'billing',
      ),
    ).toEqual([]);
  });

  it('falls back to the requested name when the entry omits one', () => {
    const { provider } = setup();
    const [only] = provider.mapEntries(
      [{ Node: { Address: '10.0.0.9' }, Service: { Port: 8080 } }],
      'billing',
    );
    expect(only.serviceName).toBe('billing');
  });

  it('returns an empty list for a non-array body', () => {
    const { provider } = setup();
    expect(provider.mapEntries({ error: 'nope' }, 'billing')).toEqual([]);
  });
});

describe('ConsulProvider — resolve', () => {
  it('reads the health endpoint and maps the result', async () => {
    const http = createFakeHttp([{ text: JSON.stringify([entry]) }]);
    const { provider } = setup({}, http);

    const instances = await provider.resolve('billing');
    expect(instances.map((i) => i.id)).toEqual(['billing-1']);
    expect(http.calls[0].url).toContain('passing=true');
  });

  it('rejects on a non-2xx response', async () => {
    const http = createFakeHttp([{ status: 500, text: 'boom' }]);
    const { provider } = setup({}, http);
    await expect(provider.resolve('billing')).rejects.toThrow('HTTP 500');
  });
});

describe('ConsulProvider — self registration', () => {
  const registration = {
    serviceName: 'orders',
    id: 'orders-1',
    address: '10.0.0.7',
    port: 3000,
    tags: ['v2'],
    metadata: { region: 'eu' },
    check: { httpPath: '/health', intervalSeconds: 10, deregisterAfterSeconds: 60 },
  };

  it('still delivers service watch updates from the health endpoint', async () => {
    const http = createFakeHttp([{ text: JSON.stringify([entry]) }]);
    const { provider } = setup({}, http);
    const listener = vi.fn();
    const unsubscribe = await provider.watch('billing', listener);

    try {
      expect(listener).toHaveBeenCalledWith([expect.objectContaining({ id: 'billing-1' })]);
      expect(http.calls[0].url).toContain('/v1/health/service/billing');
    } finally {
      await unsubscribe();
    }
  });

  it('PUTs the registration with the check built from the defaults', async () => {
    const http = createFakeHttp([{ text: '' }]);
    const { provider } = setup({}, http);

    await provider.registerSelf(registration);

    expect(http.calls[0].url).toBe('http://consul:8500/v1/agent/service/register');
    expect(http.calls[0].init?.method).toBe('PUT');
    expect(JSON.parse(String(http.calls[0].init?.body))).toEqual({
      ID: 'orders-1',
      Name: 'orders',
      Address: '10.0.0.7',
      Port: 3000,
      Tags: ['v2'],
      Meta: { region: 'eu' },
      Check: {
        HTTP: 'http://10.0.0.7:3000/health',
        Interval: '10s',
        DeregisterCriticalServiceAfter: '60s',
      },
    });
  });

  it('builds an https check URL when secure is set', async () => {
    const http = createFakeHttp([{ text: '' }]);
    const { provider } = setup({ secure: true }, http);

    await provider.registerSelf(registration);
    const body = JSON.parse(String(http.calls[0].init?.body));
    expect(body.Check.HTTP).toBe('https://10.0.0.7:3000/health');
  });

  it('omits Tags, Meta, and Check when the registration carries none', async () => {
    const http = createFakeHttp([{ text: '' }]);
    const { provider } = setup({}, http);

    await provider.registerSelf({ serviceName: 'orders', address: '10.0.0.7', port: 3000 });
    const body = JSON.parse(String(http.calls[0].init?.body));
    expect('Tags' in body).toBe(false);
    expect('Meta' in body).toBe(false);
    expect('Check' in body).toBe(false);
  });

  it('generates a stable id when none is given, and reuses it on deregister', async () => {
    const http = createFakeHttp([{ text: '' }, { text: '' }]);
    const { provider } = setup({}, http);
    const anonymous = { serviceName: 'orders', address: '10.0.0.7', port: 3000 };

    await provider.registerSelf(anonymous);
    await provider.deregisterSelf(anonymous);

    const id = JSON.parse(String(http.calls[0].init?.body)).ID as string;
    expect(id).toBe('orders@10.0.0.7:3000');
    // Deregistering must target the id that was actually registered — a fresh
    // uuid here would leave the instance advertised forever.
    expect(http.calls[1].url).toBe(
      `http://consul:8500/v1/agent/service/deregister/${encodeURIComponent(id)}`,
    );
  });

  it('deregisters by instance id', async () => {
    const http = createFakeHttp([{ text: '' }]);
    const { provider } = setup({}, http);

    await provider.deregisterSelf(registration);
    expect(http.calls[0].url).toBe('http://consul:8500/v1/agent/service/deregister/orders-1');
    expect(http.calls[0].init?.method).toBe('PUT');
  });

  it('rejects when registration or deregistration is refused', async () => {
    const http = createFakeHttp([{ status: 403, text: 'denied' }]);
    const { provider } = setup({}, http);
    await expect(provider.registerSelf(registration)).rejects.toThrow('HTTP 403');

    const http2 = createFakeHttp([{ status: 500, text: 'boom' }]);
    const { provider: p2 } = setup({}, http2);
    await expect(p2.deregisterSelf(registration)).rejects.toThrow('HTTP 500');
  });

  it.each(['registerSelf', 'deregisterSelf'] as const)(
    'bounds an unanswered %s and cancels its HTTP request',
    async (operation) => {
      const runtime = createFakeRuntime();
      const http = createFakeHttp();
      const request = vi.spyOn(http, 'request').mockImplementation(() => new Promise(() => {}));
      const provider = new ConsulProvider(
        { address: 'http://consul:8500', waitSeconds: 30 },
        http,
        runtime,
      );
      const result = provider[operation](registration).catch((error: unknown) => error);
      await Promise.resolve();
      expect(runtime.timeouts.map(({ ms }) => ms)).toEqual([2000]);
      const signal = request.mock.calls[0]?.[1]?.signal;
      expect(signal?.aborted).toBe(false);
      runtime.runTimeouts();
      expect(await result).toMatchObject({ message: expect.stringContaining('within 2000 ms') });
      expect(signal?.aborted).toBe(true);
    },
  );

  it('reports the backend id', () => {
    expect(setup().provider.kind).toBe('consul');
  });
});

describe('ConsulProvider — ACL token characters (M139f re-audit N1)', () => {
  const REFUSAL =
    'The Consul ACL token contains a character an HTTP header cannot carry; check the token option.';

  it('refuses a token with a control character on every request path, without echoing it', async () => {
    const { provider, http } = setup({ token: 'acl-canary-consul\nx' });
    for (const call of [
      () => provider.resolve('billing'),
      () => provider.watch('billing', () => {}),
      () =>
        provider.registerSelf({
          serviceName: 'billing',
          id: 'billing-1',
          address: '10.0.0.1',
          port: 8080,
        }),
    ]) {
      const error: unknown = await call().then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(DiscoveryUnavailableError);
      expect((error as Error).message).toBe(REFUSAL);
    }
    expect(http.calls).toHaveLength(0);
  });

  it('still sends a visible-ASCII token unchanged', async () => {
    const { provider, http } = setup({ token: 'acl-0123-ok' });
    await provider.resolve('billing');
    expect(new Headers(http.calls[0]?.init?.headers).get('X-Consul-Token')).toBe('acl-0123-ok');
  });
});

it('forwards the read signal and encodes an IPv6 stable registration id', async () => {
  const { provider, http } = setup();
  const controller = new AbortController();
  await provider.resolve('billing', controller.signal);
  expect(http.calls[0].init?.signal).toBe(controller.signal);
  const registration = { serviceName: 'orders', address: 'fe80::1%eth0', port: 3000 };
  await provider.registerSelf(registration);
  await provider.deregisterSelf(registration);
  expect(JSON.parse(String(http.calls[1].init?.body)).ID).toBe('orders@fe80::1%25eth0:3000');
  expect(http.calls[2].url).toContain('/deregister/orders%40fe80%3A%3A1%2525eth0%3A3000');
});

it('keeps ambiguous hyphen tuples distinct and deregisters only its own id', async () => {
  const entries = new Map<string, unknown>();
  const http = {
    ...createFakeHttp(),
    request: (url: string, init?: RequestInit) => {
      if (url.endsWith('/register')) {
        const body = JSON.parse(String(init?.body)) as { ID: string };
        entries.set(body.ID, body);
      } else entries.delete(decodeURIComponent(url.split('/').at(-1)!));
      return Promise.resolve({ ok: true, status: 200, headers: new Headers(), text: '' });
    },
  };
  const provider = new ConsulProvider(
    { address: 'http://agent', waitSeconds: 30 },
    http,
    createFakeRuntime(),
  );
  const first = { serviceName: 'orders-api', address: 'node', port: 3000 };
  const second = { serviceName: 'orders', address: 'api-node', port: 3000 };
  await provider.registerSelf(first);
  await provider.registerSelf(second);
  expect([...entries.keys()]).toEqual(['orders-api@node:3000', 'orders@api-node:3000']);
  await provider.deregisterSelf(first);
  expect([...entries.keys()]).toEqual(['orders@api-node:3000']);
  expect(provider.selfId({ serviceName: 'ord@ers%', address: 'fe80::1@%', port: 80 })).toBe(
    'ord%40ers%25@fe80::1%40%25:80',
  );
});
