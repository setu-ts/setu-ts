/**
 * Unit tests for {@linkcode GrpcService}: availability detection, deferred
 * service registration, dispatch, and shutdown.
 */

import { describe, expect, it } from 'vitest';
import { GrpcService } from '../../src/services/grpc-service.ts';
import {
  createFakeConnectRuntime,
  type FakeConnectRuntime,
  fakeFile,
  fakeService,
} from '../fixtures/fake-connect-runtime.ts';
import type { GrpcServiceDefinition, ILogger } from '@setu-ts/common';
import type { EmbeddedDescriptors as EmbeddedDescriptorsType } from '../../src/descriptors/embedded-descriptors.ts';
import type { GrpcPluginOptions } from '../../src/interfaces/index.ts';

const HEALTH = 'grpc.health.v1.Health';
const REFLECTION = 'grpc.reflection.v1.ServerReflection';

const embeddedDescriptors: EmbeddedDescriptorsType = {
  healthBase64: btoa('health-bytes'),
  reflectionBase64: btoa('reflection-bytes'),
};

const echoDefinition = fakeService(
  'example.Echo',
  ['Echo'],
  fakeFile('example/echo.proto'),
) as unknown as GrpcServiceDefinition;

function runtimeWith(extra: ReturnType<typeof fakeService>[] = []): FakeConnectRuntime {
  return createFakeConnectRuntime({
    services: [
      fakeService(HEALTH, ['Check'], fakeFile('grpc/health/v1/health.proto')),
      fakeService(REFLECTION, ['ServerReflectionInfo'], fakeFile('grpc/reflection/v1/r.proto')),
      ...extra,
    ],
    requestPaths: ['/example.Echo/Echo'],
  });
}

function createService(
  overrides: {
    runtime?: FakeConnectRuntime;
    options?: GrpcPluginOptions;
  } = {},
): GrpcService {
  return new GrpcService({
    connectRuntime: overrides.runtime ?? runtimeWith(),
    embeddedDescriptors,
    options: overrides.options ?? {},
    healthService: undefined,
  });
}

describe('GrpcService — availability', () => {
  it('is always available (kernel dispatches gRPC after pipeline)', () => {
    expect(createService().available).toBe(true);
  });
});

describe('GrpcService — service registration', () => {
  it('registers services supplied through options', () => {
    const service = createService({
      options: { services: [{ definition: echoDefinition, implementation: { echo: () => ({}) } }] },
    });
    expect(service.serviceCount).toBe(1);
  });

  it('throws on a duplicate typeName', () => {
    const service = createService();
    service.addService(echoDefinition);
    expect(() => service.addService(echoDefinition)).toThrow(/already been registered/);
  });

  it('names the methods without a handler once, and nothing for a whole service', async () => {
    const lines: unknown[] = [];
    const logger = {
      warn: (message: string, fields: object) => lines.push([message, fields]),
      error: () => {},
    } as unknown as ILogger;
    const two = fakeService('example.Two', ['Read', 'Write'], fakeFile('two.proto'));
    const whole = fakeService('example.Whole', ['Read'], fakeFile('whole.proto'));
    const service = new GrpcService({
      connectRuntime: runtimeWith([two, whole]),
      embeddedDescriptors,
      options: {},
      healthService: undefined,
      resolveLogger: () => logger,
    });
    const names = (of: typeof two) =>
      (of.methods ?? []).map(
        (method) => (method as { localName?: string }).localName ?? method.name,
      );
    const [read] = names(two);
    service.addService(two as unknown as GrpcServiceDefinition, { [read!]: () => ({}), rite: 1 });
    service.addService(whole as unknown as GrpcServiceDefinition, {
      [names(whole)[0]!]: () => ({}),
    });
    await service.handleRequest(new Request('http://x/unknown'));
    // A later service builds the router again; the line is not repeated.
    service.addService(echoDefinition);
    await service.handleRequest(new Request('http://x/unknown'));
    expect(lines).toEqual([
      [
        'gRPC service has methods without a handler; they answer Unimplemented',
        { service: 'example.Two', missing: [names(two)[1]] },
      ],
    ]);
  });

  it('refuses middleware that is no list of functions where the service is added', () => {
    const service = createService();
    for (const middleware of ['requireAuth', [undefined], {}]) {
      expect(() =>
        service.addService(echoDefinition, {}, { middleware: middleware as never }),
      ).toThrow(/example\.Echo/);
    }
    expect(service.serviceCount).toBe(0);
  });

  it('picks up a service added after the router was already built', async () => {
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime });

    // Build the router once by dispatching (root default: bare unknown path).
    await service.handleRequest(new Request('http://x/unknown'));
    const before = runtime.registered.length;

    service.addService(echoDefinition);
    await service.handleRequest(new Request('http://x/unknown'));

    // The router was rebuilt and now carries the app service too.
    expect(runtime.registered.length).toBeGreaterThan(before);
    expect(runtime.registered.map((r) => r.definition.typeName)).toContain('example.Echo');
  });

  it('builds the router once and reuses it across requests', async () => {
    const runtime = runtimeWith();
    const service = createService({ runtime });

    await service.handleRequest(new Request('http://x/unknown'));
    const afterFirst = runtime.registered.length;
    await service.handleRequest(new Request('http://x/unknown'));

    expect(runtime.registered.length).toBe(afterFirst);
  });
});

