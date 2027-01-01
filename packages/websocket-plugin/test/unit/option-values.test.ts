/**
 * Option values of the WebSocket plugin: every member of every options
 * interface, checked with the shared fixture of odd values, then the changed
 * rules at the surface an application uses.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { OptionChecks, WebSocketEventSink, WebSocketRouteOptions } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import type {
  WebSocketPluginOptions,
  WebSocketRouteDefinition,
} from '../../src/interfaces/index.ts';
import { WebSocketPlugin } from '../../src/plugin/websocket-plugin.ts';
import { HeartbeatSweeper } from '../../src/heartbeat/heartbeat.ts';
import type { HeartbeatOptions } from '../../src/heartbeat/heartbeat.ts';
import { RoomRegistry, requireRoomName, roomNameRefusal } from '../../src/rooms/room-registry.ts';
import { resolveRoute, WsRouteTable } from '../../src/routing/ws-route-table.ts';
import { WebSocketRoomsUnavailableError } from '../../src/errors/websocket-errors.ts';
import { resolveOptions, WebSocketService } from '../../src/services/websocket-service.ts';
import {
  createFakeLogger,
  createFakeRuntime,
  createFakeTransport,
  upgradeRequest,
} from '../fixtures/fake-runtime.ts';
import type { OddValue } from '../../../common/test/fixtures/odd-values.ts';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';

type Kind = keyof OptionChecks<never>;

/** How one option is checked: the shared check, a value that constructs, and what else it accepts. */
interface Case {
  readonly kind: Kind;
  /** A value the factory or class constructs with. */
  readonly control: unknown;
  /** Fixture labels this option accepts although its kind refuses them. */
  readonly accept?: readonly string[];
}

/** An option that needs no check, and why. */
interface Skip {
  readonly skip: string;
}

type Entry = Case | Skip;

/** Every member of one options interface has an entry, under its own name or a dotted path. */
type Entries<T> = Record<keyof Required<T>, Entry> & Readonly<Record<string, Entry>>;

function isSkip(entry: Entry): entry is Skip {
  return 'skip' in entry;
}

/** An optional member: left out is accepted, and so is a member present as `undefined`. */
function optional(kind: Kind, control: unknown, accept: readonly string[] = []): Case {
  return { kind, control, accept: ['undefined', ...accept] };
}

/**
 * Passes every value a kind refuses through `build` and expects a refusal that
 * names the option and repeats neither the fixture marker nor its contents.
 */
