/**
 * The plugin's shutdown hook: it ends live sources and waits for their
 * releases, logging one warning when some do not settle in time.
 */

import { describe, expect, it } from 'vitest';
import type {
  ILifecycleApi,
  IPluginContext,
  IRuntimeServices,
  RouteHandler,
} from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { GraphqlPlugin } from '../../src/plugin/graphql-plugin.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

interface Wired {
  ctx: IPluginContext;
  routes: Array<[string, RouteHandler]>;
  onShutdown: Array<() => void | Promise<void>>;
  warns: string[];
  fake: ReturnType<typeof createFakeRuntime>['fake'];
}

function createWiredContext(): Wired {
  const { fake, runtime } = createFakeRuntime();
  const wired: Wired = {
    ctx: undefined as unknown as IPluginContext,
    routes: [],
    onShutdown: [],
    warns: [],
    fake,
  };
  const runtimeServices: IRuntimeServices = Object.assign(runtime, {
    subtle: globalThis.crypto.subtle,
    env: {},
  });
  const servicesMap = new Map<string, unknown>();
  servicesMap.set(CAPABILITIES.RUNTIME, runtimeServices);

  wired.ctx = {
    logger: {
      info: () => {},
      warn: (message: string) => wired.warns.push(message),
      error: () => {},
    },
    router: {
      post: (path: string, handler: RouteHandler) => wired.routes.push([`POST ${path}`, handler]),
      get: (path: string, handler: RouteHandler) => wired.routes.push([`GET ${path}`, handler]),
    },
    services: {
      register: (token: string, svc: unknown) => {
        servicesMap.set(token, svc);
      },
      has: (token: string) => servicesMap.has(token),
      get: <T>(token: string) => servicesMap.get(token) as T,
    },
    health: { register: () => {} },
    lifecycle: {
      onClose: () => {},
      onShutdown: (cb: () => void | Promise<void>) => wired.onShutdown.push(cb),
    } as unknown as ILifecycleApi,
  } as unknown as IPluginContext;
  return wired;
}

describe('the plugin shutdown hook', () => {
  it('resolves without warning when no source is live', async () => {
    const wired = createWiredContext();
    const plugin = GraphqlPlugin({
      typeDefs: 'type Query { hello: String }',
      resolvers: { Query: { hello: () => 'world' } },
      subscriptions: { websocket: false },
    });
    await plugin.register(wired.ctx);

    expect(wired.onShutdown).toHaveLength(1);
    await expect(wired.onShutdown[0]!()).resolves.toBeUndefined();
    expect(wired.warns).toEqual([]);
  });

  it('logs one warning with the count when a source never releases', async () => {
    const wired = createWiredContext();
    const plugin = GraphqlPlugin({
      typeDefs: 'type Query { hello: String } type Subscription { tick: String }',
      resolvers: {
        Query: { hello: () => 'world' },
        Subscription: {
          tick: {
            subscribe: () => ({
              [Symbol.asyncIterator]() {
                return {
                  next: () => Promise.resolve({ done: false, value: { tick: 'one' } }),
                  // A release that never settles.
                  return: () => new Promise<never>(() => {}),
                };
              },
            }),
            resolve: (payload: { tick: string }) => payload.tick,
          },
        },
      },
      subscriptions: { websocket: false },
    });
    await plugin.register(wired.ctx);
    expect(wired.onShutdown).toHaveLength(1);

    const post = wired.routes.find(([route]) => route === 'POST /graphql/stream')?.[1];
    expect(post).toBeDefined();
    const captures: { stream?: ReadableStream<Uint8Array> } = {};
    const response = {
      status: () => response,
      header: () => response,
      send: () => response,
      stream: (s: ReadableStream<Uint8Array>) => {
        captures.stream = s;
        return response;
      },
    };
    const ctx = {
      request: {
        json: () => Promise.resolve({ query: 'subscription { tick }' }),
        headers: new Headers({ 'content-type': 'application/json' }),
        method: 'POST',
      },
      response,
      query: {},
      signal: undefined,
      services: wired.ctx.services,
      url: new URL('http://localhost/graphql/stream'),
      method: 'POST',
    } as unknown as Parameters<RouteHandler>[0];
    await post!(ctx);
    expect(captures.stream).toBeDefined();
    const reader = captures.stream!.getReader();
    await reader.read();

    const closing = Promise.resolve(wired.onShutdown[0]!());
    let settled = false;
    void closing.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    // The 1,000 ms shutdown wait expires: the hook moves on and reports the
    // one source that did not release.
    wired.fake.runTimers();
    await closing;
    expect(wired.warns).toEqual([
      'GraphQL subscriptions: 1 source(s) not released within 1000 ms.',
    ]);
    await reader.cancel().catch(() => {});
  });
});
