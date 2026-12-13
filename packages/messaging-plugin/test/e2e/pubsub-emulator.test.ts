/**
 * `GcpPubSubBroker` against the OFFICIAL Google Pub/Sub emulator.
 *
 * Guarded by `PUBSUB_EMULATOR_HOST`; skipped when absent. The SDK honours that
 * variable natively and skips authentication entirely, so this needs no GCP
 * project and no credentials.
 *
 * What only a real server can settle: that `topic.createSubscription` and
 * `subscription.delete()` behave the way the RPC reply inbox assumes, that the
 * gRPC streaming pull actually delivers into the `on('message')` bridge, and
 * that `ack`/`nack` reach the platform. A recording fake answers all of those
 * by construction.
 *
 * Start the emulator with:
 * ```
 * docker run -d -p 8085:8085 gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators \
 *   gcloud beta emulators pubsub start --project=he-test --host-port=0.0.0.0:8085
 * ```
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { IMessageBroker, MessageMetadata } from '@setu-ts/common';
import { MessagingPlugin, PubSubSubscriptionBoundElsewhereError } from '../../src/index.ts';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { GcpPubSubBroker } from '../../src/brokers/pubsub-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { run as runProcess } from '../../../../test/node-helpers.ts';
import { PubSubDeadLetterTopicMissingError } from '../../src/index.ts';
import { PubSubTopicMissingError } from '../../src/index.ts';
import { untilReal } from '../fixtures/real-fan-out.ts';

const emulatorHost = process.env['PUBSUB_EMULATOR_HOST'];
const projectId = process.env['PUBSUB_PROJECT_ID'] ?? 'he-test';

describe('Pub/Sub missing source topic on the real emulator', { skip: !emulatorHost }, () => {
  it('names the missing topic and subscription without provisioning either', async () => {
    const runtime = createNodeRuntimeServices();
    const topic = 'm143m-' + runtime.uuid();
    const subscription = topic + '-worker';
    const broker = new GcpPubSubBroker(runtime, new JsonSerializer(), {
      projectId,
    });
    await broker.connect();
    try {
      const error: unknown = await broker
        .subscribe(topic, () => {}, { queue: subscription })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(PubSubTopicMissingError);
      expect(error).toMatchObject({ topic, subscription, cause: { code: 5 } });
      expect((error as Error).message).toContain('create the topic');
    } finally {
      await broker.disconnect();
    }
  });
});

describe('managed Pub/Sub consumer lifecycle', { skip: !emulatorHost }, () => {
  it(
    'creates native retry and dead-letter policy and refuses a missing target with its cause',
    { timeout: 45000 },
    async () => {
      const { PubSub } = await import('@google-cloud/pubsub');
      const admin = new PubSub({ projectId });
      const prefix = 'm143p-' + crypto.randomUUID();
      const topic = prefix + '-orders';
      const target = prefix + '-dead';
      const queue = prefix + '-consumer';
      const broker = new GcpPubSubBroker(createNodeRuntimeServices(), new JsonSerializer(), {
        projectId,
        deadLetterTopic: target,
        consumerRetry: { maxAttempts: 5, delaysMs: [1000, 2000] },
      });
      const absent = new GcpPubSubBroker(createNodeRuntimeServices(), new JsonSerializer(), {
        projectId,
        deadLetterTopic: prefix + '-absent',
      });
      const createdTopics: string[] = [];
      try {
        await admin.createTopic(topic);
        createdTopics.push(topic);
        await admin.createTopic(target);
        createdTopics.push(target);
        await admin.topic(target).createSubscription(prefix + '-sink');
        await broker.connect();
        await broker.subscribe(topic, () => {}, { queue });
        const [metadata] = await admin.subscription(queue).getMetadata();
        expect(metadata.retryPolicy).toMatchObject({
          minimumBackoff: { seconds: '1' },
          maximumBackoff: { seconds: '2' },
        });
        expect(metadata.deadLetterPolicy).toMatchObject({
          deadLetterTopic: admin.topic(target).name,
          maxDeliveryAttempts: 5,
        });
        await absent.connect();
        const refusal = await absent
          .subscribe(topic, () => {}, { queue: prefix + '-missing' })
          .catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(PubSubDeadLetterTopicMissingError);
        expect((refusal as Error).cause).toMatchObject({ code: 5 });
      } finally {
        try {
          await Promise.allSettled([broker.disconnect(), absent.disconnect()]);
          await Promise.allSettled(
            createdTopics.map(async (name) => {
              try {
                const [subs] = await admin.topic(name).getSubscriptions();
                await Promise.allSettled(subs.map((sub) => sub.delete()));
              } finally {
                await admin.topic(name).delete();
              }
            }),
          );
        } finally {
          await Promise.allSettled([admin.close()]);
        }
      }
    },
  );
  it(
    'recreates a deleted subscription and recovers delivery and reachability',
    { timeout: 60000 },
    async () => {
      const { PubSub } = await import('@google-cloud/pubsub');
      const admin = new PubSub({ projectId });
      const topic = 'm143p-' + crypto.randomUUID();
      const queue = topic + '-consumer';
      const received: unknown[] = [];
      let created = false;
      const broker = new GcpPubSubBroker(createNodeRuntimeServices(), new JsonSerializer(), {
        projectId,
        consumerRetry: false,
      });
      try {
        await admin.createTopic(topic);
        created = true;
        await broker.connect();
        await broker.subscribe(
          topic,
          (message) => {
            received.push(message);
          },
          { queue },
        );
        await admin.subscription(queue).delete();
        await untilReal(async () => (await broker.reachability()) === false);
        await untilReal(async () => (await admin.subscription(queue).exists())[0]);
        await broker.publish(topic, { recovered: true });
        await untilReal(() => received.length === 1);
        expect(received).toEqual([{ recovered: true }]);
        expect(await broker.reachability()).toBe(true);
      } finally {
        try {
          await Promise.allSettled([broker.disconnect()]);
          if (created)
            await Promise.allSettled([
              (async () => {
                try {
                  const [subs] = await admin.topic(topic).getSubscriptions();
                  await Promise.allSettled(subs.map((sub) => sub.delete()));
                } finally {
                  await admin.topic(topic).delete();
                }
              })(),
            ]);
        } finally {
          await Promise.allSettled([admin.close()]);
        }
      }
    },
  );
  it(
    'serializes one key through an async handler failure and later redelivery',
    { timeout: 60000 },
    async () => {
      const { PubSub } = await import('@google-cloud/pubsub');
      const admin = new PubSub({ projectId });
      const topic = 'm143p-' + crypto.randomUUID();
      const queue = topic + '-ordered';
      const broker = new GcpPubSubBroker(createNodeRuntimeServices(), new JsonSerializer(), {
        projectId,
        enableMessageOrdering: true,
        consumerRetry: { delaysMs: [0, 0] },
      });
      const starts: number[] = [];
      const seen = new Set<number>();
      let active = 0;
      let maxActive = 0;
      let fail = true;
      let created = false;
      try {
        await admin.createTopic(topic);
        created = true;
        await broker.connect();
        await broker.subscribe<number>(
          topic,
          async (n) => {
            starts.push(n);
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 20));
            active--;
            if (n === 4 && fail) {
              fail = false;
              throw new Error('fail once');
            }
            seen.add(n);
          },
          { queue },
        );
        for (let n = 0; n < 15; n++) await broker.publish(topic, n, { orderingKey: 'one-key' });
        await untilReal(() => seen.size === 15 && active === 0);
        expect(maxActive).toBe(1);
        expect(starts.slice(0, 5)).toEqual([0, 1, 2, 3, 4]);
        expect(starts.filter((n) => n === 4)).toHaveLength(2);
        expect(starts.indexOf(5)).toBeGreaterThan(starts.lastIndexOf(4));
      } finally {
        try {
          await Promise.allSettled([broker.disconnect()]);
          if (created)
            await Promise.allSettled([
              (async () => {
                try {
                  const [subs] = await admin.topic(topic).getSubscriptions();
                  await Promise.allSettled(subs.map((sub) => sub.delete()));
                } finally {
                  await admin.topic(topic).delete();
                }
              })(),
            ]);
        } finally {
          await Promise.allSettled([admin.close()]);
        }
      }
    },
  );
});

describe('M113a REAL Pub/Sub probe outage', { skip: !emulatorHost }, () => {
  it('getTopics distinguishes pause from stop, bounds publish, and recovers', async () => {
    const docker = async (args: string[]) => {
      const result = await runProcess('docker', { args });
      if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
      return new TextDecoder().decode(result.stdout).trim();
    };
    const port = Number(new URL(`http://${emulatorHost}`).port || 8085);
    const shard = process.env['SETU_CI_SHARD'];
    const filters = shard
      ? ['--filter', `label=setu.ci.shard=${shard}`, '--filter', `label=setu.ci.port.${port}=1`]
      : ['--filter', `publish=${port}`];
    const container = (await docker(['ps', '-q', ...filters])).split('\n')[0]!;
    if (!container) throw new Error(`No emulator container publishing ${port}`);
    const { PubSub } = await import('@google-cloud/pubsub');
    const admin = new PubSub({ projectId });
    const topic = `m113a-outage-${crypto.randomUUID()}`;
    const broker = new GcpPubSubBroker(createNodeRuntimeServices(), new JsonSerializer(), {
      projectId,
      publishTimeoutMs: 350,
    });
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const fresh = async () => {
      await wait(5100);
      const start = performance.now();
      const reachable = await broker.reachability();
      expect(performance.now() - start).toBeLessThan(2500);
      return reachable;
    };
    let paused = false;
    try {
      await admin.createTopic(topic);
      await broker.connect();
      expect(await broker.reachability()).toBe(true);
      await docker(['pause', container]);
      paused = true;
      expect(await fresh()).toBeUndefined();
      const start = performance.now();
      await expect(broker.publish(topic, {})).rejects.toThrow(
        '350 ms (publishTimeoutMs); it may still be delivered',
      );
      expect(performance.now() - start).toBeGreaterThanOrEqual(300);
      expect(performance.now() - start).toBeLessThan(1500);
      await docker(['unpause', container]);
      paused = false;
      expect(await fresh()).toBe(true);
      await docker(['stop', container]);
      expect(await fresh()).toBe(false);
      await docker(['start', container]);
      // The emulator needs a few seconds to bind its listener after restart.
      const deadline = Date.now() + 45000;
      let recovered: boolean | undefined;
      do {
        recovered = await fresh();
      } while (recovered !== true && Date.now() < deadline);
      expect(recovered).toBe(true);
    } finally {
      if (paused) await docker(['unpause', container]);
      await docker(['start', container]);
      await broker.disconnect();
      await admin
        .topic(topic)
        .delete()
        .catch(() => {});
      await admin.close();
    }
  }, 100000);
});

/** Unique per run so repeated runs never share emulator state. */
const runId = crypto.randomUUID().slice(0, 8);
const TOPIC = `orders-${runId}`;
const REPLY_TOPIC = `messaging.replies-${runId}`;
const RPC_TOPIC = `math-${runId}`;
/** RPC rides a derived channel, and this broker creates no topics. */
const RPC_CHANNEL = `rr.req.${RPC_TOPIC}`;
/** M101b: two topics subscribed with the DEFAULT subscription in one app. */
const TOPIC_A = `orders-a-${runId}`;
const TOPIC_B = `orders-b-${runId}`;
/** M101b: a topic whose default subscription name is pre-claimed by another topic. */
const TOPIC_TAKEN = `orders-taken-${runId}`;
/** M106 §3.5: one orderingKey published ten times, delivered in order. */
const ORDERING_TOPIC = `orders-ordered-${runId}`;
const ALL_TOPICS = [TOPIC, REPLY_TOPIC, RPC_CHANNEL, TOPIC_A, TOPIC_B, TOPIC_TAKEN, ORDERING_TOPIC];
/**
 * The per-topic default subscriptions this suite causes (M101b). Pub/Sub keeps
 * a subscription after its topic is deleted, so they are removed explicitly —
 * otherwise a long-lived emulator accumulates them across runs.
 */
