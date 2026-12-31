/**
 * Unit tests for the Kubernetes provider.
 *
 * The token-rotation case is the one that only bites in production:
 * Kubernetes rotates projected service-account tokens roughly hourly, so a
 * token read once at startup stops working while the pod is still healthy.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { isMissingFile, KubernetesProvider } from '../../src/providers/kubernetes-provider.ts';
import { DiscoveryUnavailableError } from '../../src/errors.ts';
import type { IFileSystem } from '@setu-ts/common';
import {
  createFakeHttp,
  createFakeRuntime,
  type FakeHttp,
  type FakeRuntime,
} from '../fixtures/fakes.ts';

/** A file system that records reads and answers with a scripted token. */
function tokenFs(values: string[]): { fs: IFileSystem; paths: string[] } {
  const paths: string[] = [];
  let index = 0;
  const fs = {
    readFile(path: string): Promise<Uint8Array> {
      paths.push(path);
      const value = values[Math.min(index++, values.length - 1)];
      return Promise.resolve(new TextEncoder().encode(value));
    },
    writeFile: () => Promise.resolve(),
    stat: () => Promise.reject(new Error('not used')),
    readdir: () => Promise.resolve([] as readonly string[]),
    mkdir: () => Promise.resolve(),
    rm: () => Promise.resolve(),
  } as IFileSystem;
  return { fs, paths };
}

function setup(
  options: Partial<ConstructorParameters<typeof KubernetesProvider>[0]> = {},
  http: FakeHttp = createFakeHttp(),
  runtime: FakeRuntime = createFakeRuntime(),
): { provider: KubernetesProvider; http: FakeHttp; runtime: FakeRuntime } {
  const provider = new KubernetesProvider(
    { namespace: 'default', apiServer: 'https://api', ...options },
    http,
    runtime,
  );
  return { provider, http, runtime };
}

const slice = {
  items: [
    {
      endpoints: [{ addresses: ['10.1.0.1', '10.1.0.2'], conditions: { ready: true } }],
      ports: [{ name: 'http', port: 8080 }],
    },
  ],
  metadata: { resourceVersion: '100' },
};

describe('KubernetesProvider — URL', () => {
  it('builds the EndpointSlice list URL with the service-name label selector', () => {
    const { provider } = setup();
    expect(provider.listUrl('billing')).toBe(
      'https://api/apis/discovery.k8s.io/v1/namespaces/default/endpointslices' +
        '?labelSelector=kubernetes.io%2Fservice-name%3Dbilling',
    );
  });

  it('appends extra query parameters', () => {
    const { provider } = setup();
    const url = provider.listUrl('billing', { watch: 'true', resourceVersion: '9' });
    expect(url).toContain('watch=true');
    expect(url).toContain('resourceVersion=9');
  });
});

