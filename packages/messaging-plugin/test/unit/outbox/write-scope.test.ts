/**
 * The outbox write scope is a unit of work, never the database service: the
 * service also has `getRepository`, but its repository writes outside the
 * caller's transaction. At compile time a unit of work satisfies
 * `IOutboxWriteScope` and the service does not; at run time `write` refuses the
 * service with a `TypeError` before anything is appended, so a refused call
 * inside a transaction rolls the business write back.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IOutboxWriteScope } from '@setu-ts/common';

import { memoryOutbox, orderPlaced, outboxHarness, rows } from '../../fixtures/outbox.ts';

describe('the outbox write scope', () => {
  it('accepts a unit of work and refuses the database service at compile time', async () => {
    const { db } = await memoryOutbox();
    await db.transaction((uow) => {
      const fromUow: IOutboxWriteScope = uow;
      // @ts-expect-error — the service's `transaction` is a function, so it is not a write scope.
      const fromService: IOutboxWriteScope = db;
      expect(typeof fromUow.getRepository).toBe('function');
      expect(fromService).toBe(db);
      return Promise.resolve();
    });
  });

  it('refuses the database service and rolls the business write back', async () => {
    const h = await outboxHarness();
    await expect(
      h.db.transaction(async (uow) => {
        await uow.getRepository('Order').create({ id: 'o-1' });
        await h.service.write(h.db as unknown as IOutboxWriteScope, orderPlaced, { n: 1 });
      }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      h.db.transaction(async (uow) => {
        await uow.getRepository('Order').create({ id: 'o-1' });
        await h.service.write(h.db as unknown as IOutboxWriteScope, orderPlaced, { n: 1 });
      }),
    ).rejects.toThrow(/unit of work the transaction\(\.\.\.\) callback received/);
    expect(await h.db.getRepository('Order').findAll()).toEqual([]);
    expect(await rows(h.db)).toEqual([]);
    expect(h.store.count('append')).toBe(0);
  });

  it('accepts the unit of work and commits the row with the business write', async () => {
    const h = await outboxHarness();
    const id = await h.db.transaction(async (uow) => {
      await uow.getRepository('Order').create({ id: 'o-1' });
      return h.service.write(uow, orderPlaced, { n: 1 });
    });
    expect(await h.db.getRepository('Order').findAll()).toHaveLength(1);
    const stored = await rows(h.db);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.id).toBe(id);
  });
});
