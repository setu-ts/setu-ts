import { connect, Socket } from 'node:net';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import * as ws from 'ws';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, setUpgradeIntent, upgradeIntentOf } from '@setu-ts/common';
import type {
  IHttpAdapter,
  IWebSocketService,
  RuntimePlatform,
  WebSocketEventSink,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import {
  adaptWsModule,
  BunHttpAdapter,
  CloudflareWorkersHttpAdapter,
  DenoHttpAdapter,
  NodeHttpAdapter,
  RuntimePlugin,
} from '@setu-ts/runtime';
import type { BunServeHost, BunServer, DenoWebSocketLike, WsSocketLike } from '@setu-ts/runtime';
import { unusedPort, upgradeResponse } from '../../../../test/node-helpers.ts';
import { WebSocketPlugin } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const KEY = 'dGhlIHNhbXBsZSBub25jZQ==';
const faults = [
  'bad key',
  'bad version',
  'peer left',
  'refused',
  'host threw',
  'limit threw',
  'pipeline rejected',
] as const;

interface IAdapterHarness {
  readonly adapter: IHttpAdapter;
  readonly close?: () => void;
  run(request: Request): Promise<unknown>;
}

const socket = { readyState: 1, send() {}, close() {} };

function handshakeFault(request: Request): string | null {
  return request.headers.get('x-fault');
}

function nodeHarness(): IAdapterHarness {
  let listener!: (...args: never[]) => void;
  let refused = false;
  const adapter = new NodeHttpAdapter(
    {
      serve: () =>
        Promise.resolve({
          close(done?: () => void) {
            done?.();
          },
          on(event: string, fn: (...args: never[]) => void) {
            if (event === 'upgrade') listener = fn;
          },
        }),
    },
    {
      WebSocketServer: class {
        handleUpgrade(
          incoming: unknown,
          _socket: unknown,
          _head: unknown,
          bind: (ws: typeof socket & { on(): void }) => void,
        ): void {
          const { headers } = incoming as { headers: Record<string, string> };
          if (headers['x-fault'] === 'host threw') throw new Error('host failed');
          if (
            headers['sec-websocket-key'] !== KEY ||
            headers['sec-websocket-version'] !== '13' ||
            headers['x-fault'] === 'refused'
          ) {
            refused = true;
            return;
          }
          bind({ ...socket, on() {} });
        }
        close(): void {}
      },
    },
  );
  return {
    adapter,
    async run(request) {
      const writes: unknown[] = [];
      refused = false;
      listener(
        ...([
          { url: '/ws', method: 'GET', headers: Object.fromEntries(request.headers) },
          {
            get destroyed() {
              return request.signal.aborted;
            },
            write: (data: unknown) => void writes.push(data),
            destroy() {},
          },
          new Uint8Array(),
        ] as unknown as never[]),
      );
      await nextTurn();
      if (refused) expect(writes).toEqual([]);
    },
  };
}

function realNodeHarness(port: number): IAdapterHarness {
  const Module = adaptWsModule(ws).WebSocketServer;
  const connections = new Set<Socket>();
  const adapter = new NodeHttpAdapter(undefined, {
    WebSocketServer: class extends Module {
      override handleUpgrade(
        request: unknown,
        socket: unknown,
        head: unknown,
        bind: (opened: WsSocketLike) => void,
      ): void {
        const { headers } = request as { headers: Record<string, string> };
        if (headers['x-fault'] === 'host threw') throw new Error('host failed');
        if (headers['x-fault'] === 'refused' && socket instanceof Socket) {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          return;
        }
        super.handleUpgrade(request, socket, head, bind);
      }
    },
  });
  return {
    adapter,
    close: () => {
      for (const socket of connections) socket.destroy();
    },
    run(request) {
      return new Promise<void>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1');
        connections.add(socket);
        const abort = (): void => {
          socket.destroy();
        };
        request.signal.addEventListener('abort', abort, { once: true });
        const timeout = setTimeout(() => {
          socket.destroy();
          reject(new Error('handshake timed out'));
        }, 5000);
        const settle = (): void => {
          clearTimeout(timeout);
          resolve();
        };
        socket.once('connect', () => {
          const headers = [...request.headers].map(([name, value]) => `${name}: ${value}`);
          socket.write(['GET /ws HTTP/1.1', ...headers, '', ''].join('\r\n'));
        });
        let head = '';
        socket.on('data', (chunk: Buffer) => {
          head += chunk.toString();
          if (!head.includes('\r\n\r\n')) return;
          if (head.startsWith('HTTP/1.1 101')) settle();
        });
        socket.once('close', () => {
          request.signal.removeEventListener('abort', abort);
          connections.delete(socket);
          settle();
        });
        socket.once('error', reject);
      });
    },
  };
}

function bunHarness(): IAdapterHarness {
  let options!: Parameters<BunServeHost['serve']>[0];
  const server: BunServer = {
    stop() {},
    upgrade(request, { data }) {
      const fault = handshakeFault(request);
      if (fault === 'host threw') throw new Error('host failed');
      if (fault === 'peer left') throw new Error('attempted a disconnected upgrade');
      if (
        request.headers.get('sec-websocket-key') !== KEY ||
        request.headers.get('sec-websocket-version') !== '13' ||
        fault === 'refused'
      )
        return false;
      options.websocket?.open({ ...socket, data });
      return true;
    },
  };
  return {
    adapter: new BunHttpAdapter({
      serve(given) {
        options = given;
        return server;
      },
    }),
    async run(request) {
      try {
        return await options.fetch(request, server);
      } catch (error) {
        if (
          ['host threw', 'limit threw', 'pipeline rejected'].includes(handshakeFault(request) ?? '')
        )
          return;
        throw error;
      }
    },
  };
}

