// A relative source import, not `@setu-ts/sdk`: this file also runs under
// plain Node and Bun with type stripping, which do not resolve workspace paths.
import {
  createRealtimeClient,
  createSseClient,
  RealtimeAckError,
} from '../../packages/sdk/src/index.ts';
import { CHAT_SOCKET_PATH, IDLE_SOCKET_PATH, SMOKE_TOKEN } from './src/contract.ts';

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Checks that the SSE client reconnects with `Last-Event-ID` and skips heartbeats. */
async function checkSseClient(baseUrl: string): Promise<void> {
  const received: Array<{ readonly id?: string }> = [];
  let twoEventsArrived: () => void = () => {};
  const complete = new Promise<void>((resolve) => {
    twoEventsArrived = resolve;
  });
  const sse = createSseClient({
    url: `${baseUrl}/events`,
    headers: { authorization: `Bearer ${SMOKE_TOKEN}` },
    reconnect: { delayMs: 1, maxAttempts: 3 },
    onEvent: (event) => {
      received.push(event);
      if (received.length === 2) twoEventsArrived();
    },
  });
  try {
    await Promise.race([
      complete,
      wait(2_000).then(() =>
        Promise.reject(new Error('SSE reconnect did not deliver two events.')),
      ),
    ]);
  } finally {
    sse.close();
  }

  if (received.some((event) => event.id === undefined)) {
    throw new Error('An SSE heartbeat comment leaked as an event.');
  }
  const { resumedWith } = (await (await fetch(`${baseUrl}/resume`)).json()) as {
    resumedWith: string | null;
  };
  if (resumedWith !== received[0]?.id) {
    throw new Error('The SSE reconnect did not send Last-Event-ID.');
  }
}

/** Checks that a read-only WebSocket client survives the server's idle sweep. */
async function checkIdleSocket(baseUrl: string): Promise<void> {
  let closedUnexpectedly = false;
  let stopping = false;
  let opened: () => void = () => {};
  const open = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const socket = createRealtimeClient({
    url: baseUrl.replace(/^http/, 'ws') + IDLE_SOCKET_PATH,
    parse: (data) => data,
    reconnect: { maxAttempts: 0 },
    onMessage: () => {},
    onStateChange: (state) => {
      if (state === 'open') opened();
      if (state === 'closed' && !stopping) closedUnexpectedly = true;
    },
  });
  try {
    await Promise.race([
      open,
      wait(2_000).then(() => Promise.reject(new Error('The WebSocket client did not connect.'))),
    ]);
    // Timed from the open, and longer than the server's idle timeout, so only
    // heartbeats can keep the socket alive.
    await wait(140);
    if (closedUnexpectedly) {
      throw new Error('The read-only WebSocket client did not survive the idle sweep.');
    }
  } finally {
    stopping = true;
    socket.close();
  }
}

/** Whether `value` is the `{ received }` acknowledgement `chat.send` returns. */
function isChatReply(value: unknown): value is { readonly received: string } {
  if (typeof value !== 'object' || value === null) return false;
  return typeof (value as Record<string, unknown>)['received'] === 'string';
}

/** Checks the gateway's named events: an ack reply, and a 404 for an unknown event. */
async function checkChatGateway(baseUrl: string): Promise<void> {
  let opened: () => void = () => {};
  const open = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const client = createRealtimeClient({
    url: baseUrl.replace(/^http/, 'ws') + CHAT_SOCKET_PATH,
    parse: (data) => data,
    reconnect: { maxAttempts: 0 },
    onMessage: () => {},
    onStateChange: (state) => {
      if (state === 'open') opened();
    },
  });
  try {
    await Promise.race([
      open,
      wait(2_000).then(() => Promise.reject(new Error('The chat client did not connect.'))),
    ]);

    // `request` writes the frame with an id and resolves with the handler's
    // value once the server's acknowledgement answers it.
    const reply = await client.request('chat.send', { text: 'hello gateway' });
    if (!isChatReply(reply) || reply.received !== 'hello gateway') {
      throw new Error(`chat.send answered ${JSON.stringify(reply)}.`);
    }

    // An unknown event carrying a valid id gets the gateway's 404 error reply.
    const refusal = await client.request('chat.unknown', {}).then(
      () => null,
      (error: unknown) => error,
    );
    if (!(refusal instanceof RealtimeAckError) || refusal.status !== 404) {
      throw new Error(`chat.unknown answered ${String(refusal)}, not a 404 error reply.`);
    }
  } finally {
    client.close();
  }
}

/** Drives both SDK clients against the real server, from Node, Bun or workerd. */
export async function exerciseRealtimeClients(baseUrl: string): Promise<void> {
  await checkSseClient(baseUrl);
  await checkIdleSocket(baseUrl);
  await checkChatGateway(baseUrl);
}
