import type { PartitionAssigner } from 'kafkajs';
import { AssignerProtocol } from 'kafkajs';
/**
 * Fake Kafka client for testing KafkaBroker.
 *
 * Records all method calls and simulates Kafka behavior.
 */
/** A header value in any shape kafkajs's `IHeaders` admits. */
export type KafkaHeaderValue = string | Uint8Array | readonly (string | Uint8Array)[] | undefined;

export interface FakeKafkaOptions {
  /** Pre-seeded messages for eachMessage callbacks. */
  seededMessages?: Array<{
    topic: string;
    value: string;
    partition: number;
    offset: string;
    timestamp: string;
    /**
     * Header values. A plain `string` is encoded to bytes, modelling how real
     * kafkajs delivers a header it was given as a string. A `Uint8Array` or an
     * array is passed through untouched, so a test can exercise the other arms
     * of kafkajs's `IHeaders` (`Buffer | string | (Buffer | string)[] |
     * undefined`) which a string-only fake cannot express.
     */
    headers: Record<string, KafkaHeaderValue>;
  }>;
  /** Whether stop() should reject. */
  rejectStop?: boolean;
  /**
   * Topics the broker does not know (M101b). `subscribe` rejects for these
   * with the shape real kafkajs 2.2.4 produces against a broker that does not
   * auto-create — measured: the BARE `KafkaJSProtocolError`, unwrapped,
   * because kafkajs's metadata retrier `bail`s every error but
   * `LEADER_NOT_AVAILABLE`.
   */
  unknownTopics?: readonly string[];
  /**
   * When set, `run()` rejects with this value — a consumer crash kafkajs
   * declined to restart (M101b).
   */
  runRejection?: unknown;
}

/** Builds the protocol error real kafkajs raises for an unknown topic. */
export function unknownTopicError(): Error & { type: string; retriable: boolean } {
  const err = new Error('This server does not host this topic-partition') as Error & {
    type: string;
    retriable: boolean;
    code: number;
  };
  err.name = 'KafkaJSProtocolError';
  err.type = 'UNKNOWN_TOPIC_OR_PARTITION';
  err.retriable = true;
  err.code = 3;
  return err;
}

/**
 * Fake Kafka message.
 *
 * Corrected (90d verification, Finding 1): this double used to carry a public
 * `partition` getter, but real kafkajs's `KafkaMessage` has NO `partition` —
 * the partition arrives on the OUTER `eachMessage` payload, not on the record.
 * The getter masked a real defect (the broker read `message.partition` and
 * produced `"undefined:<offset>"` message ids). The message now models the
 * real record shape; the partition travels with the consumer's delivery call
 * (the consumer's assignment is what knows it), never on the message.
 */
export class FakeKafkaMessage {
  #value: Uint8Array;
  #offset: string;
  #timestamp: string;
  #headers: Record<string, KafkaHeaderValue>;
  #key: Uint8Array | null;

  constructor(
    value: string,
    offset: string,
    timestamp: string,
    headers: Record<string, KafkaHeaderValue>,
    key: string | null = null,
  ) {
    this.#value = new TextEncoder().encode(value);
    this.#offset = offset;
    this.#timestamp = timestamp;
    this.#headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [
        k,
        typeof v === 'string' ? new TextEncoder().encode(v) : v,
      ]),
    );
    this.#key = key !== null ? new TextEncoder().encode(key) : null;
  }

  get key(): Uint8Array | null {
    return this.#key;
  }

  get value(): Uint8Array {
    return this.#value;
  }

  get timestamp(): string {
    return this.#timestamp;
  }

  get headers(): Record<string, KafkaHeaderValue> {
    return { ...this.#headers };
  }

  get offset(): string {
    return this.#offset;
  }
}

/**
 * One `eachBatch` page as the fake delivers it (M149 D8): one partition's
 * records plus the settlement members real kafkajs hands the handler.
 *
 * `resolveOffset(offset)` marks the offset RESOLVED — real kafkajs commits
 * `offset + 1` on the next auto-commit, i.e. the record and every record
 * before it. `commitOffsetsIfNecessary` commits the resolved offsets (the
 * fake commits unconditionally; the real client gates on its auto-commit
 * budget). A throw from `eachBatch` commits the resolved offsets and
 * rethrows — the crash the broker's restart path answers — leaving the
 * unresolved records for redelivery.
 */
