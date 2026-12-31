/**
 * `@OnMessage('event')` registration.
 *
 * The gateway decorator's named form registers one handler per event and its
 * bare form stays the fallback. The tests run the real registration pass against
 * a recording WebSocket service double, so they assert the handlers the service
 * would actually receive — the function form's `websocket.route(path, handlers)`
 * call — rather than the decorator's metadata alone.
 *
 * @module
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type {
  IWebSocketConnection,
  IWebSocketService,
  WebSocketEventHandler,
  WebSocketHandlers,
} from '@setu-ts/common';
import { CAPABILITIES, NO_ACKNOWLEDGEMENT } from '@setu-ts/common';
import { Gateway, OnMessage, UseIngressBehaviors } from '../../src/decorators/ingress.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

interface RecordedGateway {
  readonly path: string;
  readonly handlers: WebSocketHandlers;
}

/** A WebSocket service double recording each route registration. */
function websocketDouble(recorded: RecordedGateway[]): IWebSocketService {
  return {
    available: true,
    connectionCount: 0,
    roomCount: 0,
    route(path, handlers): void {
      recorded.push({ path, handlers });
    },
    room() {
      return {
        name: 'test',
        size: 0,
        add() {},
        remove() {},
        broadcast() {},
        broadcastJson() {},
        close() {},
        members: () => [],
      };
    },
    peek() {
      return undefined;
    },
  };
}

/** A connection double the handlers may write through. */
function websocketConnection(): IWebSocketConnection {
  return {
    id: 'connection-1',
    path: '/events',
    readyState: 'open',
    isOpen: true,
    data: new Map(),
    send() {},
    sendJson() {},
    close() {},
  };
}

/**
 * Registers one gateway class and returns the handlers the service received.
 */
async function registerGateway(target: new () => unknown): Promise<WebSocketHandlers> {
  const recorded: RecordedGateway[] = [];
  const { ctx, lifecycleHooks } = createFakeContext();
  ctx.services.register(CAPABILITIES.WEBSOCKET, websocketDouble(recorded));
  await DecoratorPlugin({ ingress: [target] }).register(ctx);
  const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
  await hook?.fn();
  if (recorded[0] === undefined) throw new Error('the gateway registered no route');
  return recorded[0].handlers;
}

/** The named handler for one event, refusing a missing one clearly. */
function eventHandler(handlers: WebSocketHandlers, event: string): WebSocketEventHandler {
  const handler = handlers.events?.[event];
  if (handler === undefined) throw new Error(`no handler was registered for '${event}'`);
  return handler;
}

