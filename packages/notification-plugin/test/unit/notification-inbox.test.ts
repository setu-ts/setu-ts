/**
 * `NotificationInboxService`: the store minus `insert`, every call forwarded
 * with its recipient, the limit rule enforced before any store, and ids that
 * belong to another recipient left untouched.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { INotificationStore, NotificationPage } from '@setu-ts/common';
import { MemoryNotificationStore, NotificationInboxService } from '../../src/index.ts';

/** An inbox over a memory store, with two recipients' notifications. */
async function seeded(): Promise<{
  inbox: NotificationInboxService;
  store: MemoryNotificationStore;
  mine: string[];
  theirs: string[];
}> {
  const store = new MemoryNotificationStore({ now: () => 1_000 });
  const mine = [
    (await store.insert({ recipient: 'alice', body: 'a1' })).id,
    (await store.insert({ recipient: 'alice', body: 'a2' })).id,
  ];
  const theirs = [
    (await store.insert({ recipient: 'bob', body: 'b1' })).id,
    (await store.insert({ recipient: 'bob', body: 'b2' })).id,
  ];
  return { inbox: new NotificationInboxService(store), store, mine, theirs };
}

describe('NotificationInboxService', () => {
  it.each(['', null, undefined, 42, { $ne: null }])(
    'rejects invalid recipient %j at every entry point',
    async (input) => {
      const unexpected = (): never => {
        throw new Error('no store call expected');
      };
      const inbox = new NotificationInboxService({
        insert: unexpected,
        list: unexpected,
        countUnread: unexpected,
        markRead: unexpected,
        markAllRead: unexpected,
        delete: unexpected,
      });
      const recipient = input as unknown as string;
      const results = await Promise.allSettled([
        inbox.list(recipient),
        inbox.countUnread(recipient),
        inbox.markRead(recipient, ['id']),
        inbox.markAllRead(recipient),
        inbox.delete(recipient, ['id']),
      ]);
      for (const result of results) {
        expect(result).toEqual({ status: 'rejected', reason: expect.any(TypeError) });
      }
    },
  );

  it('omits the supplied limit from the range error', async () => {
    const inbox = new NotificationInboxService(new MemoryNotificationStore({ now: () => 0 }));
    const limit = 'private-input' as unknown as number;
    await expect(inbox.list('recipient', { limit })).rejects.toMatchObject({
      name: 'RangeError',
      message: 'Notification list limit must be a whole number from 1 to 100; received a string',
    });
  });

  it('exposes the store methods minus insert', () => {
    const inbox = new NotificationInboxService(new MemoryNotificationStore({ now: () => 0 }));
    expect('insert' in inbox).toBe(false);
    for (const method of ['list', 'countUnread', 'markRead', 'markAllRead', 'delete']) {
      expect(typeof (inbox as unknown as Record<string, unknown>)[method]).toBe('function');
    }
  });

  it('forwards every call with its recipient and arguments', async () => {
    const calls: unknown[][] = [];
    const page: NotificationPage = { items: [] };
    const store: INotificationStore = {
      insert: () => Promise.reject(new Error('not used')),
      list: (...args) => (calls.push(['list', ...args]), Promise.resolve(page)),
      countUnread: (...args) => (calls.push(['countUnread', ...args]), Promise.resolve(3)),
      markRead: (...args) => (calls.push(['markRead', ...args]), Promise.resolve(1)),
      markAllRead: (...args) => (calls.push(['markAllRead', ...args]), Promise.resolve(2)),
      delete: (...args) => (calls.push(['delete', ...args]), Promise.resolve(4)),
    };
    const inbox = new NotificationInboxService(store);
    expect(await inbox.list('u', { unreadOnly: true, limit: 5, cursor: 'c' })).toBe(page);
    expect(await inbox.list('u')).toBe(page);
    expect(await inbox.countUnread('u')).toBe(3);
    expect(await inbox.markRead('u', ['x'])).toBe(1);
    expect(await inbox.markAllRead('u')).toBe(2);
    expect(await inbox.delete('u', ['y'])).toBe(4);
    expect(calls).toEqual([
      ['list', 'u', { unreadOnly: true, limit: 5, cursor: 'c' }],
      ['list', 'u', undefined],
      ['countUnread', 'u'],
      ['markRead', 'u', ['x']],
      ['markAllRead', 'u'],
      ['delete', 'u', ['y']],
    ]);
  });

  it.each([0, 101, 2.5])(
    'rejects limit %s with a RangeError before the store is called, whatever the store',
    async (limit) => {
      let called = false;
      const store = {
        list: () => {
          called = true;
          return Promise.resolve({ items: [] });
        },
      } as unknown as INotificationStore;
      await expect(new NotificationInboxService(store).list('u', { limit })).rejects.toThrow(
        RangeError,
      );
      expect(called).toBe(false);
    },
  );

  it('passes a JavaScript caller’s null options to the store as undefined', async () => {
    const seen: unknown[] = [];
    const store: INotificationStore = {
      insert: () => Promise.reject(new Error('not used')),
      list: (_recipient, options) => (seen.push(options), Promise.resolve({ items: [] })),
      countUnread: () => Promise.resolve(0),
      markRead: () => Promise.resolve(0),
      markAllRead: () => Promise.resolve(0),
      delete: () => Promise.resolve(0),
    };
    const inbox = new NotificationInboxService(store);
    expect(await inbox.list('u', null as unknown as undefined)).toEqual({ items: [] });
    expect(seen).toEqual([undefined]);
  });

  describe('cross-recipient ids are untouched', () => {
    it('markRead with another recipient’s ids changes nothing', async () => {
      const { inbox, theirs } = await seeded();
      expect(await inbox.markRead('alice', theirs)).toBe(0);
      expect(await inbox.countUnread('bob')).toBe(2);
      const bobs = await inbox.list('bob');
      expect(bobs.items.every((i) => i.readAt === undefined)).toBe(true);
    });

    it('delete with another recipient’s ids deletes nothing', async () => {
      const { inbox, theirs } = await seeded();
      expect(await inbox.delete('alice', theirs)).toBe(0);
      expect((await inbox.list('bob')).items.map((i) => i.id).sort()).toEqual([...theirs].sort());
    });

    it('list never returns another recipient’s notifications', async () => {
      const { inbox, mine } = await seeded();
      const page = await inbox.list('alice');
      expect(page.items.map((i) => i.id).sort()).toEqual([...mine].sort());
      expect(page.items.every((i) => i.recipient === 'alice')).toBe(true);
    });

    it('markAllRead reads only the caller’s notifications', async () => {
      const { inbox } = await seeded();
      expect(await inbox.markAllRead('alice')).toBe(2);
      expect(await inbox.countUnread('alice')).toBe(0);
      expect(await inbox.countUnread('bob')).toBe(2);
    });

    it('a mixed id list changes only the caller’s own', async () => {
      const { inbox, mine, theirs } = await seeded();
      expect(await inbox.markRead('alice', [mine[0]!, theirs[0]!])).toBe(1);
      expect(await inbox.delete('alice', [mine[1]!, theirs[1]!])).toBe(1);
      expect(await inbox.countUnread('bob')).toBe(2);
      expect((await inbox.list('bob')).items).toHaveLength(2);
    });

    it('a cursor from another recipient is refused', async () => {
      const { inbox } = await seeded();
      const page = await inbox.list('alice', { limit: 1 });
      await expect(inbox.list('bob', { cursor: page.nextCursor! })).rejects.toThrow(RangeError);
    });
  });

  describe('ids are read once and the checked copy is used', () => {
    /** A list of two ids whose entries change on a second read, with the reads counted. */
    function shiftingIds(first: readonly string[]): { ids: string[]; reads: number[] } {
      const reads: number[] = [];
      const ids: string[] = [first[0]!, first[1]!];
      for (const index of [0, 1]) {
        Object.defineProperty(ids, index, {
          get: () => {
            reads.push(index);
            if (index === 0 && reads.length > 1) return 'changed-on-second-read';
            return first[index]!;
          },
          enumerable: true,
          configurable: true,
        });
      }
      return { ids, reads };
    }

    it('the service reads each index once and marks the checked ids read', async () => {
      const { inbox, store, mine } = await seeded();
      const { ids, reads } = shiftingIds(mine);
      expect(await inbox.markRead('alice', ids)).toBe(2);
      expect(reads).toEqual([0, 1]);
      // The value used is the value checked: both checked ids are marked.
      const page = await store.list('alice');
      expect(page.items.every((item) => item.readAt !== undefined)).toBe(true);
    });

    it('the service reads each index once and deletes the checked ids', async () => {
      const { inbox, mine } = await seeded();
      const { ids, reads } = shiftingIds(mine);
      expect(await inbox.delete('alice', ids)).toBe(2);
      expect(reads).toEqual([0, 1]);
      expect((await inbox.list('alice')).items).toEqual([]);
    });

    it('the memory store reads each index once when it marks read', async () => {
      const { store, mine } = await seeded();
      const { ids, reads } = shiftingIds(mine);
      expect(await store.markRead('alice', ids)).toBe(2);
      expect(reads).toEqual([0, 1]);
      const page = await store.list('alice');
      expect(page.items.every((item) => item.readAt !== undefined)).toBe(true);
    });

    it('the memory store reads each index once when it deletes', async () => {
      const { store, mine } = await seeded();
      const { ids, reads } = shiftingIds(mine);
      expect(await store.delete('alice', ids)).toBe(2);
      expect(reads).toEqual([0, 1]);
      expect((await store.list('alice')).items).toEqual([]);
    });
  });
});
