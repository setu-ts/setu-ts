/**
 * The delivery job, driven through a fake `GuardedFetch` where the network is
 * not the subject: what each outcome writes to the delivery row and the
 * endpoint, what the job asks the queue to re-add, and the `Retry-After`
 * grammar the schedule competes with.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Webhook } from 'standardwebhooks';
import { OutboundRequestRefusedError } from '@setu-ts/common';
import { MAX_ATTEMPTS, RETRY_AFTER_CAP_MS, RETRY_SCHEDULE_MS } from '../src/modules/config.ts';
import {
  parseRetryAfterMs,
  sweepDeliveries,
} from '../src/modules/deliveries/deliveries.service.ts';
import {
  deliveryRow,
  endpointRow,
  harness,
  refusedAddress,
  refusedCredentials,
  runOne,
  requeueOne,
  secretOf,
  signFor,
  TENANT,
} from './support/fakes.ts';

describe('the webhook delivery job', () => {
  it('parses Retry-After: seconds, HTTP dates, past dates, garbage, and the cap', () => {
    const now = 1_000_000_000_000;
    // Integer seconds.
    assert.equal(parseRetryAfterMs('120', now), 120_000);
    assert.equal(parseRetryAfterMs('1', now), 1_000);
    // HTTP date, capped at 24 h.
    const inAnHour = new Date(now + 3_600_000).toUTCString();
    assert.equal(parseRetryAfterMs(inAnHour, now), 3_600_000);
    const inAMonth = new Date(now + 30 * 86_400_000).toUTCString();
    assert.equal(parseRetryAfterMs(inAMonth, now), RETRY_AFTER_CAP_MS);
    // A past date, a zero, a negative, and garbage are ignored.
    assert.equal(parseRetryAfterMs(new Date(now - 1).toUTCString(), now), null);
    assert.equal(parseRetryAfterMs('0', now), null);
    assert.equal(parseRetryAfterMs('-5', now), null);
    assert.equal(parseRetryAfterMs('later', now), null);
    assert.equal(parseRetryAfterMs('5.5', now), null);
    assert.equal(parseRetryAfterMs('', now), null);
    assert.equal(parseRetryAfterMs(null, now), null);
  });

  it('signs rotation as two space-joined v1 signatures either secret verifies', () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    const now = box.clock.now();
    const oldSecret = secretOf('old-rotated-secret');
    const endpoint = endpointRow({
      secret: secretOf('brand-new-secret'),
      previousSecret: oldSecret,
      previousSecretUntil: now + 60_000,
    });
    const payload = deliveryRow().payload;
    const webhookId = deliveryRow().webhookId;
    const header = signFor(endpoint, webhookId, payload, now);
    const signatures = header.split(' ');
    assert.equal(signatures.length, 2);
    for (const signature of signatures) assert.ok(signature.startsWith('v1,'));
    // A receiver holding either secret accepts the same bytes and headers.
    for (const secret of [endpoint.secret, oldSecret]) {
      new Webhook(secret).verify(payload, {
        'webhook-id': webhookId,
        'webhook-timestamp': String(Math.floor(now / 1_000)),
        'webhook-signature': header,
      });
    }
  });

  it('a 410 disables the endpoint as gone and settles the delivery', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 410 })));
    await box.seedEndpoint();
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const endpoint = await box.endpoints.findById('ep-1');
    assert.equal(endpoint?.status, 'disabled');
    assert.equal(endpoint?.disabledReason, 'gone');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'failed');
    assert.equal(delivery?.lastStatus, 410);
    // A gone endpoint is not retried: no job back on the queue.
    assert.equal(box.queue.adds.length, 0);
  });

  it('the 20th consecutive failure disables the endpoint as failing', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 500 })));
    await box.seedEndpoint({ failureCount: 19 });
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const endpoint = await box.endpoints.findById('ep-1');
    assert.equal(endpoint?.failureCount, 20);
    assert.equal(endpoint?.status, 'disabled');
    assert.equal(endpoint?.disabledReason, 'failing');
    // The message itself is still inside its retry schedule.
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'pending');
    assert.equal(delivery?.attempts, 1);
  });

  it('a 5xx re-adds the job with the schedule delay and maxAttempts 1', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 500 })));
    await box.seedEndpoint();
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    assert.equal(box.queue.adds.length, 1);
    const first = box.queue.adds[0];
    assert.deepEqual(first?.data, { tenantId: TENANT, deliveryId: 'dlv-1' });
    assert.deepEqual(first?.options, { maxAttempts: 1, delayMs: RETRY_SCHEDULE_MS[0] });
    // The row keeps its place in the schedule for the next attempt.
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.attempts, 1);
    assert.equal(delivery?.nextAttemptAt, box.clock.now() + (RETRY_SCHEDULE_MS[0] ?? 0));
  });

  it('marks an OutboundRequestRefusedError refused, without re-adding', async () => {
    const box = harness((input) => Promise.reject(refusedAddress(String(input))));
    await box.seedEndpoint();
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'refused');
    assert.equal(delivery?.lastError, 'address');
    // The endpoint's health is untouched: the refusal is about the address.
    const endpoint = await box.endpoints.findById('ep-1');
    assert.equal(endpoint?.status, 'enabled');
    assert.equal(endpoint?.failureCount, 0);
    assert.equal(box.queue.adds.length, 0);
  });

  it('an endpoint URL with credentials settles refused with lastError credentials, without re-adding', async () => {
    const box = harness((input) => Promise.reject(refusedCredentials(String(input))));
    await box.seedEndpoint({
      url: 'http://canary-user:canary-pass@hooks.example.com/hook?token=hunter2',
    });
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'refused');
    assert.equal(delivery?.lastError, 'credentials');
    // The canary credentials never reach the row: the refusal carries the
    // origin only.
    const row = JSON.stringify(delivery);
    assert.ok(!row.includes('canary-user'));
    assert.ok(!row.includes('canary-pass'));
    assert.ok(!row.includes('hunter2'));
    // A refusal is permanent: no retry job back on the queue.
    assert.equal(box.queue.adds.length, 0);
  });

  it('a 3xx that still answers (304) is a failed attempt, not a refusal', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 304 })));
    await box.seedEndpoint();
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    // The guard's redirect refusal keeps 301/302/303/307/308 from ever
    // arriving; a 304 that answers is an attempt like any non-2xx.
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'pending');
    assert.equal(delivery?.attempts, 1);
    assert.equal(delivery?.lastStatus, 304);
    assert.equal(box.queue.adds.length, 1);
  });

  it('an oversized body refused after a 2xx answer is recorded delivered', async () => {
    const box = harness((input) =>
      Promise.reject(
        new OutboundRequestRefusedError('response-too-large', String(input), { status: 204 }),
      ),
    );
    await box.seedEndpoint({ failureCount: 9 });
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'delivered');
    assert.equal(delivery?.lastStatus, 204);
    assert.equal(delivery?.nextAttemptAt, 0);
    // The subscriber accepted the message: the failure count resets.
    const endpoint = await box.endpoints.findById('ep-1');
    assert.equal(endpoint?.failureCount, 0);
    assert.equal(box.queue.adds.length, 0);
  });

  it('an oversized body without an answered status stays refused', async () => {
    const box = harness((input) =>
      Promise.reject(new OutboundRequestRefusedError('response-too-large', String(input))),
    );
    await box.seedEndpoint();
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'refused');
    assert.equal(delivery?.lastError, 'response-too-large');
    assert.equal(box.queue.adds.length, 0);
  });

  it('a timeout is a failed attempt that re-adds with the schedule delay', async () => {
    const box = harness(() =>
      Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    );
    await box.seedEndpoint();
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'pending');
    assert.equal(delivery?.lastStatus, 0);
    assert.equal(delivery?.lastError, 'TimeoutError');
    assert.equal(box.queue.adds.length, 1);
    assert.equal(box.queue.adds[0]?.options?.delayMs, RETRY_SCHEDULE_MS[0]);
  });

  it('records the transport code of a refused connection, not the fetch envelope', async () => {
    // The guarded fetch rejects a network failure as plain `fetch` does: a
    // `TypeError('fetch failed')` whose cause is the runtime's error. Before,
    // the row read "TypeError" for every such failure; it now keeps the code.
    const socket = Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:443'), {
      code: 'ECONNREFUSED',
    });
    const box = harness(() => Promise.reject(new TypeError('fetch failed', { cause: socket })));
    await box.seedEndpoint();
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'pending');
    assert.equal(delivery?.attempts, 1);
    assert.equal(delivery?.lastStatus, 0);
    assert.equal(delivery?.lastError, 'ECONNREFUSED');
    assert.equal(box.queue.adds.length, 1);
    // The message, which quotes the endpoint's host and port, never reaches the row.
    assert.ok(!JSON.stringify(delivery).includes('203.0.113.9'));
  });

  it('keeps the rejection name when the cause carries no code, or nothing that is one', async () => {
    const cases = [
      [new TypeError('fetch failed'), 'TypeError'],
      [new TypeError('fetch failed', { cause: new Error('socket hung up') }), 'TypeError'],
      [
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('x'), { code: 'refused' }),
        }),
        'TypeError',
      ],
      [new TypeError('fetch failed', { cause: { code: 111 } }), 'TypeError'],
      [
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }),
        }),
        'ENOTFOUND',
      ],
      ['offline', 'error'],
    ] as const;
    for (const [error, expected] of cases) {
      const box = harness(() => Promise.reject(error));
      await box.seedEndpoint();
      await box.seedDelivery();
      await runOne(box, 'dlv-1');
      const delivery = await box.deliveries.findById('dlv-1');
      assert.equal(delivery?.lastError, expected);
    }
  });

  it('cancels the response body on every outcome', async () => {
    // Each outcome gets a Response whose body stream records its own cancel:
    // the job reads only status and headers, and must release the socket now
    // rather than hold it until the guard's bound.
    const outcomes = [
      { status: 200, expect: 'delivered' },
      { status: 410, expect: 'failed' },
      { status: 500, expect: 'pending' },
    ] as const;
    for (const outcome of outcomes) {
      let cancelled = false;
      const box = harness(() =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                cancelled = true;
              },
            }),
            { status: outcome.status },
          ),
        ),
      );
      await box.seedEndpoint();
      await box.seedDelivery();
      await runOne(box, 'dlv-1');
      const delivery = await box.deliveries.findById('dlv-1');
      assert.equal(delivery?.status, outcome.expect, `status ${outcome.status}`);
      assert.equal(cancelled, true, `status ${outcome.status} cancelled the body`);
    }
  });

  it('the last allowed attempt fails the delivery for good', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 503 })));
    await box.seedEndpoint();
    await box.seedDelivery({ attempts: MAX_ATTEMPTS - 1, lastStatus: 503 });
    await runOne(box, 'dlv-1');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'failed');
    assert.equal(delivery?.attempts, MAX_ATTEMPTS);
    assert.equal(delivery?.nextAttemptAt, 0);
    assert.equal(box.queue.adds.length, 0);
  });

  it('a delivery answer resets the endpoint failure count', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint({ failureCount: 7 });
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const endpoint = await box.endpoints.findById('ep-1');
    assert.equal(endpoint?.failureCount, 0);
    assert.equal(endpoint?.status, 'enabled');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'delivered');
    assert.equal(delivery?.lastStatus, 204);
    assert.equal(delivery?.nextAttemptAt, 0);
    assert.equal(box.queue.adds.length, 0);
  });

  it('a Retry-After header overrides the schedule delay on a 503', async () => {
    const box = harness(() =>
      Promise.resolve(new Response(null, { status: 503, headers: { 'retry-after': '120' } })),
    );
    await box.seedEndpoint();
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    assert.equal(box.queue.adds[0]?.options?.delayMs, 120_000);
  });

  it('a settled delivery is never sent again by a replayed job', async () => {
    let calls = 0;
    const box = harness(() => {
      calls += 1;
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    await box.seedEndpoint();
    await box.seedDelivery({ status: 'delivered' });
    await runOne(box, 'dlv-1');
    assert.equal(calls, 0);
    assert.equal(box.queue.adds.length, 0);
  });

  it('redeliver keeps the webhook id and resets the delivery', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    await box.seedDelivery({
      status: 'failed',
      attempts: 3,
      lastStatus: 500,
      lastError: 'x',
    });
    const reset = await requeueOne(box, 'dlv-1');
    assert.notEqual(reset, null);
    assert.equal(reset?.webhookId, 'msg_env-1_ep-1');
    assert.equal(reset?.status, 'pending');
    assert.equal(reset?.attempts, 0);
    assert.equal(reset?.lastError, '');
    assert.deepEqual(box.queue.adds, [
      {
        name: 'webhook-delivery',
        data: { tenantId: TENANT, deliveryId: 'dlv-1' },
        options: { maxAttempts: 1 },
      },
    ]);
  });

  it('redeliver of a refused delivery is accepted like a failed one', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    await box.seedDelivery({ status: 'refused', lastError: 'address' });
    const reset = await requeueOne(box, 'dlv-1');
    assert.equal(reset?.status, 'pending');
    assert.equal(reset?.attempts, 0);
    assert.equal(box.queue.adds.length, 1);
  });

  it('redeliver refuses a pending or delivered delivery with 409, adding no job', async () => {
    for (const status of ['pending', 'delivered'] as const) {
      const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
      await box.seedEndpoint();
      await box.seedDelivery({ status });
      await assert.rejects(requeueOne(box, 'dlv-1'), (error: unknown) => {
        const http = error as { name?: string; statusCode?: number };
        return http.name === 'HttpError' && http.statusCode === 409;
      });
      assert.equal(box.queue.adds.length, 0, `status ${status}`);
    }
  });

  it('redeliver sets the next attempt to now, so the sweep does not double its job', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    // An old failed row: created long before the sweep's age floor.
    await box.seedDelivery({ status: 'failed', attempts: 3, createdAt: 1 });
    const reset = await requeueOne(box, 'dlv-1');
    assert.equal(reset?.nextAttemptAt, box.clock.now());
    const report = await sweepDeliveries(
      { ...box.deps, unscoped: box.deliveries },
      0,
      box.clock.now(),
    );
    assert.equal(report.requeued, 0);
    assert.equal(box.queue.adds.length, 1);
  });

  it('of two concurrent redeliveries, one resets and adds a job and the other gets 409', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    await box.seedDelivery({ status: 'failed', attempts: 3 });
    const results = await Promise.allSettled([requeueOne(box, 'dlv-1'), requeueOne(box, 'dlv-1')]);
    assert.deepEqual(
      results.map((result) => result.status),
      ['fulfilled', 'rejected'],
    );
    const loser = results[1] as PromiseRejectedResult;
    const http = loser.reason as { name?: string; statusCode?: number };
    assert.equal(http.name, 'HttpError');
    assert.equal(http.statusCode, 409);
    assert.equal(box.queue.adds.length, 1);
  });

  it('a redelivery whose job cannot be added restores the row, and a retry then works', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    const before = await box.seedDelivery({
      status: 'failed',
      attempts: 3,
      lastStatus: 500,
      lastError: 'x',
      nextAttemptAt: 42,
    });
    const queueDown = new Error('queue down');
    const failing = { ...box, deps: { ...box.deps, enqueue: () => Promise.reject(queueDown) } };
    await assert.rejects(requeueOne(failing, 'dlv-1'), queueDown);
    assert.deepEqual(await box.deliveries.findById('dlv-1'), before);
    const reset = await requeueOne(box, 'dlv-1');
    assert.equal(reset?.status, 'pending');
    assert.equal(box.queue.adds.length, 1);
  });

  it('a failed add leaves alone a row its job already changed', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    await box.seedDelivery({ status: 'failed', attempts: 3 });
    // The add is ambiguous: the job ran and recorded an attempt, then the
    // queue call still failed.
    const ambiguous = {
      ...box,
      deps: {
        ...box.deps,
        enqueue: async () => {
          await box.deliveries.update('dlv-1', { attempts: 1 });
          throw new Error('queue timeout');
        },
      },
    };
    await assert.rejects(requeueOne(ambiguous, 'dlv-1'), /queue timeout/);
    const row = await box.deliveries.findById('dlv-1');
    assert.equal(row?.status, 'pending');
    assert.equal(row?.attempts, 1);
  });

  it('a restore that fails is logged, and the queue error still reaches the caller', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    await box.seedDelivery({ status: 'failed', attempts: 3 });
    const table = box.deliveries;
    let calls = 0;
    const queueDown = new Error('queue down');
    const flaky = {
      ...box,
      deps: {
        ...box.deps,
        enqueue: () => Promise.reject(queueDown),
        delivery: () => ({
          findAll: table.findAll.bind(table),
          findById: table.findById.bind(table),
          find: table.find.bind(table),
          create: table.create.bind(table),
          update: table.update.bind(table),
          delete: table.delete.bind(table),
          updateWhere: (
            id: string,
            where: Readonly<Record<string, string | number>>,
            data: Readonly<Record<string, unknown>>,
          ) => {
            calls += 1;
            // The reset goes through; the restore's store write fails.
            if (calls === 1) return table.updateWhere(id, where, data);
            return Promise.reject(new Error('store down'));
          },
        }),
      },
    };
    await assert.rejects(requeueOne(flaky, 'dlv-1'), queueDown);
    assert.equal(box.logger.warnings.length, 1);
    assert.deepEqual(box.logger.warnings[0]?.metadata, { tenantId: TENANT, deliveryId: 'dlv-1' });
    assert.equal((await box.deliveries.findById('dlv-1'))?.status, 'pending');
  });

  it('redeliver refuses by name when the store cannot write conditionally', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    await box.seedDelivery({ status: 'failed' });
    const table = box.deliveries;
    const plain = {
      ...box,
      deps: {
        ...box.deps,
        delivery: () => ({
          findAll: table.findAll.bind(table),
          findById: table.findById.bind(table),
          find: table.find.bind(table),
          create: table.create.bind(table),
          update: table.update.bind(table),
          delete: table.delete.bind(table),
        }),
      },
    };
    await assert.rejects(requeueOne(plain, 'dlv-1'), /supports conditional writes/);
    assert.equal(box.queue.adds.length, 0);
  });

  it('redeliver answers null for an unknown delivery, without adding a job', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    assert.equal(await requeueOne(box, 'dlv-missing'), null);
    assert.equal(box.queue.adds.length, 0);
  });

  it('a job whose delivery row never committed is a logged no-op', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    // No delivery row: the fan-out's transaction lost it after queue.add.
    await runOne(box, 'dlv-1');
    assert.equal(box.queue.adds.length, 0);
    assert.equal(box.logger.warnings.length, 1);
    assert.equal(await box.deliveries.findById('dlv-1'), null);
  });

  it('a delivery whose endpoint is missing or disabled fails without retrying', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    // Case 1: the endpoint row is gone entirely.
    await box.seedDelivery({ id: 'dlv-orphan', endpointId: 'ep-vanished' });
    await runOne(box, 'dlv-orphan');
    const orphan = await box.deliveries.findById('dlv-orphan');
    assert.equal(orphan?.status, 'failed');
    assert.equal(orphan?.lastError, 'endpoint-disabled');
    // Case 2: the endpoint was disabled after the job was added.
    await box.seedEndpoint({ status: 'disabled', disabledReason: 'gone' });
    await box.seedDelivery();
    await runOne(box, 'dlv-1');
    const delivery = await box.deliveries.findById('dlv-1');
    assert.equal(delivery?.status, 'failed');
    assert.equal(delivery?.lastError, 'endpoint-disabled');
    assert.equal(box.queue.adds.length, 0);
  });
});
