/**
 * Fake NATS client for testing NatsBroker.
 *
 * Records all method calls and simulates NATS JetStream behavior.
 */
export interface FakeNatsOptions {
  /**
   * Existing streams WITH their configs (M149 D7 R7): `streams.info` resolves
   * to `{ name, config }`, which is how the broker reads an existing stream's
   * schedule support once. Absent names default to the plain `{ name }` shape
   * a minimal fake answers with.
   */
  existingStreamConfigs?: ReadonlyArray<{
    name: string;
    subjects: string[];
    allow_msg_schedules?: boolean;
  }>;
  /** Whether to reject on connect. */
  rejectConnect?: boolean;
  /** Pre-seeded messages for consume callbacks. */
  seededMessages?: Array<{
    subject: string;
    data: string;
    seq: number;
    /**
     * Delivery timestamp in epoch NANOSECONDS — the field a real nats 2.29
     * `ConsumerMsg.info` carries (`timestampNanos`), which the pre-M90d fake
     * mis-modeled as a `timestamp` string and so hid the Invalid Date defect.
     */
    timestampNanos: number;
    headers?: { keys(): Iterable<string>; get(key: string): string | undefined };
  }>;
  /** Whether streams.info should throw a generic error (not 'stream not found'). */
  rejectStreamInfo?: boolean;
  /**
   * Whether `jetstreamManager()` itself rejects — a server without JetStream
   * (X28-3). Real nats rejects the probe with a raw `503`.
   */
  rejectJetstreamManager?: boolean;
  /**
   * How `js.publish` fails, if at all. A real nats 2.29 `js.publish` returns a
   * promise of the server's PubAck; a subject no stream captures REJECTS it
   * with `NatsError` `{ code: '503', message: '503' }`, and a paused server
   * with `TIMEOUT` after 5 s (both measured). The pre-fix fake returned `void`,
   * which is what hid an unawaited acknowledgement.
   */
  publishFailure?: 'no-stream' | 'timeout';
  /** Whether `streams.add` rejects (a restrictive stream policy, X28-3). */
  rejectStreamAdd?: boolean;
  /**
   * When set, `streams.add` RESOLVES with a StreamInfo carrying THIS config
   * (M149 D7 defect 2): it simulates a server that created a stream whose
   * config differs from the request — e.g. one that ignored
   * `allow_msg_schedules`. The broker must derive schedule support from what
   * the server actually created, never from what it asked for. Absent, `add`
   * resolves the bare `{ name }` shape so the broker falls back to `info`.
   */
  streamAddResult?: { subjects: string[]; allow_msg_schedules?: boolean };
  /**
   * How `close()` fails, if at all.
   *
   * A failed startup releases the connection it opened, and that release must
   * never replace the startup error the caller is waiting on — neither by
   * throwing over it nor by surfacing as an unhandled rejection.
   */
  closeFailure?: 'throw' | 'reject';
  /**
   * Streams that already exist on the server. Defaults to `['MESSAGING']` —
   * the common real-world shape X28-2 records: every working NATS
   * installation declares its stream out of band, so the default models a
   * working server. Pass `existingStreams: []` to model a fresh server where
   * the broker's stream-creation path runs.
   */
  existingStreams?: readonly string[];
  /**
   * Durable consumers already on the server (M101b) — what another process,
   * or an earlier release, created. Seeds `consumers.info` and the
   * "already exists" comparison.
   */
  existingConsumers?: ReadonlyArray<{ stream: string; config: FakeConsumerConfig }>;
}

/** The consumer config fields the fake stores and compares (M101b). */
export interface FakeConsumerConfig {
  name: string;
  durable_name?: string;
  filter_subject?: string;
  ack_policy?: string;
  deliver_policy?: string;
  inactive_threshold?: number;
  metadata?: Record<string, string>;
}

/**
 * The characters nats 2.29's `minValidation` refuses in a consumer name
 * (`jetstream/jsutil.js`), copied so the fake refuses what the real client
 * refuses BEFORE the wire. The pre-M101b fake accepted any name, which is how
 * a dotted reply-inbox queue shipped as a consumer name (V8-6).
 */
