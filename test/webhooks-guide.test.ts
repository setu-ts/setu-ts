import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApplication, type IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HealthPlugin } from '@setu-ts/health-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import {
  createDatabaseIdempotencyStore,
  DatabasePlugin,
  type IDatabaseService,
} from '@setu-ts/database-plugin';
import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import {
  CAPABILITIES,
  type IHealthService,
  type IIdempotencyService,
  type IJob,
  type IPlugin,
  type IQueue,
  type IRuntimeServices,
} from '@setu-ts/common';
import { extractFences } from './fixtures/snippets/fence-engine.ts';

const scratch = '.tmp/m113l-webhooks-guide';

/** The signing surface the tests need from the library, typed structurally. */
interface SigningLibrary {
  readonly Webhook: new (secret: string) => {
    sign(msgId: string, timestamp: Date, payload: string): string;
  };
}

type RegisterWebhook = (app: IKernelApplication, secret: string) => void;
let registerWebhook: RegisterWebhook;
let webhookRuntime: IPlugin;
let queuePlugin: IPlugin;
let acceptAndEnqueue: (
  idempotency: IIdempotencyService,
  queue: IQueue,
  webhookId: string,
  event: { id: string },
) => Promise<void>;
let signing: SigningLibrary;

/** A `whsec_` secret of 32 random bytes, base64 — the guide's documented format. */
const whsecSecret = (runtime: IRuntimeServices): string =>
  `whsec_${Buffer.from(runtime.randomBytes(32)).toString('base64')}`;

