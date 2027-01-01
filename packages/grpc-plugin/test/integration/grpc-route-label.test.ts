/**
 * The route of a dispatched gRPC call through the real `GrpcPlugin`: a
 * successful and a failing call both name the procedure path for the
 * middleware after `next()`, where metrics and the span read it. An unknown
 * path under the base path names nothing — anyone can send any path, and each
 * named path would become a new metric series. The control is an ordinary
 * route, which still names its pattern.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { GrpcServiceDefinition, IGrpcService } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { GrpcPlugin } from '../../src/plugin/grpc-plugin.ts';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { ECHO_DESCRIPTOR_BASE64 } from '../fixtures/echo-descriptors.ts';

/** Revives example.EchoService as a real descriptor through the Connect runtime. */
async function reviveEchoService(): Promise<GrpcServiceDefinition> {
  const runtime = await loadConnectModule();
  const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
  return runtime.getService(registry, 'example.EchoService') as GrpcServiceDefinition;
}

describe('the route of a call through the real gRPC plugin', () => {
  it('names the procedure for a successful and a failing call', async () => {
    const routes: unknown[] = [];
    const app = createApplication({ plugins: [RuntimePlugin(), GrpcPlugin()] });
    app.middleware.add(async (ctx, next) => {
      await next();
      routes.push(ctx.route);
    });
    app.router.get('/answers/ok', (ctx) => ctx.response.text('answered'));
    await app.start({ port: 0 });

    const grpc = app.services.get<IGrpcService>(CAPABILITIES.GRPC);
    grpc.addService(await reviveEchoService(), {
      echo: (req: { message: string }) => ({ response: `echo: ${req.message}` }),
      ping: () => {
        throw new Error('the procedure failed');
      },
    });

    try {
      const success = await app.fetch(
        new Request('http://localhost/example.EchoService/Echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'hello' }),
        }),
      );
      expect(success.status).toBe(200);

      const failure = await app.fetch(
        new Request('http://localhost/example.EchoService/Ping', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      expect(failure.status).toBe(500);

      const ordinary = await app.inject({ method: 'GET', url: '/answers/ok' });
      expect(ordinary.statusCode).toBe(200);

      expect(routes).toEqual([
        '/example.EchoService/Echo',
        '/example.EchoService/Ping',
        '/answers/ok',
      ]);
    } finally {
      await app.stop();
    }
  });

  it('names nothing for an unknown path under the base path', async () => {
    const routes: unknown[] = [];
    const app = createApplication({
      plugins: [RuntimePlugin(), GrpcPlugin({ basePath: '/grpc' })],
    });
    app.middleware.add(async (ctx, next) => {
      await next();
      routes.push(ctx.route);
    });
    await app.start({ port: 0 });
    try {
      const unknown = await app.fetch(
        new Request('http://localhost/grpc/pkg.Unknown/Method', { method: 'POST' }),
      );
      expect(unknown.status).toBe(404);
      expect(routes).toEqual([undefined]);
    } finally {
      await app.stop();
    }
  });
});
