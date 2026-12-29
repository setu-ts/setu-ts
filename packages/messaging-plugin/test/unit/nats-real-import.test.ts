/** Checks the installed NATS transport's header factory without a server. */
import type { NatsConnection } from '@nats-io/transport-node';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { INatsConnection } from '../../src/interfaces/index.ts';

describe('installed NATS transport', () => {
  it('accepts a transport connection as the broker client', () => {
    expectTypeOf<NatsConnection>().toExtend<INatsConnection>();
    expectTypeOf<NatsConnection & { jetstream(): unknown }>().not.toExtend<INatsConnection>();
  });

  it('builds MsgHdrs the broker can write to and read back', async () => {
    const nats = await import('@nats-io/transport-node');

    expect(typeof nats.headers).toBe('function');

    // The write path: exactly what NatsBroker.publishWithHeaders does.
    const headers = nats.headers();
    headers.set('traceparent', '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');

    // The read path: exactly what the broker's toHeaderRecord does.
    const record: Record<string, string> = {};
    for (const key of headers.keys()) {
      const value = headers.get(key);
      if (typeof value === 'string') record[key] = value;
    }

    expect(record).toEqual({
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });

    // And the negative control, pinned against the real object: a plain
    // cast reads `undefined` and exposes internals instead.
    const asPlain = headers as unknown as Record<string, unknown>;
    expect(asPlain.traceparent).toBeUndefined();
    expect(Object.keys(asPlain)).not.toContain('traceparent');
  });
});