export interface FakeEachBatchPage {
  batch: { topic: string; partition: number; messages: FakeKafkaMessage[] };
  resolveOffset(offset: string): void;
  heartbeat(): Promise<void>;
  commitOffsetsIfNecessary(): Promise<void>;
  isStale(): boolean;
}

/**
 * Fake Kafka consumer.
 */
export class FakeKafkaConsumer {
  readonly events = { GROUP_JOIN: 'consumer.group_join', CRASH: 'consumer.crash' } as const;
  #joinListeners: Array<
    (event: { payload: { memberAssignment: Record<string, number[]> } }) => Promise<void>
  > = [];
  on(
    event: string,
    listener: (event: { payload: { memberAssignment: Record<string, number[]> } }) => Promise<void>,
  ): void {
    // `fake-kafka-cluster.ts` is the fake whose consumers crash.
    if (event === this.events.CRASH) return;
    if (event !== this.events.GROUP_JOIN) throw new Error('Invalid consumer event');
    this.#joinListeners.push(listener);
  }
  async join(memberAssignment: Record<string, number[]>): Promise<void> {
    await Promise.all(
      this.#joinListeners.map((listener) => listener({ payload: { memberAssignment } })),
    );
  }
  /**
   * Seeks kafkajs has QUEUED: real kafkajs applies a seek at the partition's
   * next fetch, and until then a page fetched before it reports `isStale()`.
   */
  #pendingSeeks = new Set<string>();
  /** Recorded only: `fake-kafka-cluster.ts` is the fake that holds a partition back. */
  pause(topics: readonly { topic: string; partitions?: readonly number[] }[]): void {
    this.#record('pause', [topics]);
  }
  /** See {@linkcode FakeKafkaConsumer.pause}. */
  resume(topics: readonly { topic: string; partitions?: readonly number[] }[]): void {
    this.#record('resume', [topics]);
  }
  seek(options: { topic: string; partition: number; offset: string }): void {
    this.#record('seek', [options]);
    this.#pendingSeeks.add(`${options.topic}/${options.partition}`);
  }