const DEFAULT_SUBSCRIPTIONS = [TOPIC_A, TOPIC_B, RPC_CHANNEL, TOPIC_TAKEN, ORDERING_TOPIC].map(
  (topic) => `messaging-consumers.${topic}`,
);

/** Waits until `predicate` holds or the budget elapses. */
async function until(predicate: () => boolean, budgetMs = 15000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline && !predicate()) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('GcpPubSubBroker — Pub/Sub emulator E2E', { skip: !emulatorHost }, () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK's PubSub type is not imported here.
  let admin: any;

  beforeAll(async () => {
    const mod = await import('@google-cloud/pubsub');
    admin = new mod.PubSub({ projectId });
    // Topics must pre-exist — the broker deliberately creates none.
    for (const name of ALL_TOPICS) {
      await admin.createTopic(name);
    }
  });

  afterAll(async () => {
    if (!admin) return;
    for (const name of DEFAULT_SUBSCRIPTIONS) {
      try {
        await admin.subscription(name).delete();
      } catch {
        // Best-effort teardown; absent when a case did not create it.
      }
    }
    for (const name of ALL_TOPICS) {
      try {
        await admin.topic(name).delete();
      } catch {
        // Best-effort teardown.
      }
    }
    await admin.close();
  });

  it('publish → subscribe round trip over real gRPC', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({ broker: 'pubsub', projectId, replyTopic: REPLY_TOPIC }),
      ],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

    const received: { id: number }[] = [];
    await broker.subscribe<{ id: number }>(
      TOPIC,
      (message) => {
        received.push(message);
      },
      { queue: `consumers-${runId}` },
    );

    await broker.publish(TOPIC, { id: 42 });
    await until(() => received.length > 0);

    await app.stop();

    expect(received).toEqual([{ id: 42 }]);
  });

  it('delivers the platform messageId and publishTime on the metadata (X28-4)', async () => {
    // The emulator assigns both fields, so the metadata must carry the same
    // four-member set the working brokers report in X28 — this is the
    // emulator-backed proof of the adapter read the fakes cannot decide.
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({ broker: 'pubsub', projectId, replyTopic: REPLY_TOPIC }),
      ],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

    const seen: MessageMetadata[] = [];
    await broker.subscribe(
      TOPIC,
      (_message, metadata) => {
        seen.push(metadata);
      },
      { queue: `meta-${runId}` },
    );

    await broker.publish(TOPIC, { id: 1 });
    await until(() => seen.length > 0);

    await app.stop();

    const metadata = seen[0]!;
    expect(Object.keys(metadata).sort()).toEqual(['headers', 'messageId', 'timestamp', 'topic']);
    expect(typeof metadata.messageId).toBe('string');
    expect((metadata.messageId ?? '').length).toBeGreaterThan(0);
    expect(metadata.timestamp).toBeInstanceOf(Date);
    expect(metadata.timestamp!.getTime()).not.toBeNaN();
  });

  it('nacks a message whose handler throws, and the platform redelivers it', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({ broker: 'pubsub', projectId, replyTopic: REPLY_TOPIC }),
      ],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

    let deliveries = 0;
    await broker.subscribe<{ id: number }>(
      TOPIC,
      () => {
        deliveries++;
        if (deliveries === 1) throw new Error('first delivery fails');
      },
      { queue: `nack-consumers-${runId}` },
    );

    await broker.publish(TOPIC, { id: 7 });
    // A nack returns the message immediately, so a second delivery proves the
    // failure path reached the platform rather than being swallowed.
    await until(() => deliveries >= 2);

    await app.stop();

    expect(deliveries).toBeGreaterThanOrEqual(2);
  });

  it('request → respond RPC creates and deletes a real reply subscription', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({ broker: 'pubsub', projectId, replyTopic: REPLY_TOPIC }),
      ],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

    await broker.respond<{ a: number }, { sum: number }>(RPC_TOPIC, (req) => ({
      sum: req.a + 1,
    }));

    const reply = await broker.request<{ a: number }, { sum: number }>(
      RPC_TOPIC,
      { a: 41 },
      { timeoutMs: 15000 },
    );
    expect(reply).toEqual({ sum: 42 });

    // The inbox subscription exists on the reply topic while the broker is up.
    const [duringSubs] = await admin.topic(REPLY_TOPIC).getSubscriptions();
    const inboxDuring = (duringSubs as { name: string }[]).filter((s) =>
      s.name.includes('rr-inbox-'),
    );
    expect(inboxDuring.length).toBe(1);

    await app.stop();

    // …and disconnect deletes it, rather than leaving a durable resource behind.
    const [afterSubs] = await admin.topic(REPLY_TOPIC).getSubscriptions();
    const inboxAfter = (afterSubs as { name: string }[]).filter((s) =>
      s.name.includes('rr-inbox-'),
    );
    expect(inboxAfter.length).toBe(0);
  });
  it('two topics with default subscriptions and RPC in ONE application (M101b, V8-2)', async () => {
    // Every case above subscribes one topic per app with an explicit queue —
    // the shape under which V8-2 was invisible. Pub/Sub subscription names
    // are project-global, so the old shared default attached topic B to topic
    // A's subscription and the RPC channel to a previous run's: B's handler
    // consumed A's messages and every second run's request timed out.
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({ broker: 'pubsub', projectId, replyTopic: REPLY_TOPIC }),
      ],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

    const a: { topic: string }[] = [];
    const b: { topic: string }[] = [];
    await broker.subscribe<{ topic: string }>(TOPIC_A, (message) => {
      a.push(message);
    });
    await broker.subscribe<{ topic: string }>(TOPIC_B, (message) => {
      b.push(message);
    });
    await broker.respond<{ a: number }, { sum: number }>(RPC_TOPIC, (req) => ({
      sum: req.a + 1,
    }));

    for (let i = 0; i < 3; i++) {
      await broker.publish(TOPIC_A, { topic: 'a' });
      await broker.publish(TOPIC_B, { topic: 'b' });
    }
    const reply = await broker.request<{ a: number }, { sum: number }>(
      RPC_TOPIC,
      { a: 41 },
      { timeoutMs: 15000 },
    );
    await until(() => a.length >= 3 && b.length >= 3);

    // Each subscription is its own, bound to its own topic.
    const [subsA] = await admin.topic(TOPIC_A).getSubscriptions();
    const [subsB] = await admin.topic(TOPIC_B).getSubscriptions();
    await app.stop();

    expect(reply).toEqual({ sum: 42 });
    // Each handler saw only its own topic's messages — the control a shared
    // subscription fails.
    expect(a.length).toBe(3);
    expect(b.length).toBe(3);
    expect(a.every((m) => m.topic === 'a')).toBe(true);
    expect(b.every((m) => m.topic === 'b')).toBe(true);
    const short = (subs: { name: string }[]) => subs.map((s) => s.name.split('/').at(-1));
    expect(short(subsA)).toEqual([`messaging-consumers.${TOPIC_A}`]);
    expect(short(subsB)).toEqual([`messaging-consumers.${TOPIC_B}`]);
  });

  it('refuses a default subscription already bound to another topic, from start() (M101b)', async () => {
    // Pre-claim TOPIC_TAKEN's default subscription name on a DIFFERENT topic,
    // as the shared default did before M101b. Attaching would hand this
    // topic's handler the other topic's messages; the broker refuses by name.
    const claimed = `messaging-consumers.${TOPIC_TAKEN}`;
    await admin.topic(TOPIC_A).createSubscription(claimed);

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({
          broker: 'pubsub',
          projectId,
          replyTopic: REPLY_TOPIC,
          subscriptions: [{ topic: TOPIC_TAKEN, handler: () => {} }],
        }),
      ],
    });
    const err = await app.start().then(
      () => null,
      (e: unknown) => e,
    );
    await app.stop().catch(() => {});

    expect(err).toBeInstanceOf(PubSubSubscriptionBoundElsewhereError);
    const named = err as PubSubSubscriptionBoundElsewhereError;
    expect(named.subscription).toBe(claimed);
    expect(named.boundTopic).toBe(`projects/${projectId}/topics/${TOPIC_A}`);
    expect(named.requestedTopic).toBe(TOPIC_TAKEN);
  });
  it('derives a legal default subscription for a fully-qualified topic name (M101b review)', async () => {
    // Deriving from the name AS GIVEN produced `messaging-consumers.projects/…`,
    // which the service refuses with INVALID_ARGUMENT; the topic ID is used.
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({ broker: 'pubsub', projectId, replyTopic: REPLY_TOPIC }),
      ],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

    const got: { id: number }[] = [];
    await broker.subscribe<{ id: number }>(`projects/${projectId}/topics/${TOPIC_B}`, (m) => {
      got.push(m);
    });
    await broker.publish(TOPIC_B, { id: 9 });
    await until(() => got.length > 0);
    await app.stop();

    expect(got).toEqual([{ id: 9 }]);
  });

  it('delivers ten messages with one orderingKey in publish order (M106 §3.5)', async () => {
    // `enableMessageOrdering` is what makes the broker create THIS transport's
    // subscriptions ordered; ordering is fixed at subscription creation, which
    // is why the option is read there and not per publish.
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({
          broker: 'pubsub',
          projectId,
          replyTopic: REPLY_TOPIC,
          enableMessageOrdering: true,
        }),
      ],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

    const received: number[] = [];
    // No `queue`: the DEFAULT subscription (`messaging-consumers.<topic>`) is the
    // one the broker creates, so it is the one whose ordering is under test.
    await broker.subscribe<{ n: number }>(ORDERING_TOPIC, (message) => {
      received.push(message.n);
    });

    for (let n = 0; n < 10; n++) {
      await broker.publish(ORDERING_TOPIC, { n }, { orderingKey: 'agg-1' });
    }
    await until(() => received.length >= 10, 20000);
    await app.stop();

    expect(received).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe('M149 D8 Pub/Sub batch consumption on the real emulator', { skip: !emulatorHost }, () => {
  it('delivers a real batch across maxSize', { timeout: 60000 }, async () => {
    const { PubSub } = await import('@google-cloud/pubsub');
    const admin = new PubSub({ projectId });
    const topic = `m149batch-${crypto.randomUUID()}`;
    const queue = topic + '-consumer';
    const broker = new GcpPubSubBroker(createNodeRuntimeServices(), new JsonSerializer(), {
      projectId,
      consumerRetry: false,
    });
    let created = false;
    try {
      await admin.createTopic(topic);
      created = true;
      await broker.connect();
      const sizes: number[] = [];
      await broker.subscribeBatch<number>(
        topic,
        (batch) => {
          sizes.push(batch.length);
        },
        { queue, maxSize: 5 },
      );
      for (let n = 0; n < 8; n++) await broker.publish(topic, n);
      await untilReal(() => sizes.reduce((total, size) => total + size, 0) >= 8, 45000);

      // Pub/Sub has no native batch, so the accumulator splits the stream to
      // at most maxSize; the trailing partial page waits out maxWaitMs.
      expect(sizes.every((size) => size > 0 && size <= 5)).toBe(true);
      expect(sizes.reduce((total, size) => total + size, 0)).toBe(8);
    } finally {
      try {
        await Promise.allSettled([broker.disconnect()]);
        if (created)
          await Promise.allSettled([
            (async () => {
              try {
                const [subs] = await admin.topic(topic).getSubscriptions();
                await Promise.allSettled(subs.map((sub) => sub.delete()));
              } finally {
                await admin.topic(topic).delete();
              }
            })(),
          ]);
      } finally {
        await Promise.allSettled([admin.close()]);
      }
    }
  });
});
