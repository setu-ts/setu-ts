/** Structural node-redis bridge for the seven Redis consumers. @module */
import { observeCallback, optionChecks } from '../checks.ts';
import { deadlineRangeError, withDeadline } from '../health/deadline.ts';
import { markCreatedByFactory } from './client-ownership.ts';
import { normalizeResp3 } from './resp3.ts';

/**
 * Single-node node-redis client surface used by {@link fromNodeRedis}.
 * No Redis package is loaded by this contract or its adapter.
 * @since 0.11.0
 */
export type NodeRedisClientLike = {
  /** Whether a connection is open or reconnecting. */
  readonly isOpen: boolean;
  /** Whether commands can currently reach Redis. */
  readonly isReady: boolean;
  /** Opens the client. */
  connect(): Promise<unknown>;
  /** Sends raw command arguments without node-redis's typed reply transforms. */
  sendCommand(args: readonly string[]): Promise<unknown>;
  /** Drains pending commands and closes the connection. */
  close(): Promise<unknown> | void;
  /** Immediately closes the connection. */
  destroy(): unknown;
  /** Registers an emitter listener. */
  on(
    event: string,
    listener: ((error: unknown) => void) | ((channel: string, message: string) => void),
  ): unknown;
  /** Removes an emitter listener. */
  off(
    event: string,
    listener: ((error: unknown) => void) | ((channel: string, message: string) => void),
  ): unknown;
  /** Subscribes using node-redis's message-first callback. */
  subscribe(
    channel: string,
    listener: (message: string, channel: string) => void,
  ): Promise<unknown>;
  /** Stops listening to a channel. */
  unsubscribe(channel: string): Promise<unknown>;
  /**
   * Creates another client with the same options, for a second connection.
   * @since 0.15.0
   */
  duplicate?(): NodeRedisClientLike;
};

/**
 * Creates the node-redis client when {@link fromNodeRedis}'s adapter first connects.
 *
 * Passing a factory that imports `redis` inside it defers loading node-redis
 * until the first command: an OpenTelemetry instrumentation patches
 * `@redis/client` as Node loads it, so a client created at module load, before
 * `TelemetryPlugin` registers, is never traced.
 *
 * A consumer that needs a second connection calls the factory again, so it must
 * return a new client each time.
 * @since 0.11.0
 */
export type NodeRedisClientFactory = () => NodeRedisClientLike | Promise<NodeRedisClientLike>;

/**
 * Bounds and error reporting for {@link fromNodeRedis}.
 * @since 0.11.0
 */
export type NodeRedisAdapterOptions = {
  /** Per-call bound, including connect and close. Default 15000 ms; 0 disables it. */
  readonly commandTimeoutMs?: number;
  /** Receives client error events; an absent callback leaves the required listener silent. */
  readonly onError?: (error: unknown) => void;
};

type Argument = string | number | undefined | readonly (string | number)[];
type MessageListener = (channel: string, message: string) => void;

/** The ioredis-shaped facade returned by {@link fromNodeRedis}. @since 0.11.0 */
export type NodeRedisAdapter = RedisAdapter;

/**
 * Wraps a single-node node-redis client for every Setu-TS Redis client option.
 * Commands connect lazily and normalize RESP3 maps into ioredis's raw arrays.
 * Each call is bounded independently; a timed-out command may still run on Redis.
 * The bound must exceed a streams consumer's blocking read duration.
 * The adapter has `duplicate()`, which streams subscriptions read on, when it
 * was given a factory or a client that has `duplicate()` itself.
 *
 * A plugin never closes an adapter around a client you created, so it can be
 * shared; close that client yourself. An adapter built from a factory is closed
 * by the plugin it is given to.
 *
 * @param client - An application-created single-node client (RESP3 or RESP2), or a
 * factory that creates one on the first connect (see {@link NodeRedisClientFactory})
 * @param options - Command bound and optional client error callback
 * @returns One adapter; use a separate wrapped duplicate for pub/sub
 * @throws {RangeError} If commandTimeoutMs is outside the finite timer range
 * @example
 * ```typescript
 * const client = fromNodeRedis(createClient({ url }), { commandTimeoutMs: 1000 });
 * await client.set('key', 'value', 'EX', 60);
 * await client.quit();
 *
 * // Loaded on first use, so an instrumentation registered by then traces it.
 * const traced = fromNodeRedis(async () => (await import('redis')).createClient({ url }));
 * ```
 * @since 0.11.0
 */
export function fromNodeRedis(
  client: NodeRedisClientLike | NodeRedisClientFactory,
  options: NodeRedisAdapterOptions = {},
): NodeRedisAdapter {
  return new RedisAdapter(client, options);
}

