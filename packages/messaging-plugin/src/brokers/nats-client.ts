/** Loads the optional NATS transport and binds JetStream to its connection. @module */
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { INatsConnection, INatsHeaders } from '../interfaces/index.ts';

const REQUIRED_METHODS = ['request', 'publish', 'subscribe', 'close'] as const;

/** Checks for the methods and the `options` that the JetStream client reads from a connection. */
export function validateClient(client: unknown): client is INatsConnection {
  return (
    client !== null &&
    typeof client === 'object' &&
    typeof (client as Record<string, unknown>).jetstream !== 'function' &&
    REQUIRED_METHODS.every(
      (method) => typeof (client as Record<string, unknown>)[method] === 'function',
    ) &&
    'options' in client
  );
}

/** Replaces the runtime's error for an unreadable address, which holds the whole address. */
function refuseUnreadableUrl(error: unknown): never {
  if (
    error instanceof TypeError &&
    ((error as { code?: unknown }).code === 'ERR_INVALID_URL' ||
      error.message.startsWith('Invalid URL'))
  ) {
    throw new TypeError(
      'NatsBroker: url is not a valid server address. Use a host and a port, such as nats://localhost:4222.',
    );
  }
  throw error;
}

/** Resolves a core connection and the JetStream operations that use it. */
export async function resolveClient(
  url: string,
  reconnect: { maxReconnectAttempts: number; reconnectTimeWait: number },
  injectedClient?: INatsConnection,
): Promise<ResolvedNatsClient> {
  let transport: typeof import('@nats-io/transport-node') | undefined;
  if (injectedClient === undefined) {
    try {
      transport = await import('@nats-io/transport-node');
    } catch (cause) {
      throw new OptionalDependencyUnavailableError('@nats-io/transport-node', {
        requiredBy: '@setu-ts/messaging-plugin',
        cause,
      });
    }
  } else {
    if (typeof injectedClient?.jetstream === 'function') {
      throw new Error(
        'NatsBroker: client is a connection of the nats 2.x package. Open it with connect() from @nats-io/transport-node 3.5 or a later 3.x.',
      );
    }
    if (!validateClient(injectedClient)) {
      throw new Error(
        'Injected NATS client does not match the required structural shape ' +
          `(needs: ${REQUIRED_METHODS.join(', ')}, options). ` +
          'Pass a connection opened with connect() from @nats-io/transport-node.',
      );
    }
    if (injectedClient.isClosed?.() === true) {
      throw new Error('NatsBroker: client is a closed connection. Pass an open one.');
    }
  }

  let js: typeof import('@nats-io/jetstream');
  try {
    js = await import('@nats-io/jetstream');
  } catch (cause) {
    throw new OptionalDependencyUnavailableError('@nats-io/jetstream', {
      requiredBy: '@setu-ts/messaging-plugin',
      cause,
    });
  }

  const connection =
    transport === undefined
      ? injectedClient!
      : await transport.connect({ servers: url, ...reconnect }).catch(refuseUnreadableUrl);
  // `INatsConnection` declares less than JetStream reads, so only a real connection works here.
  const core = connection as Parameters<typeof js.jetstream>[0];
  return {
    connection,
    jetstream: () => js.jetstream(core),
    jetstreamManager: () => js.jetstreamManager(core),
    headersFactory: transport?.headers,
  };
}

/** The bound JetStream operations and the transport's own header factory. */
export interface ResolvedNatsClient {
  readonly connection: INatsConnection;
  readonly jetstream: () => unknown;
  readonly jetstreamManager: () => Promise<unknown>;
  readonly headersFactory: (() => INatsHeaders) | undefined;
}
