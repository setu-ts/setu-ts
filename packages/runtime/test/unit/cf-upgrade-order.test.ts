import { upgradeResponse } from '../../../../test/node-helpers.ts';
/**
 * cf-upgrade-order — Framework handler invoked before the handshake;
 * a 401 returns with no handshake attempted.
 *
 * Verifies the M70a pipeline-first contract for Cloudflare Workers: the kernel
 * middleware pipeline runs BEFORE any WebSocket handshake, so auth, metrics,
 * and security headers apply uniformly to upgrade requests.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type {
  IRequest,
  IResponse,
  WebSocketEventSink,
  WebSocketUpgradeRouter,
} from '@setu-ts/common';
import { UPGRADE_INTENT } from '@setu-ts/common';
import { CloudflareWorkersHttpAdapter } from '../../src/adapters/workers/cf-http-adapter.ts';
import type {
  CloudflareServerSocket,
  CloudflareWebSocketHost,
} from '../../src/adapters/workers/cf-ws-upgrader.ts';

function upgradeRequest(url = 'http://localhost/ws'): Request {
  return new Request(url, {
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'sec-websocket-version': '13',
    },
  });
}

function fakeServerSocket(): CloudflareServerSocket {
  return {
    readyState: 1,
    accept: () => {},
    send: () => {},
    close: () => {},
    addEventListener: () => {},
  };
}

function fakeClientSocket() {
  return {
    readyState: 1,
    send: () => {},
    close: () => {},
    bufferedAmount: 0,
    protocol: '',
    extensions: '',
  };
}

function fakeWsHost(): CloudflareWebSocketHost {
  const serverSocket = fakeServerSocket();
  const clientSocket = fakeClientSocket();
  return {
    createPair: () => ({
      1: clientSocket,
      0: serverSocket,
      client: clientSocket,
      server: serverSocket,
    }),
    createUpgradeResponse: (_client, _protocol) => upgradeResponse(null, { status: 101 }),
  };
}

describe('CloudflareWorkersHttpAdapter upgrade order (M70a)', () => {
  it('refuses a POST handshake before running the handler', async () => {
    const adapter = new CloudflareWorkersHttpAdapter(fakeWsHost());
    adapter.setUpgradeRouter({} as WebSocketUpgradeRouter);
    let handled = false;
    adapter.setHandler(() => {
      handled = true;
      throw new Error('unexpected handler');
    });
    expect((await adapter.fetch(new Request(upgradeRequest(), { method: 'POST' }))).status).toBe(
      400,
    );
    expect(handled).toBe(false);
  });

  it('framework handler invoked before the handshake', async () => {
    const handlerOrder: string[] = [];
    let frameworkHandlerCalls = 0;

    const adapter = new CloudflareWorkersHttpAdapter(fakeWsHost());
    adapter.setHandler((request: IRequest): Promise<IResponse> => {
      handlerOrder.push('framework-handler');
      frameworkHandlerCalls++;
      (request as unknown as Record<symbol, { sink: WebSocketEventSink }>)[UPGRADE_INTENT] = {
        sink: {
          onOpen: () => {},
          onMessage: () => {},
          onClose: () => {},
          onError: () => {},
        },
      };
      return Promise.resolve({
        status: 101,
        headers: new Headers(),
        body: null,
        snapshot: () => ({ status: 101, headers: new Headers(), body: null, streaming: false }),
      } as unknown as IResponse);
    });

    await adapter.fetch(upgradeRequest());
    expect(frameworkHandlerCalls).toBe(1);
    expect(handlerOrder).toEqual(['framework-handler']);
  });

  it('a 401 returns with no handshake attempted', async () => {
    let frameworkHandlerCalls = 0;

    const adapter = new CloudflareWorkersHttpAdapter(fakeWsHost());
    adapter.setHandler((_request: IRequest): Promise<IResponse> => {
      frameworkHandlerCalls++;
      return Promise.resolve({
        status: 401,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        body: new TextEncoder().encode(JSON.stringify({ error: 'Unauthorized' })),
        snapshot: () => ({
          status: 401,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          body: new TextEncoder().encode(JSON.stringify({ error: 'Unauthorized' })),
          streaming: false,
        }),
      } as unknown as IResponse);
    });

    const result = await adapter.fetch(upgradeRequest());
    expect(frameworkHandlerCalls).toBe(1);
    expect(result.status).toBe(401);
  });

  it('a handshake that throws a non-Error closes the sink with 1006 and answers 500', async () => {
    const closes: { code: number; reason: string }[] = [];
    const host: CloudflareWebSocketHost = {
      ...fakeWsHost(),
      createPair: () => {
        throw 'no pair';
      },
    };
    const adapter = new CloudflareWorkersHttpAdapter(host);
    adapter.setHandler((request: IRequest): Promise<IResponse> => {
      (request as unknown as Record<symbol, { sink: WebSocketEventSink }>)[UPGRADE_INTENT] = {
        sink: {
          onOpen: () => {},
          onMessage: () => {},
          onClose: (event) => {
            closes.push({ code: event.code, reason: event.reason });
          },
          onError: () => {},
        },
      };
      return Promise.resolve({
        status: 101,
        headers: new Headers(),
        body: null,
        snapshot: () => ({ status: 101, headers: new Headers(), body: null, streaming: false }),
      } as unknown as IResponse);
    });

    const result = await adapter.fetch(upgradeRequest());

    expect(result.status).toBe(500);
    expect(closes).toEqual([{ code: 1006, reason: 'Handshake failed' }]);
  });

  it('router is stored but not consulted in fetch path', async () => {
    const routerConsulted = { value: false };
    const router: WebSocketUpgradeRouter = () => {
      routerConsulted.value = true;
      return Promise.resolve(null);
    };

    let frameworkHandlerCalls = 0;

    const adapter = new CloudflareWorkersHttpAdapter(fakeWsHost());
    adapter.setUpgradeRouter(router);
    adapter.setHandler((_request: IRequest): Promise<IResponse> => {
      frameworkHandlerCalls++;
      return Promise.resolve({
        status: 200,
        headers: new Headers(),
        body: null,
        snapshot: () => ({ status: 200, headers: new Headers(), body: null, streaming: false }),
      } as unknown as IResponse);
    });

    await adapter.fetch(upgradeRequest());
    expect(frameworkHandlerCalls).toBe(1);
    expect(routerConsulted.value).toBe(false);
  });

  it('pipeline middleware short-circuit prevents upgrade', async () => {
    let frameworkHandlerCalls = 0;

    const adapter = new CloudflareWorkersHttpAdapter(fakeWsHost());
    adapter.setHandler((_request: IRequest): Promise<IResponse> => {
      frameworkHandlerCalls++;
      return Promise.resolve({
        status: 403,
        headers: new Headers(),
        body: new TextEncoder().encode('Forbidden'),
        snapshot: () => ({
          status: 403,
          headers: new Headers(),
          body: new TextEncoder().encode('Forbidden'),
          streaming: false,
        }),
      } as unknown as IResponse);
    });

    const result = await adapter.fetch(upgradeRequest());
    expect(frameworkHandlerCalls).toBe(1);
    expect(result.status).toBe(403);
  });
});
