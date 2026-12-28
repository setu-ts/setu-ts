import { describe, expect, it } from 'vitest';

import type { ServiceInstance, Unsubscribe } from '@setu-ts/common';

import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import type {
  ADnsDiscoveryOptions,
  ConsulDiscoveryOptions,
  ConsulProviderOptions,
  CustomDiscoveryOptions,
  DiscoveryProvider,
  EjectionOptions,
  KubernetesDiscoveryOptions,
  KubernetesProviderOptions,
  SelfRegistration,
  SelfRegistrationCheck,
  SrvDnsDiscoveryOptions,
  StaticDiscoveryOptions,
  StaticServiceDefinition,
} from '../../src/index.ts';
import {
  ConsulProvider,
  DnsProvider,
  DiscoveryUnavailableError,
  KubernetesProvider,
  ServiceDiscoveryPlugin,
  StaticProvider,
} from '../../src/index.ts';
import { resolveOptions } from '../../src/options.ts';
import { ServiceDiscoveryService } from '../../src/services/service-discovery-service.ts';
import {
  createFakeDns,
  createFakeHttp,
  createFakeProvider,
  createFakeRuntime,
  instance,
} from '../fixtures/fakes.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept: readonly string[];
      control: unknown;
      below?: unknown;
      above?: unknown;
      extraRefused?: readonly unknown[];
    }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
  display: (key: string) => string = (key) => key,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(display(key));
        }
        for (const value of row.extraRefused ?? []) {
          expect(() => build(key, value)).toThrow(display(key));
        }
        if (row.below !== undefined) {
          expect(() => build(key, row.below)).toThrow(display(key));
        }
        if (row.above !== undefined) {
          expect(() => build(key, row.above)).toThrow(display(key));
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const booleanCase = { kind: 'boolean', accept: ['undefined'], control: true } as const;
const textCase = { kind: 'text', accept: ['undefined'], control: 'name' } as const;
const requiredTextCase = { kind: 'text', accept: [], control: 'name' } as const;
const httpCase = {
  kind: 'object',
  accept: ['undefined'],
  control: createFakeHttp(),
  extraRefused: [{}, { request: () => undefined }],
} as const;
const timerNoZero = {
  kind: 'timerMs',
  accept: ['undefined'],
  control: 5000,
  below: 0,
  above: 2147483648,
} as const;
const timerZero = {
  kind: 'timerMs',
  accept: ['undefined', 'zero'],
  control: 1000,
  above: 2147483648,
} as const;
const portCase = {
  kind: 'number',
  accept: ['one'],
  control: 8080,
  below: 0,
  above: 65536,
  extraRefused: [1.5],
} as const;
const textListCase = { kind: 'textList', accept: ['undefined'], control: ['v2'] } as const;
const recordCase = { kind: 'record', accept: ['undefined'], control: { region: 'eu' } } as const;
const sharedSkip = { skip: 'covered by the static table' } as const;

const validDiscovery: DiscoveryProvider = {
  kind: 'custom',
  resolve: () => Promise.resolve([]),
  watch: () => Promise.resolve(() => {}),
};

cases<StaticDiscoveryOptions>(
  'Static discovery options',
  {
    provider: { kind: 'oneOf', accept: [], control: 'static' },
    services: {
      kind: 'record',
      accept: [],
      control: {},
      extraRefused: [{ billing: 'x' }, { billing: [{ host: 'h', port: 0 }] }],
    },
    cacheTtlMs: {
      kind: 'number',
      accept: ['undefined', 'zero', 'one', 'fraction'],
      control: 30_000,
      below: -1,
      above: 2147483648,
    },
    resolveTimeoutMs: {
      kind: 'number',
      accept: ['undefined', 'zero', 'one', 'fraction'],
      control: 2000,
      below: -1,
      above: 2147483648,
    },
    emptyAnswerGraceMs: {
      kind: 'number',
      accept: ['undefined', 'zero', 'one', 'fraction'],
      control: 30_000,
      below: -1,
      above: 2147483648,
    },
    strategy: { kind: 'oneOf', accept: ['undefined'], control: 'random' },
    ejection: { kind: 'object', accept: ['undefined', 'false'], control: {} },
    selfRegistration: {
      kind: 'object',
      accept: ['undefined'],
      control: { serviceName: 'orders', address: '10.0.0.7', port: 3000 },
    },
    watchIntervalMs: timerNoZero,
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'static',
      services: {},
      [key]: value,
    } as unknown as StaticDiscoveryOptions),
);

