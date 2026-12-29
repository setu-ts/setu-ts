/** Failing, slow and waiting messages on a real NATS server (`NATS_URL`). */
import { createConnection } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { jetstream, type JetStreamManager } from '@nats-io/jetstream';
import type { NatsConnection } from '@nats-io/transport-node';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { JsonSerializer, NatsBroker } from '../../src/index.ts';
import type { NatsOptions } from '../../src/index.ts';
import { untilReal } from '../fixtures/real-fan-out.ts';

const url = process.env['NATS_URL'];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('a NATS subscription on a real server', { skip: url === undefined }, () => {
  let connection: NatsConnection;
  let jsm: JetStreamManager;
  let scope: string;
  let streamName: string;
  const open: NatsBroker[] = [];
  const log: string[] = [];

  beforeAll(async () => {
    const { connect } = await import('@nats-io/transport-node');
    const { jetstreamManager } = await import('@nats-io/jetstream');
    connection = await connect({ servers: url! });
    jsm = await jetstreamManager(connection);
  });
  afterAll(() => connection.close());
  beforeEach(() => {
    scope = `retry${crypto.randomUUID().replaceAll('-', '')}`;
    streamName = scope.toUpperCase();
    log.length = 0;
  });
  afterEach(async () => {
    await Promise.all(open.splice(0).map((broker) => broker.disconnect()));
    await jsm.streams.delete(streamName).catch(() => {});
  });

  async function start(options: NatsOptions = {}): Promise<NatsBroker> {
    const line = (text: string): void => void log.push(text);
    const broker = new NatsBroker(createNodeRuntimeServices(), new JsonSerializer(), {
      url: url!,
      streamName,
      streamSubjects: [`${scope}.>`],
      consumerRetry: { maxAttempts: 3, delaysMs: [200] },
      logger: { error: line, warn: line },
      ...options,
    });
    await broker.connect();
    open.push(broker);
    return broker;
  }

  /** The server counts an acknowledgement a moment after the broker has sent it. */
  const untilSettled = (): Promise<void> =>
    untilReal(async () => {
      const { num_pending, num_ack_pending } = await jsm.consumers.info(streamName, 'workers');
      return num_pending === 0 && num_ack_pending === 0;
    });

  it('dead-letters a message that always fails, and one that cannot be read, and goes on', async () => {
    const broker = await start();
    const seen: unknown[] = [];
    await broker.subscribe(
      `${scope}.*`,
      (n) => {
        seen.push(n);
        if (n === 1) throw new TypeError('always');
      },
      { queue: 'workers' },
    );
    await broker.publish(`${scope}.a`, 1);
    await jetstream(connection).publish(`${scope}.a`, '{unreadable');
    await broker.publish(`${scope}.b`, 2);
    await untilReal(() => log.filter((text) => text.includes('dead-lettered')).length === 2);
    await untilReal(() => seen.includes(2));
    expect(seen.toSorted()).toEqual([1, 1, 1, 2]);
    const copies = await jsm.streams.info(streamName, {
      subjects_filter: `_setu_dead.${streamName}.>`,
    });
    expect(copies.state.subjects).toEqual({ [`_setu_dead.${streamName}.${scope}.a.workers`]: 2 });
    await untilSettled();
  });

  it('dead-letters messages whose headers or subject cannot be written again', async () => {
    const broker = await start({ consumerRetry: { maxAttempts: 1, delaysMs: [200] } });
    const seen: unknown[] = [];
    const handle = (n: unknown): void => {
      if (n !== 2) throw new Error('always');
      seen.push(n);
    };
    await broker.subscribe(`${scope}.>`, handle, { queue: 'workers' });
    // The client neither reads nor writes a header name with a space, so another one must send it.
    const headers = 'NATS/1.0\r\nx b: 1\r\n\r\n';
    const { hostname, port } = new URL(url!);
    const socket = createConnection(Number(port || 4222), hostname);
    socket.resume();
    socket.end(
      'CONNECT {"verbose":false,"headers":true}\r\n' +
        `HPUB ${scope}.a ${headers.length} ${headers.length + 1}\r\n${headers}1\r\nPING\r\n`,
    );
    await jetstream(connection).publish(`${scope}.b.${'x'.repeat(3_900)}`, '1');
    await untilReal(() => log.filter((text) => text.includes('dead-lettered')).length === 2);
    await broker.publish(`${scope}.c`, 2);
    await untilReal(() => seen.length === 1);
    const { state } = await jsm.streams.info(streamName, { subjects_filter: '_setu_dead.>' });
    expect(state.subjects).toEqual({
      [`_setu_dead.${streamName}.${scope}.a.workers`]: 1,
      [`_setu_dead.${streamName}.${scope}.b._long.workers`]: 1,
    });
  });

  it('dead-letters a message of the largest size the server takes', async () => {
    const broker = await start({ consumerRetry: { maxAttempts: 1, delaysMs: [200] } });
    const fail = (): Promise<void> => Promise.reject(new Error('always'));
    await broker.subscribe(`${scope}.a`, fail, { queue: 'workers' });
    // As a client without JetStream sends it: no header block at all.
    const body = JSON.stringify('x'.repeat(connection.info!.max_payload - 2));
    await connection.request(`${scope}.a`, new TextEncoder().encode(body), { timeout: 5_000 });
    await untilReal(() => log.some((text) => text.includes('dead-lettered')));
    const subject = `_setu_dead.${streamName}.${scope}.a.workers`;
    const copy = await jsm.streams.getMessage(streamName, { last_by_subj: subject });
    expect(copy?.data).toHaveLength(body.length);
    expect(log.join()).toContain('lacks headers');
    await untilSettled();
  });

  it('dead-letters a message of the largest size its stream takes', async () => {
    const broker = await start({ consumerRetry: { maxAttempts: 1, delaysMs: [200] } });
    await broker.subscribe(`${scope}.a`, () => Promise.reject(new Error('always')), {
      queue: 'workers',
    });
    const body = JSON.stringify('x'.repeat(1000));
    const { config } = await jsm.streams.info(streamName);
    await jsm.streams.update(streamName, { ...config, max_msg_size: body.length });
    await connection.request(`${scope}.a`, new TextEncoder().encode(body), { timeout: 5_000 });
    await untilReal(() => log.some((text) => text.includes('dead-lettered')));
    const subject = `_setu_dead.${streamName}.${scope}.a.workers`;
    const copy = await jsm.streams.getMessage(streamName, { last_by_subj: subject });
    expect(new TextDecoder().decode(copy?.data)).toBe(body);
  });

  it('delivers a message once, however long its handler or its wait for a slot takes', async () => {
    const broker = await start({ concurrency: 1 });
    // Shorter than the work below, so both waits outlast it; long enough for a slow test machine.
    await jsm.consumers.add(streamName, {
      name: 'workers',
      durable_name: 'workers',
      filter_subject: `${scope}.a`,
      ack_policy: 'explicit' as never,
      deliver_policy: 'new' as never,
      ack_wait: 4_000_000_000,
      metadata: { 'setu.queue': 'workers' },
    });
    const seen: unknown[] = [];
    let running = 0;
    let most = 0;
    await broker.subscribe(
      `${scope}.a`,
      async (n) => {
        seen.push(n);
        most = Math.max(most, ++running);
        await sleep(6_000);
        running--;
      },
      { queue: 'workers' },
    );
    for (const n of [1, 2]) await broker.publish(`${scope}.a`, n);
    await untilReal(() => seen.length >= 2 && running === 0);
    await sleep(5_000);
    expect(seen).toEqual([1, 2]);
    expect(most).toBe(1);
  }, 60_000);

  it('hands waiting messages to another process at once when it stops', async () => {
    const first = await start({ concurrency: 1 });
    const seen: string[] = [];
    const gate = Promise.withResolvers<void>();
    await first.subscribe(
      `${scope}.a`,
      async (n) => {
        seen.push(`first ${n}`);
        await gate.promise;
      },
      { queue: 'workers' },
    );
    for (const n of [1, 2, 3]) await first.publish(`${scope}.a`, n);
    // The first process holds all three: one in its handler, two waiting.
    await untilReal(
      async () => (await jsm.consumers.info(streamName, 'workers')).num_ack_pending === 3,
    );
    await untilReal(() => seen.length === 1);
    const second = await start();
    const drained = first.drainHandlers('shared', 20_000);
    gate.resolve();
    await expect(drained).resolves.toBe(0);
    await second.subscribe(`${scope}.a`, (n) => void seen.push(`second ${n}`), {
      queue: 'workers',
    });
    // Well below the server's `ack_wait` of 30 s.
    await untilReal(() => seen.length === 3, 15_000);
    expect(seen.toSorted()).toEqual(['first 1', 'second 2', 'second 3']);
  });
});
