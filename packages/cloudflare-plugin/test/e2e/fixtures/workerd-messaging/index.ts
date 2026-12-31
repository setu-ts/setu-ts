import { DurableObject, env } from 'cloudflare:workers';
import type {
  IDurableObjectNamespace,
  IQueueMessageBatch,
  IQueueProducer,
  IScheduledController,
} from '../../../../src/bindings/facades.ts';
import type {
  IDurableObjectState,
  IDurableObjectWebSocket,
} from '../../../../src/durable-objects/do-facades.ts';
import { ReplyInboxObjectCore } from '../../../../src/durable-objects/reply-inbox-object.ts';
import { isRequestEnvelope } from '../../../../src/messaging/message-envelope.ts';
import { WorkersBroker } from '../../../../src/messaging/workers-broker.ts';

export class Inbox extends DurableObject {
  readonly #core: ReplyInboxObjectCore;

  constructor(ctx: unknown, bindings: unknown) {
    super(ctx, bindings);
    this.#core = new ReplyInboxObjectCore(ctx as IDurableObjectState);
  }

  fetch(request: Request): Promise<Response> {
    return this.#core.fetch(request);
  }

  webSocketClose(socket: IDurableObjectWebSocket, code: number, reason: string): void {
    this.#core.webSocketClose(socket, code, reason);
  }

  webSocketError(socket: IDurableObjectWebSocket): void {
    this.#core.webSocketError(socket);
  }
}

function broker(producer = env['RPC'] as IQueueProducer): WorkersBroker {
  return new WorkersBroker(
    producer,
    {
      uuid: () => crypto.randomUUID(),
      now: () => new Date().getTime(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
    { replyInbox: { namespace: env['INBOX'] as IDurableObjectNamespace, binding: 'INBOX' } },
  );
}

interface IEcho {
  readonly group: string;
  readonly value: string;
}

const parallelStarts = new Map<string, number>();
const responder = broker();
await responder.respond<IEcho, string>('echo', async ({ group, value }) => {
  if (group.endsWith('-parallel')) {
    // Hold every reply until all five invocations have started their calls.
    const deadline = new Date().getTime() + 4000;
    while ((parallelStarts.get(group) ?? 0) < 5) {
      if (new Date().getTime() >= deadline) throw new Error('parallel calls did not start');
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
  return value;
});

const callers = new Map<string, WorkersBroker>();
const results = new Map<string, string>();

function caller(group: string): WorkersBroker {
  let current = callers.get(group);
  if (current === undefined) {
    current = broker();
    callers.set(group, current);
  }
  return current;
}

function call(group: string, value: string): Promise<string> {
  if (group.endsWith('-parallel')) {
    parallelStarts.set(group, (parallelStarts.get(group) ?? 0) + 1);
  }
  return caller(group).request<IEcho, string>('echo', { group, value });
}

function observedBroker(onSent: () => void): WorkersBroker {
  const rpc = env['RPC'] as IQueueProducer;
  return broker({
    async send(body, options) {
      await rpc.send(body, options);
      onSent();
    },
    sendBatch: (messages) => rpc.sendBatch(messages),
  });
}

const started = Promise.withResolvers<void>();
const early = observedBroker(started.resolve);
let waiting = false;
const cancellable = observedBroker(() => {
  waiting = true;
});

export default {
  async fetch(request: Request): Promise<Response> {
    const [, route, group = '', value = ''] = new URL(request.url).pathname.split('/');
    switch (route) {
      case 'call':
        return new Response(await call(group, value));
      case 'enqueue': {
        // Distinct queues let the local runtime deliver the parallel calls together.
        const lane = group.endsWith('-parallel') ? value.at(-1) : '0';
        await (env[`CALL_${lane}`] as IQueueProducer).send({ group, value });
        return new Response('queued');
      }
      case 'result':
        return new Response(results.get(value), { status: results.has(value) ? 200 : 404 });
      case 'early':
        void early.request('unanswered', null).catch(() => undefined);
        await started.promise;
        return new Response('sent');
      case 'after-early':
        return new Response(await early.request<IEcho, string>('echo', { group, value }));
      case 'wait':
        return new Response(
          await cancellable.request<null, string>('unanswered', null).catch(String),
        );
      case 'waiting':
        return new Response(String(waiting));
      case 'disconnect':
        await cancellable.disconnect();
        return new Response('disconnected');
      default:
        return new Response('ready');
    }
  },

  async queue(batch: IQueueMessageBatch): Promise<void> {
    if (batch.queue === 'rpc') {
      const messages = batch.messages.filter((message) => {
        if (!isRequestEnvelope(message.body) || message.body.topic !== 'unanswered') return true;
        message.ack();
        return false;
      });
      await responder.dispatch({ ...batch, messages });
      return;
    }
    for (const message of batch.messages) {
      const { group, value } = message.body as IEcho;
      try {
        results.set(value, await call(group, value));
      } catch (error: unknown) {
        results.set(value, String(error));
      }
      message.ack();
    }
  },

  async scheduled(controller: IScheduledController): Promise<void> {
    const [group = '', value = ''] = controller.cron.split('/');
    results.set(value, await call(group, value));
  },
};
