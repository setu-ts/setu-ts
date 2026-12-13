/**
 * `MemoryNotificationStore`: recipient scoping, newest-first paging with a
 * recipient-bound cursor, the limit rule, read state and deletion, and the
 * runtime clock as the only time source.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { encodeCursor } from '@setu-ts/common';

/** The binding the store writes for recipient `u1`: a SHA-256 hex digest. */
const U1_BINDING = `notification-inbox:${Array.from(
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('u1'))),
  (byte) => byte.toString(16).padStart(2, '0'),
).join('')}`;
import type { StoredNotification } from '@setu-ts/common';
import { MemoryNotificationStore } from '../../src/index.ts';

/** A settable clock standing in for `IRuntimeServices.now`. */
function clock(start = 1_000): { now: () => number; set: (ms: number) => void } {
  let t = start;
  return { now: () => t, set: (ms) => (t = ms) };
}

/** Inserts `count` notifications for `recipient`, bodies `b0`, `b1`, … */
async function fill(
  store: MemoryNotificationStore,
  recipient: string,
  count: number,
): Promise<StoredNotification[]> {
  const out: StoredNotification[] = [];
  for (let i = 0; i < count; i++) {
    out.push(await store.insert({ recipient, body: `b${i}` }));
  }
  return out;
}