cases<ConsulDiscoveryOptions>(
  'Consul discovery options',
  {
    provider: { kind: 'oneOf', accept: [], control: 'consul' },
    address: { kind: 'text', accept: [], control: 'http://127.0.0.1:8500' },
    token: textCase,
    datacenter: textCase,
    waitSeconds: {
      kind: 'number',
      accept: ['undefined', 'fraction', 'one'],
      control: 30,
      below: 0,
    },
    secure: booleanCase,
    http: httpCase,
    cacheTtlMs: sharedSkip,
    resolveTimeoutMs: sharedSkip,
    emptyAnswerGraceMs: sharedSkip,
    strategy: sharedSkip,
    ejection: sharedSkip,
    selfRegistration: sharedSkip,
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'consul',
      address: 'http://127.0.0.1:8500',
      [key]: value,
    } as unknown as ConsulDiscoveryOptions),
);

cases<KubernetesDiscoveryOptions>(
  'Kubernetes discovery options',
  {
    provider: { kind: 'oneOf', accept: [], control: 'kubernetes' },
    namespace: { kind: 'text', accept: [], control: 'default' },
    apiServer: { kind: 'text', accept: ['undefined'], control: 'https://api.example' },
    token: textCase,
    portName: textCase,
    secure: booleanCase,
    http: httpCase,
    cacheTtlMs: sharedSkip,
    resolveTimeoutMs: sharedSkip,
    emptyAnswerGraceMs: sharedSkip,
    strategy: sharedSkip,
    ejection: sharedSkip,
    selfRegistration: sharedSkip,
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'kubernetes',
      namespace: 'default',
      [key]: value,
    } as unknown as KubernetesDiscoveryOptions),
);

const domainTemplateCase = {
  kind: 'text',
  accept: ['undefined'],
  control: '{service}.example',
  extraRefused: ['example.com', '60'],
} as const;

cases<SrvDnsDiscoveryOptions>(
  'SRV DNS discovery options',
  {
    provider: { kind: 'oneOf', accept: [], control: 'dns' },
    mode: { kind: 'oneOf', accept: [], control: 'srv' },
    servers: { skip: 'Servers are covered by options.test.ts.' },
    domainTemplate: domainTemplateCase,
    secure: booleanCase,
    watchIntervalMs: timerNoZero,
    cacheTtlMs: sharedSkip,
    resolveTimeoutMs: sharedSkip,
    emptyAnswerGraceMs: sharedSkip,
    strategy: sharedSkip,
    ejection: sharedSkip,
    selfRegistration: sharedSkip,
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'dns',
      mode: 'srv',
      [key]: value,
    } as unknown as SrvDnsDiscoveryOptions),
);

cases<ADnsDiscoveryOptions>(
  'Address DNS discovery options',
  {
    provider: { kind: 'oneOf', accept: [], control: 'dns' },
    mode: { kind: 'oneOf', accept: [], control: 'a' },
    servers: { skip: 'Servers are covered by options.test.ts.' },
    domainTemplate: domainTemplateCase,
    secure: booleanCase,
    watchIntervalMs: timerNoZero,
    port: portCase,
    cacheTtlMs: sharedSkip,
    resolveTimeoutMs: sharedSkip,
    emptyAnswerGraceMs: sharedSkip,
    strategy: sharedSkip,
    ejection: sharedSkip,
    selfRegistration: sharedSkip,
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'dns',
      mode: 'a',
      port: 8080,
      [key]: value,
    } as unknown as ADnsDiscoveryOptions),
);

