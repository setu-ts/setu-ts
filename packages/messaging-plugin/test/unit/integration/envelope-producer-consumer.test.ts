/**
 * The producer and the consumer of an integration event agree on what an
 * envelope may carry: every value the consumer refuses is refused at the
 * producer — through `publishIntegrationEvent` and through `outbox.write`,
 * as a rejected promise that publishes and appends nothing — and every
 * envelope the producer accepts is accepted by `validateEnvelope` after a
 * JSON round trip, which is how it reaches a consumer.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { publishIntegrationEvent as publish } from '../../../src/integration/publish.ts';
import type { IntegrationEventMetadata } from '../../../src/integration/publish.ts';
import {
  ENVELOPE_TEXT_FIELDS,
  createEnvelope,
  validateEnvelope,
} from '../../../src/integration/envelope.ts';
import { defineIntegrationEvent } from '../../../src/integration/definition.ts';
import { FakeOutboxBroker, outboxHarness, rows } from '../../fixtures/outbox.ts';
import { createFakeRuntime } from '../../fixtures/fake-runtime.ts';

const FIXED_MS = 1_700_000_000_000;

const definition = defineIntegrationEvent<{ orderId?: string }>({
  type: 'orders.placed',
  version: 1,
  topic: 'orders.placed.v1',
  parse: (value) => value as { orderId?: string },
});

/** One refused call: a label, the payload and the metadata it is made with. */
interface Refusal {
  readonly label: string;
  readonly payload: unknown;
  readonly metadata?: IntegrationEventMetadata;
  /** The field the refusal names: a text field, or `payload`. */
  readonly names: string;
}

/** Values that are on the wire but are not text. */
const NOT_TEXT: readonly unknown[] = [null, 7, true, {}, [], Symbol('id'), 1n];

/** The names of {@linkcode NOT_TEXT}, in order, for test titles. */
const NOT_TEXT_NAMES = [
  'null',
  'a number',
  'a boolean',
  'an object',
  'an array',
  'a symbol',
  'a bigint',
] as const;

/** What the producer's refusal says about a text field, exactly. */
function textRefusal(field: string): string {
  return `publishIntegrationEvent: "${field}" must be a string when supplied; the consumer refuses any other value`;
}

const REFUSALS: readonly Refusal[] = [
  ...ENVELOPE_TEXT_FIELDS.flatMap((field) =>
    NOT_TEXT.map((value, index) => ({
      label: `${field} set to ${NOT_TEXT_NAMES[index]}`,
      payload: { orderId: 'o-1' },
      metadata: { [field]: value } as unknown as IntegrationEventMetadata,
      names: field,
    })),
  ),
  ...[
    ['undefined', undefined],
    ['a function', () => 'o-1'],
    ['a symbol', Symbol('payload')],
    ['an object whose toJSON returns undefined', { toJSON: () => undefined }],
    ['an object whose toJSON returns a function', { toJSON: () => () => 'o-1' }],
    ['an object whose toJSON returns a symbol', { toJSON: () => Symbol('payload') }],
    ['an array whose toJSON returns undefined', Object.assign([1], { toJSON: () => undefined })],
  ].map(([label, payload]) => ({
    label: `a payload that is ${String(label)}`,
    payload,
    names: 'payload',
  })),
];

describe('the producer refuses what the consumer refuses', () => {
  it.each(REFUSALS)(
    'refuses $label through both entry points, publishing and appending nothing',
    async ({ payload, metadata, names }) => {
      // publishIntegrationEvent: a rejected promise, and the broker is not called.
      const broker = new FakeOutboxBroker();
      const runtime = createFakeRuntime({ startTimestamp: FIXED_MS });
      const publishCall = publish(runtime, broker, definition, payload as never, metadata);
      await expect(publishCall).rejects.toBeInstanceOf(TypeError);
      await expect(publishCall).rejects.toThrow(
        names === 'payload' ? /payload has no JSON form/ : textRefusal(names),
      );
      expect(broker.calls).toEqual([]);

      // outbox.write: a rejected promise, and nothing reaches the store.
      const h = await outboxHarness();
      const writeCall = h.write(
        payload as never,
        metadata === undefined ? undefined : { metadata },
      );
      await expect(writeCall).rejects.toBeInstanceOf(TypeError);
      expect(h.store.count('append')).toBe(0);
      expect(await rows(h.db)).toEqual([]);
    },
  );

  it('refuses an undefined payload with the null remedy, which names the type and not a field', () => {
    const runtime = createFakeRuntime({ startTimestamp: FIXED_MS });
    expect(() => createEnvelope(runtime, definition, undefined as never)).toThrow(TypeError);
    expect(() => createEnvelope(runtime, definition, undefined as never)).toThrow(
      /payload has no JSON form/,
    );
  });

  it('keeps a bigint payload legal: a serializer may write what JSON cannot', () => {
    const runtime = createFakeRuntime({ startTimestamp: FIXED_MS });
    expect(createEnvelope(runtime, definition, 1n as never).data).toBe(1n);
    const viaJson = { toJSON: () => 2n };
    expect(createEnvelope(runtime, definition, viaJson as never).data).toBe(viaJson);
  });
});

describe('every envelope the producer accepts is accepted by the consumer', () => {
  const runtime = createFakeRuntime({ startTimestamp: FIXED_MS });

  /** Accepted calls: a label, a payload and the metadata they carry. */
  const ACCEPTED: readonly [string, unknown, IntegrationEventMetadata | undefined][] = [
    ['a null payload', null, undefined],
    ['an object payload', { orderId: 'o-1' }, undefined],
    ['a number payload', 0, undefined],
    ['an empty string payload', '', undefined],
    ['an array payload', [1, 'a', null], undefined],
    ['a payload whose toJSON returns an object', { toJSON: () => ({ orderId: 'o-1' }) }, undefined],
    ['a function with a toJSON', Object.assign(() => {}, { toJSON: () => 'o-1' }), undefined],
    ['a Date payload, whose toJSON returns its ISO instant', new Date(FIXED_MS), undefined],
    ['an empty correlationId', { orderId: 'o-1' }, { correlationId: '' }],
    ['an empty causationId', { orderId: 'o-1' }, { causationId: '' }],
    ['an empty aggregateId', { orderId: 'o-1' }, { aggregateId: '' }],
    [
      'every optional field',
      { orderId: 'o-1' },
      { correlationId: 'root-1', causationId: 'e-0', aggregateId: 'order-1', aggregateVersion: 0 },
    ],
  ];

  it.each(ACCEPTED)(
    'accepts %s, and so does validateEnvelope after a JSON round trip',
    (_label, payload, metadata) => {
      const envelope = createEnvelope(runtime, definition, payload as never, metadata);
      // The envelope as a consumer receives it.
      const delivered: unknown = JSON.parse(JSON.stringify(envelope));
      const validated = validateEnvelope(delivered, definition);
      expect(validated).toEqual(delivered);
      // The consumer sees the payload's JSON form — what a serializer writes.
      expect(validated.data).toEqual(JSON.parse(JSON.stringify(payload)));
    },
  );
});