  #subscribedTopics: string[];
  #runOptions: {
    eachMessage?: (data: {
      topic: string;
      partition: number;
      message: FakeKafkaMessage;
    }) => Promise<void>;
    eachBatch?: (page: FakeEachBatchPage) => Promise<void>;
    eachBatchAutoResolve?: boolean;
  } | null;
  #running: boolean;
  #calls: Array<{ method: string; args: unknown[] }>;
  #committedOffsets: string[];
  /** Heartbeats sent through a page's `heartbeat()`. */
  #heartbeats = 0;
  #rejectStop: boolean;
  #unknownTopics: readonly string[];
  #runRejection: { value: unknown } | null;
  #seededMessages: Array<{
    topic: string;
    value: string;
    partition: number;
    offset: string;
    timestamp: string;
    headers: Record<string, KafkaHeaderValue>;
  }>;

  constructor(
    _groupId: string,
    rejectStop: boolean = false,
    seededMessages?: Array<{
      topic: string;
      value: string;
      partition: number;
      offset: string;
      timestamp: string;
      headers: Record<string, KafkaHeaderValue>;
    }>,
    unknownTopics: readonly string[] = [],
    runRejection: { value: unknown } | null = null,
  ) {
    this.#unknownTopics = unknownTopics;
    this.#runRejection = runRejection;
    this.#subscribedTopics = [];
    this.#runOptions = null;
    this.#running = false;
    this.#calls = [];
    this.#committedOffsets = [];
    this.#rejectStop = rejectStop;
    this.#seededMessages = seededMessages ?? [];
  }

  #record(method: string, args: unknown[]): void {
    this.#calls.push({ method, args: [...args] });
  }

  /** All recorded method calls. */
  get calls(): Array<{ method: string; args: unknown[] }> {
    return [...this.#calls];
  }

  /**
   * Offsets kafkajs would have auto-committed — i.e. those whose `eachMessage`
   * resolved. A message whose handler throws leaves `eachMessage` rejected and
   * its offset absent here (no commit → redelivery).
   */
  get committedOffsets(): string[] {
    return [...this.#committedOffsets];
  }

  /** How many times a page's `heartbeat()` was called. */
  get heartbeats(): number {
    return this.#heartbeats;
  }

  /**
   * Runs one message through `eachMessage`, modelling kafkajs auto-commit:
   * commit the offset only when `eachMessage` resolves; on rejection, do not
   * commit (and swallow so there is no unhandled rejection).
   *
   * `partition` is the partition the record was fetched from — the OUTER
   * `eachMessage` argument, exactly as real kafkajs delivers it. It can never
   * come off the message record, which has no such member.
   */
  async #deliverAndTrack(
    topic: string,
    partition: number,
    message: FakeKafkaMessage,
  ): Promise<void> {
    if (!this.#runOptions) {
      return;
    }
    const eachMessage = this.#runOptions.eachMessage;
    if (eachMessage === undefined) {
      // This consumer runs `eachBatch`: the record arrives as a page of one.
      await this.#deliverBatchAndTrack(topic, partition, [message]);
      return;
    }
    try {
      await eachMessage({ topic, partition, message });
      this.#committedOffsets.push(message.offset);
    } catch {
      // eachMessage rejected → kafkajs does NOT commit the offset (redelivery).
    }
  }

  /**
   * Runs one page through `eachBatch`, modelling kafkajs's per-page commit:
   * resolved offsets commit on the success path AND on a throw (kafkajs's
   * `autoCommitOffsets` runs before the rethrow), so a chunk that threw is
   * absent from {@linkcode committedOffsets} and redelivers, while the
   * chunks resolved before it commit.
   *
   * A NORMAL return models kafkajs 2.2.4's `eachBatchAutoResolve` (on by
   * default, `runner.js` 336-337): the page's LAST offset is resolved and
   * committed, whether or not the handler resolved it — so an `eachBatch`
   * that returns early commits every record of the page. A consumer run
   * with `eachBatchAutoResolve: false` gets no such resolve. The page is a
   * fetch: it applies any seek queued for its partition before it starts,
   * and `isStale()` reports a seek queued while it is being handled.
   */
  async #deliverBatchAndTrack(
    topic: string,
    partition: number,
    messages: FakeKafkaMessage[],
  ): Promise<void> {
    const eachBatch = this.#runOptions?.eachBatch;
    if (eachBatch === undefined || messages.length === 0) {
      return;
    }
    const key = `${topic}/${partition}`;
    this.#pendingSeeks.delete(key);
    const autoResolve = this.#runOptions?.eachBatchAutoResolve !== false;
    const resolved = new Set<string>();
    // The highest offset this page committed, so the auto-resolve of a
    // normal return does not record an offset the handler already committed.
    let committedThrough: string | undefined;
    const commit = (): void => {
      for (const offset of resolved) {
        this.#committedOffsets.push(offset);
        committedThrough = offset;
      }
      resolved.clear();
    };
    const page: FakeEachBatchPage = {
      batch: { topic, partition, messages },
      resolveOffset: (offset) => {
        // Resolving an offset this page already committed changes nothing,
        // as in kafkajs, whose resolved offset is a per-partition position.
        if (offset !== committedThrough) resolved.add(offset);
      },
      heartbeat: () => {
        this.#heartbeats++;
        return Promise.resolve();
      },
      commitOffsetsIfNecessary: () => {
        commit();
        return Promise.resolve();
      },
      isStale: () => this.#pendingSeeks.has(key),
    };
    try {
      await eachBatch(page);
      // kafkajs `eachBatchAutoResolve`: a normal return resolves the page's
      // last offset.
      const lastOffset = messages[messages.length - 1]!.offset;
      if (autoResolve && committedThrough !== lastOffset) resolved.add(lastOffset);
    } catch {
      // A throw commits the RESOLVED offsets, then propagates (the crash the
      // broker's restart path answers). Unresolved records stay uncommitted.
    }
    commit();
  }

  connect(): Promise<void> {
    this.#record('connect', []);
    return Promise.resolve();
  }

  subscribe(options: { topic: string; fromBeginning?: boolean }): Promise<void> {
    this.#record('subscribe', [options]);
    if (this.#unknownTopics.includes(options.topic)) {
      return Promise.reject(unknownTopicError());
    }
    this.#subscribedTopics.push(options.topic);
    return Promise.resolve();
  }

  run(options: {
    eachMessage?: (data: {
      topic: string;
      partition: number;
      message: FakeKafkaMessage;
    }) => Promise<void>;
    eachBatch?: (page: FakeEachBatchPage) => Promise<void>;
    eachBatchAutoResolve?: boolean;
  }): Promise<void> {
    this.#record('run', [options]);
    if (this.#runRejection !== null) {
      return Promise.reject(this.#runRejection.value);
    }
    this.#runOptions = options;
    this.#running = true;
    if (options.eachBatch !== undefined) {
      // Seeded records are delivered as ONE page per (topic, partition) —
      // the way a real consumer delivers a partition's records together.
      const groups = new Map<
        string,
        { topic: string; partition: number; messages: FakeKafkaMessage[] }
      >();
      for (const msg of this.#seededMessages) {
        if (!this.#subscribedTopics.includes(msg.topic)) continue;
        const key = `${msg.topic}/${msg.partition}`;
        const record = new FakeKafkaMessage(msg.value, msg.offset, msg.timestamp, msg.headers);
        const group = groups.get(key);
        if (group === undefined) {
          groups.set(key, { topic: msg.topic, partition: msg.partition, messages: [record] });
        } else {
          group.messages.push(record);
        }
      }
      for (const group of groups.values()) {
        void this.#deliverBatchAndTrack(group.topic, group.partition, group.messages);
      }
      return Promise.resolve();
    }
    // Auto-deliver seeded messages to the handler, tracking commit-on-resolve.
    // The seeded record's partition feeds the OUTER eachMessage payload, the
    // way a real consumer reports the partition it fetched from.
    for (const msg of this.#seededMessages) {
      if (this.#subscribedTopics.includes(msg.topic)) {
        void this.#deliverAndTrack(
          msg.topic,
          msg.partition,
          new FakeKafkaMessage(msg.value, msg.offset, msg.timestamp, msg.headers),
        );
      }
    }
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.#record('stop', []);
    this.#running = false;
    if (this.#rejectStop) {
      return Promise.reject(new Error('Stop rejected'));
    }
    return Promise.resolve();
  }

  /**
   * Mirrors real kafkajs: `disconnect()` runs `stop()` first and rethrows its
   * failure, so a consumer whose stop rejects also fails to disconnect.
   */
  disconnect(): Promise<void> {
    this.#record('disconnect', []);
    this.#running = false;
    if (this.#rejectStop) {
      return Promise.reject(new Error('Stop rejected'));
    }
    return Promise.resolve();
  }

  /**
   * Deliver a seeded message to the eachMessage handler (tracks commit-on-
   * resolve). `partition` defaults to 0 and is delivered as the OUTER
   * `eachMessage` argument, not on the message.
   */
  async deliver(topic: string, message: FakeKafkaMessage, partition = 0): Promise<void> {
    if (this.#running && this.#runOptions) {
      await this.#deliverAndTrack(topic, partition, message);
    }
  }

  /**
   * Deliver one page of records to the `eachBatch` handler (M149 D8), tracking
   * the per-chunk commit model. No-op when the consumer runs `eachMessage`
   * instead, or when it is not running.
   */
  async deliverBatch(topic: string, messages: FakeKafkaMessage[], partition = 0): Promise<void> {
    if (this.#running && this.#runOptions?.eachBatch !== undefined) {
      await this.#deliverBatchAndTrack(topic, partition, messages);
    }
  }
}

