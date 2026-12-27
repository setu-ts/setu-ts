import { describe, expect, it } from 'vitest';
import type { MessageMetadata } from '@setu-ts/common';
import { RequestReplyCore } from '../../src/brokers/request-reply-core.ts';
import { serializeMessage } from '../../src/brokers/serialized-message.ts';
import type { ISerializer } from '../../src/serializers/serializer.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { InMemoryBroker } from '../../src/brokers/in-memory-broker.ts';
import { RemoteHandlerError } from '../../src/index.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

const NOW = 1_700_000_000_000;

/** A responder on a transport that delivers again when its consumer rejects. */
async function responder(
  handler: (message: unknown) => unknown,
  options: {
    serializer?: ISerializer;
    publish?: () => Promise<void>;
    isOutage?: (error: unknown) => Promise<boolean>;
  } = {},
) {
  const serializer = options.serializer ?? new JsonSerializer();
  const warnings: string[] = [];
  const replies: { topic: string; text: string }[] = [];
  let consume!: (message: unknown, metadata: MessageMetadata) => void | Promise<void>;
  let deliveries = 0;
  const core = new RequestReplyCore({
    warn: (message) => warnings.push(message),
    publish: async (topic, message) => {
      await options.publish?.();
      replies.push({ topic, text: serializeMessage(serializer, message) });
    },
    subscribe: (_topic, handle) => {
      consume = handle;
      return Promise.resolve({ unsubscribe: () => Promise.resolve() });
    },
    serialize: (message) => serializeMessage(serializer, message),
    now: () => NOW,
    uuid: () => 'id',
    setTimeout: () => 0,
    clearTimeout: () => {},
    openInbox: () => Promise.reject(new Error('unused')),
    ...(options.isOutage === undefined ? {} : { isOutage: options.isOutage }),
  });
  await core.respond('quote', handler);
  return {
    warnings,
    replies,
    deliveries: () => deliveries,
    deliver: async (envelope: unknown): Promise<void> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        deliveries++;
        try {
          await consume(envelope, { topic: 'rr.req.quote' } as MessageMetadata);
          return;
        } catch {
          // Not acknowledged: the transport delivers it again.
        }
      }
    },
  };
}

const request = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'rr-request',
  correlationId: 'c1',
  replyTo: 'rr.inbox.1',
  payload: { n: 1 },
  ...fields,
});

describe('answering a request', () => {
  it.each([
    ['no expiry', {}, true],
    ['an expiry ahead', { expiresAt: NOW + 1 }, true],
    ['an expiry within the clock tolerance', { expiresAt: NOW - 5_000 }, true],
    ['an expiry past the clock tolerance', { expiresAt: NOW - 5_001 }, false],
  ])('with %s', async (_label, fields, answered) => {
    let calls = 0;
    const r = await responder(() => ++calls);
    await r.deliver(request(fields));
    expect(calls).toBe(answered ? 1 : 0);
    expect(r.replies).toHaveLength(answered ? 1 : 0);
    expect(r.deliveries()).toBe(1);
    expect(r.warnings).toEqual(
      answered
        ? []
        : [
            'Messaging responder skipped an expired request on topic "quote": its caller stopped waiting',
          ],
    );
  });

  it.each([
    ['correlationId', undefined],
    ['correlationId', ''],
    ['correlationId', 7],
    ['replyTo', undefined],
    ['replyTo', ''],
    ['replyTo', { topic: 'secret-topic' }],
    ['expiresAt', 'soon'],
    ['expiresAt', null],
  ])('ignores an envelope whose %s is %o, without repeating the value', async (field, value) => {
    let calls = 0;
    const r = await responder(() => ++calls);
    await r.deliver(request({ [field]: value }));
    expect(calls).toBe(0);
    expect(r.replies).toEqual([]);
    expect(r.deliveries()).toBe(1);
    expect(r.warnings).toEqual([
      'Messaging responder ignored a malformed request on topic "quote"',
    ]);
  });

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  it.each([
    ['a cycle', cycle],
    ['a bigint', { total: 10n }],
  ])('answers %s once, as a failure', async (_label, result) => {
    let calls = 0;
    const r = await responder(() => {
      calls++;
      return result;
    });
    await r.deliver(request());
    expect(calls).toBe(1);
    expect(r.deliveries()).toBe(1);
    expect(r.replies.map((reply) => JSON.parse(reply.text))).toEqual([
      {
        kind: 'rr-reply',
        correlationId: 'c1',
        ok: false,
        error: 'The responder returned a result that cannot be serialized',
      },
    ]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('returned a result that cannot be serialized');
  });

  it('serializes each reply once', async () => {
    let calls = 0;
    const json = new JsonSerializer();
    const serializer: ISerializer = {
      serialize: (value) => {
        calls++;
        return json.serialize(value);
      },
      deserialize: (text) => json.deserialize(text),
    };
    const r = await responder(() => ({ ok: 1 }), { serializer });
    await r.deliver(request());
    expect(calls).toBe(1);
    expect(r.replies).toHaveLength(1);
  });

  it('finishes without a reply when the serializer writes nothing at all', async () => {
    const serializer = {
      serialize: () => undefined as unknown as string,
      deserialize: <T>(text: string) => JSON.parse(text) as T,
    };
    const r = await responder(() => 1, { serializer });
    await r.deliver(request());
    expect(r.deliveries()).toBe(1);
    expect(r.replies).toEqual([]);
    expect(r.warnings).toHaveLength(1);
  });

  it('is delivered again when an outage keeps the reply back', async () => {
    let calls = 0;
    const r = await responder(() => ++calls, {
      publish: () => Promise.reject(new Error('broker down')),
      isOutage: () => Promise.resolve(true),
    });
    await r.deliver(request());
    expect(calls).toBe(3);
    expect(r.deliveries()).toBe(3);
  });

  it('ends with one warning when the broker refuses the reply', async () => {
    let calls = 0;
    const r = await responder(() => ++calls, {
      publish: () => Promise.reject(new Error('no such topic')),
      isOutage: () => Promise.resolve(false),
    });
    await r.deliver(request());
    expect(calls).toBe(1);
    expect(r.deliveries()).toBe(1);
    expect(r.warnings).toEqual([
      expect.stringMatching(
        /^Messaging responder on topic "quote" could not send its reply.*no such/,
      ),
    ]);
  });
});

describe('request and reply on the memory broker', () => {
  it('sends an expiry, and returns undefined and unwritable results', async () => {
    const { runtime } = clockRuntime();
    const broker = new InMemoryBroker(runtime, new JsonSerializer());
    await broker.connect();
    const envelopes: unknown[] = [];
    await broker.subscribe('rr.req.nothing', (message) => void envelopes.push(message));
    await broker.respond('nothing', () => undefined);
    await broker.respond('cycle', () => cycle());
    await expect(broker.request('nothing', null, { timeoutMs: 250 })).resolves.toBeUndefined();
    expect(envelopes).toEqual([expect.objectContaining({ expiresAt: 250, payload: null })]);
    await expect(broker.request('cycle', 1)).rejects.toBeInstanceOf(RemoteHandlerError);
    await broker.disconnect();
  });
});

function cycle(): unknown {
  const value: Record<string, unknown> = {};
  value.self = value;
  return value;
}