const REFUSED_NAME_CHARACTERS = ['.', '*', '>', '/', '\\', ' ', '\t', '\n', '\r'];

/** Mirrors the real client's refusal message for a bad name. */
function validateConsumerName(context: 'durable' | 'name', name: string | undefined): void {
  if (name === undefined || name === '') return;
  for (const character of REFUSED_NAME_CHARACTERS) {
    if (name.includes(character)) {
      const message = `invalid ${context} name - ${context} name cannot contain '${character}'`;
      throw new Error(
        context === 'name' ? `consumer 'name' cannot contain '${character}'` : message,
      );
    }
  }
}

/** The config fields a real server compares (an identical create is idempotent). */
function sameConsumerConfig(a: FakeConsumerConfig, b: FakeConsumerConfig): boolean {
  return (
    a.durable_name === b.durable_name &&
    a.filter_subject === b.filter_subject &&
    JSON.stringify(a.metadata ?? {}) === JSON.stringify(b.metadata ?? {})
  );
}

/**
 * Fake JetStream message.
 */
export class FakeNatsMessage {
  #data: Uint8Array;
  #seq: number;
  #timestampNanos: number;
  #subject: string;
  #headers: unknown;
  #acked = false;
  #naked = false;
  #ended = false;

  constructor(
    data: string,
    seq: number,
    timestampNanos: number,
    subject: string,
    headers?: { keys(): Iterable<string>; get(key: string): string | undefined },
  ) {
    this.#data = new TextEncoder().encode(data);
    this.#seq = seq;
    this.#timestampNanos = timestampNanos;
    this.#subject = subject;
    this.#headers = headers;
  }

  get data(): Uint8Array {
    return this.#data;
  }

  get seq(): number {
    return this.#seq;
  }

  get subject(): string {
    return this.#subject;
  }

