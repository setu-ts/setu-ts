/**
 * A dispatched gRPC call names the procedure that answered: the kernel reads
 * the reply's `procedure` into the route, so metrics and the span use the
 * procedure path without a change of their own. A reply that names no
 * procedure leaves the route unset — an unknown path under a base path is
 * anyone's input and must not become a route label. The control is an
 * ordinary route, which still names its pattern.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IGrpcService, IPlugin, RpcCall, RpcReply, RpcTransport } from '@setu-ts/common';

import { createApplication } from '../../src/index.ts';
import { runtimePlugin } from '../fixtures/runtime-plugin.ts';

/** A structural `IGrpcService` that claims procedure paths and echoes a reply. */
function grpcPlugin(reply: (call: RpcCall) => RpcReply): IPlugin {
  const service = {
    available: true,
    claims: (raw: Request): boolean =>
      raw.method === 'POST' && new URL(raw.url).pathname.startsWith('/pkg.Svc'),
    handleRpc: (call: RpcCall, _transport: RpcTransport): Promise<RpcReply> =>
      Promise.resolve(reply(call)),
  } as unknown as IGrpcService;
  return {
    name: 'fake-grpc',
    version: '1.0.0',
    provides: [CAPABILITIES.GRPC],
    register(ctx) {
      ctx.services.register(CAPABILITIES.GRPC, service);
    },
  };
}

/** A plain reply for the called path, with or without the procedure named. */
function echoReply(call: RpcCall, withProcedure: boolean): RpcReply {
  return {
    status: 200,
    headers: new Headers({ 'content-type': 'application/grpc' }),
    body: new Uint8Array([1, 2]),
    ...(withProcedure ? { procedure: call.path } : {}),
  };
}

describe('the route of a dispatched gRPC call', () => {
  it('names the answering procedure for a reply that carries it', async () => {
    const routes: unknown[] = [];
    const app = createApplication({
      plugins: [runtimePlugin(), grpcPlugin((call) => echoReply(call, true))],
    });
    app.middleware.add(async (ctx, next) => {
      await next();
      routes.push(ctx.route);
    });
    app.router.get('/answers/ok', (ctx) => ctx.response.text('answered'));
    await app.start();
    try {
      const rpc = await app.dispatch!(
        new Request('http://localhost/pkg.Svc/Method', {
          method: 'POST',
          headers: { 'content-type': 'application/grpc' },
          body: 'frame',
        }),
      );
      expect(rpc.status).toBe(200);
      const ordinary = await app.inject({ method: 'GET', url: '/answers/ok' });
      expect(ordinary.statusCode).toBe(200);
      expect(routes).toEqual(['/pkg.Svc/Method', '/answers/ok']);
    } finally {
      await app.stop();
    }
  });

  it('leaves the route unset for a reply that names no procedure', async () => {
    const routes: unknown[] = [];
    const app = createApplication({
      plugins: [runtimePlugin(), grpcPlugin((call) => echoReply(call, false))],
    });
    app.middleware.add(async (ctx, next) => {
      await next();
      routes.push(ctx.route);
    });
    await app.start();
    try {
      const rpc = await app.dispatch!(
        new Request('http://localhost/pkg.Svc/Method', {
          method: 'POST',
          headers: { 'content-type': 'application/grpc' },
          body: 'frame',
        }),
      );
      expect(rpc.status).toBe(200);
      expect(routes).toEqual([undefined]);
    } finally {
      await app.stop();
    }
  });
});