/**
 * Fake Kafka producer.
 */
export class FakeKafkaProducer {
  #calls: Array<{ method: string; args: unknown[] }>;
  #route: ((topic: string, value: string) => Promise<void>) | null;
  #listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  /**
   * The `producer.events` map, keyed as real kafkajs keys it. The VALUES are
   * the only accepted listener names (X28-1).
   */
  readonly events = {
    CONNECT: 'producer.connect',
    DISCONNECT: 'producer.disconnect',
    REQUEST: 'producer.network.request',
    REQUEST_TIMEOUT: 'producer.network.request_timeout',
    REQUEST_QUEUE_SIZE: 'producer.network.request_queue_size',
  } as const;

  /**
   * @param route - Delivers a produced message to every consumer subscribed to
   * the topic. Modelling this is what makes a request-reply round trip
   * observable: without it `send` records and the message never arrives, so a
   * responder is never invoked and every RPC test would time out.
   */
  constructor(route: ((topic: string, value: string) => Promise<void>) | null = null) {
    this.#calls = [];
    this.#route = route;
  }

  #record(method: string, args: unknown[]): void {
    this.#calls.push({ method, args: [...args] });
  }

  /** All recorded method calls. */
  get calls(): Array<{ method: string; args: unknown[] }> {
    return [...this.#calls];
  }

  /**
   * Registers an event listener, RECORDING the name and rejecting the names
   * the real kafkajs rejects.
   *
   * Corrected (X28-1): this fake used to have no `on` at all, so the broker's
   * wrong event name reached nothing and the no-op guard branch hid the
   * defect. kafkajs validates the string against the VALUES of
   * `producer.events` and throws `KafkaJSNonRetriableError` for a key — this
   * double now does the same, so a wrong name fails the tests instead of
   * passing through silently.
   *
   * @param event - A wire value of {@linkcode events}, NOT its uppercase key
   */
  on(event: string, listener: (...args: unknown[]) => void): void {
    this.#record('on', [event, listener]);
    const accepted = Object.values(this.events) as readonly string[];
    if (!accepted.includes(event)) {
      throw new Error(
        `Event name should be one of ${accepted
          .map((name) => `producer.events.${name}`)
          .join(', ')}`,
      );
    }
    const set = this.#listeners.get(event) ?? new Set();
    set.add(listener);
    this.#listeners.set(event, set);
  }

  /**
   * Removes a listener. Real kafkajs `off` does not validate the name.
   */
  off(event: string, listener: (...args: unknown[]) => void): void {
    this.#record('off', [event, listener]);
    this.#listeners.get(event)?.delete(listener);
  }

  connect(): Promise<void> {
    this.#record('connect', []);
    return Promise.resolve();
  }

  async send(options: {
    topic: string;
    messages: Array<{ value: string; headers?: Record<string, string> }>;
  }): Promise<void> {
    this.#record('send', [options]);
    if (this.#route) {
      for (const message of options.messages) {
        await this.#route(options.topic, message.value);
      }
    }
  }

  disconnect(): Promise<void> {
    this.#record('disconnect', []);
    return Promise.resolve();
  }
}

