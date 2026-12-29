/** Checks the installed NATS transport's header factory without a server. */
import type { NatsConnection } from '@nats-io/transport-node';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { toHeaderRecord } from '../../src/brokers/nats-broker.ts';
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

    expect(toHeaderRecord(headers)).toEqual({
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });

    // And the negative control, pinned against the real object: a plain
    // cast reads `undefined` and exposes internals instead.
    const asPlain = headers as unknown as Record<string, unknown>;
    expect(asPlain.traceparent).toBeUndefined();
    expect(Object.keys(asPlain)).not.toContain('traceparent');
  });

  it('reads the headers once, not once for each name', async () => {
    const { headers: create } = await import('@nats-io/transport-node');
    const headers = create();
    for (const name of ['a', 'b', '__proto__']) headers.append(name, `${name} 1`);
    headers.append('a', 'a 2');
    headers.append('empty', '');
    const get = vi.spyOn(headers, 'get');
    expect(Object.entries(toHeaderRecord(headers))).toEqual([
      ['a', 'a 1'],
      ['b', 'b 1'],
      ['__proto__', '__proto__ 1'],
      ['empty', ''],
    ]);
    expect(get).not.toHaveBeenCalled();
  });

  it('reads headers that offer only names and values', () => {
    const values = new Map([['a', 'a 1']]);
    const headers = { keys: () => values.keys(), get: (name: string) => values.get(name) };
    expect(toHeaderRecord(headers)).toEqual({ a: 'a 1' });
  });
});
