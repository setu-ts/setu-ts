/**
 * A Drizzle transaction over a D1 binding: D1 has no interactive transaction,
 * so `beginTransaction` refuses before any statement, and everything else on
 * such a database keeps working.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import {
  createDrizzleDatabase,
  DrizzleAdapter,
  UnsupportedQueryFeatureError,
} from '../../src/index.ts';
import {
  createFakeDrizzleInstance,
  createFakeDrizzleTable,
} from '../fixtures/fake-drizzle-instance.ts';

/** A client with the two members only a D1 binding exposes together. */
function d1Client() {
  const sent: string[] = [];
  return {
    sent,
    prepare(sql: string): unknown {
      sent.push(sql);
      throw new Error('a statement was prepared');
    },
    batch(): unknown {
      throw new Error('a batch was sent');
    },
  };
}

function adapterOver(
  instance: ReturnType<typeof createFakeDrizzleInstance> & { $client?: unknown },
): DrizzleAdapter {
  return new DrizzleAdapter({
    drizzleInstance: createDrizzleDatabase(instance, (db, work) => db.transaction(work)),
    drizzleTables: { Item: createFakeDrizzleTable('Item') },
  });
}

describe('a Drizzle transaction over a D1 binding', () => {
  it('is refused before any statement, naming what to use instead', async () => {
    const client = d1Client();
    const adapter = adapterOver({ ...createFakeDrizzleInstance(), $client: client });
    await adapter.connect();
    expect(adapter.isReady()).toBe(true);
    const refusal = await adapter.beginTransaction().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(UnsupportedQueryFeatureError);
    expect((refusal as Error).message).toContain('D1 has no interactive transactions');
    expect((refusal as Error).message).toContain('D1Adapter');
    expect((refusal as Error).message).toContain('@setu-ts/cloudflare-plugin');
    expect((refusal as Error).message).toContain('batch()');
    expect(client.sent).toEqual([]);
    // The refusal repeats, and the adapter keeps serving what a D1 binding supports.
    await expect(adapter.beginTransaction()).rejects.toBeInstanceOf(UnsupportedQueryFeatureError);
    expect(await adapter.rawQuery('SELECT 1')).toEqual([]);
    expect(adapter.isReady()).toBe(true);
  });

  it('keeps the refusal when transaction options are given', async () => {
    const adapter = adapterOver({ ...createFakeDrizzleInstance(), $client: d1Client() });
    await adapter.connect();
    await expect(adapter.beginTransaction({ isolation: 'serializable' })).rejects.toBeInstanceOf(
      UnsupportedQueryFeatureError,
    );
  });

  it('opens transactions as before for a client that is not D1-shaped', async () => {
    const adapter = adapterOver({
      ...createFakeDrizzleInstance(),
      $client: { query(): void {}, prepare(): void {} },
    });
    await adapter.connect();
    const transaction = await adapter.beginTransaction();
    expect(typeof transaction.commit).toBe('function');
    await transaction.commit();
    await adapter.disconnect();
  });
});