describe('@OnMessage named events', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('registers one method for two events, each entry invoking the bound method', async () => {
    const calls: unknown[] = [];
    @Gateway('/events')
    class Events {
      @OnMessage('chat.send')
      @OnMessage('chat.edit')
      message(_connection: IWebSocketConnection, data: unknown): unknown {
        calls.push(data);
        return { ok: true };
      }
    }

    const handlers = await registerGateway(Events);

    expect(Object.keys(handlers.events ?? {})).toEqual(['chat.edit', 'chat.send']);
    // Two events on one method are still one fallback-less route: nothing was
    // registered as `onMessage`.
    expect(handlers.onMessage).toBeUndefined();
    const connection = websocketConnection();
    await expect(eventHandler(handlers, 'chat.send')(connection, { n: 1 })).resolves.toEqual({
      ok: true,
    });
    await expect(eventHandler(handlers, 'chat.edit')(connection, { n: 2 })).resolves.toEqual({
      ok: true,
    });
    expect(calls).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('keeps the bare form as the fallback alongside named events', async () => {
    const calls: string[] = [];
    @Gateway('/events')
    class Events {
      @OnMessage
      fallback(_connection: IWebSocketConnection, data: string | Uint8Array): void {
        calls.push(`fallback:${String(data)}`);
      }

      @OnMessage('ping')
      ping(): string {
        calls.push('ping');
        return 'pong';
      }
    }

    const handlers = await registerGateway(Events);

    expect(Object.keys(handlers.events ?? {})).toEqual(['ping']);
    expect(handlers.onMessage).toBeTypeOf('function');

    const connection = websocketConnection();
    // The named handler's resolved value is what the service acknowledges;
    // the fallback still receives everything the event table does not claim.
    await expect(eventHandler(handlers, 'ping')(connection, undefined)).resolves.toBe('pong');
    await handlers.onMessage?.(connection, 'raw frame');
    expect(calls).toEqual(['ping', 'fallback:raw frame']);
  });

  it('refuses two methods declaring the same event, naming both', async () => {
    @Gateway('/events')
    class DuplicateEvents {
      @OnMessage('chat.send')
      first(): void {}

      @OnMessage('chat.send')
      second(): void {}
    }

    const recorded: RecordedGateway[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.WEBSOCKET, websocketDouble(recorded));
    await DecoratorPlugin({ ingress: [DuplicateEvents] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');

    await expect(hook?.fn()).rejects.toThrow(
      "DuplicateEvents declares two @OnMessage('chat.send') handlers (first, second). " +
        'Declare one handler per event, or dispatch inside one handler.',
    );
    expect(recorded).toHaveLength(0);
  });

  it('returns the method value, and propagates its throw, exactly as the function form does', async () => {
    const failure = new Error('handler failed');
    @Gateway('/events')
    class Events {
      @OnMessage('value')
      value(): number {
        return 7;
      }

      @OnMessage('throws')
      throws(): void {
        throw failure;
      }
    }

    const handlers = await registerGateway(Events);
    const connection = websocketConnection();

    await expect(eventHandler(handlers, 'value')(connection, undefined)).resolves.toBe(7);
    await expect(eventHandler(handlers, 'throws')(connection, undefined)).rejects.toBe(failure);
  });

  it('preserves data and the acknowledgement marker through a void ingress behaviour', async () => {
    const behavior = {
      handle: async (_ctx: unknown, next: () => Promise<void>) => {
        await next();
      },
    };
    @Gateway('/events')
    class Events {
      @OnMessage('value')
      @UseIngressBehaviors(behavior)
      value(): Promise<number> {
        return Promise.resolve(7);
      }

      @OnMessage('quiet')
      @UseIngressBehaviors(behavior)
      quiet(): symbol {
        return NO_ACKNOWLEDGEMENT;
      }
    }

    const handlers = await registerGateway(Events);
    const conn = websocketConnection();
    await expect(eventHandler(handlers, 'value')(conn, undefined)).resolves.toBe(7);
    await expect(eventHandler(handlers, 'quiet')(conn, undefined)).resolves.toBe(
      NO_ACKNOWLEDGEMENT,
    );
  });

  it('returns NO_ACKNOWLEDGEMENT when an ingress behaviour answers without calling next', async () => {
    let methodRan = false;
    @Gateway('/events')
    class Events {
      @OnMessage('quiet')
      @UseIngressBehaviors({
        handle: () => {},
      })
      quiet(): string {
        methodRan = true;
        return 'value';
      }
    }

    const handlers = await registerGateway(Events);

    await expect(eventHandler(handlers, 'quiet')(websocketConnection(), undefined)).resolves.toBe(
      NO_ACKNOWLEDGEMENT,
    );
    expect(methodRan).toBe(false);
  });

  it('refuses an empty event name at start, naming the class and the method', async () => {
    @Gateway('/events')
    class EmptyEvent {
      @OnMessage('')
      message(): void {}
    }

    const recorded: RecordedGateway[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.WEBSOCKET, websocketDouble(recorded));
    await DecoratorPlugin({ ingress: [EmptyEvent] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');

    // No frame can address '' (the parser refuses an empty event member), so
    // the registration would be unreachable — refused, naming what to fix.
    await expect(hook?.fn()).rejects.toThrow(
      "EmptyEvent declares @OnMessage('') on message; an event name must be a non-empty string.",
    );
    expect(recorded).toHaveLength(0);
  });

  it('registers inherited-looking names — __proto__, constructor — as ordinary own events', async () => {
    const handled: string[] = [];
    @Gateway('/events')
    class HostileNames {
      @OnMessage('__proto__')
      proto(): void {
        handled.push('__proto__');
      }

      @OnMessage('constructor')
      ctor(): void {
        handled.push('constructor');
      }
    }

    const handlers = await registerGateway(HostileNames);
    const events = handlers.events;

    // Own keys, not prototype reaches: a plain record would have set the
    // prototype for `__proto__` and registered nothing at all.
    expect([...Object.keys(events ?? {})]).toEqual(['__proto__', 'constructor']);
    const connection = websocketConnection();
    await eventHandler(handlers, '__proto__')(connection, undefined);
    await eventHandler(handlers, 'constructor')(connection, undefined);
    expect(handled).toEqual(['__proto__', 'constructor']);
  });

  it('passes the frame data, not the envelope, to the handler', async () => {
    const received: unknown[] = [];
    @Gateway('/events')
    class Events {
      @OnMessage('chat.send')
      message(_connection: IWebSocketConnection, data: unknown): void {
        received.push(data);
      }
    }

    const handlers = await registerGateway(Events);
    await eventHandler(handlers, 'chat.send')(websocketConnection(), { text: 'hi' });
    expect(received).toEqual([{ text: 'hi' }]);
  });
});