  /** Matches the real `ConsumerMsg.info`: `timestampNanos`, not `timestamp`. */
  get info(): { timestampNanos: number; deliveryCount: number } {
    return { timestampNanos: this.#timestampNanos, deliveryCount: 1 };
  }

  get headers(): unknown {
    return this.#headers;
  }

  ack(): void {
    this.#acked = true;
  }

  nak(): void {
    this.#naked = true;
  }

  working(): void {}

  term(): void {
    this.#ended = true;
  }

  /** Whether the message was ended without another delivery. */
  isEnded(): boolean {
    return this.#ended;
  }

  /** Whether the message was acknowledged. */
  isAcked(): boolean {
    return this.#acked;
  }

  /** Whether the message was nacked. */
  isNaked(): boolean {
    return this.#naked;
  }
}

/**
 * One `fetch` page of a fake pull consumer (M149 D8): an async-iterable of
 * deliveries the test drained, released by `close`.
 */
export interface FakeNatsFetchHandle {
  [Symbol.asyncIterator](): AsyncIterator<FakeNatsMessage>;
  close(): Promise<void>;
}

/**
 * Fake NATS JetStream consumer.
 */
export class FakeNatsConsumer {
  #callback: ((message: FakeNatsMessage) => void) | undefined;
  /** Parked fetch waiters, released by `queueFetch` or a handle `close`. */
  #fetchWaiters = new Set<() => void>();
  /** `fetch` calls this consumer received, for call assertions. */
  #fetchCalls: Array<{ method: string; args: unknown[] }> = [];
  /** Delivers a new frame to this running consumer, as the server would. */
  push(message: FakeNatsMessage): void {
    if (!this.#stopped) this.#callback?.(message);
  }
  #messages: FakeNatsMessage[];
  #filterSubject: string | undefined;
  #stopped = false;
  #failStop = false;
  #status = Promise.withResolvers<IteratorResult<{ type: string }>>();

  emitStatus(type: string): void {
    this.#status.resolve({ done: false, value: { type } });
  }

  constructor(messages: FakeNatsMessage[], filterSubject?: string) {
    this.#messages = messages;
    this.#filterSubject = filterSubject;
  }

  /**
   * Corrected (M90d review): the real `Consumer.consume` is
   * `(opts?) => Promise<ConsumerMessages>`, and this fake returned the handle
   * SYNCHRONOUSLY. That is what hid the broker storing an un-awaited promise
   * as its subscription, so `unsubscribe()` called `stop()` on a `Promise` and
   * the consumer stayed active. The real `Consumer` also has NO `stop()` —
   * `stop()` is a `ConsumerMessages` member — so this fake no longer offers
   * one either, and a caller stopping the wrong object fails loudly.
   */
  consume(options: {
    callback: (msg: FakeNatsMessage) => void;
  }): Promise<{ stop(): void; status(): Promise<AsyncIterable<{ type: string }>> }> {
    this.#callback = options.callback;
    // Deliver messages using the callback from options, filtered by subject if filterSubject is set
    for (const msg of this.#messages) {
      if (!this.#stopped) {
        // If filterSubject is set, only deliver messages matching the filter
        if (this.#filterSubject === undefined || msg.subject === this.#filterSubject) {
          options.callback(msg);
        }
      }
    }
    return Promise.resolve({
      status: () =>
        Promise.resolve({
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              const event = await this.#status.promise;
              this.#status = Promise.withResolvers<IteratorResult<{ type: string }>>();
              return event;
            },
            return: () => Promise.resolve({ done: true, value: undefined }),
          }),
        }),
      stop: (): void => {
        if (this.#failStop) {
          throw new Error('stop refused');
        }
        this.#stopped = true;
        this.#status.resolve({ done: true, value: undefined });
      },
    });
  }

  /** Whether a `stop()` on the handle this consumer produced has run. */
  isStopped(): boolean {
    return this.#stopped;
  }

  /**
   * Makes the next `stop()` on this consumer's handle throw.
   *
   * Shutdown stops each consumer in turn and swallows individual failures;
   * this is what lets a test prove one refusal does not strand the rest.
   */
  failNextStop(): void {
    this.#failStop = true;
  }

  /** All `fetch` calls this consumer received, in order (M149 D8). */
  get fetchCalls(): ReadonlyArray<{ method: string; args: unknown[] }> {
    return [...this.#fetchCalls];
  }

  /**
   * The pull-consumer `fetch` (M149 D8): hands back one page of up to
   * `max_messages` deliveries as an async-iterable handle, DRAINING them from
   * this consumer's queue — a second fetch gets what is left, exactly as the
   * real server keeps pending deliveries for the next fetch.
   *
   * The real handle WAITS up to `expires` for the FIRST delivery, then yields
   * whatever is available and ends the page when the queue drains (or
   * `max_messages` is reached). This fake models that two-phase wait with
   * parked waiters instead of a timer:
   *
   * - a COLD fetch (nothing yielded yet) that finds the queue empty parks
   *   until {@linkcode queueFetch} delivers a message or {@linkcode close}
   *   releases the handle — so an empty stream neither spins in microtasks
   *   nor needs real time;
   * - a WARM fetch (already yielded this page's messages) that finds the
   *   queue empty ENDS the page — the `expires` wait elapsed after the last
   *   delivery — so a partial page settles instead of parking forever.
   *
   * `expires` is recorded for call assertions, and one below 1000 is refused
   * the way nats 2.29.3 refuses it: `PullConsumerMessagesImpl`'s constructor
   * throws SYNCHRONOUSLY ("expires should be at least 1000ms"), since the
   * real `fetch()` is not async.
   */
  fetch(options: { max_messages: number; expires: number }): Promise<FakeNatsFetchHandle> {
    this.#fetchCalls.push({ method: 'fetch', args: [options] });
    if (options.expires < 1000) {
      throw new Error('expires should be at least 1000ms');
    }
    const queue = this.#messages;
    const waiters = this.#fetchWaiters;
    let closed = false;
    const handle: FakeNatsFetchHandle = {
      [Symbol.asyncIterator](): AsyncIterator<FakeNatsMessage> {
        let page: FakeNatsMessage[] = [];
        let index = 0;
        // Whether this handle has yielded anything yet: a COLD handle parks on
        // an empty queue (the first-delivery wait), a WARM one ends (the
        // `expires` wait elapsed after its last delivery).
        let yielded = false;
        // Deliveries this page handed out: like the real fetch, a page ends
        // once `max_messages` were delivered, even with more queued (measured
        // against nats-server 2.14: a full page ends without waiting).
        let count = 0;
        return {
          next(): Promise<IteratorResult<FakeNatsMessage>> {
            if (closed) return Promise.resolve({ done: true, value: undefined });
            if (index < page.length) {
              yielded = true;
              count++;
              return Promise.resolve({ done: false, value: page[index++]! });
            }
            if (count >= options.max_messages) {
              return Promise.resolve({ done: true, value: undefined });
            }
            const batch = queue.splice(0, options.max_messages - count);
            if (batch.length > 0) {
              page = batch;
              index = 0;
              yielded = true;
              count++;
              return Promise.resolve({ done: false, value: page[index++]! });
            }
            if (closed) return Promise.resolve({ done: true, value: undefined });
            if (yielded) {
              // Warm and drained: the page is over, exactly as the real handle
              // ends once its `expires` wait elapses after the last message.
              return Promise.resolve({ done: true, value: undefined });
            }
            // Cold and empty: park until a message is queued or the handle
            // closes. The waiter re-splices (never carries the message
            // itself), so a queued message is delivered exactly once.
            return new Promise<IteratorResult<FakeNatsMessage>>((resolve) => {
              const waiter = (): void => {
                waiters.delete(waiter);
                if (closed) {
                  resolve({ done: true, value: undefined });
                  return;
                }
                const waited = queue.splice(0, options.max_messages - count);
                if (waited.length === 0) {
                  resolve({ done: true, value: undefined });
                  return;
                }
                page = waited;
                index = 0;
                yielded = true;
                count++;
                resolve({ done: false, value: page[index++]! });
              };
              waiters.add(waiter);
            });
          },
          return(): Promise<IteratorResult<FakeNatsMessage>> {
            closed = true;
            for (const waiter of [...waiters]) waiter();
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
      close(): Promise<void> {
        closed = true;
        for (const waiter of [...waiters]) waiter();
        return Promise.resolve();
      },
    };
    return Promise.resolve(handle);
  }

  /**
   * Queues one message for the next `fetch` page (M149 D8), waking a parked
   * fetch waiter when one exists — the test driving the server's delivery.
   */
  queueFetch(message: FakeNatsMessage): void {
    this.#messages.push(message);
    const waiter = this.#fetchWaiters.values().next().value;
    if (waiter !== undefined) waiter();
  }
}

/**
 * Fake NATS JetStream manager.
 */
export class FakeNatsJetStreamManager {
  #streams: Set<string>;
  /**
   * Stream configs the fake knows (M149 D7 R7): seeded from
   * `existingStreamConfigs` and recorded by `streams.add`, so `streams.info`
   * resolves the `{ name, config }` shape the broker reads schedule support
   * from. A stream the fake does not know a config for answers the plain
   * `{ name }` shape.
   */
  #streamConfigs = new Map<string, { subjects: string[]; allow_msg_schedules?: boolean }>();
  #consumers: Map<string, Set<string>>; // stream -> consumer names
  /** `stream/name` → stored config, for "already exists" and `info` (M101b). */
  #configs = new Map<string, FakeConsumerConfig>();
  #calls: Array<{ method: string; args: unknown[] }>;
  #rejectStreamInfo: boolean;
  #rejectStreamAdd: boolean;
  /** Config `streams.add` resolves with, overriding the bare `{ name }` (M149 D7 defect 2). */
  #streamAddResult: { subjects: string[]; allow_msg_schedules?: boolean } | undefined;

  constructor(
    options: {
      rejectStreamInfo?: boolean;
      rejectStreamAdd?: boolean;
      streamAddResult?: { subjects: string[]; allow_msg_schedules?: boolean };
      existingStreams?: readonly string[];
      existingStreamConfigs?: ReadonlyArray<{
        name: string;
        subjects: string[];
        allow_msg_schedules?: boolean;
      }>;
      existingConsumers?: ReadonlyArray<{ stream: string; config: FakeConsumerConfig }>;
    } = {},
  ) {
    for (const { stream, config } of options.existingConsumers ?? []) {
      this.#configs.set(`${stream}/${config.name}`, config);
    }
    for (const { name, subjects, allow_msg_schedules } of options.existingStreamConfigs ?? []) {
      this.#streamConfigs.set(name, {
        subjects: [...subjects],
        ...(allow_msg_schedules === undefined ? {} : { allow_msg_schedules }),
      });
    }
    // Default `MESSAGING`: the working-server shape X28-2 records — every
    // working NATS installation declares its stream out of band.
    this.#streams = new Set(options.existingStreams ?? ['MESSAGING']);
    this.#consumers = new Map();
    this.#calls = [];
    this.#rejectStreamInfo = options.rejectStreamInfo ?? false;
    this.#rejectStreamAdd = options.rejectStreamAdd ?? false;
    this.#streamAddResult = options.streamAddResult;
  }

  #record(method: string, args: unknown[]): void {
    this.#calls.push({ method, args: [...args] });
  }

  /** All recorded method calls. */
  get calls(): Array<{ method: string; args: unknown[] }> {
    return [...this.#calls];
  }

  streams = {
    info: (
      name: string,
    ): Promise<{
      name: string;
      config?: { subjects: string[]; allow_msg_schedules?: boolean };
    }> => {
      this.#record('streams.info', [name]);
      if (this.#rejectStreamInfo) {
        const err = new Error(`generic error: ${name}`) as Error & { code?: string };
        err.code = 'generic_error';
        return Promise.reject(err);
      }
      if (this.#streams.has(name)) {
        const config = this.#streamConfigs.get(name);
        // exactOptionalPropertyTypes: omit `config` rather than assign undefined.
        return Promise.resolve(config === undefined ? { name } : { name, config: { ...config } });
      }
      const err = new Error(`stream not found: ${name}`) as Error & { code?: string };
      err.code = 'stream_not_found';
      return Promise.reject(err);
    },
    add: (config: {
      name: string;
      subjects: string[];
      allow_msg_schedules?: boolean;
    }): Promise<{ name: string }> => {
      this.#record('streams.add', [config]);
      // Corrected (X28-2): reject what the REAL server refuses. The broker
      // used to send `subjects: ['>']` — a catch-all that NATS answers with
      // exactly this sentence unless the stream carries `no_ack`, and a fake
      // that accepted any config is why the defect shipped and stayed.
      if (config.subjects?.includes('>') && (config as { no_ack?: boolean }).no_ack !== true) {
        return Promise.reject(new Error('capturing all subjects requires no-ack to be true'));
      }
      if (this.#rejectStreamAdd) {
        return Promise.reject(new Error('stream create refused by server policy'));
      }
      this.#streams.add(config.name);
      this.#streamConfigs.set(config.name, {
        subjects: [...config.subjects],
        ...(config.allow_msg_schedules === undefined
          ? {}
          : { allow_msg_schedules: config.allow_msg_schedules }),
      });
      this.#consumers.set(config.name, new Set());
      // Default: the bare `{ name }` shape, so the broker falls back to
      // `streams.info`. A test override makes the server resolve with a created
      // config (M149 D7 defect 2) to drive the add-result path directly.
      return Promise.resolve(
        this.#streamAddResult === undefined
          ? { name: config.name }
          : { name: config.name, config: { ...this.#streamAddResult } },
      );
    },
  };

  consumers = {
    list: (stream: string): AsyncIterable<{ name: string; config: FakeConsumerConfig }> => {
      this.#record('consumers.list', [stream]);
      const entries = [...this.#configs.entries()];
      return {
        async *[Symbol.asyncIterator]() {
          for (const [key, config] of entries) {
            if (key.startsWith(`${stream}/`)) yield { name: config.name, config };
          }
        },
      };
    },
    update: (
      stream: string,
      name: string,
      patch: { inactive_threshold: number },
    ): Promise<unknown> => {
      this.#record('consumers.update', [stream, name, patch]);
      const config = this.#configs.get(`${stream}/${name}`);
      if (config) Object.assign(config, patch);
      return Promise.resolve();
    },
    delete: (stream: string, name: string): Promise<boolean> => {
      this.#record('consumers.delete', [stream, name]);
      return Promise.resolve(this.#configs.delete(`${stream}/${name}`));
    },
    add: (stream: string, config: unknown): Promise<{ name: string }> => {
      this.#record('consumers.add', [stream, config]);
      // The broker creates consumers on the MANAGER and reads them back off
      // the JetStream CLIENT, which resolves `filter_subject` from the shared
      // record. Recording only locally left that lookup empty, so the fake
      // delivered EVERY seeded subject and the subject-filtering assertions
      // passed without exercising a filter at all.
      sharedConsumers.calls.push({ method: 'consumers.add', args: [stream, config] });
      const cfg = config as FakeConsumerConfig;
      // M101b: refuse what the real client refuses before the wire, and what
      // the real server answers for a name already taken by a DIFFERENT
      // config (err_code 10148, probed against nats-server 2.14); an
      // identical config is idempotent there, so it is here.
      try {
        validateConsumerName('durable', cfg.durable_name);
        validateConsumerName('name', cfg.name);
      } catch (err) {
        return Promise.reject(err);
      }
      const existing = this.#configs.get(`${stream}/${cfg.name}`);
      if (existing !== undefined && !sameConsumerConfig(existing, cfg)) {
        const err = new Error('consumer already exists') as Error & {
          api_error?: { code: number; err_code: number; description: string };
        };
        err.api_error = { code: 400, err_code: 10148, description: 'consumer already exists' };
        return Promise.reject(err);
      }
      if (existing === undefined) {
        this.#configs.set(`${stream}/${cfg.name}`, cfg);
      }
      if (!this.#consumers.has(stream)) {
        this.#consumers.set(stream, new Set());
      }
      this.#consumers.get(stream)!.add(cfg.name);
      return Promise.resolve({ name: cfg.name });
    },
    get: (stream: string, consumer: string): Promise<FakeNatsConsumer> => {
      this.#record('consumers.get', [stream, consumer]);
      // Look up the consumer's filter_subject from the recorded add calls
      const addCall = this.calls
        .filter((c) => c.method === 'consumers.add')
        .find((c) => (c.args[1] as { name: string })?.name === consumer);
      const filterSubject = addCall
        ? (addCall.args[1] as { filter_subject?: string }).filter_subject
        : undefined;
      return Promise.resolve(new FakeNatsConsumer([], filterSubject));
    },
    info: (stream: string, name: string): Promise<{ config: FakeConsumerConfig }> => {
      this.#record('consumers.info', [stream, name]);
      const config = this.#configs.get(`${stream}/${name}`);
      if (config === undefined) {
        return Promise.reject(new Error('consumer not found'));
      }
      // The real server adds its own `_nats.*` keys to every consumer's
      // metadata, so a consumer created without any still reports some.
      return Promise.resolve({
        config: { ...config, metadata: { '_nats.ver': '2.14.6', ...(config.metadata ?? {}) } },
      });
    },
  };
}

// Shared consumers object for JetStream to use
const sharedConsumers = {
  calls: [] as Array<{ method: string; args: unknown[] }>,
  add: (stream: string, config: unknown): Promise<{ name: string }> => {
    sharedConsumers.calls.push({ method: 'consumers.add', args: [stream, config] });
    return Promise.resolve({ name: (config as { name: string }).name });
  },
  get: (stream: string, consumer: string): Promise<FakeNatsConsumer> => {
    sharedConsumers.calls.push({ method: 'consumers.get', args: [stream, consumer] });
    return Promise.resolve(new FakeNatsConsumer([]));
  },
};

/**
 * Fake NATS JetStream.
 */
export class FakeNatsJetStream {
  #calls: Array<{ method: string; args: unknown[] }>;
  #seededMessages: Map<string, FakeNatsMessage[]>; // subject -> messages
  #handedOut: FakeNatsConsumer[] = [];
  #publishFailure: FakeNatsOptions['publishFailure'];
  #sequence = 0;

  constructor(
    seedMessages: Array<{
      subject: string;
      data: string;
      seq: number;
      timestampNanos: number;
      headers?: { keys(): Iterable<string>; get(key: string): string | undefined };
    }>,
    publishFailure?: FakeNatsOptions['publishFailure'],
  ) {
    this.#publishFailure = publishFailure;
    this.#calls = [];
    this.#seededMessages = new Map();
    for (const msg of seedMessages) {
      if (!this.#seededMessages.has(msg.subject)) {
        this.#seededMessages.set(msg.subject, []);
      }
      this.#seededMessages
        .get(msg.subject)!
        .push(new FakeNatsMessage(msg.data, msg.seq, msg.timestampNanos, msg.subject, msg.headers));
    }
  }

  #record(method: string, args: unknown[]): void {
    this.#calls.push({ method, args: [...args] });
  }

  /** All recorded method calls. */
  get calls(): Array<{ method: string; args: unknown[] }> {
    return [...this.#calls];
  }

  /**
   * All seeded message instances (the same objects delivered to consumers), so
   * tests can assert their ack/nak state after delivery.
   */
  get deliveredMessages(): FakeNatsMessage[] {
    return [...this.#seededMessages.values()].flat();
  }

  /**
   * Every consumer this JetStream handed to `consumers.get`, in call order.
   *
   * `consumers.get` constructs a fresh consumer per call, so without this a
   * test could not reach the object whose `consume()` handle the broker
   * stored — and could not tell a real `stop()` from the swallowed
   * `TypeError` that stopping the wrong object produces.
   */
  get handedOutConsumers(): readonly FakeNatsConsumer[] {
    return [...this.#handedOut];
  }

  publish(
    subject: string,
    data: Uint8Array,
    options?: unknown,
  ): Promise<{ stream: string; seq: number; duplicate: boolean }> {
    this.#record('publish', options === undefined ? [subject, data] : [subject, data, options]);
    if (this.#publishFailure !== undefined) {
      const code = this.#publishFailure === 'no-stream' ? '503' : 'TIMEOUT';
      return Promise.reject(Object.assign(new Error(code), { name: 'NatsError', code }));
    }
    return Promise.resolve({ stream: 'MESSAGING', seq: ++this.#sequence, duplicate: false });
  }

  consumers: {
    add(stream: string, config: unknown): Promise<{ name: string }>;
    get(stream: string, consumer: string): Promise<FakeNatsConsumer>;
  } = {
    add: (stream: string, config: unknown): Promise<{ name: string }> => {
      this.#record('consumers.add', [stream, config]);
      // Also record to shared for JetStreamManager compatibility
      sharedConsumers.calls.push({ method: 'consumers.add', args: [stream, config] });
      const cfg = config as { name: string };
      return Promise.resolve({ name: cfg.name });
    },
    get: (stream: string, consumer: string): Promise<FakeNatsConsumer> => {
      this.#record('consumers.get', [stream, consumer]);
      // Also record to shared for JetStreamManager compatibility
      sharedConsumers.calls.push({ method: 'consumers.get', args: [stream, consumer] });
      // Look up the consumer's filter_subject from the recorded add calls
      // `sharedConsumers.calls` is module-global and never reset, so an
      // explicit queue name reused by an earlier test could otherwise win.
      // The most recent add is the live one.
      const addCall = [...this.calls, ...sharedConsumers.calls]
        .filter((c) => c.method === 'consumers.add')
        .findLast((c) => (c.args[1] as { name: string })?.name === consumer);
      const filterSubject = addCall
        ? (addCall.args[1] as { filter_subject?: string }).filter_subject
        : undefined;
      // Return consumer with seeded messages, filtered by subject if filterSubject is set
      const messages: FakeNatsMessage[] = [];
      for (const [subject, msgs] of this.#seededMessages.entries()) {
        if (filterSubject === undefined || subject === filterSubject) {
          messages.push(...msgs);
        }
      }
      const handed = new FakeNatsConsumer(messages, filterSubject);
      this.#handedOut.push(handed);
      return Promise.resolve(handed);
    },
  };
}

/**
 * Fake NATS connection for testing.
 */
export class FakeNatsConnection {
  #options: FakeNatsOptions;
  #js: FakeNatsJetStream | null = null;
  #jsm: FakeNatsJetStreamManager | null = null;
  #closed = false;

  constructor(options: FakeNatsOptions = {}) {
    this.#options = options;
  }

  jetstreamManager(): Promise<FakeNatsJetStreamManager> {
    if (this.#closed) {
      return Promise.reject(new Error('Connection closed'));
    }
    // X28-3: a server without JetStream rejects the manager probe itself —
    // the broker must name that (`JetStreamUnavailableError`) rather than
    // leak the raw rejection.
    if (this.#options.rejectJetstreamManager) {
      return Promise.reject(new Error('503'));
    }
    if (!this.#jsm) {
      // exactOptionalPropertyTypes: omit each member rather than assign undefined.
      this.#jsm = new FakeNatsJetStreamManager({
        ...(this.#options.rejectStreamInfo !== undefined
          ? { rejectStreamInfo: this.#options.rejectStreamInfo }
          : {}),
        ...(this.#options.rejectStreamAdd !== undefined
          ? { rejectStreamAdd: this.#options.rejectStreamAdd }
          : {}),
        ...(this.#options.streamAddResult !== undefined
          ? { streamAddResult: this.#options.streamAddResult }
          : {}),
        ...(this.#options.existingStreams !== undefined
          ? { existingStreams: this.#options.existingStreams }
          : {}),
        ...(this.#options.existingStreamConfigs !== undefined
          ? { existingStreamConfigs: this.#options.existingStreamConfigs }
          : {}),
        ...(this.#options.existingConsumers !== undefined
          ? { existingConsumers: this.#options.existingConsumers }
          : {}),
      });
    }
    return Promise.resolve(this.#jsm);
  }

  jetstream(): FakeNatsJetStream {
    if (this.#closed) {
      throw new Error('Connection closed');
    }
    if (!this.#js) {
      this.#js = new FakeNatsJetStream(
        this.#options.seededMessages ?? [],
        this.#options.publishFailure,
      );
    }
    return this.#js;
  }

  /**
   * Closes the connection.
   *
   * Returns a promise because the real `NatsConnection.close()` is
   * `(): Promise<void>` — read off the shipped nats 2.29.3 `core.d.ts`. The
   * flag is set synchronously, so {@linkcode FakeNatsConnection.isClosed} is
   * true the moment this returns, as with the real client's `isClosed()`.
   */
  close(): Promise<void> {
    this.#closed = true;
    this.#js = null;
    this.#jsm = null;
    if (this.#options.closeFailure === 'throw') {
      throw new Error('close failed synchronously');
    }
    if (this.#options.closeFailure === 'reject') {
      return Promise.reject(new Error('close failed asynchronously'));
    }
    return Promise.resolve();
  }

  /**
   * Whether {@linkcode FakeNatsConnection.close} has run.
   *
   * The real nats connection exposes `isClosed()`, so this is the faithful
   * shape rather than a test-only affordance; it is what lets a failed
   * `connect()` be checked for the released socket.
   */
  isClosed(): boolean {
    return this.#closed;
  }
}
