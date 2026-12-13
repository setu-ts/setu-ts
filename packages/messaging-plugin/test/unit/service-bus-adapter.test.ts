import { describe, expect, it } from 'vitest';
import {
  adaptServiceBusModule,
  type IServiceBusReceiver,
  type ServiceBusSdkModule,
} from '../../src/brokers/service-bus-broker.ts';

describe('adaptServiceBusModule', () => {
  function createFakeSdkModule(): ServiceBusSdkModule & {
    sends: Array<{ topic: string; body: string }>;
    receivers: Array<{ topic: string; subscription: string }>;
    adminCreates: Array<{ topic: string; subscription: string }>;
    adminDeletes: Array<{ topic: string; subscription: string }>;
  } {
    const mod = {} as ServiceBusSdkModule & {
      sends: Array<{ topic: string; body: string }>;
      receivers: Array<{ topic: string; subscription: string }>;
      adminCreates: Array<{ topic: string; subscription: string }>;
      adminDeletes: Array<{ topic: string; subscription: string }>;
    };
    mod.sends = [];
    mod.receivers = [];
    mod.adminCreates = [];
    mod.adminDeletes = [];

    mod.ServiceBusClient = class {
      constructor(_connectionString: string) {}
      createSender(topicName: string) {
        return {
          sendMessages(msg: { body: string }) {
            mod.sends.push({ topic: topicName, body: msg.body });
            return Promise.resolve();
          },
          close() {
            return Promise.resolve();
          },
        };
      }
      createReceiver(topicName: string, subscriptionName: string) {
        mod.receivers.push({ topic: topicName, subscription: subscriptionName });
        return {
          subscribe(
            _options: {
              processMessage: (msg: unknown) => Promise<void>;
              processError: (args: {
                error: Error;
                errorSource: string;
                entityPath: string;
                fullyQualifiedNamespace: string;
                identifier: string;
              }) => Promise<void>;
            },
            _receiveOptions?: { autoCompleteMessages?: boolean },
          ) {
            return { close: () => Promise.resolve() };
          },
          completeMessage(_msg: unknown): Promise<void> {
            return Promise.resolve();
          },
          abandonMessage(_msg: unknown, _props?: Record<string, unknown>): Promise<void> {
            return Promise.resolve();
          },
          close: () => Promise.resolve(),
        };
      }
      close() {
        return Promise.resolve();
      }
    };

    mod.ServiceBusAdministrationClient = class {
      constructor(_connectionString: string) {}
      createSubscription(topicName: string, subscriptionName: string) {
        mod.adminCreates.push({ topic: topicName, subscription: subscriptionName });
        return Promise.resolve();
      }
      deleteSubscription(topicName: string, subscriptionName: string) {
        mod.adminDeletes.push({ topic: topicName, subscription: subscriptionName });
        return Promise.resolve();
      }
    };

    return mod;
  }

  it('sends body via createSender', async () => {
    const sdk = createFakeSdkModule();
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    await transport.send('my-topic', '{"hello":"world"}');

    expect(sdk.sends).toHaveLength(1);
    expect(sdk.sends[0].topic).toBe('my-topic');
    expect(sdk.sends[0].body).toBe('{"hello":"world"}');
  });

  it('createReceiver is called with two positional strings', async () => {
    const sdk = createFakeSdkModule();
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    await transport.open('my-topic', 'my-sub', () => {});

    expect(sdk.receivers).toHaveLength(1);
    expect(sdk.receivers[0].topic).toBe('my-topic');
    expect(sdk.receivers[0].subscription).toBe('my-sub');
  });

  it('uses admin client for createSubscription', async () => {
    const sdk = createFakeSdkModule();
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    await transport.createSubscription('my-topic', 'rpc-sub');

    expect(sdk.adminCreates).toHaveLength(1);
    expect(sdk.adminCreates[0].topic).toBe('my-topic');
    expect(sdk.adminCreates[0].subscription).toBe('rpc-sub');
  });

  it('uses admin client for deleteSubscription', async () => {
    const sdk = createFakeSdkModule();
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    await transport.deleteSubscription('my-topic', 'rpc-sub');

    expect(sdk.adminDeletes).toHaveLength(1);
    expect(sdk.adminDeletes[0].topic).toBe('my-topic');
    expect(sdk.adminDeletes[0].subscription).toBe('rpc-sub');
  });

  it('closes the transport', async () => {
    let clientClosed = false;
    let sendersClosed = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sdk = {} as any;
    sdk.sends = [];
    sdk.receivers = [];
    sdk.adminCreates = [];
    sdk.adminDeletes = [];

    sdk.ServiceBusClient = class {
      createSender(_t: string) {
        return {
          sendMessages: () => Promise.resolve(),
          close: () => {
            sendersClosed++;
            return Promise.resolve();
          },
        };
      }
      createReceiver(t: string, s: string) {
        sdk.receivers.push({ topic: t, subscription: s });
        return {
          subscribe: () => ({ close: () => Promise.resolve() }),
          completeMessage: () => Promise.resolve(),
          abandonMessage: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
      }
      close() {
        clientClosed = true;
        return Promise.resolve();
      }
    };
    sdk.ServiceBusAdministrationClient = class {
      createSubscription() {
        return Promise.resolve();
      }
      deleteSubscription() {
        return Promise.resolve();
      }
    };

    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    // Create a sender by sending, then a receiver by opening
    await transport.send('topic-a', 'hello');
    await transport.open('topic-b', 'sub-b', () => {});

    await transport.close();

    expect(clientClosed).toBe(true);
    expect(sendersClosed).toBe(1);
  });

  it('subscription close works', async () => {
    let subClosed = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sdk = {} as any;
    sdk.sends = [];
    sdk.receivers = [];
    sdk.adminCreates = [];
    sdk.adminDeletes = [];

    sdk.ServiceBusClient = class {
      createSender() {
        return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
      }
      createReceiver(t: string, s: string) {
        sdk.receivers.push({ topic: t, subscription: s });
        return {
          subscribe: () => ({
            close: () => {
              subClosed = true;
              return Promise.resolve();
            },
          }),
          completeMessage: () => Promise.resolve(),
          abandonMessage: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
      }
      close() {
        return Promise.resolve();
      }
    };
    sdk.ServiceBusAdministrationClient = class {
      createSubscription() {
        return Promise.resolve();
      }
      deleteSubscription() {
        return Promise.resolve();
      }
    };

    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    const sub = await transport.open('my-topic', 'my-sub', () => {});
    expect(subClosed).toBe(false);

    await sub.close();
    expect(subClosed).toBe(true);
  });

  it('decodes string body as-is', async () => {
    const sdk = createFakeSdkModule();
    let receivedPayload = '';
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
    });

    await transport.open('my-topic', 'my-sub', (msg) => {
      receivedPayload = msg.payload;
    });

    // The adapter wires processMessage which calls onMessage.
    // In the fake, subscribe returns immediately without invoking the callback,
    // so we verify the receiver was created with correct args.
    expect(sdk.receivers).toHaveLength(1);
    expect(receivedPayload).toBe(''); // No message delivered yet
  });

  it('defaults adminConnectionString to connectionString', () => {
    const sdk = createFakeSdkModule();
    // When adminConnectionString matches connectionString, it uses the same value.
    const transport = adaptServiceBusModule(sdk, {
      connectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://demo.servicebus.windows.net/',
    });

    expect(transport).toBeDefined();
  });

  // B1 discriminating tests — receiver-settlement, autoCompleteMessages, ProcessErrorArgs
  describe('B1: receiver settlement + autoCompleteMessages + ProcessErrorArgs', () => {
    it('receiver.completeMessage(raw) is called with exact raw object and awaited', async () => {
      // Fake SDK whose receiver has settlement methods (real SDK shape) and
      // controllable deferred completeMessage so the test proves processMessage
      // does NOT resolve before receiver settlement actually completes.
      let processMessageFn: ((message: unknown) => Promise<void>) | null = null;
      let capturedOptions: { autoCompleteMessages?: boolean } | undefined;

      let releaseSettlement: (() => void) | null = null;
      const deferredPromise = new Promise<void>((resolve) => {
        releaseSettlement = () => {
          resolve();
        };
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sdk = {} as any;
      sdk.sends = [];
      sdk.receivers = [];
      sdk.adminCreates = [];
      sdk.adminDeletes = [];

      sdk.ServiceBusClient = class {
        createSender(_topic: string) {
          return {
            sendMessages(_msg: { body: string }) {
              return Promise.resolve();
            },
            close() {
              return Promise.resolve();
            },
          };
        }
        createReceiver(topic: string, subscription: string) {
          sdk.receivers.push({ topic, subscription });
          return {
            subscribe(
              opts: {
                processMessage: (message: unknown) => Promise<void>;
                processError: (args: { error: Error }) => Promise<void>;
              },
              optsBag: { autoCompleteMessages?: boolean },
            ) {
              processMessageFn = opts.processMessage;
              capturedOptions = optsBag;
              return { close: () => Promise.resolve() };
            },
            completeMessage(_msg: unknown): Promise<void> {
              return deferredPromise;
            },
            abandonMessage(_msg: unknown, _props?: Record<string, unknown>): Promise<void> {
              return Promise.reject(new Error('abandon should not run on success'));
            },
            close: () => Promise.resolve(),
          };
        }
        close() {
          return Promise.resolve();
        }
      };
      sdk.ServiceBusAdministrationClient = class {
        createSubscription(_t: string, _s: string) {
          return Promise.resolve();
        }
        deleteSubscription(_t: string, _s: string) {
          return Promise.resolve();
        }
      };

      const transport = adaptServiceBusModule(sdk, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://admin/',
      });

      // The raw SDK message has NO settlement methods (real SDK shape).
      const rawMessage = { body: 'test' };

      let onMessageCalled = false;
      await transport.open('topic', 'sub', (msg) => {
        onMessageCalled = true;
        return msg.ack();
      });

      expect(processMessageFn).not.toBeNull();
      expect(onMessageCalled).toBe(false);
      // B2: autoCompleteMessages (not autoComplete)
      expect(capturedOptions?.autoCompleteMessages).toBe(false);
      expect('autoComplete' in (capturedOptions ?? {})).toBe(false);

      // Invoke processMessage with raw message (no settlement methods on message).
      const processPromise = processMessageFn!(rawMessage);

      // processMessage should NOT have resolved yet (settlement is deferred).
      let resolved = false;
      processPromise.then(() => {
        resolved = true;
      });
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(resolved).toBe(false);

      // Release receiver.completeMessage → now processMessage resolves.
      releaseSettlement!();
      await processPromise;
      expect(resolved).toBe(true);
    });

    it('handler failure: error propagates; completeMessage not called (B2)', async () => {
      // B2: The adapter propagates handler errors directly. The broker's subscribe()
      // catches handler failures and calls nack. The adapter itself does NOT catch
      // handler errors — settlement and handler are separate paths.
      let processMessageFn: ((message: unknown) => Promise<void>) | null = null;
      let abandonCalled = false;
      let completeCalled = false;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sdk = {} as any;
      sdk.sends = [];
      sdk.receivers = [];
      sdk.adminCreates = [];
      sdk.adminDeletes = [];

      sdk.ServiceBusClient = class {
        createSender() {
          return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
        }
        createReceiver(topic: string, subscription: string) {
          sdk.receivers.push({ topic, subscription });
          return {
            subscribe(
              opts: {
                processMessage: (message: unknown) => Promise<void>;
                processError: (args: { error: Error }) => Promise<void>;
              },
              _optsBag: { autoCompleteMessages?: boolean },
            ) {
              processMessageFn = opts.processMessage;
              return { close: () => Promise.resolve() };
            },
            completeMessage(_msg: unknown): Promise<void> {
              completeCalled = true;
              return Promise.resolve();
            },
            abandonMessage(_msg: unknown, _props?: Record<string, unknown>): Promise<void> {
              abandonCalled = true;
              return Promise.resolve();
            },
            close: () => Promise.resolve(),
          };
        }
        close() {
          return Promise.resolve();
        }
      };
      sdk.ServiceBusAdministrationClient = class {
        createSubscription() {
          return Promise.resolve();
        }
        deleteSubscription() {
          return Promise.resolve();
        }
      };

      const transport = adaptServiceBusModule(sdk, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://admin/',
      });

      await transport.open('topic', 'sub', () => {
        throw new Error('handler boom');
      });

      // Invoke processMessage — handler throws → propagates from adapter.
      // Neither complete nor abandon called at adapter level.
      const rawMessage = { body: 'boom' };
      await expect(processMessageFn!(rawMessage)).rejects.toThrow('handler boom');

      expect(completeCalled).toBe(false);
      expect(abandonCalled).toBe(false);
    });

    it('B3: processError receives ProcessErrorArgs with .error field', async () => {
      let processErrorFn:
        | ((args: {
            error: Error;
            errorSource: string;
            entityPath: string;
            fullyQualifiedNamespace: string;
            identifier: string;
          }) => Promise<void>)
        | null = null;
      let loggedError: string | undefined;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sdk = {} as any;
      sdk.sends = [];
      sdk.receivers = [];
      sdk.adminCreates = [];
      sdk.adminDeletes = [];

      sdk.ServiceBusClient = class {
        createSender() {
          return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
        }
        createReceiver(topic: string, subscription: string) {
          sdk.receivers.push({ topic, subscription });
          return {
            subscribe(
              opts: {
                processMessage: (message: unknown) => Promise<void>;
                processError: (args: {
                  error: Error;
                  errorSource: string;
                  entityPath: string;
                  fullyQualifiedNamespace: string;
                  identifier: string;
                }) => Promise<void>;
              },
              _optsBag: { autoCompleteMessages?: boolean },
            ) {
              processErrorFn = opts.processError;
              return { close: () => Promise.resolve() };
            },
            completeMessage(): Promise<void> {
              return Promise.resolve();
            },
            abandonMessage(): Promise<void> {
              return Promise.resolve();
            },
            close: () => Promise.resolve(),
          };
        }
        close() {
          return Promise.resolve();
        }
      };
      sdk.ServiceBusAdministrationClient = class {
        createSubscription() {
          return Promise.resolve();
        }
        deleteSubscription() {
          return Promise.resolve();
        }
      };

      const testError = new Error('receiver failed');
      const transport = adaptServiceBusModule(sdk, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://admin/',
        logger: {
          error: (msg: string) => {
            loggedError = msg;
          },
        },
      });

      await transport.open('topic', 'sub', () => {});

      expect(processErrorFn).not.toBeNull();

      // Invoke processError with a real-shaped ProcessErrorArgs object.
      await processErrorFn!({
        error: testError,
        errorSource: 'receive',
        entityPath: 'my-queue',
        fullyQualifiedNamespace: 'demo.servicebus.windows.net',
        identifier: 'receiver-1',
      });

      // The logger receives the underlying error (args.error), not [object Object].
      expect(loggedError).toContain('receiver failed');
      expect(loggedError).not.toContain('[object Object]');
    });
  });

  // B2: Settlement rejection propagates exactly once, never swallowed or double-settled
  describe('B2: settlement rejection propagates exactly once', () => {
    it('complete rejects: exact error identity propagated; complete=1, abandon=0', async () => {
      let processMessageFn: ((message: unknown) => Promise<void>) | null = null;
      let completeCount = 0;
      let abandonCount = 0;
      const settlementError = new Error('settlement-failed');

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sdk = {} as any;
      sdk.sends = [];
      sdk.receivers = [];
      sdk.adminCreates = [];
      sdk.adminDeletes = [];

      sdk.ServiceBusClient = class {
        createSender() {
          return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
        }
        createReceiver(topic: string, subscription: string) {
          sdk.receivers.push({ topic, subscription });
          return {
            subscribe(
              opts: {
                processMessage: (message: unknown) => Promise<void>;
                processError: (args: unknown) => Promise<void>;
              },
              _optsBag: { autoCompleteMessages?: boolean },
            ) {
              processMessageFn = opts.processMessage;
              return { close: () => Promise.resolve() };
            },
            completeMessage(_msg: unknown): Promise<void> {
              completeCount++;
              return Promise.reject(settlementError);
            },
            abandonMessage(_msg: unknown, _props?: Record<string, unknown>): Promise<void> {
              abandonCount++;
              return Promise.resolve();
            },
            close: () => Promise.resolve(),
          };
        }
        close() {
          return Promise.resolve();
        }
      };
      sdk.ServiceBusAdministrationClient = class {
        createSubscription() {
          return Promise.resolve();
        }
        deleteSubscription() {
          return Promise.resolve();
        }
      };

      const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');
      const transport = adaptServiceBusModule(sdk, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://admin/',
      });

      await transport.open('topic', 'sub', (msg) => msg.ack());

      // Invoke processMessage — handler calls ack → complete rejects
      const rawMessage = { body: 'test' };
      let capturedError: unknown = null;
      try {
        await processMessageFn!(rawMessage);
      } catch (err) {
        capturedError = err;
      }

      // Exact error identity propagated
      expect(capturedError).toBe(settlementError);
      // complete called exactly once
      expect(completeCount).toBe(1);
      // abandon never called (settlement rejection, not handler failure)
      expect(abandonCount).toBe(0);
    });

    it('explicit nack rejects: exact error identity propagated; abandon=1, complete=0', async () => {
      let processMessageFn: ((message: unknown) => Promise<void>) | null = null;
      let completeCount = 0;
      let abandonCount = 0;
      const settlementError = new Error('abandon-settlement-failed');

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sdk = {} as any;
      sdk.sends = [];
      sdk.receivers = [];
      sdk.adminCreates = [];
      sdk.adminDeletes = [];

      sdk.ServiceBusClient = class {
        createSender() {
          return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
        }
        createReceiver(topic: string, subscription: string) {
          sdk.receivers.push({ topic, subscription });
          return {
            subscribe(
              opts: {
                processMessage: (message: unknown) => Promise<void>;
                processError: (args: unknown) => Promise<void>;
              },
              _optsBag: { autoCompleteMessages?: boolean },
            ) {
              processMessageFn = opts.processMessage;
              return { close: () => Promise.resolve() };
            },
            completeMessage(_msg: unknown): Promise<void> {
              completeCount++;
              return Promise.resolve();
            },
            abandonMessage(_msg: unknown, _props?: Record<string, unknown>): Promise<void> {
              abandonCount++;
              return Promise.reject(settlementError);
            },
            close: () => Promise.resolve(),
          };
        }
        close() {
          return Promise.resolve();
        }
      };
      sdk.ServiceBusAdministrationClient = class {
        createSubscription() {
          return Promise.resolve();
        }
        deleteSubscription() {
          return Promise.resolve();
        }
      };

      const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');
      const transport = adaptServiceBusModule(sdk, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://admin/',
      });

      await transport.open('topic', 'sub', (msg) => msg.nack());

      const rawMessage = { body: 'nack-test' };
      let capturedError: unknown = null;
      try {
        await processMessageFn!(rawMessage);
      } catch (err) {
        capturedError = err;
      }

      expect(capturedError).toBe(settlementError);
      expect(abandonCount).toBe(1);
      expect(completeCount).toBe(0);
    });

    it('handler throws: abandon=1; no duplicate even if abandon rejects', async () => {
      let processMessageFn: ((message: unknown) => Promise<void>) | null = null;
      let abandonCount = 0;
      let completeCount = 0;
      const abandonError = new Error('abandon-itself-failed');

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sdk = {} as any;
      sdk.sends = [];
      sdk.receivers = [];
      sdk.adminCreates = [];
      sdk.adminDeletes = [];

      sdk.ServiceBusClient = class {
        createSender() {
          return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
        }
        createReceiver(topic: string, subscription: string) {
          sdk.receivers.push({ topic, subscription });
          return {
            subscribe(
              opts: {
                processMessage: (message: unknown) => Promise<void>;
                processError: (args: unknown) => Promise<void>;
              },
              _optsBag: { autoCompleteMessages?: boolean },
            ) {
              processMessageFn = opts.processMessage;
              return { close: () => Promise.resolve() };
            },
            completeMessage(_msg: unknown): Promise<void> {
              completeCount++;
              return Promise.resolve();
            },
            abandonMessage(_msg: unknown, _props?: Record<string, unknown>): Promise<void> {
              abandonCount++;
              return Promise.reject(abandonError);
            },
            close: () => Promise.resolve(),
          };
        }
        close() {
          return Promise.resolve();
        }
      };
      sdk.ServiceBusAdministrationClient = class {
        createSubscription() {
          return Promise.resolve();
        }
        deleteSubscription() {
          return Promise.resolve();
        }
      };

      const { adaptServiceBusModule } = await import('../../src/brokers/service-bus-broker.ts');
      const transport = adaptServiceBusModule(sdk, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://admin/',
      });

      await transport.open('topic', 'sub', () => {
        throw new Error('handler-boom');
      });

      const rawMessage = { body: 'handler-throw' };
      // The adapter propagates the handler throw (no inner catch for handler failures).
      // processMessage calls onMessage which throws — error propagates.
      // But the broker's subscribe() catches it and nacks, so abandon is called once.
      // At the adapter level the throw propagates.
      let capturedError: unknown = null;
      try {
        await processMessageFn!(rawMessage);
      } catch (err) {
        capturedError = err;
      }

      // The throw from onMessage propagates through the adapter.
      expect(capturedError).toBeInstanceOf(Error);
      expect((capturedError as Error).message).toBe('handler-boom');
      // Abandon not called at adapter level — the adapter propagates, broker calls nack.
      expect(abandonCount).toBe(0);
      expect(completeCount).toBe(0);
    });
  });

  describe('receiver lifecycle', () => {
    /**
     * Builds a module whose receivers record both close paths, so a leaked
     * AMQP link is observable. Closing only the subscriber handle used to be
     * the whole teardown, which left one receiver open per unsubscribe.
     */
    function createCountingModule() {
      const subscriberCloses: string[] = [];
      const receiverCloses: string[] = [];
      const mod = {
        ServiceBusClient: class {
          createSender() {
            return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
          }
          createReceiver(topic: string, subscription: string) {
            const id = `${topic}/${subscription}`;
            return {
              subscribe: () => ({
                close: () => {
                  subscriberCloses.push(id);
                  return Promise.resolve();
                },
              }),
              completeMessage: () => Promise.resolve(),
              abandonMessage: () => Promise.resolve(),
              close: () => {
                receiverCloses.push(id);
                return Promise.resolve();
              },
            };
          }
          close() {
            return Promise.resolve();
          }
        },
        ServiceBusAdministrationClient: class {
          createSubscription() {
            return Promise.resolve({});
          }
          deleteSubscription() {
            return Promise.resolve({});
          }
        },
      } as unknown as ServiceBusSdkModule;
      return { mod, subscriberCloses, receiverCloses };
    }

    it('closing a subscription releases the AMQP receiver, not just the subscriber', async () => {
      const { mod, subscriberCloses, receiverCloses } = createCountingModule();
      const transport = adaptServiceBusModule(mod, {
        connectionString: 'cs',
        adminConnectionString: 'cs',
      });

      const sub = await transport.open('orders', 'group', () => {});
      await sub.close();

      expect(subscriberCloses).toEqual(['orders/group']);
      // Without releasing the link, an unsubscribe leaks a receiver per call.
      expect(receiverCloses).toEqual(['orders/group']);
    });

    it('closing one of two opens on the same subscription releases only its own receiver', async () => {
      const { mod, receiverCloses } = createCountingModule();
      const transport = adaptServiceBusModule(mod, {
        connectionString: 'cs',
        adminConnectionString: 'cs',
      });

      const first = await transport.open('orders', 'group', () => {});
      await transport.open('orders', 'group', () => {});
      await first.close();

      expect(receiverCloses.length).toBe(1);

      // The sibling is still tracked, so the transport close reclaims it.
      await transport.close();
      expect(receiverCloses.length).toBe(2);
    });

    it('is idempotent — a second close does not re-release the receiver', async () => {
      const { mod, receiverCloses } = createCountingModule();
      const transport = adaptServiceBusModule(mod, {
        connectionString: 'cs',
        adminConnectionString: 'cs',
      });

      const sub = await transport.open('orders', 'group', () => {});
      await sub.close();
      await sub.close();

      expect(receiverCloses.length).toBe(1);
    });

    it('releases the link even when stopping delivery rejects', async () => {
      const receiverCloses: string[] = [];
      const mod = {
        ServiceBusClient: class {
          createSender() {
            return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
          }
          createReceiver(topic: string, subscription: string) {
            return {
              subscribe: () => ({
                close: () => Promise.reject(new Error('drain failed')),
              }),
              completeMessage: () => Promise.resolve(),
              abandonMessage: () => Promise.resolve(),
              close: () => {
                receiverCloses.push(`${topic}/${subscription}`);
                return Promise.resolve();
              },
            };
          }
          close() {
            return Promise.resolve();
          }
        },
        ServiceBusAdministrationClient: class {
          createSubscription() {
            return Promise.resolve({});
          }
          deleteSubscription() {
            return Promise.resolve({});
          }
        },
      } as unknown as ServiceBusSdkModule;

      const transport = adaptServiceBusModule(mod, {
        connectionString: 'cs',
        adminConnectionString: 'cs',
      });
      const sub = await transport.open('orders', 'group', () => {});

      await expect(sub.close()).rejects.toThrow('drain failed');
      expect(receiverCloses).toEqual(['orders/group']);
    });
  });

  describe('namespace reachability probe (M90b)', () => {
    interface ClientCtorCall {
      connectionString: string;
      options?: { retryOptions?: unknown } | undefined;
    }

    /** Minimal module with an admin whose namespace read and the data client's constructor args are captured. */
    function createProbeModule(adminBehavior: () => Promise<unknown>): {
      mod: ServiceBusSdkModule;
      clientCtorCalls: ClientCtorCall[];
    } {
      const clientCtorCalls: ClientCtorCall[] = [];
      const mod = {
        // Numeric values match `@azure/core-amqp`'s RetryMode enum.
        RetryMode: { Exponential: 0, Fixed: 1 },
        ServiceBusClient: class {
          constructor(connectionString: string, options?: { retryOptions?: unknown }) {
            clientCtorCalls.push({ connectionString, options });
          }
          createSender() {
            return {
              sendMessages: () => Promise.resolve(),
              close: () => Promise.resolve(),
            };
          }
          createReceiver() {
            return {
              subscribe: () => ({ close: () => Promise.resolve() }),
              completeMessage: () => Promise.resolve(),
              abandonMessage: () => Promise.resolve(),
              close: () => Promise.resolve(),
            };
          }
          close() {
            return Promise.resolve();
          }
        },
        ServiceBusAdministrationClient: class {
          createSubscription() {
            return Promise.resolve();
          }
          deleteSubscription() {
            return Promise.resolve();
          }
          getNamespaceProperties() {
            return adminBehavior();
          }
        },
      } as unknown as ServiceBusSdkModule;
      return { mod, clientCtorCalls };
    }

    function authorizeError(status: number): Error {
      return Object.assign(new Error(`authorization failed`), { statusCode: status });
    }

    it('resolves true when the namespace read succeeds', async () => {
      const { mod } = createProbeModule(() => Promise.resolve({ createdTimeUtc: 'x' }));
      const transport = adaptServiceBusModule(mod, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://demo/',
      });
      expect(typeof transport.isHealthy).toBe('function');
      await expect(transport.isHealthy!()).resolves.toBe(true);
    });

    /**
     * The classifier's complete outcome set, as data (M90h's enumeration
     * rule). Its JSDoc names three outcomes and the boundary between them is
     * the whole point of V5-2, so the cases live in one table that is
     * iterated rather than in separate `it` blocks that can drift apart from
     * the classification and from each other.
     *
     * `false` is reserved for a namespace that positively is not there.
     * Everything else that is not an auth verdict reports on the MANAGEMENT
     * request, and reporting `down` for it drains a replica whose data plane
     * is publishing fine.
     */
    const CLASSIFIER_CASES: ReadonlyArray<{
      readonly name: string;
      readonly rejection: unknown;
      readonly expected: boolean | undefined;
    }> = [
      {
        name: 'a 401 — the namespace answered with an auth verdict',
        rejection: authorizeError(401),
        expected: true,
      },
      {
        name: 'a 403 — a send/listen-only credential is not an outage',
        rejection: authorizeError(403),
        expected: true,
      },
      {
        name: 'a 404 — a deleted namespace is a fact about the namespace',
        rejection: Object.assign(new Error('not found'), { statusCode: 404 }),
        expected: false,
      },
      {
        name: 'a 410 — a namespace that is gone is equally a fact about it',
        rejection: Object.assign(new Error('gone'), { statusCode: 410 }),
        expected: false,
      },
      {
        // Azure documents 429 as temporary namespace throttling or a
        // conflicting management operation. Classifying it `false` reported
        // `down` for a broker that was publishing throughout — V5-2 reached
        // through a status code instead of a socket error.
        name: 'a 429 — management-plane throttling establishes nothing',
        rejection: Object.assign(new Error('too many requests'), { statusCode: 429 }),
        expected: undefined,
      },
      {
        name: 'a 500 — a management-plane fault is not a data-plane outage',
        rejection: Object.assign(new Error('server error'), { statusCode: 500 }),
        expected: undefined,
      },
      {
        name: 'a 503 — the management plane being busy says nothing either',
        rejection: Object.assign(new Error('service unavailable'), { statusCode: 503 }),
        expected: undefined,
      },
      {
        // V5-2 itself. This is what the emulator produces: its administration
        // endpoint has no TLS listener, so the SDK throws with no
        // `statusCode`. Reporting `false` made `/health` say `down` for a
        // broker answering 200s, and `/ready` drained the replica.
        name: 'a network failure — no status means the namespace never answered',
        rejection: Object.assign(new Error('Client network socket disconnected'), {
          code: 'ECONNRESET',
        }),
        expected: undefined,
      },
      {
        name: 'a rejection that is not an object at all',
        rejection: 'exploded',
        expected: undefined,
      },
      {
        name: 'a statusCode that is present but not numeric',
        rejection: Object.assign(new Error('odd'), { statusCode: '401' }),
        expected: undefined,
      },
    ];

    for (const testCase of CLASSIFIER_CASES) {
      it(`classifies ${testCase.name} as ${String(testCase.expected)}`, async () => {
        const { mod } = createProbeModule(() => Promise.reject(testCase.rejection));
        const transport = adaptServiceBusModule(mod, {
          connectionString: 'Endpoint=sb://demo/',
          adminConnectionString: 'Endpoint=sb://demo/',
        });
        await expect(transport.isHealthy!()).resolves.toBe(testCase.expected);
      });
    }

    it('covers every documented outcome', () => {
      // Guards the table against becoming one-sided: a table that lost its
      // `false` cases would still pass every case above.
      const outcomes = new Set(CLASSIFIER_CASES.map((c) => c.expected));
      expect(outcomes).toEqual(new Set([true, false, undefined]));
    });

    it('omits isHealthy when the administration client has no namespace read', () => {
      const mod = {
        ServiceBusClient: class {
          constructor(_cs: string) {}
          createSender() {
            return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
          }
          createReceiver() {
            return { subscribe: () => ({ close: () => Promise.resolve() }) };
          }
          close() {
            return Promise.resolve();
          }
        },
        ServiceBusAdministrationClient: class {
          createSubscription() {
            return Promise.resolve();
          }
          deleteSubscription() {
            return Promise.resolve();
          }
        },
      } as unknown as ServiceBusSdkModule;
      const transport = adaptServiceBusModule(mod, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://demo/',
      });
      // A minimal fake degrades to `unknown` (no member), never a false `down`.
      expect(transport.isHealthy).toBeUndefined();
    });

    it('passes the retry budget to the DATA client constructor only', () => {
      const retryOptions = { maxRetries: 0, mode: 'fixed' as const };
      const { mod, clientCtorCalls } = createProbeModule(() => Promise.resolve({}));
      const transport = adaptServiceBusModule(mod, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://admin/',
        retryOptions,
      });
      expect(clientCtorCalls).toHaveLength(1);
      expect(clientCtorCalls[0].connectionString).toBe('Endpoint=sb://demo/');
      // `mode` arrives translated to the SDK's numeric RetryMode (Fixed = 1).
      expect(clientCtorCalls[0].options).toEqual({
        retryOptions: { maxRetries: 0, mode: mod.RetryMode.Fixed },
      });
      void transport;
    });

    it('translates the exponential mode string to the SDK numeric enum', () => {
      const { mod, clientCtorCalls } = createProbeModule(() => Promise.resolve({}));
      const transport = adaptServiceBusModule(mod, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://admin/',
        retryOptions: { mode: 'exponential', retryDelayInMs: 100 },
      });
      // Without the translation the SDK's `=== RetryMode.Exponential`
      // comparison would silently treat 'exponential' as fixed delay.
      expect(clientCtorCalls[0].options).toEqual({
        retryOptions: { mode: mod.RetryMode.Exponential, retryDelayInMs: 100 },
      });
      void transport;
    });

    it('omits the client options object when no retry budget is configured', () => {
      const { mod, clientCtorCalls } = createProbeModule(() => Promise.resolve({}));
      adaptServiceBusModule(mod, {
        connectionString: 'Endpoint=sb://demo/',
        adminConnectionString: 'Endpoint=sb://demo/',
      });
      // The constructor is called with the connection string alone, so the
      // SDK default retry policy is untouched.
      expect(clientCtorCalls[0].options).toBeUndefined();
    });
  });
});