cases<CustomDiscoveryOptions>(
  'Custom discovery options',
  {
    provider: { kind: 'oneOf', accept: [], control: 'custom' },
    discovery: { kind: 'object', accept: [], control: validDiscovery },
    cacheTtlMs: sharedSkip,
    resolveTimeoutMs: sharedSkip,
    emptyAnswerGraceMs: sharedSkip,
    strategy: sharedSkip,
    ejection: sharedSkip,
    selfRegistration: sharedSkip,
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'custom',
      discovery: validDiscovery,
      [key]: value,
    } as unknown as CustomDiscoveryOptions),
);

cases<EjectionOptions>(
  'Ejection options',
  {
    failureThreshold: {
      kind: 'number',
      accept: ['undefined', 'one'],
      control: 5,
      below: 0,
      extraRefused: [1.5],
    },
    windowMs: timerNoZero,
    durationMs: timerNoZero,
    maxEjectionPercent: {
      kind: 'number',
      accept: ['undefined', 'zero', 'one', 'fraction'],
      control: 50,
      below: -1,
      above: 101,
    },
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'static',
      services: {},
      ejection: { [key]: value },
    } as unknown as StaticDiscoveryOptions),
  (key) => `ejection.${key}`,
);

cases<SelfRegistration>(
  'Self-registration options',
  {
    serviceName: { kind: 'text', accept: [], control: 'orders' },
    id: { kind: 'text', accept: ['undefined'], control: 'orders-1' },
    address: { kind: 'text', accept: [], control: '10.0.0.7' },
    port: portCase,
    tags: textListCase,
    metadata: recordCase,
    check: {
      kind: 'object',
      accept: ['undefined'],
      control: { httpPath: '/health', intervalSeconds: 10, deregisterAfterSeconds: 60 },
    },
    drainDelayMs: timerZero,
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'static',
      services: {},
      selfRegistration: { serviceName: 'orders', address: '10.0.0.7', port: 3000, [key]: value },
    } as unknown as StaticDiscoveryOptions),
  (key) => `selfRegistration.${key}`,
);

cases<SelfRegistrationCheck>(
  'Self-registration check options',
  {
    httpPath: { kind: 'path', accept: [], control: '/health' },
    intervalSeconds: {
      kind: 'number',
      accept: ['one', 'fraction'],
      control: 10,
      below: 0,
      extraRefused: [0.0005],
    },
    deregisterAfterSeconds: {
      kind: 'number',
      accept: ['one', 'fraction'],
      control: 60,
      below: 0,
      extraRefused: [0.0005],
    },
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'static',
      services: {},
      selfRegistration: {
        serviceName: 'orders',
        address: '10.0.0.7',
        port: 3000,
        check: {
          httpPath: '/health',
          intervalSeconds: 10,
          deregisterAfterSeconds: 60,
          [key]: value,
        },
      },
    } as unknown as StaticDiscoveryOptions),
  (key) => `selfRegistration.check.${key}`,
);

cases<StaticServiceDefinition>(
  'Static service definitions',
  {
    id: { kind: 'text', accept: ['undefined'], control: 'billing-1' },
    host: requiredTextCase,
    port: portCase,
    secure: booleanCase,
    weight: {
      kind: 'number',
      accept: ['undefined', 'zero', 'negative', 'fraction', 'one'],
      control: 2,
    },
    tags: textListCase,
    metadata: recordCase,
  },
  (key, value) =>
    ServiceDiscoveryPlugin({
      provider: 'static',
      services: { billing: [{ host: '10.0.0.1', port: 8080, [key]: value }] },
    } as unknown as StaticDiscoveryOptions),
  (key) => `services.billing[0].${key}`,
);

