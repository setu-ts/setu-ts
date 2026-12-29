/** Loads the optional NATS transport and binds JetStream to its connection. @module */
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { INatsConnection, INatsHeaders } from '../interfaces/index.ts';

const REQUIRED_METHODS = ['request', 'publish', 'subscribe', 'close'] as const;

/** Checks the core connection methods used by the JetStream client. */
export function validateClient(client: unknown): client is INatsConnection {
  return (
    client !== null &&
    typeof client === 'object' &&
    typeof (client as Record<string, unknown>).jetstream !== 'function' &&
    REQUIRED_METHODS.every(
      (method) => typeof (client as Record<string, unknown>)[method] === 'function',
    )
  );
}

const REQUIRED_BY = '@setu-ts/messaging-plugin';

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
        requiredBy: REQUIRED_BY,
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
          `(needs: ${REQUIRED_METHODS.join(', ')})`,
      );
    }
  }

  let js: typeof import('@nats-io/jetstream');
  try {
    js = await import('@nats-io/jetstream');
  } catch (cause) {
    throw new OptionalDependencyUnavailableError('@nats-io/jetstream', {
      requiredBy: REQUIRED_BY,
      cause,
    });
  }

  const connection =
    transport === undefined
      ? injectedClient!
      : await transport.connect({ servers: url, ...reconnect });
  // Injected connections expose a structural subset of the driver's public type.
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
