import { vi } from 'vitest';
import type {
  IPubSubTransport,
  IPubSubSubscription,
  PubSubOpenOptions,
} from '../../src/brokers/pubsub-broker.ts';
import type {
  IServiceBusBatchMessage,
  IServiceBusTransport,
} from '../../src/brokers/service-bus-broker.ts';

interface IPubSubFake {
  readonly opens: Array<{
    topic: string;
    name: string;
    deliver: Parameters<IPubSubTransport['open']>[2];
    options?: PubSubOpenOptions;
    close: ReturnType<typeof vi.fn>;
  }>;
  readonly response: { created?: boolean; existing?: IPubSubSubscription['existing'] };
  readonly transport: IPubSubTransport;
}
interface IServiceBusFake {
  readonly opens: Array<{
    topic: string;
    name: string;
    deliver: Parameters<IServiceBusTransport['open']>[2];
    close: ReturnType<typeof vi.fn>;
  }>;
  /**
   * Every batch receiver `openBatch` handed out (M149 D8): the test queues
   * pages with {@linkcode IServiceBusBatchFake.push}, which wake a parked
   * `receive` the way the real server's bounded wait does — an empty receive
   * PARKS instead of answering `[]`, so the broker's consume loop neither
   * spins in microtasks nor needs real time.
   */
  readonly batches: Array<IServiceBusBatchFake>;
  readonly transport: IServiceBusTransport;
}

/** One fake Service Bus batch receiver the test drives (M149 D8). */
export interface IServiceBusBatchFake {
  readonly topic: string;
  readonly subscription: string;
  readonly receive: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  /** Queues one page for the next `receive`, waking a parked one. */
  push: (page: IServiceBusBatchMessage[]) => void;
}

/** Records optional policies and exposes deliveries and unexpected stream closure. */
export function pubSubTransport(): IPubSubFake {
  const opens: Array<{
    topic: string;
    name: string;
    deliver: Parameters<IPubSubTransport['open']>[2];
    options?: PubSubOpenOptions;
    close: ReturnType<typeof vi.fn>;
  }> = [];
  const response: { created?: boolean; existing?: IPubSubSubscription['existing'] } = {
    created: true,
  };
  const transport: IPubSubTransport = {
    publish: vi.fn(() => Promise.resolve()),
    open: vi.fn((topic, name, deliver, options) => {
      const close = vi.fn(() => Promise.resolve());
      opens.push({ topic, name, deliver, ...(options === undefined ? {} : { options }), close });
      return Promise.resolve({
        close,
        ...(response.created === undefined ? {} : { created: response.created }),
        ...(response.existing === undefined ? {} : { existing: response.existing }),
      });
    }),
    createSubscription: vi.fn(() => Promise.resolve()),
    deleteSubscription: vi.fn(() => Promise.resolve()),
    close: vi.fn(() => Promise.resolve()),
    topicExists: vi.fn(() => Promise.resolve(true)),
    topicHasSubscriptions: vi.fn(() => Promise.resolve(true)),
    isHealthy: vi.fn(() => Promise.resolve(true)),
  };
  return { transport, opens, response };
}

/** Supplies every optional Service Bus retry seam and records receiver lifetime. */
export function serviceBusTransport(): IServiceBusFake {
  const opens: IServiceBusFake['opens'] = [];
  const batches: IServiceBusFake['batches'] = [];
  const transport: IServiceBusTransport = {
    send: vi.fn(() => Promise.resolve()),
    open: vi.fn((topic, name, deliver) => {
      const close = vi.fn(() => Promise.resolve());
      opens.push({ topic, name, deliver, close });
      return Promise.resolve({ close });
    }),
    // M149 D8: the batch receiver the broker's `subscribeBatch` pages through.
    // An empty `receive` PARKS (the real server's bounded wait) instead of
    // answering `[]`, so the consume loop never spins before the test queues
    // a page; `push` queues one and wakes the parked receive.
    openBatch: vi.fn((topic, subscription) => {
      const queue: IServiceBusBatchMessage[][] = [];
      const waiters: Array<(page: IServiceBusBatchMessage[]) => void> = [];
      let closed = false;
      const wakeWaiters = (): void => {
        for (const waiter of waiters.splice(0)) {
          waiter(queue.shift() ?? []);
        }
      };
      const receive = vi.fn((): Promise<IServiceBusBatchMessage[]> => {
        const page = queue.shift();
        if (page !== undefined) return Promise.resolve(page);
        if (closed) return Promise.resolve([]);
        return new Promise<IServiceBusBatchMessage[]>((resolve) => {
          waiters.push(resolve);
        });
      });
      const close = vi.fn((): Promise<void> => {
        closed = true;
        wakeWaiters();
        return Promise.resolve();
      });
      const push = (page: IServiceBusBatchMessage[]): void => {
        queue.push(page);
        wakeWaiters();
      };
      const fake: IServiceBusBatchFake = { topic, subscription, receive, close, push };
      batches.push(fake);
      return Promise.resolve({ receive, close });
    }),
    createSubscription: vi.fn(() => Promise.resolve()),
    deleteSubscription: vi.fn(() => Promise.resolve()),
    getSubscription: vi.fn(() => Promise.resolve({ maxDeliveryCount: 10 })),
    close: vi.fn(() => Promise.resolve()),
  };
  return { transport, opens, batches };
}

/** Flushes detached message callbacks without advancing wall time. */
export async function flushCloud(): Promise<void> {
  for (let index = 0; index < 100; index++) await Promise.resolve();
}