function denoHarness(): IAdapterHarness {
  const upgrades: DenoWebSocketLike[] = [];
  let attemptedGone = false;
  const adapter = new DenoHttpAdapter({
    serve: () => ({ shutdown: () => Promise.resolve() }),
    upgradeWebSocket(request) {
      const fault = handshakeFault(request);
      if (fault === 'peer left') attemptedGone = true;
      if (fault === 'host threw' || fault === 'refused') throw new Error('host failed');
      const upgraded = { ...socket, onopen: null, onclose: null, onmessage: null, onerror: null };
      upgrades.push(upgraded);
      return { socket: upgraded, response: upgradeResponse() };
    },
  });
  return {
    adapter,
    async run(request) {
      const response = await Promise.resolve(adapter.fetch(request)).catch((error: unknown) => {
        if (handshakeFault(request) !== 'pipeline rejected') throw error;
      });
      expect(attemptedGone).toBe(false);
      upgrades.pop()?.onopen?.({});
      return response;
    },
  };
}

function workersHarness(): IAdapterHarness {
  let fault: string | null = null;
  const adapter = new CloudflareWorkersHttpAdapter({
    createPair() {
      if (fault === 'host threw') throw new Error('host failed');
      if (fault === 'peer left') throw new Error('attempted a disconnected upgrade');
      return { client: {}, server: { ...socket, accept() {}, addEventListener() {} } };
    },
    createUpgradeResponse() {
      if (fault === 'refused') throw new Error('response failed');
      return upgradeResponse();
    },
  });
  return {
    adapter,
    run(request) {
      fault = handshakeFault(request);
      Object.defineProperty(request, 'cf', { value: { colo: 'TEST' } });
      return Promise.resolve(adapter.fetch(request)).catch((error: unknown) => {
        if (fault !== 'pipeline rejected') throw error;
      });
    },
  };
}

const harnesses = [
  { platform: 'node', make: nodeHarness, real: false },
  { platform: 'bun', make: bunHarness, real: false },
  { platform: 'deno', make: denoHarness, real: false },
  { platform: 'cloudflare-workers', make: workersHarness, real: false },
  { platform: 'node', make: realNodeHarness, real: true },
] as const satisfies readonly {
  readonly platform: RuntimePlatform;
  readonly make: (port: number) => IAdapterHarness;
  readonly real: boolean;
}[];

describe.each(harnesses)(
  'handshake settlement on $platform (real sockets: $real)',
  ({ platform, make, real }) => {
    it('releases every failed upgrade before the next client connects', async () => {
      const port = real ? await unusedPort() : 3000;
      const { adapter, run, close } = make(port);
      const events: string[] = [];
      let disconnect = (): void => {};
      const app = createApplication({
        plugins: [
          RuntimePlugin({
            platform,
            ...(real
              ? {}
              : {
                  adapters: {
                    [platform]: () => ({ ...createFakeRuntime(), platform: () => platform }),
                  },
                }),
            httpAdapters: { [platform]: () => adapter },
          }),
          WebSocketPlugin({
            maxConnections: 2,
            routes: [
              {
                path: '/ws',
                options: {
                  guards: [
                    async (context) => {
                      await Promise.resolve();
                      if (context.headers.get('x-fault') === 'peer left') {
                        disconnect();
                        if (real) await delay(25);
                      }
                      return true as const;
                    },
                  ],
                },
                handlers: { onOpen: () => void events.push('open') },
              },
            ],
          }),
        ],
      });

      const set = adapter.setHandler.bind(adapter);
      adapter.setHandler = (handler) =>
        set(async (request) => {
          const response = await handler(request);
          const intent = upgradeIntentOf(request);
          if (intent === undefined) return response;
          const fault = request.raw?.headers.get('x-fault');
          const sink: WebSocketEventSink = {
            ...intent.sink,
            get maxMessageBytes() {
              if (fault === 'limit threw') throw new Error('limit failed');
              return intent.sink.maxMessageBytes!;
            },
            onClose(event) {
              events.push(`close:${event.code}`);
              intent.sink.onClose(event);
            },
          };
          setUpgradeIntent(request, { ...intent, sink });
          if (fault === 'pipeline rejected') throw new Error('pipeline failed');
          return response;
        });

      await app.start(
        platform === 'node' || platform === 'bun' ? { port, hostname: '127.0.0.1' } : undefined,
      );
      try {
        for (const fault of faults) {
          for (let attempt = 0; attempt < 5; attempt++) {
            const abort = new AbortController();
            disconnect = () => abort.abort();
            const response = await run(
              new Request('http://localhost/ws', {
                signal: abort.signal,
                headers: {
                  host: 'localhost',
                  upgrade: 'websocket',
                  connection: 'Upgrade',
                  'sec-websocket-key': fault === 'bad key' ? 'short' : KEY,
                  'sec-websocket-version': fault === 'bad version' ? '7' : '13',
                  'x-fault': fault,
                },
              }),
            );
            await expect.poll(() => events, { message: fault }).toEqual(['close:1006']);
            if (fault === 'peer left' && platform !== 'node') {
              expect(response).toMatchObject({ status: 400 });
            }
            events.length = 0;
          }
        }

        await run(
          new Request('http://localhost/ws', {
            headers: {
              host: 'localhost',
              upgrade: 'websocket',
              connection: 'Upgrade',
              'sec-websocket-key': KEY,
              'sec-websocket-version': '13',
            },
          }),
        );
        expect(events).toEqual(['open']);
        expect(app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET).connectionCount).toBe(1);
      } finally {
        close?.();
        await app.stop();
      }
    });
  },
);