beforeAll(async () => {
  // Execute the actual published fence, so prose and its proof share one recipe.
  const markdown = await readFile('docs/webhooks.md', 'utf8');
  const fences = extractFences('webhooks', markdown).filter((fence) => fence.lang === 'typescript');
  await mkdir(scratch, { recursive: true });
  const bundle = async (name: string, code: string): Promise<Record<string, unknown>> => {
    const outfile = `${scratch}/${name}.mjs`;
    await build({
      stdin: {
        contents: code,
        loader: 'ts',
        sourcefile: `webhooks-${name}.ts`,
        resolveDir: process.cwd(),
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      tsconfig: 'test/fixtures/snippets/tsconfig.json',
      // The snippets tsconfig maps the library to its declarations for the
      // type checker; the bundle needs the module itself.
      alias: {
        standardwebhooks: resolve('apps/webhooks/node_modules/standardwebhooks/dist/index.mjs'),
      },
    });
    return (await import(pathToFileURL(resolve(outfile)).href)) as Record<string, unknown>;
  };
  // Find each recipe by the exports it carries, not by fence position.
  const fenceFor = (marker: string): string => {
    const fence = fences.find((candidate) => candidate.code.includes(marker));
    if (fence === undefined) throw new Error(`Missing webhook recipe exporting ${marker}`);
    return fence.code;
  };
  const module = await bundle('http', fenceFor('export function registerWebhook'));
  if (
    typeof module !== 'object' ||
    module === null ||
    !('registerWebhook' in module) ||
    typeof module.registerWebhook !== 'function' ||
    !('webhookRuntime' in module) ||
    typeof module.webhookRuntime !== 'object' ||
    module.webhookRuntime === null
  )
    throw new Error('Missing registerWebhook export');
  registerWebhook = module.registerWebhook as RegisterWebhook;
  webhookRuntime = module.webhookRuntime as IPlugin;
  const queueModule = await bundle('queue', fenceFor('export const queuePlugin'));
  if (
    typeof queueModule !== 'object' ||
    queueModule === null ||
    !('queuePlugin' in queueModule) ||
    typeof queueModule.queuePlugin !== 'object' ||
    queueModule.queuePlugin === null ||
    !('acceptAndEnqueue' in queueModule) ||
    typeof queueModule.acceptAndEnqueue !== 'function'
  )
    throw new Error('Missing queue recipe exports');
  queuePlugin = queueModule.queuePlugin as IPlugin;
  acceptAndEnqueue = queueModule.acceptAndEnqueue as typeof acceptAndEnqueue;
  // Sign with the library the fences bundle: a tiny re-export through the same
  // tsconfig mapping, so the tests never hand-roll the signature format.
  signing = (await bundle(
    'signing',
    "import { Webhook } from 'standardwebhooks';\nexport { Webhook };\n",
  )) as unknown as SigningLibrary;
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('webhook guide through the real kernel and tier-C store', () => {
  it('handles a verified event once and refuses bad/stale signatures before within or business writes', async () => {
    const app = createApplication({
      plugins: [
        webhookRuntime,
        DatabasePlugin(),
        IdempotencyPlugin({
          transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } },
        }),
      ],
    });
    app.middleware.add(errorHandler(), { priority: 0, name: 'error-handler' });
    await app.start();
    try {
      const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      const secret = whsecSecret(runtime);
      const otherSecret = whsecSecret(runtime);
      registerWebhook(app, secret);
      const service = app.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY);
      const within = vi.spyOn(service, 'within');
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const repo = db.getRepository<{ id: string; type: string }>('WebhookReceipt');
      const sign = (body: string, webhookId: string, stampSeconds: number, key = secret): string =>
        new signing.Webhook(key).sign(webhookId, new Date(stampSeconds * 1000), body);
      const send = async (
        body: string,
        webhookId: string,
        stampSeconds: number,
        signature?: string,
      ) =>
        app.inject({
          method: 'POST',
          url: '/webhooks/provider',
          body,
          headers: {
            'webhook-id': webhookId,
            'webhook-timestamp': String(stampSeconds),
            'webhook-signature': signature ?? sign(body, webhookId, stampSeconds),
          },
        });
      const now = Math.floor(runtime.now() / 1000);
      const body = '{ "id": "event-1", "type": "invoice.paid" }';
      const first = await send(body, 'msg_event-1', now);
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({ accepted: true });
      expect(await repo.findById('event-1')).toEqual({ id: 'event-1', type: 'invoice.paid' });
      // The same delivery id redelivered with different body bytes: the stored
      // result comes back without running the business write again.
      const replay = await send(
        '{"id":"event-1","type":"invoice.paid","retry":2}',
        'msg_event-1',
        now,
      );
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual({ accepted: true });
      expect(await repo.count()).toBe(1);
      expect(within).toHaveBeenCalledTimes(2);

      const invalidBody = '{"id":"bad","type":"invoice.paid"}';
      // Well-formed, but signed with a different secret: only the MAC fails.
      const invalid = await send(
        invalidBody,
        'msg_event-1',
        now,
        sign(invalidBody, 'msg_event-1', now, otherSecret),
      );
      expect(invalid.statusCode).toBe(401);
      // A valid signature over a timestamp outside the receiver's tolerance.
      const stale = await send('{"id":"stale","type":"invoice.paid"}', 'msg_event-1', now - 301);
      expect(stale.statusCode).toBe(401);
      const malformedId = await send(
        '{"id":"invalid id","type":"invoice.paid"}',
        'msg_event-1',
        now,
      );
      expect(malformedId.statusCode).toBe(400);
      const oversized = await app.inject({
        method: 'POST',
        url: '/webhooks/provider',
        body: 'not JSON',
        headers: { 'content-length': String(1024 * 1024 + 1) },
      });
      expect(oversized.statusCode).toBe(413);
      expect(within).toHaveBeenCalledTimes(2);
      expect(await repo.findAll()).toEqual([{ id: 'event-1', type: 'invoice.paid' }]);
      const changedEvent = await send(
        '{"id":"event-1","type":"invoice.refunded"}',
        'msg_event-1',
        now,
      );
      expect(changedEvent.statusCode).toBe(422);
      expect(within).toHaveBeenCalledTimes(3);
      expect(await repo.findAll()).toEqual([{ id: 'event-1', type: 'invoice.paid' }]);
    } finally {
      vi.restoreAllMocks();
      await app.stop();
    }
  });

  it.each([
    {
      name: 'future timestamp',
      // Signed correctly, but the timestamp is beyond the receiver's tolerance.
      signature: 'valid',
      offset: 301,
      body: '{"id":"future","type":"invoice.paid"}',
    },
    {
      name: 'malformed signature',
      // Not even the v1,<base64> shape the library compares against.
      signature: 'malformed',
      offset: 0,
      body: '{"id":"malformed","type":"invoice.paid"}',
    },
    {
      name: 'invalid signature on non-JSON body',
      // Well-formed and wrong: refused before the body is ever parsed.
      signature: 'wrong-secret',
      offset: 0,
      body: 'this is not JSON',
    },
  ])('refuses $name before parsing or work', async ({ signature, offset, body }) => {
    const app = createApplication({
      plugins: [
        webhookRuntime,
        DatabasePlugin(),
        IdempotencyPlugin({
          transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } },
        }),
      ],
    });
    await app.start();
    try {
      const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      const secret = whsecSecret(runtime);
      registerWebhook(app, secret);
      const service = app.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY);
      const within = vi.spyOn(service, 'within');
      const webhookId = 'msg_guide';
      const stampSeconds = Math.floor(runtime.now() / 1000) + offset;
      const header =
        signature === 'malformed'
          ? 'not-hex'
          : new signing.Webhook(signature === 'wrong-secret' ? whsecSecret(runtime) : secret).sign(
              webhookId,
              new Date(stampSeconds * 1000),
              body,
            );
      const response = await app.inject({
        method: 'POST',
        url: '/webhooks/provider',
        body,
        headers: {
          'webhook-id': webhookId,
          'webhook-timestamp': String(stampSeconds),
          'webhook-signature': header,
        },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: 'Invalid delivery' });
      expect(within).not.toHaveBeenCalled();
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(await db.getRepository('WebhookReceipt').findAll()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await app.stop();
    }
  });

  it('drains two separately enqueued copies of an event with one processor run', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        HealthPlugin(),
        DatabasePlugin(),
        IdempotencyPlugin({
          transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } },
        }),
        queuePlugin,
      ],
    });
    await app.start();
    try {
      const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
      const idempotency = app.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY);
      const health = app.services.get<IHealthService>(CAPABILITIES.HEALTH);
      const processor = vi.fn<(job: IJob<{ webhookId: string; event: { id: string } }>) => void>();
      const failed = vi.fn();
      queue.process('process-webhook', processor, { onFailed: failed });
      const enqueue = vi.spyOn(queue, 'add');
      await acceptAndEnqueue(idempotency, queue, 'msg_event-queue', { id: 'event-queue' });
      await acceptAndEnqueue(idempotency, queue, 'msg_event-queue', { id: 'event-queue' });
      expect(enqueue).toHaveBeenCalledTimes(2);
      const ids = await Promise.all(enqueue.mock.results.map((result) => result.value));
      expect(new Set(ids).size).toBe(2);
      // Drain both jobs, rather than accepting a count observed before the second dispatch.
      await vi.waitFor(
        async () => {
          const report = await health.check();
          expect(report.checks.queue?.data).toMatchObject({
            backlog: 0,
            queues: { 'process-webhook': { ready: 0, processing: 0, dead: 0 } },
          });
        },
        { timeout: 8000, interval: 50 },
      );
      expect(failed).not.toHaveBeenCalled();
      expect(processor).toHaveBeenCalledTimes(1);
      expect(processor.mock.calls[0]?.[0]).toMatchObject({
        data: { webhookId: 'msg_event-queue', event: { id: 'event-queue' } },
      });
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(await db.getRepository('WebhookReceipt').findAll()).toEqual([{ id: 'event-queue' }]);
    } finally {
      vi.restoreAllMocks();
      await app.stop();
    }
  });
});