describe('KubernetesProvider — token resolution', () => {
  it('names the outside-pod remedy and preserves the failed read as cause (V10-44)', async () => {
    const failure = Object.assign(new Error('ENOENT: projected token file missing'), {
      code: 'ENOENT',
    });
    const { fs, paths } = tokenFs([]);
    fs.readFile = (path) => {
      paths.push(path);
      return Promise.reject(failure);
    };
    const { provider } = setup(
      { apiServer: 'https://API_SERVER_CANARY.invalid' },
      createFakeHttp(),
      createFakeRuntime({ fs }),
    );
    let error: unknown;
    try {
      await provider.authHeader();
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(DiscoveryUnavailableError);
    expect((error as Error).message).toContain('token');
    expect((error as Error).message).toContain('apiServer');
    expect((error as Error).cause).toBe(failure);
    expect(String(error) + String((error as Error).cause)).not.toContain('API_SERVER_CANARY');
    expect(paths).toEqual(['/var/run/secrets/kubernetes.io/serviceaccount/token']);
  });
  it('rethrows a read failure other than a missing file unchanged (audit O3)', async () => {
    const failure = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    const { fs } = tokenFs([]);
    fs.readFile = () => Promise.reject(failure);
    const { provider } = setup({}, createFakeHttp(), createFakeRuntime({ fs }));
    await expect(provider.authHeader()).rejects.toBe(failure);
  });
  it('uses an explicit token verbatim and never touches the file system', async () => {
    const { fs, paths } = tokenFs(['from-disk']);
    const { provider } = setup({ token: 'explicit' }, createFakeHttp(), createFakeRuntime({ fs }));
    expect(await provider.authHeader()).toBe('Bearer explicit');
    expect(paths).toEqual([]);
  });

  it('reads the projected service-account token and decodes it as UTF-8', async () => {
    const { fs, paths } = tokenFs(['disk-token\n']);
    const { provider } = setup({}, createFakeHttp(), createFakeRuntime({ fs }));

    expect(await provider.authHeader()).toBe('Bearer disk-token');
    expect(paths).toEqual(['/var/run/secrets/kubernetes.io/serviceaccount/token']);
  });

  it('reads the token once across two calls inside the memo window', async () => {
    const { fs, paths } = tokenFs(['first', 'second']);
    const runtime = createFakeRuntime({ fs });
    const { provider } = setup({}, createFakeHttp(), runtime);

    await provider.authHeader();
    runtime.advance(59_000);
    expect(await provider.authHeader()).toBe('Bearer first');
    expect(paths).toHaveLength(1);
  });

  it('re-reads the token once the memo window has elapsed', async () => {
    const { fs, paths } = tokenFs(['first', 'second']);
    const runtime = createFakeRuntime({ fs });
    const { provider } = setup({}, createFakeHttp(), runtime);

    await provider.authHeader();
    runtime.advance(60_001);
    expect(await provider.authHeader()).toBe('Bearer second');
    expect(paths).toHaveLength(2);
  });

  it('sends the bearer token on the list request', async () => {
    const http = createFakeHttp([{ text: JSON.stringify(slice) }]);
    const { provider } = setup({ token: 'explicit' }, http);

    await provider.resolve('billing');
    expect(http.calls[0].init?.headers).toEqual({ Authorization: 'Bearer explicit' });
  });
});

describe('KubernetesProvider — EndpointSlice mapping', () => {
  it('emits one instance per address', () => {
    const { provider } = setup();
    expect(provider.mapSlices(slice, 'billing')).toEqual([
      { id: '10.1.0.1:8080', serviceName: 'billing', host: '10.1.0.1', port: 8080, secure: false },
      { id: '10.1.0.2:8080', serviceName: 'billing', host: '10.1.0.2', port: 8080, secure: false },
    ]);
  });

  it('counts an endpoint listed in two slices once', () => {
    const item = {
      ports: [{ port: 8080 }],
      endpoints: [{ addresses: ['10.1.0.1'] }, { addresses: ['10.1.0.2'] }],
    };
    const again = { ports: [{ port: 8080 }], endpoints: [{ addresses: ['10.1.0.1'] }] };
    const instances = setup().provider.mapSlices({ items: [item, again] }, 'billing');
    expect(instances.map((i) => i.id)).toEqual(['10.1.0.1:8080', '10.1.0.2:8080']);
  });

  it('treats a missing conditions.ready as READY, per the API reference', () => {
    const { provider } = setup();
    const body = {
      items: [{ endpoints: [{ addresses: ['10.1.0.1'] }], ports: [{ port: 8080 }] }],
    };
    expect(provider.mapSlices(body, 'billing')).toHaveLength(1);
  });

  it('excludes an endpoint whose conditions.ready is false', () => {
    const { provider } = setup();
    const body = {
      items: [
        {
          endpoints: [
            { addresses: ['10.1.0.1'], conditions: { ready: false } },
            { addresses: ['10.1.0.2'], conditions: { ready: true } },
          ],
          ports: [{ port: 8080 }],
        },
      ],
    };
    expect(provider.mapSlices(body, 'billing').map((i) => i.host)).toEqual(['10.1.0.2']);
  });

  it('carries secure through onto the instances', () => {
    const { provider } = setup({ secure: true });
    expect(provider.mapSlices(slice, 'billing')[0].secure).toBe(true);
  });

  it('uses the single declared port when portName is unset', () => {
    const { provider } = setup();
    expect(provider.mapSlices(slice, 'billing')[0].port).toBe(8080);
  });

  it('selects the named port when several exist', () => {
    const { provider } = setup({ portName: 'grpc' });
    const body = {
      items: [
        {
          endpoints: [{ addresses: ['10.1.0.1'] }],
          ports: [
            { name: 'http', port: 8080 },
            { name: 'grpc', port: 9090 },
          ],
        },
      ],
    };
    expect(provider.mapSlices(body, 'billing')[0].port).toBe(9090);
  });

  it('throws naming the available ports when several exist and none was named', () => {
    const { provider } = setup();
    const body = {
      items: [
        {
          endpoints: [{ addresses: ['10.1.0.1'] }],
          ports: [
            { name: 'http', port: 8080 },
            { name: 'grpc', port: 9090 },
          ],
        },
      ],
    };
    expect(() => provider.mapSlices(body, 'billing')).toThrow(DiscoveryUnavailableError);
    expect(() => provider.mapSlices(body, 'billing')).toThrow('grpc');
  });

  it('names an unnamed port in the multi-port error', () => {
    const { provider } = setup();
    const body = {
      items: [
        {
          endpoints: [{ addresses: ['10.1.0.1'] }],
          ports: [{ port: 8080 }, { port: 9090 }],
        },
      ],
    };
    expect(() => provider.mapSlices(body, 'billing')).toThrow('<unnamed>');
  });

  it('skips a slice whose named port is absent', () => {
    const { provider } = setup({ portName: 'grpc' });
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

  it('skips a slice that declares no port', () => {
    const { provider } = setup();
    const body = { items: [{ endpoints: [{ addresses: ['10.1.0.1'] }], ports: [] }] };
    expect(provider.mapSlices(body, 'billing')).toEqual([]);
  });

  it('handles a response with no items and endpoints with no addresses', () => {
    const { provider } = setup();
    expect(provider.mapSlices({}, 'billing')).toEqual([]);
    expect(provider.mapSlices({ items: [{ ports: [{ port: 1 }] }] }, 'billing')).toEqual([]);
    expect(
      provider.mapSlices({ items: [{ endpoints: [{}], ports: [{ port: 1 }] }] }, 'billing'),
    ).toEqual([]);
  });
});

describe('KubernetesProvider — resolve', () => {
  it('reads and maps the list', async () => {
    const http = createFakeHttp([{ text: JSON.stringify(slice) }]);
    const { provider } = setup({ token: 't' }, http);
    expect((await provider.resolve('billing')).map((i) => i.host)).toEqual([
      '10.1.0.1',
      '10.1.0.2',
    ]);
  });

  it('rejects on a non-2xx response', async () => {
    const http = createFakeHttp([{ status: 403, text: 'forbidden' }]);
    const { provider } = setup({ token: 't' }, http);
    await expect(provider.resolve('billing')).rejects.toThrow('HTTP 403');
  });

  it('reports the backend id', () => {
    expect(setup().provider.kind).toBe('kubernetes');
  });
});

describe('KubernetesProvider — watch wiring', () => {
  it('LISTs through the provider and delivers mapped instances', async () => {
    const http = createFakeHttp([{ text: JSON.stringify(slice) }, { chunks: [] }]);
    const { provider } = setup({ token: 't' }, http);

    let unsubscribe: () => void = () => {};
    const seen = await new Promise<readonly { host: string }[]>((resolve) => {
      void provider
        .watch('billing', (instances) => resolve(instances))
        .then((stop) => {
          unsubscribe = stop;
        });
    });
    unsubscribe();

    expect(seen.map((i) => i.host)).toEqual(['10.1.0.1', '10.1.0.2']);
    expect(http.calls[0].url).toContain('labelSelector=kubernetes.io%2Fservice-name%3Dbilling');
    expect(http.calls[0].init?.headers).toEqual({ Authorization: 'Bearer t' });
  });

  it('watches from the resourceVersion the LIST reported', async () => {
    const http = createFakeHttp([{ text: JSON.stringify(slice) }, { chunks: [] }]);
    const { provider } = setup({ token: 't' }, http);

    const unsubscribe = await provider.watch('billing', () => {});
    // Let the LIST settle and the watch open.
    for (let i = 0; i < 12; i++) {
      await Promise.resolve();
    }
    unsubscribe();

    const watchCall = http.calls.find((c) => c.streaming);
    expect(watchCall?.url).toContain('resourceVersion=100');
  });

  it('watches from an empty version when the LIST reports none', async () => {
    const http = createFakeHttp([{ text: JSON.stringify({ items: [] }) }, { chunks: [] }]);
    const { provider } = setup({ token: 't' }, http);

    const unsubscribe = await provider.watch('billing', () => {});
    for (let i = 0; i < 12; i++) {
      await Promise.resolve();
    }
    unsubscribe();

    const watchCall = http.calls.find((c) => c.streaming);
    expect(watchCall?.url).toContain('resourceVersion=');
  });
});

describe('KubernetesProvider — constructed outside the factory', () => {
  it('throws the typed error, not a raw TypeError, with no token and no fs', async () => {
    // The class is exported, so a caller can bypass createProvider's guard.
    // Dereferencing `runtime.fs` unguarded gives a bare
    // "Cannot read properties of undefined (reading 'readFile')".
    const { provider } = setup({});
    await expect(provider.authHeader()).rejects.toThrow(DiscoveryUnavailableError);
    await expect(provider.authHeader()).rejects.toThrow('IRuntimeServices.fs');
  });
});

describe('isMissingFile — the not-found shapes IRuntimeServices.fs produces', () => {
  it.each([
    [Object.assign(new Error('no such file'), { code: 'ENOENT' }), true],
    [Object.assign(new Error('No such file'), { name: 'NotFound' }), true],
    [new Error("ENOENT: no such file or directory, read '/x'"), true],
    [Object.assign(new Error('permission denied'), { code: 'EACCES' }), false],
    [new Error('EIO: i/o error'), false],
    ['ENOENT', false],
    [null, false],
    [{ message: 42 }, false],
  ])('%s → %s', (error, missing) => {
    expect(isMissingFile(error)).toBe(missing);
  });
});

describe('KubernetesProvider token characters (M139f audit M1)', () => {
  const REFUSAL =
    'The Kubernetes service-account token contains a character an HTTP header cannot carry; ' +
    'check the token option or the projected token file.';

  // fetch quotes the whole `Bearer <token>` value in its error for any of these,
  // and that error used to reach the readiness log and the cold-resolve message.
  for (const [label, token] of [
    ['LF', 'eyJ.canary-tok\n.sig'],
    ['CR', 'eyJ.canary-tok\r.sig'],
    ['NUL', 'eyJ.canary-tok\u0000.sig'],
    ['space', 'eyJ.canary-tok .sig'],
    ['non-ASCII', 'eyJ.canary-tök.sig'],
  ] as const) {
    it(`refuses a configured token with ${label} before any request, without echoing it`, async () => {
      const { provider, http } = setup({ token });
      for (const call of [() => provider.isHealthy(), () => provider.resolve('orders')]) {
        const error: unknown = await call().then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(DiscoveryUnavailableError);
        expect((error as Error).message).toBe(REFUSAL);
        expect((error as Error).message).not.toContain('canary');
      }
      expect(http.calls).toHaveLength(0);
    });
  }

  it('refuses a projected token file with a control character the same way', async () => {
    const { fs } = tokenFs(['eyJ.canary-file\u0001.sig']);
    const { provider, http } = setup({}, createFakeHttp(), createFakeRuntime({ fs }));
    await expect(provider.isHealthy()).rejects.toThrow(new DiscoveryUnavailableError(REFUSAL));
    expect(http.calls).toHaveLength(0);
  });

  it('still sends a visible-ASCII token unchanged', async () => {
    const { provider, http } = setup({ token: 'eyJhbGciOi.payload_-~+/=.sig' });
    expect(await provider.isHealthy()).toBe(true);
    expect(new Headers(http.calls[0]?.init?.headers).get('Authorization')).toBe(
      'Bearer eyJhbGciOi.payload_-~+/=.sig',
    );
  });
});

it('forwards the resolve signal to the API request', async () => {
  const { provider, http } = setup({ token: 'tok' });
  const controller = new AbortController();
  await provider.resolve('billing', controller.signal);
  expect(http.calls[0].init?.signal).toBe(controller.signal);
});

for (const aborted of [false, true]) {
  it(`does not let an older token read replace a newer cached token (aborted=${aborted})`, async () => {
    const { fs } = tokenFs(['new-token']);
    let finish!: (bytes: Uint8Array) => void;
    let reads = 0;
    fs.readFile = () =>
      ++reads === 1
        ? new Promise<Uint8Array>((resolve) => {
            finish = resolve;
          })
        : Promise.resolve(new TextEncoder().encode('new-token'));
    const runtime = createFakeRuntime({ fs });
    const http = createFakeHttp();
    const { provider } = setup({}, http, runtime);
    const controller = new AbortController();
    const old = provider.resolve('old', controller.signal).catch((error: unknown) => error);
    runtime.advance(100);
    if (aborted) controller.abort(new Error('expired'));
    await provider.resolve('new');
    finish(new TextEncoder().encode('old-token'));
    await old;
    expect(await provider.authHeader()).toBe('Bearer new-token');
    expect(http.calls).toHaveLength(aborted ? 1 : 2);
    expect(reads).toBe(2);
  });
}
it('does not send a probe after its token read exceeded the deadline', async () => {
  const { fs } = tokenFs([]);
  let finish!: (bytes: Uint8Array) => void;
  fs.readFile = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const runtime = createFakeRuntime({ fs });
  const { provider, http } = setup({}, createFakeHttp(), runtime);
  const result = provider.isHealthy().catch((error: unknown) => error);
  for (let n = 0; n < 30; n++) await Promise.resolve();
  runtime.advance(2000);
  runtime.runTimeouts();
  await expect(result).resolves.toBeInstanceOf(Error);
  finish(new TextEncoder().encode('abandoned'));
  for (let n = 0; n < 30; n++) await Promise.resolve();
  expect(http.calls).toEqual([]);
});

for (const phase of ['list', 'stream'] as const) {
  it(`does not cache a stopped watch token or start its ${phase} HTTP call`, async () => {
    const { fs } = tokenFs([]);
    const pendingRead = phase === 'list' ? 1 : 2;
    let reads = 0;
    let finish!: (bytes: Uint8Array) => void;
    fs.readFile = () => {
      reads++;
      return reads === pendingRead
        ? new Promise<Uint8Array>((resolve) => {
            finish = resolve;
          })
        : Promise.resolve(new TextEncoder().encode(reads === 1 ? 'initial-token' : 'fresh-token'));
    };
    const runtime = createFakeRuntime({ fs });
    const http = createFakeHttp([
      { text: JSON.stringify({ items: [], metadata: { resourceVersion: '1' } }) },
    ]);
    const { provider } = setup({}, http, runtime);
    let deliveries = 0;
    const stop = await provider.watch('billing', () => {
      deliveries++;
      // Expire the initial memo before the stream's separate token read.
      if (phase === 'stream') runtime.advance(60000);
    });
    for (let n = 0; n < 40; n++) await Promise.resolve();
    expect(reads).toBe(pendingRead);
    stop();
    finish(new TextEncoder().encode('abandoned-token'));
    for (let n = 0; n < 40; n++) await Promise.resolve();
    const authorization = await provider.authHeader();
    expect({
      calls: http.calls.map((call) => call.streaming),
      authorization,
      reads,
      deliveries,
    }).toEqual({
      calls: phase === 'list' ? [] : [false],
      authorization: 'Bearer fresh-token',
      reads: pendingRead + 1,
      deliveries: phase === 'list' ? 0 : 1,
    });
    expect(runtime.timeouts.every((timer) => timer.cleared)).toBe(true);
  });
}