describe('MemoryNotificationStore', () => {
  it.each(['', null, undefined, 42, { $ne: null }])(
    'rejects invalid recipient %j at every entry point',
    async (input) => {
      const store = new MemoryNotificationStore(clock());
      const recipient = input as unknown as string;
      const results = await Promise.allSettled([
        store.insert({ recipient, body: 'body' }),
        store.list(recipient),
        store.countUnread(recipient),
        store.markRead(recipient, ['id']),
        store.markAllRead(recipient),
        store.delete(recipient, ['id']),
      ]);
      for (const result of results) {
        expect(result).toEqual({ status: 'rejected', reason: expect.any(TypeError) });
      }
    },
  );

  describe('insert', () => {
    it('stores the notification with a UUID id and the runtime clock as createdAt', async () => {
      const c = clock(1_700_000_000_000);
      const store = new MemoryNotificationStore(c);
      const stored = await store.insert({
        recipient: 'u1',
        subject: 'Hi',
        body: 'Hello',
        data: { orderId: 42 },
      });
      expect(stored.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(stored).toEqual({
        id: stored.id,
        recipient: 'u1',
        subject: 'Hi',
        body: 'Hello',
        data: { orderId: 42 },
        createdAt: new Date(1_700_000_000_000),
      });
      expect('readAt' in stored).toBe(false);
    });

    it('omits subject and data when absent', async () => {
      const store = new MemoryNotificationStore(clock());
      const stored = await store.insert({ recipient: 'u1', body: 'x' });
      expect(Object.keys(stored).sort()).toEqual(['body', 'createdAt', 'id', 'recipient']);
    });

    it('keeps a copy of data, and returns fresh objects a caller cannot change the store through', async () => {
      const store = new MemoryNotificationStore(clock());
      const data = { nested: { n: 1 } };
      const stored = await store.insert({ recipient: 'u1', body: 'x', data });
      data.nested.n = 2;
      (stored.data as { nested: { n: number } }).nested.n = 3;
      const page = await store.list('u1');
      expect(page.items[0]?.data).toEqual({ nested: { n: 1 } });
    });

    it('gives every notification a distinct id', async () => {
      const store = new MemoryNotificationStore(clock());
      const items = await fill(store, 'u1', 5);
      expect(new Set(items.map((i) => i.id)).size).toBe(5);
    });
  });

  describe('list', () => {
    it('returns newest first by creation time', async () => {
      const c = clock(100);
      const store = new MemoryNotificationStore(c);
      await store.insert({ recipient: 'u1', body: 'old' });
      c.set(300);
      await store.insert({ recipient: 'u1', body: 'new' });
      c.set(200);
      await store.insert({ recipient: 'u1', body: 'mid' });
      const page = await store.list('u1');
      expect(page.items.map((i) => i.body)).toEqual(['new', 'mid', 'old']);
      expect(page.nextCursor).toBeUndefined();
    });

    it('lists only the recipient’s notifications', async () => {
      const store = new MemoryNotificationStore(clock());
      await fill(store, 'u1', 2);
      await store.insert({ recipient: 'u2', body: 'theirs' });
      const page = await store.list('u1');
      expect(page.items.map((i) => i.recipient)).toEqual(['u1', 'u1']);
      expect((await store.list('nobody')).items).toEqual([]);
    });

    it('filters to unread with unreadOnly', async () => {
      const store = new MemoryNotificationStore(clock());
      const [a, b] = await fill(store, 'u1', 2);
      await store.markRead('u1', [a!.id]);
      const page = await store.list('u1', { unreadOnly: true });
      expect(page.items.map((i) => i.id)).toEqual([b!.id]);
      expect((await store.list('u1', { unreadOnly: false })).items).toHaveLength(2);
    });

    it('defaults the page size to 20', async () => {
      const store = new MemoryNotificationStore(clock());
      await fill(store, 'u1', 25);
      const page = await store.list('u1');
      expect(page.items).toHaveLength(20);
      expect(page.nextCursor).toBeTypeOf('string');
    });

    it('accepts limits 1 and 100', async () => {
      const store = new MemoryNotificationStore(clock());
      await fill(store, 'u1', 3);
      expect((await store.list('u1', { limit: 1 })).items).toHaveLength(1);
      expect((await store.list('u1', { limit: 100 })).items).toHaveLength(3);
    });

    it.each([0, 101, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects limit %s with a RangeError',
      async (limit) => {
        const store = new MemoryNotificationStore(clock());
        await expect(store.list('u1', { limit })).rejects.toThrow(RangeError);
      },
    );

    it('pages every notification exactly once when all share one creation time', async () => {
      const store = new MemoryNotificationStore(clock(5_000));
      const inserted = await fill(store, 'u1', 7);
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await store.list('u1', { limit: 3, ...(cursor ? { cursor } : {}) });
        seen.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
        pages++;
      } while (cursor !== undefined);
      expect(pages).toBe(3);
      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
      // Same creation time: the later insertion comes first.
      expect(seen).toEqual(inserted.map((i) => i.id).reverse());
    });

    it('omits nextCursor when the page ends exactly at the last notification', async () => {
      const store = new MemoryNotificationStore(clock());
      await fill(store, 'u1', 4);
      const first = await store.list('u1', { limit: 2 });
      const second = await store.list('u1', { limit: 2, cursor: first.nextCursor! });
      expect(second.items).toHaveLength(2);
      expect(second.nextCursor).toBeUndefined();
    });

    it('keeps paging after the cursor’s anchor notification is deleted', async () => {
      const store = new MemoryNotificationStore(clock());
      await fill(store, 'u1', 4);
      const first = await store.list('u1', { limit: 2 });
      await store.delete('u1', [first.items[1]!.id]);
      const second = await store.list('u1', { limit: 2, cursor: first.nextCursor! });
      expect(second.items.map((i) => i.body)).toEqual(['b1', 'b0']);
    });

    it('rejects a cursor issued for another recipient with a RangeError', async () => {
      const store = new MemoryNotificationStore(clock());
      await fill(store, 'u1', 3);
      await fill(store, 'u2', 3);
      const page = await store.list('u1', { limit: 1 });
      await expect(store.list('u2', { cursor: page.nextCursor! })).rejects.toThrow(
        new RangeError('Notification list cursor was not issued for this recipient'),
      );
    });

    it('binds the cursor through a digest, so the recipient cannot be read out of it', async () => {
      const store = new MemoryNotificationStore(clock());
      const recipient = 'tenant-9:ada@example.com';
      await fill(store, recipient, 3);
      const page = await store.list(recipient, { limit: 1 });
      const decoded = new TextDecoder().decode(
        Uint8Array.from(atob(page.nextCursor!.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
          c.charCodeAt(0),
        ),
      );
      expect(decoded).not.toContain('ada@example.com');
      expect(decoded).not.toContain('tenant-9');
      expect(decoded).toMatch(/notification-inbox:[0-9a-f]{64}/);
      const next = await store.list(recipient, { limit: 1, cursor: page.nextCursor! });
      expect(next.items).toHaveLength(1);
    });

    it('reads null options from a JavaScript caller as no options', async () => {
      const store = new MemoryNotificationStore(clock());
      await fill(store, 'u1', 3);
      const page = await store.list('u1', null as unknown as undefined);
      expect(page.items).toHaveLength(3);
    });

    it.each([
      ['not base64 JSON', '%%%'],
      [
        'the wrong value count',
        encodeCursor({
          orderedValues: [1],
          keyValues: [],
          sortFingerprint: U1_BINDING,
        }),
      ],
      [
        'a non-number creation time',
        encodeCursor({
          orderedValues: ['x', 1],
          keyValues: [],
          sortFingerprint: U1_BINDING,
        }),
      ],
      [
        'a non-number sequence',
        encodeCursor({
          orderedValues: [1, 'x'],
          keyValues: [],
          sortFingerprint: U1_BINDING,
        }),
      ],
    ])('rejects a malformed cursor (%s) with a RangeError', async (_label, cursor) => {
      const store = new MemoryNotificationStore(clock());
      await fill(store, 'u1', 2);
      await expect(store.list('u1', { cursor })).rejects.toThrow(
        new RangeError('Notification list cursor is malformed'),
      );
    });
  });

  describe('read state', () => {
    it('countUnread counts only the recipient’s unread notifications', async () => {
      const store = new MemoryNotificationStore(clock());
      const [a] = await fill(store, 'u1', 3);
      await fill(store, 'u2', 2);
      await store.markRead('u1', [a!.id]);
      expect(await store.countUnread('u1')).toBe(2);
      expect(await store.countUnread('u2')).toBe(2);
      expect(await store.countUnread('nobody')).toBe(0);
    });

    it('markRead stamps readAt from the runtime clock and returns how many changed', async () => {
      const c = clock(1_000);
      const store = new MemoryNotificationStore(c);
      const [a, b] = await fill(store, 'u1', 2);
      c.set(9_000);
      expect(await store.markRead('u1', [a!.id, b!.id])).toBe(2);
      const page = await store.list('u1');
      expect(page.items.map((i) => i.readAt)).toEqual([new Date(9_000), new Date(9_000)]);
    });

    it('markRead does not count an already read notification, a repeated id, or an unknown id', async () => {
      const c = clock(1_000);
      const store = new MemoryNotificationStore(c);
      const [a, b] = await fill(store, 'u1', 2);
      expect(await store.markRead('u1', [a!.id])).toBe(1);
      c.set(2_000);
      expect(await store.markRead('u1', [a!.id, b!.id, b!.id, 'missing'])).toBe(1);
      const items = (await store.list('u1')).items;
      // The first read time is kept.
      expect(items.find((i) => i.id === a!.id)?.readAt).toEqual(new Date(1_000));
    });

    it('markRead ignores an id that belongs to another recipient', async () => {
      const store = new MemoryNotificationStore(clock());
      const [theirs] = await fill(store, 'u2', 1);
      expect(await store.markRead('u1', [theirs!.id])).toBe(0);
      expect(await store.countUnread('u2')).toBe(1);
      expect((await store.list('u2')).items[0]?.readAt).toBeUndefined();
    });

    it('markAllRead marks only the recipient’s unread notifications and returns how many changed', async () => {
      const store = new MemoryNotificationStore(clock());
      const [a] = await fill(store, 'u1', 3);
      await fill(store, 'u2', 2);
      await store.markRead('u1', [a!.id]);
      expect(await store.markAllRead('u1')).toBe(2);
      expect(await store.countUnread('u1')).toBe(0);
      expect(await store.countUnread('u2')).toBe(2);
      expect(await store.markAllRead('u1')).toBe(0);
    });
  });

  describe('delete', () => {
    it('deletes the recipient’s notifications and returns how many were deleted', async () => {
      const store = new MemoryNotificationStore(clock());
      const [a, b, c] = await fill(store, 'u1', 3);
      expect(await store.delete('u1', [a!.id, b!.id, a!.id, 'missing'])).toBe(2);
      expect((await store.list('u1')).items.map((i) => i.id)).toEqual([c!.id]);
    });

    it('ignores an id that belongs to another recipient', async () => {
      const store = new MemoryNotificationStore(clock());
      const [theirs] = await fill(store, 'u2', 1);
      await fill(store, 'u1', 1);
      expect(await store.delete('u1', [theirs!.id])).toBe(0);
      expect((await store.list('u2')).items.map((i) => i.id)).toEqual([theirs!.id]);
    });

    it('deletes nothing for an unknown recipient, and a recipient emptied by delete lists nothing', async () => {
      const store = new MemoryNotificationStore(clock());
      expect(await store.delete('nobody', ['x'])).toBe(0);
      const [a] = await fill(store, 'u1', 1);
      expect(await store.delete('u1', [a!.id])).toBe(1);
      expect(await store.list('u1')).toEqual({ items: [] });
      expect(await store.countUnread('u1')).toBe(0);
    });
  });
});