describe('GrpcService — dispatch', () => {
  it('serves a registered procedure at the bare method path (root default, M70i)', async () => {
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime });
    service.addService(echoDefinition);

    const response = await service.handleRequest(
      new Request('http://x/example.Echo/Echo', { method: 'POST' }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('handled:/example.Echo/Echo');
  });

  it('a stock service claims only registered procedure paths at the root', () => {
    // The root default is safe because claims() at the root reports only
    // dispatchMap hits — an ordinary route like /products is never claimed.
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime });
    service.addService(echoDefinition);

    expect(service.claims(new Request('http://x/example.Echo/Echo'))).toBe(true);
    expect(service.claims(new Request('http://x/products'))).toBe(false);
  });

  it('an explicit basePath: /grpc restores prefix claiming', () => {
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime, options: { basePath: '/grpc' } });
    service.addService(echoDefinition);

    expect(service.claims(new Request('http://x/grpc/example.Echo/Echo'))).toBe(true);
    expect(service.claims(new Request('http://x/example.Echo/Echo'))).toBe(false);
    // Inside the prefix, an unknown procedure is still claimed (404, not fall-through).
    expect(service.claims(new Request('http://x/grpc/no.Such/Method'))).toBe(true);
  });

  it('answers 404 from handleRequest for a non-RPC path', async () => {
    // handleRequest must return a Response, never null.
    const response = await createService().handleRequest(new Request('http://x/users'));
    expect(response.status).toBe(404);
  });

  it('honors a custom basePath', async () => {
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime, options: { basePath: '/rpc/' } });
    service.addService(echoDefinition);

    const handler = service.createFetchHandler();
    expect(await handler(new Request('http://x/grpc/example.Echo/Echo'))).toBeNull();
    const hit = await handler(new Request('http://x/rpc/example.Echo/Echo', { method: 'POST' }));
    expect(hit?.status).toBe(200);
  });
});

describe('GrpcService — fetch handler', () => {
  it('returns null for traffic outside the base path so Hono handles it', async () => {
    const handler = createService().createFetchHandler();
    expect(await handler(new Request('http://x/users'))).toBeNull();
  });

  it('serves a registered procedure', async () => {
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime });
    service.addService(echoDefinition);

    const response = await service.createFetchHandler()(
      new Request('http://x/example.Echo/Echo', { method: 'POST' }),
    );
    expect(response?.status).toBe(200);
  });
});

describe('GrpcService — shutdown', () => {
  /** A service whose router has been built and then closed. */
  async function closedService(): Promise<{ service: GrpcService; runtime: FakeConnectRuntime }> {
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime });
    service.addService(echoDefinition);
    // Build the router so the served-path set is populated (root default: bare path).
    await service.handleRequest(new Request('http://x/example.Echo/Echo', { method: 'POST' }));
    service.close();
    return { service, runtime };
  }

  it('answers 503 for its own procedures after close()', async () => {
    const { service } = await closedService();
    const response = await service.handleRequest(
      new Request('http://x/example.Echo/Echo', { method: 'POST' }),
    );
    expect(response.status).toBe(503);
  });

  it('answers 503 after close() even when no RPC was served first', async () => {
    // The dispatch map is LAZY. `close()` used to read an unbuilt map as
    // "nothing was served" and capture an EMPTY served-path set, so an
    // application that shut down before its first RPC lost the drain 503 for
    // procedures it really does serve — reachable only once the root basePath
    // default (M70i) made `claims()` consult that set at all.
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime });
    service.addService(echoDefinition);
    // Deliberately NO request before closing.
    service.close();

    expect(service.claims(new Request('http://x/example.Echo/Echo'))).toBe(true);
    const response = await service.handleRequest(
      new Request('http://x/example.Echo/Echo', { method: 'POST' }),
    );
    expect(response.status).toBe(503);
    // An ordinary route is still untouched.
    expect(service.claims(new Request('http://x/users'))).toBe(false);
  });

  it('leaves ordinary application routes alone while draining', async () => {
    // Returning 503 for every path would take the whole app down on shutdown.
    const { service } = await closedService();
    const handler = service.createFetchHandler();
    expect(await handler(new Request('http://x/users'))).toBeNull();
    expect(await handler(new Request('http://x/example.Echo/Unknown'))).toBeNull();
  });

  it('does not rebuild the router after close()', async () => {
    const { service, runtime } = await closedService();
    const registeredAtClose = runtime.registered.length;
    await service.handleRequest(new Request('http://x/example.Echo/Echo'));

    expect(runtime.registered.length).toBe(registeredAtClose);
  });

  it('is idempotent', async () => {
    const { service } = await closedService();
    expect(() => service.close()).not.toThrow();
    const response = await service.handleRequest(
      new Request('http://x/example.Echo/Echo', { method: 'POST' }),
    );
    expect(response.status).toBe(503);
  });

  it('a closed root-mounted service claims only what it served', async () => {
    // At the root `claims()` cannot fall back on the prefix — `''` contains
    // every path — so after close it must consult the served-path set. Claiming
    // the whole application here would 503 every ordinary route during the
    // drain, which is the failure `#dispatch` already guards against.
    const runtime = runtimeWith([fakeService('example.Echo', ['Echo'], fakeFile('e.proto'))]);
    const service = createService({ runtime, options: { basePath: '/' } });
    service.addService(echoDefinition);
    await service.handleRequest(new Request('http://x/example.Echo/Echo', { method: 'POST' }));
    service.close();

    expect(service.claims(new Request('http://x/example.Echo/Echo'))).toBe(true);
    expect(service.claims(new Request('http://x/users'))).toBe(false);
  });
});
