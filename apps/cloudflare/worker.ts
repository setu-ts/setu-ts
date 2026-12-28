import {
  createMessagingHandler,
  createScheduledHandler,
  ReplyInboxObjectCore,
  WorkersCron,
} from '@setu-ts/cloudflare-plugin';
import type {
  CloudflareWorkerEnv,
  IDurableObjectState,
  IDurableObjectWebSocket,
  IQueueMessageBatch,
  IScheduledController,
} from '@setu-ts/cloudflare-plugin';
import { waitUntil } from 'cloudflare:workers';
import { createApp } from './setu.config.ts';
import { createWorkerHandler } from './src/worker-handler.ts';
import type { WorkerEnvironment } from './src/worker-handler.ts';

let scheduledRuns = 0;
const cron = new WorkersCron().on('*/5 * * * *', () => {
  scheduledRuns += 1;
  return Promise.resolve();
});

const workerHandler = createWorkerHandler((env) => createApp(env, waitUntil), waitUntil);

/**
 * The Durable Object that holds request/reply inboxes.
 *
 * Not `extends DurableObject`: that class lives in `cloudflare:workers`, which
 * only a Worker toolchain resolves. workerd accepts a plain `(ctx, env)` class.
 */
export class ReplyInboxObject {
  readonly #core: ReplyInboxObjectCore;

  constructor(ctx: IDurableObjectState, _env: CloudflareWorkerEnv) {
    this.#core = new ReplyInboxObjectCore(ctx);
  }

  fetch(request: Request): Promise<Response> {
    return this.#core.fetch(request);
  }

  webSocketClose(ws: IDurableObjectWebSocket, code: number, reason: string): void {
    this.#core.webSocketClose(ws, code, reason);
  }

  webSocketError(ws: IDurableObjectWebSocket): void {
    this.#core.webSocketError(ws);
  }
}

export default {
  fetch(request: Request, env: WorkerEnvironment): Promise<Response> {
    return workerHandler.fetch(request, env);
  },

  /** Cloudflare delivers queue messages here, in a separate invocation from the publish. */
  async queue(batch: IQueueMessageBatch, env: WorkerEnvironment): Promise<void> {
    await createMessagingHandler(await workerHandler.application(env))(batch);
  },

  async scheduled(controller: IScheduledController, env: WorkerEnvironment): Promise<void> {
    await createScheduledHandler(cron)(controller);
    await env.EXAMPLE_KV.put('scheduled-runs', String(scheduledRuns));
  },
};
