/**
 * An in-memory Kafka cluster behind kafkajs's factory shape, for tests about
 * what happens to a message after its handler failed.
 *
 * It keeps a log per partition and a committed offset per group, fetches again
 * whatever was not resolved, honours `pause`/`resume` per partition, and treats
 * an error that leaves `eachBatch` as kafkajs 2.2.4 does:
 *
 * - `REBALANCE_IN_PROGRESS`: commits what was resolved and joins again;
 * - a `TypeError`, `RangeError`, `ReferenceError` or `SyntaxError`: stops for good;
 * - anything else: stops and asks `restartOnFailure`.
 */
import type { IKafkaFactory } from '../../src/interfaces/index.ts';
import type { KafkaBatchRecord, KafkaEachBatchPage } from '../../src/brokers/kafka-delivery.ts';

/** One stored record. */
export interface StoredRecord extends KafkaBatchRecord {
  readonly headers: Record<string, Uint8Array>;
}

/** What a producer accepts. */
interface Produced {
  readonly key?: string | Uint8Array | null;
  readonly value: string | Uint8Array | null;
  readonly headers?: Record<string, string | Uint8Array | readonly (string | Uint8Array)[]>;
}

const FATAL = new Set(['TypeError', 'RangeError', 'ReferenceError', 'SyntaxError']);
const bytes = (value: string | Uint8Array): Uint8Array =>
  typeof value === 'string' ? new TextEncoder().encode(value) : value;

/** The error kafkajs raises from `heartbeat()` while the group rebalances. */
export function rebalanceError(): Error & { type: string } {
  return Object.assign(new Error('The group is rebalancing, so a rejoin is needed'), {
    name: 'KafkaJSProtocolError',
    type: 'REBALANCE_IN_PROGRESS',
  });
}

/** One consumer of a {@linkcode FakeKafkaCluster}. */
export class ClusterConsumer {
  readonly #cluster: FakeKafkaCluster;
  readonly #groupId: string;
  readonly #restart: ((error: Error) => Promise<boolean>) | undefined;
  readonly #paused = new Set<number>();
  #allPaused = false;
  readonly #joined: ((event: { payload: { memberAssignment: object } }) => unknown)[] = [];
  readonly #crashed: ((event: { payload: object }) => unknown)[] = [];
  readonly #positions = new Map<number, number>();
  #topic = '';
  #eachBatch: ((page: KafkaEachBatchPage) => Promise<void>) | null = null;
  #page: Promise<void> | null = null;
  /** The partitions this member owns; every one by default. */
  assignment: number[] | null = null;
  /** What `heartbeat()` rejects with, once. */
  heartbeatFailure: Error | null = null;
  /** What every commit waits for, as for a coordinator that answers late. */
  commitGate: Promise<void> | undefined;
  heartbeats = 0;
  /** Errors that left `eachBatch`, in order. */
  readonly crashes: unknown[] = [];
  disconnected = 0;

  constructor(
    cluster: FakeKafkaCluster,
    options: { groupId: string; retry?: { restartOnFailure?(error: Error): Promise<boolean> } },
  ) {
    this.#cluster = cluster;
    this.#groupId = options.groupId;
    this.#restart = options.retry?.restartOnFailure;
  }

  get groupId(): string {
    return this.#groupId;
  }

  get running(): boolean {
    return this.#eachBatch !== null;
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }

  subscribe({ topic }: { topic: string }): Promise<void> {
    this.#topic = topic;
    this.#cluster.partitions(topic).forEach((log, partition) => {
      // A new group starts at the end of each partition.
      this.#positions.set(partition, log.length);
    });
    return Promise.resolve();
  }

  on(event: string, listener: never): void {
    if (event === 'consumer.group_join') this.#joined.push(listener);
    if (event === 'consumer.crash') this.#crashed.push(listener);
  }

  /** Ends with an error that kafkajs retries: it asks `restartOnFailure` first. */
  async crash(error: Error): Promise<void> {
    await this.#restart?.(error);
    this.end(error);
  }

  /** Ends with an error that kafkajs does not retry. */
  end(error: Error): void {
    this.#eachBatch = null;
    for (const listener of this.#crashed) listener({ payload: { error, restart: false } });
  }

  seek(): void {}

  run({ eachBatch }: { eachBatch: (page: KafkaEachBatchPage) => Promise<void> }): Promise<void> {
    this.#eachBatch = eachBatch;
    // A restarted consumer has forgotten which partitions were paused.
    this.#paused.clear();
    this.#allPaused = false;
    this.join();
    this.wake();
    return Promise.resolve();
  }

  /** Joins the group again with the current {@linkcode assignment}. */
  join(): void {
    for (const partition of this.#positions.keys()) {
      const committed = this.committed(partition);
      if (committed !== undefined) this.#positions.set(partition, committed);
    }
    const payload = { memberAssignment: { [this.#topic]: this.#assigned() } };
    for (const listener of this.#joined) listener({ payload });
  }

  #assigned(): number[] {
    return this.assignment ?? [...this.#positions.keys()];
  }

  committed(partition = 0): number | undefined {
    return this.#cluster.commits.get(`${this.#groupId}/${this.#topic}/${partition}`);
  }

  #commit(partition: number, offset: number): void {
    this.#cluster.commits.set(`${this.#groupId}/${this.#topic}/${partition}`, offset);
  }

  #requireRunning(): void {
    if (this.#eachBatch === null) {
      throw new Error('Consumer group was not initialized, consumer#run must be called first');
    }
  }

  pause(topics: { topic: string; partitions?: number[] }[]): void {
    this.#requireRunning();
    for (const { partitions } of topics) {
      if (partitions === undefined) this.#allPaused = true;
      else for (const partition of partitions) this.#paused.add(partition);
    }
  }

  resume(topics: { topic: string; partitions?: number[] }[]): void {
    this.#requireRunning();
    for (const { partitions } of topics) {
      for (const partition of partitions ?? []) this.#paused.delete(partition);
    }
    this.wake();
  }

  paused(): number[] {
    return [...this.#paused];
  }

  /** Fetches the next page, when one is due and none is being handled. */
  wake(): void {
    if (this.#page !== null || this.#eachBatch === null || this.#allPaused) return;
    const log = this.#cluster.partitions(this.#topic);
    const partition = this.#assigned().find(
      (index) =>
        !this.#paused.has(index) &&
        (this.#positions.get(index) ?? 0) < (log[index]?.records.length ?? 0),
    );
    if (partition === undefined) return;
    this.#page = this.#deliver(partition).finally(() => {
      this.#page = null;
      this.wake();
    });
  }

  async #deliver(partition: number): Promise<void> {
    const from = this.#positions.get(partition) ?? 0;
    const records = this.#cluster.partitions(this.#topic)[partition]!.records;
    const settle = (): void => {
      const position = this.#positions.get(partition)!;
      if (position > from || this.committed(partition) !== undefined) {
        this.#commit(partition, position);
      }
    };
    try {
      await this.#eachBatch!({
        batch: {
          topic: this.#topic,
          partition,
          messages: records.slice(from, from + this.#cluster.pageSize),
        },
        resolveOffset: (offset) => this.#positions.set(partition, Number(offset) + 1),
        heartbeat: () => {
          this.heartbeats++;
          const failure = this.heartbeatFailure;
          this.heartbeatFailure = null;
          return failure === null ? Promise.resolve() : Promise.reject(failure);
        },
        commitOffsetsIfNecessary: async (position) => {
          await this.commitGate;
          if (position === undefined) settle();
          for (const { partitions } of position?.topics ?? []) {
            for (const entry of partitions) this.#commit(entry.partition, Number(entry.offset));
          }
        },
        isStale: () => false,
      });
      settle();
    } catch (error) {
      settle();
      this.crashes.push(error);
      if ((error as { type?: string }).type === 'REBALANCE_IN_PROGRESS') {
        this.join();
        return;
      }
      this.#eachBatch = null;
      if (!FATAL.has((error as Error).name)) await this.#restart?.(error as Error);
    }
  }

  async disconnect(): Promise<void> {
    this.disconnected++;
    this.#eachBatch = null;
    await this.#page;
  }
}