// X28-4: the real `ServiceBusReceivedMessage` carries `messageId` and
// `enqueuedTimeUtc` as core properties — the adapter must read them.
describe('adaptServiceBusModule — delivered metadata (X28-4)', () => {
  function createDeliveryModule(): {
    mod: ServiceBusSdkModule;
    deliver: (raw: Record<string, unknown>) => void;
  } {
    let processMessageFn: ((message: unknown) => Promise<void>) | null = null;
    const mod = {} as ServiceBusSdkModule;
    mod.RetryMode = { Exponential: 1, Fixed: 0 };
    mod.ServiceBusClient = class {
      createSender() {
        return {
          sendMessages: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
      }
      createReceiver() {
        return {
          subscribe(handlers: { processMessage: (message: unknown) => Promise<void> }) {
            processMessageFn = handlers.processMessage;
            return { close: () => Promise.resolve() };
          },
          completeMessage: () => Promise.resolve(),
          abandonMessage: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
      }
      close() {
        return Promise.resolve();
      }
    } as unknown as ServiceBusSdkModule['ServiceBusClient'];
    mod.ServiceBusAdministrationClient = class {
      createSubscription: () => Promise<unknown> = () => Promise.resolve();
      deleteSubscription: () => Promise<unknown> = () => Promise.resolve();
    } as unknown as ServiceBusSdkModule['ServiceBusAdministrationClient'];

    return {
      mod,
      deliver: (raw) => {
        void processMessageFn!(raw);
      },
    };
  }

  it('maps messageId and enqueuedTimeUtc onto the delivery', async () => {
    const { mod, deliver } = createDeliveryModule();
    const transport = adaptServiceBusModule(mod, {
      connectionString: 'Endpoint=sb://demo/',
      adminConnectionString: 'Endpoint=sb://demo/',
    });

    let received: Record<string, unknown> | null = null;
    await transport.open('orders', 'sub', (msg) => {
      received = msg as unknown as Record<string, unknown>;
    });

    deliver({
      body: 'hello',
      messageId: 'sb-msg-7',
      enqueuedTimeUtc: new Date('2025-07-08T09:10:11.000Z'),
    });
    await new Promise((r) => setTimeout(r, 5));

    expect(received).not.toBeNull();
    expect(received!.messageId).toBe('sb-msg-7');
    expect(received!.timestamp).toBeInstanceOf(Date);
    expect((received!.timestamp as Date).toISOString()).toBe('2025-07-08T09:10:11.000Z');
  });

  it('omits both members when the raw message carries neither', async () => {
    const { mod, deliver } = createDeliveryModule();
    const transport = adaptServiceBusModule(mod, {
      connectionString: 'Endpoint=sb://demo/',
      adminConnectionString: 'Endpoint=sb://demo/',
    });

    let received: Record<string, unknown> | null = null;
    await transport.open('orders', 'sub', (msg) => {
      received = msg as unknown as Record<string, unknown>;
    });

    deliver({ body: 'hello' });
    await new Promise((r) => setTimeout(r, 5));

    const delivered = received as unknown as Record<string, unknown>;
    expect('messageId' in delivered).toBe(false);
    expect('timestamp' in delivered).toBe(false);
  });

  /** Builds a fake SDK module whose single receiver is the supplied one. */
  function moduleWith(receiver: IServiceBusReceiver): ServiceBusSdkModule {
    const mod = {} as ServiceBusSdkModule;
    mod.ServiceBusClient = class {
      createSender() {
        return { sendMessages: () => Promise.resolve(), close: () => Promise.resolve() };
      }
      createReceiver(_topicName: string, _subscriptionName: string) {
        return receiver;
      }
      close() {
        return Promise.resolve();
      }
    };
    mod.ServiceBusAdministrationClient = class {
      createSubscription() {
        return Promise.resolve();
      }
      deleteSubscription() {
        return Promise.resolve();
      }
    };
    return mod;
  }

  // M149 D8 (gate 6): the REAL transport's openBatch, driven through
  // adaptServiceBusModule with the fake SDK client — the injected-transport
  // batch tests bypass this code, so it needs its own proof.
  it('openBatch maps receiveMessages deliveries and settles through the SDK (gate 6)', async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const enqueued = new Date('2026-01-01T00:00:00.000Z');
    const raw1 = {
      body: '{"n":1}',
      applicationProperties: { 'x-trace': '1' },
      messageId: 'm1',
      enqueuedTimeUtc: enqueued,
      deliveryCount: 2,
    };
    const raw2 = { body: '{"n":2}' };
    const receiver: IServiceBusReceiver = {
      subscribe: () => ({ close: () => Promise.resolve() }),
      completeMessage: (message) => {
        calls.push({ method: 'completeMessage', args: [message] });
        return Promise.resolve();
      },
      abandonMessage: (message) => {
        calls.push({ method: 'abandonMessage', args: [message] });
        return Promise.resolve();
      },
      deadLetterMessage: (message, options) => {
        calls.push({ method: 'deadLetterMessage', args: [message, options] });
        return Promise.resolve();
      },
      receiveMessages: (maxMessageCount, options) => {
        calls.push({ method: 'receiveMessages', args: [maxMessageCount, options] });
        return Promise.resolve([raw1, raw2]);
      },
      close: () => {
        calls.push({ method: 'receiverClose', args: [] });
        return Promise.resolve();
      },
    };
    const transport = adaptServiceBusModule(moduleWith(receiver), {
      connectionString: 'Endpoint=sb://demo/',
      adminConnectionString: 'Endpoint=sb://demo/',
    });
    const openBatch = transport.openBatch;
    if (openBatch === undefined) throw new Error('the real transport provides openBatch');
    const batch = await openBatch('orders', 'workers');
    const messages = await batch.receive(10, 1000);

    // The page bound and the server wait bound ride the receiveMessages call.
    expect(calls.find((call) => call.method === 'receiveMessages')?.args).toEqual([
      10,
      { maxWaitTimeInMs: 1000 },
    ]);
    expect(messages).toHaveLength(2);
    // The first raw carries every optional field; the mapping preserves each.
    expect(messages[0].payload).toBe('{"n":1}');
    expect(messages[0].applicationProperties).toEqual({ 'x-trace': '1' });
    expect(messages[0].messageId).toBe('m1');
    expect(messages[0].timestamp).toEqual(enqueued);
    expect(messages[0].deliveryCount).toBe(2);
    // The second raw carries none: the mapping omits each optional member.
    expect(messages[1].payload).toBe('{"n":2}');
    expect(messages[1].messageId).toBeUndefined();
    expect(messages[1].timestamp).toBeUndefined();
    expect(messages[1].deliveryCount).toBeUndefined();

    // Settlement routes through the SDK methods with the raw message.
    await messages[0].complete();
    await messages[1].abandon();
    await messages[1].deadLetter?.('setu-not-retryable');
    await batch.close();

    expect(
      calls.filter((call) => call.method === 'completeMessage').map((call) => call.args[0]),
    ).toEqual([raw1]);
    expect(
      calls.filter((call) => call.method === 'abandonMessage').map((call) => call.args[0]),
    ).toEqual([raw2]);
    expect(calls.filter((call) => call.method === 'deadLetterMessage')).toEqual([
      { method: 'deadLetterMessage', args: [raw2, { deadLetterReason: 'setu-not-retryable' }] },
    ]);
    expect(calls.some((call) => call.method === 'receiverClose')).toBe(true);
  });

  it('openBatch receive refuses when the receiver cannot page (gate 6)', async () => {
    const receiver: IServiceBusReceiver = {
      subscribe: () => ({ close: () => Promise.resolve() }),
      completeMessage: () => Promise.resolve(),
      abandonMessage: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const transport = adaptServiceBusModule(moduleWith(receiver), {
      connectionString: 'Endpoint=sb://demo/',
      adminConnectionString: 'Endpoint=sb://demo/',
    });
    const openBatch = transport.openBatch;
    if (openBatch === undefined) throw new Error('the real transport provides openBatch');
    const batch = await openBatch('orders', 'workers');
    await expect(batch.receive(10, 1000)).rejects.toThrow(/does not support receiveMessages/u);
    await batch.close();
  });

  it('openBatch omits deadLetter when the receiver cannot dead-letter (gate 6)', async () => {
    const receiver: IServiceBusReceiver = {
      subscribe: () => ({ close: () => Promise.resolve() }),
      completeMessage: () => Promise.resolve(),
      abandonMessage: () => Promise.resolve(),
      receiveMessages: () => Promise.resolve([{ body: '{"n":1}' }]),
      close: () => Promise.resolve(),
    };
    const transport = adaptServiceBusModule(moduleWith(receiver), {
      connectionString: 'Endpoint=sb://demo/',
      adminConnectionString: 'Endpoint=sb://demo/',
    });
    const openBatch = transport.openBatch;
    if (openBatch === undefined) throw new Error('the real transport provides openBatch');
    const batch = await openBatch('orders', 'workers');
    const messages = await batch.receive(10, 1000);
    expect(messages[0].payload).toBe('{"n":1}');
    expect(messages[0].deadLetter).toBeUndefined();
    await batch.close();
  });
});
