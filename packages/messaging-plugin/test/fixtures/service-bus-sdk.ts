import { vi } from 'vitest';
import type {
  IServiceBusReceiver,
  ServiceBusSdkModule,
} from '../../src/brokers/service-bus-broker.ts';

/**
 * SDK-shaped receiver recording calls without AMQP I/O.
 *
 * @param peekMessages - The receivers' `peekMessages`; without it they have none
 */
export function serviceBusSdk(peekMessages?: NonNullable<IServiceBusReceiver['peekMessages']>) {
  const subscribe = vi.fn<IServiceBusReceiver['subscribe']>(() => ({ close: async () => {} }));
  const sendMessages = vi.fn(() => Promise.resolve());
  const createSubscription = vi.fn(() => Promise.resolve());
  const deleteSubscription = vi.fn(() => Promise.resolve());
  const completeMessage = vi.fn(() => Promise.resolve());
  const abandonMessage = vi.fn(() => Promise.resolve());
  // M149 D8: the batch receiver's paging and terminal settlement.
  const receiveMessages = vi.fn<NonNullable<IServiceBusReceiver['receiveMessages']>>(() =>
    Promise.resolve([]),
  );
  const deadLetterMessage = vi.fn(() => Promise.resolve());
  const module: ServiceBusSdkModule = {
    RetryMode: { Fixed: 0, Exponential: 1 },
    ServiceBusClient: class {
      createSender() {
        return { sendMessages, close: async () => {} };
      }
      createReceiver() {
        return {
          subscribe,
          completeMessage,
          abandonMessage,
          deadLetterMessage,
          receiveMessages,
          ...(peekMessages === undefined ? {} : { peekMessages }),
          close: async () => {},
        };
      }
      async close() {}
    },
    ServiceBusAdministrationClient: class {
      createSubscription = createSubscription;
      deleteSubscription = deleteSubscription;
    },
  };
  return {
    module,
    subscribe,
    sendMessages,
    createSubscription,
    deleteSubscription,
    completeMessage,
    abandonMessage,
    receiveMessages,
    deadLetterMessage,
  };
}