cases<ConsulProviderOptions>(
  'Consul provider options',
  {
    address: { kind: 'text', accept: [], control: 'http://consul:8500' },
    token: textCase,
    datacenter: textCase,
    waitSeconds: { kind: 'number', accept: ['one', 'fraction'], control: 30, below: 0 },
    secure: booleanCase,
  },
  (key, value) =>
    new ConsulProvider(
      {
        address: 'http://consul:8500',
        waitSeconds: 30,
        [key]: value,
      } as unknown as ConsulProviderOptions,
      createFakeHttp(),
      createFakeRuntime(),
    ),
);

cases<KubernetesProviderOptions>(
  'Kubernetes provider options',
  {
    namespace: { kind: 'text', accept: [], control: 'default' },
    apiServer: { kind: 'text', accept: [], control: 'https://api' },
    token: textCase,
    portName: textCase,
    secure: booleanCase,
  },
  (key, value) =>
    new KubernetesProvider(
      {
        namespace: 'default',
        apiServer: 'https://api',
        [key]: value,
      } as unknown as KubernetesProviderOptions,
      createFakeHttp(),
      createFakeRuntime(),
    ),
);

describe('discovery options objects', () => {
  it.each(refusedValues('object', []))(
    'refuses a non-object options value ($label)',
    ({ make }) => {
      const value = make();
      if (value instanceof Promise) void value.catch(() => undefined);
      expect(() => ServiceDiscoveryPlugin(value as never)).toThrow('options');
    },
  );
});

describe('discovery option defaults', () => {
  it('keeps the default when ejection.windowMs is left out', () => {
    expect(
      resolveOptions({
        provider: 'static',
        services: {},
        ejection: { windowMs: undefined },
      } as unknown as StaticDiscoveryOptions).ejection,
    ).toEqual({
      failureThreshold: 5,
      windowMs: 30_000,
      durationMs: 30_000,
      maxEjectionPercent: 50,
    });
  });

  it('lowers a waitSeconds above 600 to 600', () => {
    expect(
      resolveOptions({ provider: 'consul', address: 'http://consul:8500', waitSeconds: 9000 })
        .waitSeconds,
    ).toBe(600);
  });
});

it('resolves an inherited name on an empty static map to []', async () => {
  expect(await new StaticProvider({}, createFakeRuntime()).resolve('constructor')).toEqual([]);
});

describe('Kubernetes portName', () => {
  function namedProvider(): KubernetesProvider {
    return new KubernetesProvider(
      { namespace: 'default', apiServer: 'https://api', portName: 'grpc' },
      createFakeHttp(),
      createFakeRuntime(),
    );
  }

  it('refuses when no slice has the named port, listing the names found', async () => {
    const provider = namedProvider();
    const body = {
      items: [
        { endpoints: [{ addresses: ['10.1.0.1'] }], ports: [{ name: 'http', port: 8080 }] },
        { endpoints: [{ addresses: ['10.1.0.2'] }], ports: [{ name: 'metrics', port: 9090 }] },
      ],
    };
    expect(() => provider.mapSlices(body, 'billing')).toThrow(DiscoveryUnavailableError);
    expect(() => provider.mapSlices(body, 'billing')).toThrow(
      "Service 'billing' has no port named 'grpc'; its ports are: http, metrics.",
    );
    const http = createFakeHttp([{ text: JSON.stringify(body) }]);
    const resolving = new KubernetesProvider(
      { namespace: 'default', apiServer: 'https://api', portName: 'grpc', token: 't' },
      http,
      createFakeRuntime(),
    );
    await expect(resolving.resolve('billing')).rejects.toThrow(
      "Service 'billing' has no port named 'grpc'; its ports are: http, metrics.",
    );
  });

  it.each([undefined, ''])('shows a port named %j as unnamed', (name) => {
    const ports = [{ ...(name === undefined ? {} : { name }), port: 8080 }];
    const body = { items: [{ endpoints: [{ addresses: ['10.1.0.1'] }], ports }] };
    expect(() => namedProvider().mapSlices(body, 'billing')).toThrow('its ports are: <unnamed>.');
  });

  it('gives only the instances of the slice that has the port', () => {
    const provider = namedProvider();
    const body = {
      items: [
        { endpoints: [{ addresses: ['10.1.0.1'] }], ports: [{ name: 'http', port: 8080 }] },
        { endpoints: [{ addresses: ['10.1.0.2'] }], ports: [{ name: 'grpc', port: 9090 }] },
      ],
    };
    expect(provider.mapSlices(body, 'billing')).toEqual([
      { id: '10.1.0.2:9090', serviceName: 'billing', host: '10.1.0.2', port: 9090, secure: false },
    ]);
  });

  it('gives [] when there are no slices', () => {
    const provider = namedProvider();
    expect(provider.mapSlices({}, 'billing')).toEqual([]);
    expect(provider.mapSlices({ items: [] }, 'billing')).toEqual([]);
  });
});

