/** Lets fake connections supply JetStream while passing real connections through. */
import { vi } from 'vitest';

vi.doMock('@nats-io/jetstream', async () => {
  const actual = await vi.importActual<typeof import('@nats-io/jetstream')>('@nats-io/jetstream');
  return {
    ...actual,
    jetstream: (...args: Parameters<typeof actual.jetstream>): unknown => {
      const [connection] = args;
      if ('fakeJetstream' in connection && typeof connection.fakeJetstream === 'function') {
        return connection.fakeJetstream();
      }
      return actual.jetstream(...args);
    },
    jetstreamManager: (...args: Parameters<typeof actual.jetstreamManager>): Promise<unknown> => {
      const [connection] = args;
      if (
        'fakeJetstreamManager' in connection &&
        typeof connection.fakeJetstreamManager === 'function'
      ) {
        return connection.fakeJetstreamManager();
      }
      return actual.jetstreamManager(...args);
    },
  };
});

/** These core methods are required on a connection but unused by the fake JetStream. */
export const fakeNatsCore = {
  request: (): Promise<never> => Promise.reject(new Error('Unexpected core NATS request')),
  publish(): never {
    throw new Error('Unexpected core NATS publish');
  },
  subscribe(): never {
    throw new Error('Unexpected core NATS subscribe');
  },
};