/**
 * Fake Kafka factory for testing.
 */
export class FakeKafkaFactory {
  readonly admins: FakeKafkaAdmin[] = [];
  #options: FakeKafkaOptions;
  #calls: Array<{ method: string; args: unknown[] }>;
  #producers: FakeKafkaProducer[];
  #consumers: Map<string, FakeKafkaConsumer>; // groupId -> consumer
  #offset = 0;
  readonly consumerOptions = new Map<
    string,
    { groupId: string; partitionAssigners?: PartitionAssigner[] }
  >();

  constructor(options: FakeKafkaOptions = {}) {
    this.#options = options;
    this.#calls = [];
    this.#producers = [];
    this.#consumers = new Map();
  }

  /** Consumer group IDs created so far, in creation order. */
  get groupIds(): string[] {
    return [...this.#consumers.keys()];
  }

  #record(method: string, args: unknown[]): void {
    this.#calls.push({ method, args: [...args] });
  }

  /** All recorded method calls. */
  get calls(): Array<{ method: string; args: unknown[] }> {
    return [...this.#calls];
  }

  producer(): FakeKafkaProducer {
    this.#record('producer', []);
    // Return existing producer, or create a new one
    if (this.#producers.length === 0) {
      const producer = new FakeKafkaProducer((topic, value) => this.route(topic, value));
      this.#producers.push(producer);
    }
    return this.#producers[0];
  }

  admin(options?: { retry?: { retries: number } }): FakeKafkaAdmin {
    this.#record('admin', [options]);
    const admin = new FakeKafkaAdmin();
    this.admins.push(admin);
    return admin;
  }

  /**
   * Delivers a produced message to every consumer subscribed to `topic`,
   * preserving the per-`groupId` consumer map and the commit-on-resolve
   * modelling. Consumer groups are distinct here, so each subscribed group
   * receives its own copy — which is exactly how Kafka fans a reply topic out
   * to per-instance inbox groups.
   */
  async route(topic: string, value: string): Promise<void> {
    const message = new FakeKafkaMessage(value, String(this.#offset++), '0', {});
    for (const consumer of this.#consumers.values()) {
      const subscribed = consumer.calls.some(
        (c) => c.method === 'subscribe' && (c.args[0] as { topic: string })?.topic === topic,
      );
      if (subscribed) {
        await consumer.deliver(topic, message, 0);
      }
    }
  }

  consumer(options: {
    groupId: string;
    partitionAssigners?: PartitionAssigner[];
  }): FakeKafkaConsumer {
    if (options.partitionAssigners) this.consumerOptions.set(options.groupId, options);
    this.#record('consumer', [options]);
    // Return existing consumer for this groupId, or create a new one
    if (!this.#consumers.has(options.groupId)) {
      const consumer = new FakeKafkaConsumer(
        options.groupId,
        this.#options.rejectStop,
        this.#options.seededMessages,
        this.#options.unknownTopics,
        'runRejection' in this.#options ? { value: this.#options.runRejection } : null,
      );
      this.#consumers.set(options.groupId, consumer);
    }
    return this.#consumers.get(options.groupId)!;
  }

  /** Deliver all seeded messages to matching consumers. */
  async deliverAll(): Promise<void> {
    if (!this.#options.seededMessages) {
      return;
    }
    for (const seeded of this.#options.seededMessages) {
      const message = new FakeKafkaMessage(
        seeded.value,
        seeded.offset,
        seeded.timestamp,
        seeded.headers,
      );
      for (const consumer of this.#consumers.values()) {
        if (
          consumer.calls.some(
            (c) =>
              c.method === 'subscribe' && (c.args[0] as { topic: string })?.topic === seeded.topic,
          )
        ) {
          await consumer.deliver(seeded.topic, message, seeded.partition);
        }
      }
    }
  }
}

/** Real kafkajs return shapes: topic records, partition records, and STRING offsets. */
export class FakeKafkaAdmin {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  offsets = [{ topic: 'test.topic', partitions: [{ partition: 0, offset: '-1' }] }];
  watermarks = [{ partition: 0, offset: '0', high: '0', low: '0' }];

  connect(): Promise<void> {
    this.calls.push({ method: 'connect', args: [] });
    return Promise.resolve();
  }
  disconnect(): Promise<void> {
    this.calls.push({ method: 'disconnect', args: [] });
    return Promise.resolve();
  }
  describeCluster(): Promise<{ brokers: unknown[]; controller: number; clusterId: string }> {
    this.calls.push({ method: 'describeCluster', args: [] });
    return Promise.resolve({ brokers: [], controller: 0, clusterId: 'fake' });
  }
  fetchOffsets(options: { groupId: string; topics: string[] }): Promise<typeof this.offsets> {
    this.calls.push({ method: 'fetchOffsets', args: [options] });
    return Promise.resolve(this.offsets.map((entry) => ({ ...entry, topic: options.topics[0]! })));
  }
  fetchTopicOffsets(topic: string): Promise<typeof this.watermarks> {
    this.calls.push({ method: 'fetchTopicOffsets', args: [topic] });
    return Promise.resolve(this.watermarks);
  }
  members = [
    {
      memberMetadata: AssignerProtocol.MemberMetadata.encode({
        version: 0,
        topics: ['test.topic'],
        userData: Buffer.from('{}'),
      }),
    },
  ];
  describeGroups(
    groups: string[],
  ): Promise<{ groups: Array<{ members: Array<{ memberMetadata: Uint8Array }> }> }> {
    this.calls.push({ method: 'describeGroups', args: [groups] });
    return Promise.resolve({ groups: [{ members: this.members }] });
  }
}