it('pick refuses an unknown strategy before resolving', async () => {
  const provider = createFakeProvider([instance({ id: 'a' })]);
  const service = new ServiceDiscoveryService(
    provider,
    createFakeRuntime(),
    resolveOptions({ provider: 'static', services: {} }),
  );
  await expect(service.pick('billing', { strategy: 'fastest' as never })).rejects.toThrow(
    'strategy',
  );
  expect(provider.resolveCalls).toBe(0);
});

async function reachable(answer: unknown): Promise<boolean> {
  const provider = {
    ...createFakeProvider(),
    isHealthy: () => answer as Promise<boolean>,
  };
  const service = new ServiceDiscoveryService(
    provider,
    createFakeRuntime(),
    resolveOptions({ provider: 'static', services: {} }),
  );
  return await service.isHealthy();
}

it.each(['yes', 1, {}, undefined])(
  'treats an isHealthy answer of %s as unreachable',
  async (answer) => {
    expect(await reachable(answer)).toBe(false);
  },
);

it('treats true and a promise of true as reachable', async () => {
  expect(await reachable(true)).toBe(true);
  expect(await reachable(Promise.resolve(true))).toBe(true);
});

class LocalProvider implements DiscoveryProvider {
  readonly kind = 'local';
  readonly #instances: readonly ServiceInstance[] = [instance({ id: 'local-1' })];

  resolve(): Promise<readonly ServiceInstance[]> {
    return Promise.resolve(this.#instances);
  }

  watch(): Promise<Unsubscribe> {
    return Promise.resolve(() => {});
  }
}

it('keeps a class-instance custom provider usable through its receiver', async () => {
  const provider = new LocalProvider();
  expect(() => ServiceDiscoveryPlugin({ provider: 'custom', discovery: provider })).not.toThrow();
  // A function that carries the methods is a provider too; a bare one is not.
  const build = (discovery: unknown) =>
    ServiceDiscoveryPlugin({ provider: 'custom', discovery: discovery as DiscoveryProvider });
  expect(() => build(Object.assign((): void => {}, validDiscovery))).not.toThrow();
  expect(() => build(() => {})).toThrow("'discovery'");
  const service = new ServiceDiscoveryService(
    provider,
    createFakeRuntime(),
    resolveOptions({ provider: 'custom', discovery: provider }),
  );
  expect(await service.resolve('billing')).toEqual([
    { id: 'local-1', serviceName: 'billing', host: '10.0.0.1', port: 8080 },
  ]);
});

it('DnsProvider refuses a zero watch interval and a template without {service}', () => {
  expect(
    () =>
      new DnsProvider(createFakeDns({}), createFakeRuntime(), {
        mode: 'srv',
        domainTemplate: '{service}',
        watchIntervalMs: 0,
      }),
  ).toThrow('watchIntervalMs');
  expect(
    () =>
      new DnsProvider(createFakeDns({}), createFakeRuntime(), {
        mode: 'srv',
        domainTemplate: 'example.com',
        watchIntervalMs: 100,
      }),
  ).toThrow(RangeError);
  expect(
    () =>
      new DnsProvider(createFakeDns({}), createFakeRuntime(), {
        mode: 'srv',
        domainTemplate: 'example.com',
        watchIntervalMs: 100,
      }),
  ).toThrow('domainTemplate');
});