/** The cluster; pass it as the broker's `client`. */
export class FakeKafkaCluster {
  readonly #topics = new Map<string, { readonly records: StoredRecord[]; length: number }[]>();
  readonly consumers: ClusterConsumer[] = [];
  readonly commits = new Map<string, number>();
  /** Topics that take no message, by exact name. */
  readonly refused = new Set<string>();
  /** Whether a topic nobody created is created on first use. */
  autoCreate: 'true' | 'false' = 'true';
  /** What `describeCluster()` rejects with. */
  down: Error | null = null;
  pageSize = 100;

  constructor(partitions: Record<string, number> = {}) {
    for (const [topic, count] of Object.entries(partitions)) this.#create(topic, count);
  }

  #create(topic: string, count: number): void {
    this.#topics.set(
      topic,
      Array.from({ length: count }, () => {
        const records: StoredRecord[] = [];
        return {
          records,
          get length() {
            return records.length;
          },
        };
      }),
    );
  }

  /** The partitions of a topic; it is created with one when it is new. */
  partitions(topic: string): readonly { readonly records: StoredRecord[]; length: number }[] {
    if (!this.#topics.has(topic)) this.#create(topic, 1);
    return this.#topics.get(topic)!;
  }

  has(topic: string): boolean {
    return this.#topics.has(topic);
  }

  /** The records of a topic over all its partitions. */
  records(topic: string): StoredRecord[] {
    return this.has(topic) ? this.partitions(topic).flatMap(({ records }) => records) : [];
  }

  /** Appends one record and wakes the consumers. */
  append(topic: string, { key, value, headers }: Produced, partition = 0): void {
    const { records } = this.partitions(topic)[partition]!;
    records.push({
      key: key === undefined || key === null ? null : bytes(key),
      value: value === null ? null : bytes(value),
      timestamp: '1700000000000',
      headers: Object.fromEntries(
        Object.entries(headers ?? {}).map(([name, entry]) => [name, bytes(entry as string)]),
      ),
      offset: String(records.length),
    });
    for (const consumer of this.consumers) consumer.wake();
  }

  producer(): object {
    return {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      send: ({ topic, messages }: { topic: string; messages: Produced[] }) => {
        if (this.refused.has(topic)) {
          return Promise.reject(new Error('This server does not host this topic-partition'));
        }
        for (const message of messages) this.append(topic, message);
        return Promise.resolve();
      },
    };
  }

  consumer(options: ConstructorParameters<typeof ClusterConsumer>[1]): ClusterConsumer {
    const consumer = new ClusterConsumer(this, options);
    this.consumers.push(consumer);
    return consumer;
  }

  admin(): object {
    return {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      describeCluster: () =>
        this.down === null
          ? Promise.resolve({ brokers: [{ nodeId: 7 }], controller: 7, clusterId: 'fake' })
          : Promise.reject(this.down),
      listTopics: () => Promise.resolve([...this.#topics.keys()]),
      describeConfigs: ({ resources }: { resources: { type: number; name: string }[] }) =>
        Promise.resolve({
          resources: resources.map(({ type, name }) => ({
            configEntries:
              type === 4 && name === '7'
                ? [{ configName: 'auto.create.topics.enable', configValue: this.autoCreate }]
                : [],
          })),
        }),
      fetchOffsets: ({ topics }: { topics: string[] }) =>
        Promise.resolve(
          topics.map((topic) => ({ topic, partitions: [{ partition: 0, offset: '-1' }] })),
        ),
      fetchTopicOffsets: () => Promise.resolve([{ partition: 0, offset: '0' }]),
      describeGroups: () => Promise.resolve({ groups: [{ members: [] }] }),
    };
  }

  /** The cluster typed as the broker's option takes it. */
  get client(): IKafkaFactory {
    return this as unknown as IKafkaFactory;
  }
}