function checkOptions(
  subject: string,
  entries: Readonly<Record<string, Entry>>,
  build: (name: string, value: unknown) => void,
): void {
  describe(subject, () => {
    for (const [name, entry] of Object.entries(entries)) {
      if (isSkip(entry)) {
        it(`'${name}' needs no check`, () => {
          expect(entry.skip.length).toBeGreaterThan(0);
        });
        continue;
      }
      const named = new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/\./g, '\\.')}([^A-Za-z0-9_]|$)`);
      it(`constructs with '${name}'`, () => {
        expect(() => build(name, entry.control)).not.toThrow();
      });
      const refused = refusedValues(entry.kind, entry.accept).map((value) => ({ name, ...value }));
      it.each(refused)('refuses $label for $name', ({ make }: OddValue) => {
        const value = make();
        // The shared checks inspect a value without taking ownership of its promise.
        if (value instanceof Promise) void value.catch(() => undefined);
        let error: unknown;
        try {
          build(name, value);
        } catch (failure) {
          error = failure;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(named);
        expect((error as Error).message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

const runtime = createFakeRuntime();

/** A service with nothing registered, closed after the caller is done with it. */
function service(): WebSocketService {
  return new WebSocketService(createFakeRuntime(), resolveOptions(), true);
}

// ---------------------------------------------------------------------------
// WebSocketPluginOptions
// ---------------------------------------------------------------------------

const pluginOptions = {
  allowedOrigins: {
    skip: 'resolveAllowedOrigins refuses a value that is not a list of absolute http(s) origins',
  },
  checkOrigin: optional('boolean', false),
  // A whole number from 0 (no limit) to 2147483647: the fixture values the
  // timer check refuses once zero is allowed.
  maxConnections: optional('timerMs', 10, ['zero']),
  // A duration that reaches a timer; a fraction is accepted.
  heartbeatMs: optional('number', 1_000, ['fraction']),
  heartbeatPayload: optional('text', 'beat', ['empty text']),
  idleTimeoutMs: optional('number', 5_000, ['fraction']),
  maxMessageBytes: optional('timerMs', 64, ['zero']),
  maxBufferedBytes: optional('timerMs', 64, ['zero']),
  scalingNotice: optional('boolean', false),
  routes: {
    skip: 'a list of route definitions or factories; each definition is checked below, and list-ness in a named test',
  },
  behaviors: {
    skip: 'a list of behaviour instances or factories; its list-ness has a named test',
  },
  diagnostics: {
    skip: 'compileRealtimeDiagnosticsAlias refuses a diagnostics option that is not { enabled: true, alias }',
  },
} satisfies Entries<WebSocketPluginOptions>;

checkOptions('WebSocketPluginOptions (WebSocketPlugin)', pluginOptions, (name, value) => {
  // An idle timeout is only meaningful with a heartbeat to sweep on.
  const options = name === 'idleTimeoutMs' ? { heartbeatMs: 1_000 } : {};
  WebSocketPlugin({ ...options, [name]: value } as WebSocketPluginOptions);
});

// ---------------------------------------------------------------------------
// HeartbeatOptions, as the exported sweeper takes them
// ---------------------------------------------------------------------------

const heartbeat = {
  heartbeatMs: optional('number', 1_000, ['fraction']),
  heartbeatPayload: optional('text', 'beat', ['empty text']),
  idleTimeoutMs: optional('number', 5_000, ['fraction']),
} satisfies Entries<HeartbeatOptions>;

checkOptions('HeartbeatOptions (HeartbeatSweeper)', heartbeat, (name, value) => {
  new HeartbeatSweeper(runtime, { [name]: value } as unknown as HeartbeatOptions, () => []);
});

// ---------------------------------------------------------------------------
// WebSocketRouteOptions, as route() takes them
// ---------------------------------------------------------------------------

const routeOptions = {
  protocols: optional('textList', ['chat']),
  heartbeat: optional('boolean', false),
  // A `guards` member that is present must hold the list: `undefined` is refused.
  guards: { kind: 'functionList', control: [(): true => true] },
} satisfies Entries<WebSocketRouteOptions>;

checkOptions('WebSocketRouteOptions (route)', routeOptions, (name, value) => {
  const ws = service();
  try {
    ws.route('/ws', {}, { [name]: value } as WebSocketRouteOptions);
  } finally {
    ws.closeAll();
  }
});

// ---------------------------------------------------------------------------
// WebSocketRouteDefinition, as the plugin's routes option takes them
// ---------------------------------------------------------------------------

const definition = {
  path: { kind: 'path', control: '/ws' },
  handlers: { skip: 'an options object with fixed members; each member is checked below' },
  'handlers.onOpen': optional('func', () => undefined),
  'handlers.onMessage': optional('func', () => undefined),
  'handlers.onClose': optional('func', () => undefined),
  'handlers.onError': optional('func', () => undefined),
  'handlers.events': {
    skip: 'a record whose keys the application chooses; each of its handlers is checked',
  },
  'handlers.events.echo': { kind: 'func', control: () => undefined },
  options: { skip: 'an options object with fixed members; each member is checked below' },
  'options.protocols': optional('textList', ['chat']),
  'options.heartbeat': optional('boolean', false),
  'options.guards': { kind: 'functionList', control: [(): true => true] },
} satisfies Entries<WebSocketRouteDefinition>;

function setMember(target: Record<string, unknown>, path: string, value: unknown): void {
  const [head, ...rest] = path.split('.');
  if (rest.length === 0) {
    target[head!] = value;
    return;
  }
  const nested: Record<string, unknown> = { ...(target[head!] as object | undefined) };
  setMember(nested, rest.join('.'), value);
  target[head!] = nested;
}

checkOptions('WebSocketRouteDefinition (routes)', definition, (name, value) => {
  const route: Record<string, unknown> = { path: '/ws', handlers: {} };
  if (name === 'handlers' || name === 'options') return;
  setMember(route, name, value);
  WebSocketPlugin({ routes: [route as unknown as WebSocketRouteDefinition] });
});

// ---------------------------------------------------------------------------
// The changed rules at the surface an application uses
// ---------------------------------------------------------------------------

describe('room names', () => {
  it('refuses a room name that is blank or not a string before a room is created', () => {
    const ws = service();
    for (const name of ['', ' \t', ' \n', null, undefined, 7, {}]) {
      expect(() => ws.room(name as string)).toThrow(new TypeError(roomNameRefusal(name)));
      expect(() => ws.peek(name as string)).toThrow(new TypeError(roomNameRefusal(name)));
    }
    expect(ws.roomCount).toBe(0);
    // Control: a name creates the room, and peek then finds it.
    expect(ws.room('lobby').name).toBe('lobby');
    expect(ws.peek('lobby')?.name).toBe('lobby');
    expect(ws.roomCount).toBe(1);
    ws.closeAll();
  });

  it('refuses the name on Workers without a link backplane before saying rooms are unavailable', () => {
    const workers = createFakeRuntime();
    workers.platform = () => 'cloudflare-workers';
    const ws = new WebSocketService(workers, resolveOptions(), true);
    try {
      expect(() => ws.room('')).toThrow(new TypeError(roomNameRefusal('')));
      // Control: a real name is refused there for the room's own reason.
      expect(() => ws.room('lobby')).toThrow(WebSocketRoomsUnavailableError);
    } finally {
      ws.closeAll();
    }
  });

  it('refuses the same names on an exported RoomRegistry and through requireRoomName', () => {
    const registry = new RoomRegistry();
    expect(() => registry.get('')).toThrow(TypeError);
    expect(() => registry.peek('  ')).toThrow(TypeError);
    expect(() => requireRoomName(null as never)).toThrow(TypeError);
    expect(requireRoomName(' board:1 ')).toBe(' board:1 ');
    expect(registry.get('lobby').name).toBe('lobby');
    expect(registry.peek('lobby')?.name).toBe('lobby');
  });
});

describe('maxConnections', () => {
  it("refuses a count that is not a whole number from 0 to 2147483647, such as '2'", () => {
    expect(() => WebSocketPlugin({ maxConnections: '2' as never })).toThrow(
      new TypeError(
        "websocket-plugin: 'maxConnections' must be a whole number at least 0 at most 2147483647 (finite); received a string. Convert environment text yourself with Number(value) and check the bounds.",
      ),
    );
    expect(() => WebSocketPlugin({ maxConnections: 2.5 as never })).toThrow(RangeError);
    expect(() => WebSocketPlugin({ maxConnections: null as never })).toThrow(TypeError);
    // Control: zero, one and the largest count construct.
    for (const maxConnections of [0, 1, 2 ** 31 - 1]) {
      expect(resolveOptions({ maxConnections }).maxConnections).toBe(maxConnections);
    }
  });

  it('enforces a whole-number count: the connection past the limit is refused 503', async () => {
    const ws = new WebSocketService(
      createFakeRuntime(),
      resolveOptions({ maxConnections: 1 }),
      true,
    );
    ws.route('/ws', {});
    const router = ws.createUpgradeRouter();
    const first = await router(upgradeRequest('http://localhost/ws'));
    const second = await router(upgradeRequest('http://localhost/ws'));
    expect(first?.accept).toBe(true);
    expect(second).toEqual({ accept: false, status: 503 });
    ws.closeAll();
  });
});

describe('WebSocket routes', () => {
  it("refuses a path that does not start with '/', before the route is registered", () => {
    const ws = service();
    for (const path of ['ws', '', ' /ws', '/ws\u007f']) {
      expect(() => ws.route(path, {})).toThrow(
        /websocket-plugin: 'path' must be a path starting with \//,
      );
    }
    expect(ws.routeCount).toBe(0);
    expect(() => ws.route('/ws', {})).not.toThrow();
    expect(ws.routeCount).toBe(1);
    ws.closeAll();
  });

  it('takes a function that carries a handler, and refuses one that carries none', () => {
    const handlers = Object.assign((): void => {}, { onMessage: (): void => {} });
    expect(resolveRoute('/chat', handlers).handlers).toBe(handlers);
    expect(() => resolveRoute('/chat', (() => {}) as never)).toThrow("'handlers'");
  });

  it('refuses a handler or an event handler that is not a function', () => {
    const ws = service();
    expect(() => ws.route('/ws', { onOpen: 'open' as never })).toThrow(
      new TypeError(
        "websocket-plugin: 'handlers.onOpen' must be a function; received a string. Supply a callback.",
      ),
    );
    expect(() => ws.route('/ws', { events: { echo: 7 } as never })).toThrow(
      /'handlers\.events\.echo' must be a function/,
    );
    expect(() => ws.route('/ws', { events: 'echo' as never })).toThrow(
      /'handlers\.events' must be/,
    );
    expect(ws.routeCount).toBe(0);
    ws.closeAll();
  });

  it('refuses protocols that are not a list of names, and a heartbeat that is not a boolean', () => {
    const ws = service();
    expect(() => ws.route('/ws', {}, { protocols: 'chat' as never })).toThrow(
      /'options\.protocols' must be a list of strings/,
    );
    expect(() => ws.route('/ws', {}, { protocols: [' chat'] as never })).toThrow(
      /'options\.protocols\[0\]'/,
    );
    expect(() => ws.route('/ws', {}, { heartbeat: 'false' as never })).toThrow(
      new TypeError(
        "websocket-plugin: 'options.heartbeat' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.",
      ),
    );
    expect(ws.routeCount).toBe(0);
    // Control
    ws.route('/ws', {}, { protocols: ['chat'], heartbeat: false });
    expect(ws.routeCount).toBe(1);
    ws.closeAll();
  });

  it('refuses a guards member present without a list of functions', () => {
    const ws = service();
    const declared = { guards: undefined } as unknown as WebSocketRouteOptions;
    expect(() => ws.route('/ws', {}, declared)).toThrow(
      new TypeError(
        "websocket-plugin: 'options.guards' must be a list of functions; received undefined. For one entry, use [value].",
      ),
    );
    expect(() => ws.route('/ws', {}, { guards: [() => true, 'gate'] as never })).toThrow(
      /'options\.guards\[1\]' must be a function/,
    );
    expect(ws.routeCount).toBe(0);
    // Control: an absent member and an empty list both register.
    ws.route('/a', {});
    ws.route('/b', {}, { guards: [] });
    expect(ws.routeCount).toBe(2);
    ws.closeAll();
  });

  it('refuses the same values on an exported WsRouteTable', () => {
    const table = new WsRouteTable();
    expect(() => table.add('ws', {})).toThrow(/'path' must be a path/);
    expect(() => table.add('/ws', {}, { guards: null as never })).toThrow(
      /'options\.guards' must be/,
    );
    expect(table.size).toBe(0);
    table.add('/ws', {});
    expect(table.size).toBe(1);
  });

  it("refuses a declared route whose path does not start with '/', when the plugin is called", () => {
    expect(() => WebSocketPlugin({ routes: [{ path: 'ws', handlers: {} }] })).toThrow(
      new TypeError(
        "websocket-plugin: 'routes[0].path' must be a path starting with /, with clean edges and no control characters; received a string. Supply an absolute path without control characters or trailing white space.",
      ),
    );
    expect(() =>
      WebSocketPlugin({ routes: [{ path: '/ws', handlers: { onMessage: 'x' as never } }] }),
    ).toThrow(/'routes\[0\]\.handlers\.onMessage' must be a function/);
    // Control: a definition and a factory both construct.
    expect(() =>
      WebSocketPlugin({
        routes: [{ path: '/ws', handlers: {} }, () => ({ path: '/other', handlers: {} })],
      }),
    ).not.toThrow();
  });

  it('refuses routes and behaviors that are not lists', () => {
    for (const name of ['routes', 'behaviors'] as const) {
      for (const [value, kind] of [
        [null, 'null'],
        ['route', 'a string'],
        [7, 'a number'],
      ] as const) {
        expect(() => WebSocketPlugin({ [name]: value } as never)).toThrow(
          new TypeError(`websocket-plugin: '${name}' must be a list; received ${kind}.`),
        );
      }
      // Control: left out and an empty list construct.
      expect(() => WebSocketPlugin({ [name]: [] })).not.toThrow();
    }
  });
});

describe('HeartbeatSweeper', () => {
  const options = { heartbeatPayload: 'ping', idleTimeoutMs: 0 };

  it('refuses a heartbeat interval that is negative, not finite or above 2147483647', () => {
    const build = (heartbeatMs: number): void => {
      void new HeartbeatSweeper(runtime, { ...options, heartbeatMs }, () => []);
    };
    expect(() => build(Number.NaN)).toThrow(RangeError);
    expect(() => build(2 ** 31)).toThrow(
      /^websocket-plugin: 'heartbeatMs' must be a number at least 0 at most 2147483647 \(finite\); received /,
    );
    // Control: a fraction is accepted and the interval starts.
    const sweeper = new HeartbeatSweeper(runtime, { ...options, heartbeatMs: 500.5 }, () => []);
    sweeper.start();
    expect(sweeper.isRunning).toBe(true);
    sweeper.stop();
    expect(sweeper.isRunning).toBe(false);
  });

  it('refuses an idle timeout or a payload that is not of its type', () => {
    expect(
      () =>
        new HeartbeatSweeper(
          runtime,
          { heartbeatMs: 1_000, idleTimeoutMs: '5' } as never,
          () => [],
        ),
    ).toThrow(/'idleTimeoutMs' must be a number/);
    expect(
      () =>
        new HeartbeatSweeper(
          runtime,
          { heartbeatMs: 1_000, heartbeatPayload: 7 } as never,
          () => [],
        ),
    ).toThrow(TypeError);
    // Control: an empty payload turns the reply match off and is accepted.
    expect(
      () =>
        new HeartbeatSweeper(runtime, { heartbeatMs: 0, heartbeatPayload: '' } as never, () => []),
    ).not.toThrow();
  });
});

/** Drives the router and returns the accepted sink, failing loudly otherwise. */
async function accept(ws: WebSocketService): Promise<WebSocketEventSink> {
  const router = ws.createUpgradeRouter();
  const decision = await router(upgradeRequest('http://localhost/ws'));
  if (decision === null || !decision.accept) throw new Error('expected an accepted upgrade');
  return decision.sink;
}

/** Lets a rejected promise reach the handlers attached to it. */
function settled(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

describe('route handlers', () => {
  it('reports a handler failure through the runtime when no logger is registered', async () => {
    const records: Readonly<Record<string, unknown>>[] = [];
    const runtime = {
      ...createFakeRuntime(),
      reportError: (record: Readonly<Record<string, unknown>>) => void records.push(record),
    };
    const ws = new WebSocketService(runtime, resolveOptions(), true);
    ws.route('/ws', {
      onMessage: () => {
        throw new Error('message rejected');
      },
    });
    const sink = await accept(ws);
    sink.onOpen(createFakeTransport());
    try {
      sink.onMessage('hello');
      await settled();
      expect(records).toEqual([
        expect.objectContaining({
          level: 'error',
          msg: 'websocket: handler failed',
          path: '/ws',
          error: expect.stringContaining('message rejected'),
        }),
      ]);
    } finally {
      ws.closeAll();
    }
  });

  it('logs a failure of onError itself, instead of leaving it nowhere', async () => {
    const logger = createFakeLogger();
    const ws = new WebSocketService(createFakeRuntime(), resolveOptions(), true, logger);
    const broken = new Error('reporter broke');
    ws.route('/ws', {
      onMessage: () => {
        throw new Error('handler failed');
      },
      onError: () => {
        throw broken;
      },
    });
    const sink = await accept(ws);
    const transport = createFakeTransport();
    sink.onOpen(transport);
    sink.onMessage('x');
    await settled();
    try {
      const line = logger.entries.find(({ message }) => message === 'websocket: handler failed');
      expect(line?.metadata?.error).toContain('reporter broke');
      expect(
        logger.entries.filter(({ message }) => message === 'websocket: handler failed'),
      ).toHaveLength(1);
    } finally {
      ws.closeAll();
    }
  });

  it('logs a rejection of an async onError the same way', async () => {
    const logger = createFakeLogger();
    const ws = new WebSocketService(createFakeRuntime(), resolveOptions(), true, logger);
    ws.route('/ws', {
      onOpen: () => Promise.reject(new Error('open failed')),
      onError: () => Promise.reject(new Error('async reporter broke')),
    });
    const sink = await accept(ws);
    sink.onOpen(createFakeTransport());
    await settled();
    await settled();
    try {
      const line = logger.entries.find(({ message }) => message === 'websocket: handler failed');
      expect(line?.metadata?.error).toContain('async reporter broke');
    } finally {
      ws.closeAll();
    }
  });

  it('hands the original error to an onError that answers, and logs nothing extra', async () => {
    const logger = createFakeLogger();
    const ws = new WebSocketService(createFakeRuntime(), resolveOptions(), true, logger);
    const reported: unknown[] = [];
    ws.route('/ws', {
      onMessage: () => {
        throw new Error('handler failed');
      },
      onError: (_conn, error) => {
        reported.push(error);
      },
    });
    const sink = await accept(ws);
    sink.onOpen(createFakeTransport());
    sink.onMessage('x');
    await settled();
    try {
      expect(reported).toHaveLength(1);
      expect((reported[0] as Error).message).toBe('handler failed');
      expect(logger.entries).toEqual([]);
    } finally {
      ws.closeAll();
    }
  });

  it('calls onOpen, onMessage and onClose on the handlers object, so `this` keeps working', async () => {
    const seen: string[] = [];
    const handlers = {
      label: 'route',
      onOpen(this: { label: string }) {
        seen.push(`open:${this.label}`);
      },
      onMessage(this: { label: string }) {
        seen.push(`message:${this.label}`);
      },
      onClose(this: { label: string }) {
        seen.push(`close:${this.label}`);
      },
    };
    const ws = service();
    ws.route('/ws', handlers);
    const sink = await accept(ws);
    sink.onOpen(createFakeTransport());
    sink.onMessage('x');
    sink.onClose({ code: 1000, reason: '' });
    try {
      expect(seen).toEqual(['open:route', 'message:route', 'close:route']);
    } finally {
      ws.closeAll();
    }
  });

  it('calls an event handler on the record it was declared on, so `this` keeps working', async () => {
    // Every member of an events record is a handler; one may call another
    // through `this`.
    const gateway = {
      user(): string {
        return 'ada';
      },
      whoami(this: { user(): string }): Promise<{ user: string }> {
        return Promise.resolve({ user: this.user() });
      },
    };
    const ws = service();
    ws.route('/ws', { events: gateway });
    const sink = await accept(ws);
    const transport = createFakeTransport();
    sink.onOpen(transport);
    sink.onMessage('{"event":"whoami","id":"1"}');
    await settled();
    try {
      expect(transport.sent).toEqual(['{"id":"1","data":{"user":"ada"}}']);
    } finally {
      ws.closeAll();
    }
  });

  it('calls onError on the handlers object, so `this` keeps working', async () => {
    const seen: string[] = [];
    const handlers = {
      label: 'route',
      onMessage(this: { label: string }) {
        seen.push(this.label);
        throw new Error('x');
      },
      onError(this: { label: string }) {
        seen.push(`error:${this.label}`);
      },
    };
    const ws = new WebSocketService(
      createFakeRuntime(),
      resolveOptions(),
      true,
      createFakeLogger(),
    );
    ws.route('/ws', handlers);
    const sink = await accept(ws);
    sink.onOpen(createFakeTransport());
    sink.onMessage('x');
    try {
      expect(seen).toEqual(['route', 'error:route']);
    } finally {
      ws.closeAll();
    }
  });
});

describe('scalingNotice', () => {
  it("refuses 'false' given as text when the plugin is called, and accepts the boolean", () => {
    expect(() => WebSocketPlugin({ scalingNotice: 'false' as never })).toThrow(
      new TypeError(
        "websocket-plugin: 'scalingNotice' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.",
      ),
    );
    expect(() => WebSocketPlugin({ scalingNotice: false })).not.toThrow();
    expect(() => WebSocketPlugin({ heartbeatPayload: '' })).not.toThrow();
    expect(() => WebSocketPlugin({ heartbeatPayload: null as never })).toThrow(TypeError);
  });

  it('registers a route declared through the plugin in a kernel application', async () => {
    const app = await createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin({ routes: [{ path: '/ws', handlers: {} }] })],
    });
    await app.start();
    try {
      const ws = (app as IKernelApplication).services.get<WebSocketService>(
        CAPABILITIES.WEBSOCKET as string,
      );
      expect(ws.routeCount).toBe(1);
      expect(ws.room('lobby').name).toBe('lobby');
      expect(ws.roomCount).toBe(1);
    } finally {
      await app.stop();
    }
  });
});

/** Calls that take an options object, given the value in its place. */
const objectReaders: Readonly<Record<string, (value: never) => unknown>> = {
  WebSocketPlugin: (value) => WebSocketPlugin(value),
  'route handlers': (value) => resolveRoute('/ws', value),
  'route options': (value) => resolveRoute('/ws', {}, value),
};

describe.each(Object.keys(objectReaders))('%s: the options object', (name) => {
  it.each(refusedValues('object'))('refuses $label', ({ label, make }) => {
    // Left out means the defaults, where the argument is optional.
    if (label === 'undefined') return;
    const value = make() as never;
    void Promise.resolve(value).catch(() => {});
    expect(() => objectReaders[name]!(value)).toThrow(/must be an? /);
  });

  it('accepts a class instance', () => {
    class Empty {}
    expect(() => objectReaders[name]!(new Empty() as never)).not.toThrow();
  });
});