/** Refuses a client a factory has already returned: a second connection needs its own. */
function freshClients(factory: NodeRedisClientFactory): NodeRedisClientFactory {
  const issued = new WeakSet<NodeRedisClientLike>();
  return async () => {
    const client = await factory();
    if (issued.has(client)) {
      throw new TypeError(
        'fromNodeRedis: the client factory returned the same client twice; it must create a new ' +
          'client on each call, because each call is for another connection',
      );
    }
    issued.add(client);
    return client;
  };
}

class RedisAdapter {
  #client: NodeRedisClientLike | undefined;
  readonly #factory: NodeRedisClientFactory | undefined;
  #creating: Promise<NodeRedisClientLike> | undefined;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #timeoutMs: number;
  readonly #listeners = new Set<MessageListener>();
  /** Emitter listeners registered before a factory's client exists. */
  readonly #pending: (readonly [string, MessageListener])[] = [];
  #connecting: Promise<void> | undefined;
  #quitting: Promise<void> | undefined;
  #ended = false;
  /** True once `client.connect()` has resolved: first-connect rejection stops applying. */
  #everReady = false;
  /** Settle signal for the first `'error'` emitted before the client is ready. */
  #firstConnectError: Promise<unknown> | undefined;
  #firstConnectErrorResolve: ((error: unknown) => void) | undefined;
  /**
   * ONE dispatcher for every subscription: node-redis keeps a channel's
   * listeners in a Set, so re-subscribing a channel with the same function is a
   * no-op, as a repeated ioredis SUBSCRIBE is. A fresh closure per call would
   * deliver every message once per subscribe.
   */
  readonly #dispatch = (message: string, channel: string): void => {
    for (const listener of this.#listeners) {
      const result = listener(channel, message);
      observeCallback(
        () => result,
        () => undefined,
      );
    }
  };

  /**
   * Wraps another connection to the same server with the same options. Absent
   * when the client given to {@link fromNodeRedis} cannot make one.
   * @returns A separate adapter, not connected yet
   * @since 0.15.0
   */
  readonly duplicate?: () => NodeRedisAdapter;

  constructor(
    client: NodeRedisClientLike | NodeRedisClientFactory,
    options: NodeRedisAdapterOptions,
    /** Set for a duplicate, whose factory already refuses a repeated client. */
    factoryIsFresh = false,
  ) {
    this.#timeoutMs = options.commandTimeoutMs === undefined ? 15_000 : options.commandTimeoutMs;
    const refusal = deadlineRangeError('commandTimeoutMs', this.#timeoutMs);
    if (refusal !== null) throw refusal;
    this.#onError = optionChecks('common').func('onError', options.onError);
    if (typeof client === 'function') {
      const factory = factoryIsFresh ? client : freshClients(client);
      this.#factory = factory;
      markCreatedByFactory(this);
      this.duplicate = () => new RedisAdapter(factory, options, true);
    } else {
      this.#adopt(client);
      if (typeof client.duplicate === 'function') {
        this.duplicate = () => new RedisAdapter(client.duplicate!(), options);
      }
    }
  }

  /** Takes a created client: its error listener, then any listener registered before it existed. */
  #adopt(client: NodeRedisClientLike): NodeRedisClientLike {
    this.#client = client;
    // node-redis rethrows an unlistened 'error' event, so a listener is always
    // attached; a throwing onError must not throw out of the client's emit.
    // (M131a X88-3) a first-connect error also rejects the pending connect()
    // at once, naming the cause, as ioredis's first connect does; once the
    // client has been ready, errors are reconnection reporting only.
    client.on('error', (error: unknown) => {
      if (!this.#everReady && this.#firstConnectErrorResolve !== undefined) {
        this.#firstConnectErrorResolve(error);
      }
      observeCallback(
        () => this.#onError?.(error),
        () => undefined,
      );
    });
    for (const [event, listener] of this.#pending.splice(0)) client.on(event, listener);
    return client;
  }

  /** The client, created by the factory on first need; a failed creation is retried next time. */
  #obtain(): Promise<NodeRedisClientLike> {
    if (this.#client !== undefined) return Promise.resolve(this.#client);
    this.#creating ??= Promise.resolve()
      .then(() => this.#factory!())
      .then(
        (client) => this.#adopt(client),
        (error: unknown) => {
          this.#creating = undefined;
          throw error;
        },
      );
    return this.#creating;
  }

  /**
   * The connection state in ioredis's vocabulary. A client that was ready once
   * and is not now reads `reconnecting` (M131a V11-10): the queue's health
   * probe treats that as an outage, and a client still making its first
   * connection (`connecting`) as not yet known.
   */
  get status(): string {
    if (this.#ended) return 'end';
    if (this.#client?.isReady === true) return 'ready';
    if (this.#client?.isOpen === true || this.#connecting !== undefined) {
      return this.#everReady ? 'reconnecting' : 'connecting';
    }
    return this.#everReady ? 'reconnecting' : 'wait';
  }

  #bound<T>(run: () => Promise<T>): Promise<T> {
    return withDeadline(run, {
      timeoutMs: this.#timeoutMs,
      onTimeout: () => new Error('Command timed out'),
    });
  }

  connect(): Promise<void> {
    if (this.#ended) return Promise.reject(new Error('The client is closed'));
    if (this.#connecting !== undefined) return this.#connecting;
    if (this.#client?.isOpen === true) return Promise.resolve();
    // (M131a X88-3) a first-connect error event settles the connect at once,
    // naming the cause, instead of waiting for the 15 s command bound to
    // read "Command timed out". The listener is attached in #adopt, before
    // client.connect() runs, so no error is missed.
    this.#firstConnectError = new Promise((resolve) => {
      this.#firstConnectErrorResolve = resolve;
    });
    const firstError = this.#firstConnectError;
    this.#connecting = this.#bound(async () => {
      // `run` starts a microtask later, and a factory awaits its import: a quit()
      // in between must not open a socket.
      if (this.#ended) throw new Error('The client is closed');
      const client = await this.#obtain();
      if (this.#ended) throw new Error('The client is closed');
      const inner = client.connect();
      // If the error event wins the race, node-redis keeps reconnecting and
      // inner can still resolve once Redis comes up: record readiness then, or
      // a later outage would read `connecting` instead of `reconnecting` and the
      // queue probe would ping it (CodeRabbit #543). A late rejection is
      // swallowed; the race still sees it when the event never fires.
      inner.then(
        () => {
          this.#everReady = true;
        },
        () => {},
      );
      await Promise.race([
        inner,
        firstError.then((error: unknown) => {
          const cause = error instanceof Error ? error : new Error(String(error));
          throw new Error(`Redis connection failed: ${cause.message}`, { cause });
        }),
      ]);
      this.#everReady = true;
    }).finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  #command<T>(command: string, args: readonly Argument[]): Promise<T> {
    return this.#bound(async () => {
      await this.connect();
      const flattened = args.flatMap((arg) =>
        arg === undefined ? [] : typeof arg === 'object' ? arg.map(String) : [String(arg)],
      );
      const reply = await this.#client!.sendCommand([command, ...flattened]);
      // Facade return types describe Redis's command contract, as for ioredis.
      return normalizeResp3(reply, command) as T;
    });
  }

  quit(): Promise<void> {
    if (this.#quitting !== undefined) return this.#quitting;
    this.#ended = true;
    const connecting = this.#connecting;
    this.#quitting = this.#bound(async () => {
      // A connect already in flight settles first, so the socket it opens is the
      // one closed here; its failure is not the quit's.
      if (connecting !== undefined) await connecting.catch(() => undefined);
      if (this.#client?.isOpen !== true) return;
      await this.#client.close();
    }).catch((error: unknown) => {
      this.#destroy();
      if (!(error instanceof Error && error.message === 'Command timed out')) throw error;
    });
    return this.#quitting;
  }

  disconnect(): void {
    this.#ended = true;
    this.#destroy();
  }

  /**
   * Destroys the client, best effort: node-redis 5 throws `ClientClosedError`
   * from `destroy()` on a client that is already closed (6 returns), and the
   * backplane's close path calls `disconnect()` after `quit()`.
   */
  #destroy(): void {
    try {
      this.#client?.destroy();
    } catch {
      // Already closed: nothing left to tear down.
    }
  }

  subscribe(channel: string): Promise<unknown> {
    return this.#bound(async () => {
      await this.connect();
      return this.#client!.subscribe(channel, this.#dispatch);
    });
  }

  unsubscribe(channel: string): Promise<unknown> {
    return this.#bound(async () => {
      await this.connect();
      return this.#client!.unsubscribe(channel);
    });
  }

  on(event: string, listener: MessageListener): void {
    if (event === 'message') this.#listeners.add(listener);
    else if (this.#client !== undefined) this.#client.on(event, listener);
    else this.#pending.push([event, listener]);
  }

  off(event: string, listener: MessageListener): void {
    if (event === 'message') this.#listeners.delete(listener);
    else if (this.#client !== undefined) this.#client.off(event, listener);
    else {
      const index = this.#pending.findIndex(([e, l]) => e === event && l === listener);
      if (index >= 0) this.#pending.splice(index, 1);
    }
  }

  /** Sends GET with ioredis positional arguments. */
  get(...args: Argument[]): Promise<string | null> {
    return this.#command('GET', args);
  }

  /** Sends SET with ioredis positional arguments. */
  set(...args: Argument[]): Promise<string | null> {
    return this.#command('SET', args);
  }

  /** Sends DEL with ioredis positional arguments. */
  del(...args: Argument[]): Promise<number> {
    return this.#command('DEL', args);
  }

  /** Sends EXISTS with ioredis positional arguments. */
  exists(...args: Argument[]): Promise<number> {
    return this.#command('EXISTS', args);
  }

  /** Sends PING with ioredis positional arguments. */
  ping(...args: Argument[]): Promise<string> {
    return this.#command('PING', args);
  }

  /** Sends SCAN with ioredis positional arguments. */
  scan(...args: Argument[]): Promise<[string, string[]]> {
    return this.#command('SCAN', args);
  }

  /** Sends ZADD with ioredis positional arguments. */
  zadd(...args: Argument[]): Promise<number> {
    return this.#command('ZADD', args);
  }

  /** Sends ZRANGEBYSCORE with ioredis positional arguments. */
  zrangebyscore(...args: Argument[]): Promise<string[]> {
    return this.#command('ZRANGEBYSCORE', args);
  }

  /** Sends ZREM with ioredis positional arguments. */
  zrem(...args: Argument[]): Promise<number> {
    return this.#command('ZREM', args);
  }

  /** Sends HSET with ioredis positional arguments. */
  hset(...args: Argument[]): Promise<number> {
    return this.#command('HSET', args);
  }

  /** Sends HGET with ioredis positional arguments. */
  hget(...args: Argument[]): Promise<string | null> {
    return this.#command('HGET', args);
  }

  /** Sends HDEL with ioredis positional arguments. */
  hdel(...args: Argument[]): Promise<number> {
    return this.#command('HDEL', args);
  }

  /** Sends ZCARD with ioredis positional arguments. */
  zcard(...args: Argument[]): Promise<number> {
    return this.#command('ZCARD', args);
  }

  /** Sends EXPIRE with ioredis positional arguments. */
  expire(...args: Argument[]): Promise<number> {
    return this.#command('EXPIRE', args);
  }

  /** Sends EVAL with ioredis positional arguments. */
  readonly eval = (...args: Argument[]): Promise<unknown> => this.#command('EVAL', args);

  /** Sends XADD with ioredis positional arguments. */
  xadd(...args: Argument[]): Promise<string> {
    return this.#command('XADD', args);
  }

  /** Sends XGROUP with ioredis positional arguments. */
  xgroup(...args: Argument[]): Promise<string | number> {
    return this.#command('XGROUP', args);
  }

  /** Sends XREADGROUP with ioredis positional arguments. */
  xreadgroup(...args: Argument[]): Promise<unknown[][] | null> {
    return this.#command('XREADGROUP', args);
  }

  /**
   * Reads stream entries without a consumer group.
   * @param args - Positional XREAD arguments
   * @returns Stream and entry pairs, or null after an empty blocking read
   * @throws {Error} When connecting or the command fails
   * @since 0.14.0
   */
  xread(...args: Argument[]): Promise<unknown[][] | null> {
    return this.#command('XREAD', args);
  }

  /**
   * Reads stream entries in reverse ID order.
   * @param args - Positional XREVRANGE arguments
   * @returns Entry IDs and field/value arrays
   * @throws {Error} When connecting or the command fails
   * @since 0.14.0
   */
  xrevrange(...args: Argument[]): Promise<Array<[string, string[]]>> {
    return this.#command('XREVRANGE', args);
  }

  /** Sends XPENDING with ioredis positional arguments. */
  xpending(...args: Argument[]): Promise<Array<[string, string, number, number]>> {
    return this.#command('XPENDING', args);
  }

  /** Sends XCLAIM with ioredis positional arguments. */
  xclaim(...args: Argument[]): Promise<Array<[string, string[]] | null>> {
    return this.#command('XCLAIM', args);
  }

  /** Sends XINFO with ioredis positional arguments. */
  xinfo(...args: Argument[]): Promise<unknown[][]> {
    return this.#command('XINFO', args);
  }

  /** Sends XACK with ioredis positional arguments. */
  xack(...args: Argument[]): Promise<number> {
    return this.#command('XACK', args);
  }

  /** Sends PUBLISH with ioredis positional arguments. */
  publish(...args: Argument[]): Promise<number> {
    return this.#command('PUBLISH', args);
  }

  /** Sends INCR with ioredis positional arguments. */
  incr(...args: Argument[]): Promise<number> {
    return this.#command('INCR', args);
  }

  /** Sends PEXPIRE with ioredis positional arguments. */
  pexpire(...args: Argument[]): Promise<number> {
    return this.#command('PEXPIRE', args);
  }

  /** Sends PTTL with ioredis positional arguments. */
  pttl(...args: Argument[]): Promise<number> {
    return this.#command('PTTL', args);
  }

  /** Sends an arbitrary raw Redis command with the same normalization and bound. */
  call(command: string, ...args: Argument[]): Promise<unknown> {
    return this.#command(command.toUpperCase(), args);
  }
}
