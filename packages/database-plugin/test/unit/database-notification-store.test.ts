/**
 * The notification store bridge (M149 §3.11) against the memory adapter
 * through a real `DatabaseService` — the way the inbox store's unit tests
 * build one — plus the factory's registry refusals and happy path.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { EntityKey, IRuntimeServices, NotificationPage } from '@setu-ts/common';
import {
  CAPABILITIES,
  createCapabilityToken,
  encodeCursor,
  SerializationConflictError,
} from '@setu-ts/common';
import { MockServiceRegistry } from '@setu-ts/testing';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import type { IDatabaseService, IRepository } from '../../src/interfaces/index.ts';
import {
  createDatabaseNotificationStore,
  DatabaseService,
  MemoryAdapter,
  NotificationStoreUnavailableError,
} from '../../src/index.ts';
import { DatabaseNotificationStore } from '../../src/notifications/database-notification-store.ts';

/** The entity every bridge test uses. */
const ENTITY = 'Notification';

/** A connected memory-backed database service. */
async function memoryService(): Promise<IDatabaseService> {
  const adapter = new MemoryAdapter();
  await adapter.connect();
  return new DatabaseService(adapter, (entity) => adapter.createDataSource(entity), 'memory');
}

/** A runtime whose clock advances with every reading and whose ids are sequential. */
function advancingRuntime(): Pick<IRuntimeServices, 'now' | 'uuid'> {
  let time = 1_000;
  let seq = 0;
  return {
    now: () => (time += 1),
    uuid: () => `n-${(seq += 1)}`,
  };
}

/** A runtime whose clock never advances — every row shares one creation time. */
function frozenRuntime(): Pick<IRuntimeServices, 'now' | 'uuid'> {
  let seq = 0;
  return {
    now: () => 5_000,
    uuid: () => `n-${(seq += 1)}`,
  };
}

/** A bridge over `service`. */
function storeOver(
  service: IDatabaseService,
  runtime: Pick<IRuntimeServices, 'now' | 'uuid'> = advancingRuntime(),
): DatabaseNotificationStore {
  return new DatabaseNotificationStore(service, ENTITY, runtime);
}

/** A service whose repository access fails the test: the store must not reach it. */
function noCallService(inner: IDatabaseService): IDatabaseService {
  return {
    ...inner,
    getRepository: <E, Id extends EntityKey = string, Create = Partial<E>>(
      _entity: string,
    ): IRepository<E, Id, Create> => {
      throw new Error('no database call expected');
    },
  };
}

/**
 * A repository view without `updateWhere` whose first `findById` returns the
 * row and then deletes it — the row vanishes between the fallback's
 * recipient re-check and its write.
 */
function rowVanishingView(
  inner: IRepository<Record<string, unknown>, EntityKey>,
): IRepository<Record<string, unknown>, EntityKey> {
  let vanished = false;
  return {
    findById: async (id) => {
      const row = await inner.findById(id);
      if (row !== null && !vanished) {
        vanished = true;
        await inner.delete(id);
      }
      return row;
    },
    findAll: (options) => inner.findAll(options),
    findOne: (options) => inner.findOne(options),
    create: (data) => inner.create(data),
    update: (id, data) => inner.update(id, data),
    delete: (id) => inner.delete(id),
    exists: (id) => inner.exists(id),
    count: (options) => inner.count(options),
    findPage: (options) => inner.findPage(options),
  };
}

/**
 * A repository view whose first `findAll` deletes `racedId` before returning
 * its rows — the read-then-write race, interleaved by hand. `conditional`
 * keeps the view's `updateWhere`/`deleteWhere`; omitting them is what a
 * source without native conditional writes looks like.
 */
function racingRepoView(
  inner: IRepository<Record<string, unknown>, EntityKey>,
  racedId: string,
  conditional: boolean,
): IRepository<Record<string, unknown>, EntityKey> {
  let deleted = false;
  const view: IRepository<Record<string, unknown>, EntityKey> = {
    findById: (id) => inner.findById(id),
    findAll: async (options) => {
      const rows = await inner.findAll(options);
      if (!deleted) {
        deleted = true;
        await inner.delete(racedId);
      }
      return rows;
    },
    findOne: (options) => inner.findOne(options),
    create: (data) => inner.create(data),
    update: (id, data) => inner.update(id, data),
    delete: (id) => inner.delete(id),
    exists: (id) => inner.exists(id),
    count: (options) => inner.count(options),
    findPage: (options) => inner.findPage(options),
    ...(conditional
      ? {
          updateWhere: (id, where, data) =>
            inner.updateWhere?.(id, where, data) ?? Promise.resolve(null),
          deleteWhere: (id, where) => inner.deleteWhere?.(id, where) ?? Promise.resolve(false),
        }
      : {}),
  };
  return view;
}

/** A service whose every repository is `view`. */
function serviceOver(
  inner: IDatabaseService,
  view: IRepository<Record<string, unknown>, EntityKey>,
): IDatabaseService {
  return {
    ...inner,
    getRepository: <E, Id extends EntityKey = string, Create = Partial<E>>(
      _entity: string,
    ): IRepository<E, Id, Create> => view as unknown as IRepository<E, Id, Create>,
  };
}

/**
 * A repository view without `updateWhere` whose unconditional write always
 * fails. `confirmationFails` makes the existence check fail too, the way a
 * broken source would; otherwise the check answers as it would for a row
 * that is still there.
 */
function failingWriteView(
  inner: IRepository<Record<string, unknown>, EntityKey>,
  confirmationFails: boolean,
): IRepository<Record<string, unknown>, EntityKey> {
  return {
    findById: (id) => inner.findById(id),
    findAll: (options) => inner.findAll(options),
    findOne: (options) => inner.findOne(options),
    create: (data) => inner.create(data),
    update: () => Promise.reject(new Error('write refused')),
    delete: (id) => inner.delete(id),
    exists: confirmationFails
      ? () => Promise.reject(new Error('confirmation refused'))
      : (id) => inner.exists(id),
    count: (options) => inner.count(options),
    findPage: (options) => inner.findPage(options),
  };
}

/**
 * A repository view without `updateWhere` whose first `findAll` moves
 * `movedId` to another recipient before returning its rows — the row that
 * moved between the read and the write.
 */
function movingRepoView(
  inner: IRepository<Record<string, unknown>, EntityKey>,
  movedId: string,
  change: Record<string, unknown> = { recipient: 'moved-to' },
): IRepository<Record<string, unknown>, EntityKey> {
  let moved = false;
  return {
    findById: (id) => inner.findById(id),
    findAll: async (options) => {
      const rows = await inner.findAll(options);
      if (!moved) {
        moved = true;
        await inner.update(movedId, change);
      }
      return rows;
    },
    findOne: (options) => inner.findOne(options),
    create: (data) => inner.create(data),
    update: (id, data) => inner.update(id, data),
    delete: (id) => inner.delete(id),
    exists: (id) => inner.exists(id),
    count: (options) => inner.count(options),
    findPage: (options) => inner.findPage(options),
  };
}

/** The page's nextCursor, failing the test when it is absent. */
function cursorOf(page: NotificationPage): string {
  if (page.nextCursor === undefined) throw new Error('expected a nextCursor');
  return page.nextCursor;
}

/**
 * The fingerprint {@linkcode DatabaseNotificationStore} binds a cursor to,
 * recomputed here so a test can present an adversarial cursor with the right
 * fingerprint and the wrong payload.
 */
async function bindingOf(recipient: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(recipient));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'));
  return `notification-inbox:${hex.join('')}`;
}

/** The factory's refusal, failing the test when nothing was refused. */
function refusalOf(factory: () => unknown): NotificationStoreUnavailableError {
  try {
    factory();
  } catch (error) {
    if (error instanceof NotificationStoreUnavailableError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

/** Every stored row of the entity, read without the bridge. */
function allRows(service: IDatabaseService): Promise<Record<string, unknown>[]> {
  return service.getRepository<Record<string, unknown>, EntityKey>(ENTITY).findAll();
}

describe('DatabaseNotificationStore.insert', () => {
  it.each(['', null, undefined, 42, { $ne: null }])(
    'rejects invalid recipient %j at every entry point',
    async (input) => {
      const store = storeOver(noCallService(await memoryService()));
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

  it('refuses a recipient with an unpaired surrogate at every entry point, before any query', async () => {
    // A driver that stores U+FFFD for the surrogate would match that recipient's rows.
    const recipient = 'u\uD800';
    const store = storeOver(noCallService(await memoryService()));
    const results = await Promise.allSettled([
      store.insert({ recipient, body: 'body' }),
      store.list(recipient),
      store.countUnread(recipient),
      store.markRead(recipient, ['id']),
      store.markAllRead(recipient),
      store.delete(recipient, ['id']),
    ]);
    const messages = results.map((result) =>
      result.status === 'rejected' && result.reason instanceof TypeError
        ? result.reason.message
        : result.status,
    );
    expect(messages).toEqual(
      ['insert', 'list', 'countUnread', 'markRead', 'markAllRead', 'delete'].map(
        (method) =>
          `DatabaseNotificationStore.${method}: recipient must be well-formed text; it holds an unpaired surrogate`,
      ),
    );
    // Whole characters outside the basic plane are pairs, and pass.
    const open = storeOver(await memoryService());
    await open.insert({ recipient: 'u\u{1F600}', body: 'body' });
    expect((await open.list('u\u{1F600}')).items).toHaveLength(1);
  });

  it('stores the row the port describes and list reads it back', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    const inserted = await store.insert({
      recipient: 'user-1',
      subject: 'Hi',
      body: 'Body',
      data: { a: 1 },
    });
    // The stored row: a runtime uuid, the ISO string of the fake clock's first
    // reading, the JSON data, and `readAt` written as null.
    expect(await allRows(service)).toEqual([
      {
        id: 'n-1',
        recipient: 'user-1',
        subject: 'Hi',
        body: 'Body',
        data: '{"a":1}',
        createdAt: new Date(1_001).toISOString(),
        readAt: null,
      },
    ]);
    // The return value is the stored notification — and list reads the same
    // row back, so the return value alone is never the evidence.
    const page = await store.list('user-1');
    expect(page.items).toEqual([inserted]);
    expect(page.nextCursor).toBeUndefined();
    expect(inserted.createdAt).toBeInstanceOf(Date);
    expect('readAt' in inserted).toBe(false);
  });

  it('omits an absent subject and data', async () => {
    const store = storeOver(await memoryService());
    const bare = await store.insert({ recipient: 'user-1', body: 'Bare' });
    expect('subject' in bare).toBe(false);
    expect('data' in bare).toBe(false);
    const page = await store.list('user-1');
    expect(page.items).toEqual([bare]);
  });
});

describe('DatabaseNotificationStore.list', () => {
  it('omits the supplied limit from the range error', async () => {
    const store = storeOver(noCallService(await memoryService()));
    const limit = 'private-input' as unknown as number;
    await expect(store.list('recipient', { limit })).rejects.toMatchObject({
      name: 'RangeError',
      message: 'Notification list limit must be a whole number from 1 to 100; received a string',
    });
  });

  it("returns only the recipient's rows, newest first", async () => {
    const store = storeOver(await memoryService());
    await store.insert({ recipient: 'a', body: 'old' });
    await store.insert({ recipient: 'b', body: 'other' });
    await store.insert({ recipient: 'a', body: 'new' });
    const page = await store.list('a');
    expect(page.items.map((item) => item.body)).toEqual(['new', 'old']);
    expect(page.items.every((item) => item.recipient === 'a')).toBe(true);
  });

  it('breaks a creation-time tie by id descending', async () => {
    const store = storeOver(await memoryService(), frozenRuntime());
    await store.insert({ recipient: 'a', body: 'first' });
    await store.insert({ recipient: 'a', body: 'second' });
    await store.insert({ recipient: 'a', body: 'third' });
    const page = await store.list('a');
    const createdAt = page.items[0].createdAt;
    expect(page.items.map((item) => item.id)).toEqual(['n-3', 'n-2', 'n-1']);
    expect(page.items.every((item) => item.createdAt.getTime() === createdAt.getTime())).toBe(true);
  });

  it('rejects a limit outside 1–100 or not a whole number', async () => {
    const store = storeOver(await memoryService());
    for (const limit of [0, 101, 1.5]) {
      await expect(store.list('a', { limit })).rejects.toThrow(RangeError);
    }
  });

  it('pages at the default limit of 20', async () => {
    const store = storeOver(await memoryService());
    for (let i = 0; i < 25; i += 1) await store.insert({ recipient: 'a', body: `b${i}` });
    const page = await store.list('a');
    expect(page.items).toHaveLength(20);
    expect(page.nextCursor).toBeDefined();
  });

  it('treats null options as no options', async () => {
    const store = storeOver(await memoryService());
    await store.insert({ recipient: 'a', body: 'b' });
    const page = await store.list('a', null);
    expect(page.items).toHaveLength(1);
  });

  it('filters to unread rows when unreadOnly is set, across a cursor too', async () => {
    const store = storeOver(await memoryService());
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    await store.insert({ recipient: 'a', body: 'three' });
    const [newest] = (await store.list('a')).items;
    expect(await store.markRead('a', [newest.id])).toBe(1);

    const unread = await store.list('a', { unreadOnly: true });
    expect(unread.items.map((item) => item.body)).toEqual(['two', 'one']);

    // The unread filter conjoins with the keyset predicate: page 1 of 1 is
    // 'two', page 2 is 'one', and the read row never appears.
    const page1 = await store.list('a', { unreadOnly: true, limit: 1 });
    expect(page1.items.map((item) => item.body)).toEqual(['two']);
    const page2 = await store.list('a', { unreadOnly: true, limit: 1, cursor: cursorOf(page1) });
    expect(page2.items.map((item) => item.body)).toEqual(['one']);
    expect(page2.nextCursor).toBeUndefined();
  });
});

describe('DatabaseNotificationStore cursor', () => {
  it('pages newest-first and ends with no nextCursor', async () => {
    const store = storeOver(await memoryService());
    for (let i = 0; i < 5; i += 1) await store.insert({ recipient: 'a', body: `b${i}` });
    const first = await store.list('a', { limit: 2 });
    expect(first.items.map((item) => item.body)).toEqual(['b4', 'b3']);
    const second = await store.list('a', { limit: 2, cursor: cursorOf(first) });
    expect(second.items.map((item) => item.body)).toEqual(['b2', 'b1']);
    const third = await store.list('a', { limit: 2, cursor: cursorOf(second) });
    expect(third.items.map((item) => item.body)).toEqual(['b0']);
    expect(third.nextCursor).toBeUndefined();
  });

  it('carries a digest of the recipient and the last row, never the recipient', async () => {
    const store = storeOver(await memoryService());
    await store.insert({ recipient: 'tenant-42:user-77', body: 'first' });
    await store.insert({ recipient: 'tenant-42:user-77', body: 'second' });
    const page = await store.list('tenant-42:user-77', { limit: 1 });
    const cursor = cursorOf(page);
    expect(cursor).not.toContain('tenant-42:user-77');
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    expect(JSON.stringify(decoded)).not.toContain('tenant-42:user-77');
    const payload = decoded as {
      orderedValues: unknown[];
      keyValues: unknown[];
      sortFingerprint: string;
    };
    expect(payload.sortFingerprint).toMatch(/^notification-inbox:[0-9a-f]{64}$/);
    expect(payload.orderedValues).toHaveLength(2);
    expect(payload.keyValues).toEqual([]);
    const last = page.items[0];
    expect(payload.orderedValues[0]).toBe(last.createdAt.toISOString());
    expect(payload.orderedValues[1]).toBe(last.id);
  });

  it('refuses a cursor issued for another recipient', async () => {
    const store = storeOver(await memoryService());
    await store.insert({ recipient: 'a', body: 'x' });
    await store.insert({ recipient: 'a', body: 'y' });
    await store.insert({ recipient: 'b', body: 'z' });
    const page = await store.list('a', { limit: 1 });
    await expect(store.list('b', { limit: 1, cursor: cursorOf(page) })).rejects.toThrow(
      'was not issued for this recipient',
    );
  });

  it('refuses a malformed cursor', async () => {
    const store = storeOver(await memoryService());
    await expect(store.list('a', { cursor: 'not-a-cursor' })).rejects.toThrow(
      'cursor is malformed',
    );
  });

  it("refuses a cursor whose payload is not this store's shape", async () => {
    const store = storeOver(await memoryService());
    const binding = await bindingOf('a');
    // A memory-store cursor carries a numeric creation time and sequence.
    const memoryShaped = encodeCursor({
      orderedValues: [1_000, 3],
      keyValues: [],
      sortFingerprint: binding,
    });
    await expect(store.list('a', { cursor: memoryShaped })).rejects.toThrow('cursor is malformed');
    const short = encodeCursor({
      orderedValues: ['2026-01-01T00:00:00.000Z'],
      keyValues: [],
      sortFingerprint: binding,
    });
    await expect(store.list('a', { cursor: short })).rejects.toThrow('cursor is malformed');
  });
});

describe('DatabaseNotificationStore counts, reads and deletes', () => {
  it("counts only the recipient's unread rows", async () => {
    const store = storeOver(await memoryService());
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    await store.insert({ recipient: 'a', body: 'three' });
    await store.insert({ recipient: 'b', body: 'other' });
    await store.insert({ recipient: 'b', body: 'other2' });
    const [newest] = (await store.list('a')).items;
    await store.markRead('a', [newest.id]);
    expect(await store.countUnread('a')).toBe(2);
    expect(await store.countUnread('b')).toBe(2);
  });

  it("marks the recipient's rows read and counts only the changes", async () => {
    const service = await memoryService();
    const runtime = advancingRuntime();
    const store = storeOver(service, runtime);
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    await store.insert({ recipient: 'b', body: 'b-one' });
    expect(await store.markRead('a', ['n-1', 'n-2', 'n-3', 'unknown'])).toBe(2);
    // The other recipient's row is untouched, read back through list.
    const bPage = await store.list('b');
    expect(bPage.items[0].readAt).toBeUndefined();
    const aPage = await store.list('a');
    const readAt = aPage.items[1].readAt;
    expect(readAt).toBeInstanceOf(Date);
    // An already-read id changes nothing and does not move its readAt.
    expect(await store.markRead('a', ['n-1'])).toBe(0);
    const again = await store.list('a');
    expect(again.items[1].readAt).toEqual(readAt);
    expect(await store.markRead('a', ['unknown'])).toBe(0);
  });

  it('marks every unread row of the recipient read and leaves others alone', async () => {
    const store = storeOver(await memoryService());
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    await store.insert({ recipient: 'b', body: 'other' });
    expect(await store.markAllRead('a')).toBe(2);
    const aPage = await store.list('a');
    expect(aPage.items.every((item) => item.readAt instanceof Date)).toBe(true);
    expect(await store.countUnread('b')).toBe(1);
    expect((await store.list('b')).items[0].readAt).toBeUndefined();
    expect(await store.markAllRead('a')).toBe(0);
  });

  it('marks every unread row in bounded batches, reading only id and readAt', async () => {
    const service = await memoryService();
    const repo = service.getRepository<Record<string, unknown>, EntityKey>(ENTITY);
    const realFindAll = repo.findAll.bind(repo);
    const reads: Array<{ select: readonly string[] | undefined; limit: number | undefined }> = [];
    repo.findAll = (options) => {
      reads.push({ select: options?.select, limit: options?.limit });
      return realFindAll(options);
    };
    const store = storeOver(service);
    // More unread rows than one batch, so the loop must run more than once.
    for (let i = 0; i < 250; i += 1) await store.insert({ recipient: 'a', body: `b${i}` });
    expect(await store.markAllRead('a')).toBe(250);
    // Every read the batch loop made projected id and readAt only, and
    // carried a bound — an unbounded backlog is never an unbounded read.
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const read of reads) {
      expect(read.select).toEqual(['id', 'readAt']);
      expect(read.limit).toBeTypeOf('number');
    }
    expect(await store.countUnread('a')).toBe(0);
  });

  it("deletes only the recipient's rows and counts the deletions", async () => {
    const store = storeOver(await memoryService());
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    await store.insert({ recipient: 'b', body: 'other' });
    expect(await store.delete('a', ['n-1', 'n-3', 'unknown'])).toBe(1);
    // The other recipient's row is untouched, read back through list.
    expect((await store.list('b')).items.map((item) => item.id)).toEqual(['n-3']);
    expect((await store.list('a')).items.map((item) => item.id)).toEqual(['n-2']);
  });

  it('answers empty ids with 0 without touching the database', async () => {
    const store = storeOver(noCallService(await memoryService()));
    expect(await store.markRead('a', [])).toBe(0);
    expect(await store.delete('a', [])).toBe(0);
  });
});

describe('DatabaseNotificationStore read-then-write fault paths', () => {
  it('counts a row deleted between the read and the write as not changed (conditional writes)', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    // The race: the candidate read returns both rows, and one of them is
    // deleted before the store writes to it.
    const racing = storeOver(
      serviceOver(
        service,
        racingRepoView(
          service.getRepository<Record<string, unknown>, EntityKey>(ENTITY),
          'n-1',
          true,
        ),
      ),
    );
    expect(await racing.markRead('a', ['n-1', 'n-2'])).toBe(1);
    // The surviving row is marked; the deleted row is gone and never counted.
    const survivors = (await store.list('a')).items;
    expect(survivors.map((item) => item.id)).toEqual(['n-2']);
    expect(survivors[0].readAt).toBeInstanceOf(Date);
  });

  it('counts a row deleted between the read and the write as not changed (no conditional writes)', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    // The view has no updateWhere: the store falls back to the unconditional
    // write, and the row deleted under it must count as "not changed" —
    // confirmed by the store's second read — instead of rejecting the call.
    const racing = storeOver(
      serviceOver(
        service,
        racingRepoView(
          service.getRepository<Record<string, unknown>, EntityKey>(ENTITY),
          'n-1',
          false,
        ),
      ),
    );
    expect(await racing.markRead('a', ['n-1', 'n-2'])).toBe(1);
    expect((await store.list('a')).items.map((item) => item.id)).toEqual(['n-2']);
  });

  it('counts a row deleted between the read and the write as not changed in markAllRead too', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    const racing = storeOver(
      serviceOver(
        service,
        racingRepoView(
          service.getRepository<Record<string, unknown>, EntityKey>(ENTITY),
          'n-1',
          true,
        ),
      ),
    );
    expect(await racing.markAllRead('a')).toBe(1);
    expect((await store.list('a')).items.map((item) => item.id)).toEqual(['n-2']);
  });

  describe('a write whose own commit is refused, as on an entity with data-change listeners', () => {
    type Repo = IRepository<Record<string, unknown>, EntityKey>;

    /** Marks through a repository whose first conditional write fails after `meanwhile` ran. */
    async function markAll(meanwhile: (repo: Repo) => Promise<unknown>, readable = true) {
      const service = await memoryService();
      const store = storeOver(service);
      await store.insert({ recipient: 'a', body: 'one' });
      await store.insert({ recipient: 'a', body: 'two' });
      const repo: Repo = service.getRepository(ENTITY);
      let refused = false;
      const view: Repo = {
        ...racingRepoView(repo, 'none', true),
        ...(readable ? {} : { findById: () => Promise.reject(new Error('read failed')) }),
        updateWhere: async (id, where, data) => {
          if (refused) return await repo.updateWhere!(id, where, data);
          refused = true;
          await meanwhile(repo);
          throw new SerializationConflictError('the commit was refused');
        },
      };
      return await storeOver(serviceOver(service, view)).markAllRead('a');
    }

    it('counts a row that is gone, moved or marked by then as not changed', async () => {
      expect(await markAll((repo) => repo.delete('n-1'))).toBe(1);
      expect(await markAll((repo) => repo.update('n-1', { recipient: 'b' }))).toBe(1);
      expect(await markAll((repo) => repo.update('n-1', { readAt: 'earlier' }))).toBe(1);
    });

    it('rejects when the row is still there to mark, or cannot be read', async () => {
      await expect(markAll(() => Promise.resolve())).rejects.toThrow('the commit was refused');
      await expect(markAll((repo) => repo.delete('n-1'), false)).rejects.toThrow(
        'the commit was refused',
      );
    });
  });

  it('counts a row deleted between the read and the delete as not deleted', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    // The candidate read returns both rows, and one of them is deleted
    // before the store's delete reaches it: delete answers false for the
    // missing key, and that row is not counted.
    const racing = storeOver(
      serviceOver(
        service,
        racingRepoView(
          service.getRepository<Record<string, unknown>, EntityKey>(ENTITY),
          'n-1',
          true,
        ),
      ),
    );
    expect(await racing.delete('a', ['n-1', 'n-2'])).toBe(1);
    // The raced row was not counted, and the other one was deleted for
    // real: nothing of the recipient's is left.
    expect((await store.list('a')).items).toEqual([]);
  });

  it('propagates the write error when the row survives the fallback', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    const failing = storeOver(
      serviceOver(
        service,
        failingWriteView(service.getRepository<Record<string, unknown>, EntityKey>(ENTITY), false),
      ),
    );
    // The write fails for a row that is still there: the confirmation finds
    // the row, so the write's own error must stand — not be counted away.
    await expect(failing.markRead('a', ['n-1'])).rejects.toThrow('write refused');
  });

  it('keeps the write error when the confirmation itself fails', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    const failing = storeOver(
      serviceOver(
        service,
        failingWriteView(service.getRepository<Record<string, unknown>, EntityKey>(ENTITY), true),
      ),
    );
    // The confirmation cannot be made: the write's error stands, never the
    // confirmation's.
    await expect(failing.markRead('a', ['n-1'])).rejects.toThrow('write refused');
  });

  it('does not mark a row that moved to another recipient on the fallback', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    await store.insert({ recipient: 'a', body: 'two' });
    // The view has no updateWhere: the fallback path runs. Its first
    // findAll moves n-1 to another recipient before returning it, so the row
    // the write would stamp no longer belongs to the caller.
    const moving = storeOver(
      serviceOver(
        service,
        movingRepoView(service.getRepository<Record<string, unknown>, EntityKey>(ENTITY), 'n-1'),
      ),
    );
    expect(await moving.markRead('a', ['n-1', 'n-2'])).toBe(1);
    // The moved row belongs to the other recipient and is untouched; n-2 is
    // marked.
    const moved = await store.list('moved-to');
    expect(moved.items.map((item) => item.id)).toEqual(['n-1']);
    expect(moved.items[0].readAt).toBeUndefined();
    expect((await store.list('a')).items.map((item) => item.id)).toEqual(['n-2']);
  });

  it('keeps the first readAt of a row another writer marked before the fallback write', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    // The first findAll returns n-1 unread, then another writer marks it read
    // with its own timestamp before the fallback writes.
    const first = '2020-01-01T00:00:00.000Z';
    const racing = storeOver(
      serviceOver(
        service,
        movingRepoView(service.getRepository<Record<string, unknown>, EntityKey>(ENTITY), 'n-1', {
          readAt: first,
        }),
      ),
    );
    expect(await racing.markRead('a', ['n-1'])).toBe(0);
    expect((await store.list('a')).items[0].readAt).toEqual(new Date(first));
  });

  it('skips a row an eventually consistent source returns as unread again', async () => {
    const service = await memoryService();
    const repo = service.getRepository<Record<string, unknown>, EntityKey>(ENTITY);
    const realFindAll = repo.findAll.bind(repo);
    let staleId: string | undefined;
    repo.findAll = (options) =>
      realFindAll(options).then((rows) => {
        if (staleId === undefined) {
          // The first pass's first row becomes the stale candidate.
          if (rows.length > 0) staleId = String(rows[0].id);
          return rows;
        }
        if (rows.length === 0 || rows.some((row) => row.id === staleId)) return rows;
        // The eventually consistent read: a row the first pass already
        // marked still looks unread on the second pass.
        return [...rows, { ...rows[0], id: staleId, readAt: null }];
      });
    const store = storeOver(service);
    // More unread rows than one batch, so the loop runs more than once and
    // the stale row can come back on the second pass.
    for (let i = 0; i < 150; i += 1) await store.insert({ recipient: 'a', body: `b${i}` });
    // The stale row is skipped, not counted again: 150, not 151.
    expect(await store.markAllRead('a')).toBe(150);
    expect(await store.countUnread('a')).toBe(0);
    // The stale row keeps the stamp of the pass that first marked it — the
    // earliest stamp of the call — instead of a later pass re-stamping it.
    const storedStamps = (await repo.findAll({ where: { recipient: 'a' } }))
      .map((row) => row.readAt)
      .filter((readAt): readAt is string => typeof readAt === 'string');
    const earliest = storedStamps.reduce((a, b) => (a < b ? a : b));
    if (staleId === undefined) throw new Error('expected the fake to see a first row');
    const staleStored = await repo.findById(staleId);
    expect(staleStored?.readAt).toBe(earliest);
  });

  it('counts a row deleted between the fallback re-check and its write as not changed', async () => {
    const service = await memoryService();
    const store = storeOver(service);
    await store.insert({ recipient: 'a', body: 'one' });
    // The view has no updateWhere: the fallback runs. Its findById returns
    // the row and then deletes it, so the row vanishes between the
    // recipient re-check and the write: the write fails, the second read
    // confirms the row is gone, and it counts as "not changed".
    const vanishing = storeOver(
      serviceOver(
        service,
        rowVanishingView(service.getRepository<Record<string, unknown>, EntityKey>(ENTITY)),
      ),
    );
    expect(await vanishing.markRead('a', ['n-1'])).toBe(0);
    expect((await store.list('a')).items).toEqual([]);
  });
});

describe('DatabaseNotificationStore malformed rows', () => {
  const base = {
    recipient: 'a',
    subject: null,
    body: 'b',
    data: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    readAt: null,
  };

  const badRows: readonly (readonly [string, Record<string, unknown>, RegExp])[] = [
    [
      'createdAt that is not a date',
      { ...base, id: 'bad-1', createdAt: 'garbage' },
      /createdAt cannot be read/,
    ],
    [
      'createdAt that is not a string',
      { ...base, id: 'bad-2', createdAt: 42 },
      /createdAt cannot be read/,
    ],
    [
      'readAt that is not a date',
      { ...base, id: 'bad-3', readAt: 'garbage' },
      /readAt cannot be read/,
    ],
    ['data that is not JSON', { ...base, id: 'bad-4', data: 'not-json' }, /data cannot be read/],
    ['data that is not an object', { ...base, id: 'bad-5', data: '[1,2]' }, /data cannot be read/],
    ['data that is not a string', { ...base, id: 'bad-6', data: 42 }, /data cannot be read/],
  ];

  for (const [name, row, pattern] of badRows) {
    it(`refuses a stored row whose ${name} cannot be read`, async () => {
      const service = await memoryService();
      await service.getRepository<Record<string, unknown>, EntityKey>(ENTITY).create(row);
      await expect(storeOver(service).list('a')).rejects.toThrow(pattern);
    });
  }

  it('reads a marked row back with its readAt', async () => {
    const service = await memoryService();
    await service.getRepository<Record<string, unknown>, EntityKey>(ENTITY).create({
      ...base,
      id: 'marked',
      subject: 'S',
      data: '{"a":1}',
      readAt: '2026-01-02T00:00:00.000Z',
    });
    const page = await storeOver(service).list('a');
    expect(page.items).toEqual([
      {
        id: 'marked',
        recipient: 'a',
        subject: 'S',
        body: 'b',
        data: { a: 1 },
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        readAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ]);
  });
});

describe('createDatabaseNotificationStore', () => {
  it('names the missing database when the registry has none', () => {
    const error = refusalOf(() => createDatabaseNotificationStore()(new MockServiceRegistry()));
    expect(error.reason).toBe('database-unavailable');
    expect(error.database).toBe('database');
    expect(error.message).toContain('DatabasePlugin');
  });

  it('names the unregistered connection for a named database', () => {
    const error = refusalOf(() =>
      createDatabaseNotificationStore({ database: 'billing' })(new MockServiceRegistry()),
    );
    expect(error.reason).toBe('named-database-unregistered');
    expect(error.database).toBe('database.billing');
    expect(error.message).toContain('database.billing');
  });

  it('builds a working store over the registered database', async () => {
    const db = await memoryService();
    const services = new MockServiceRegistry();
    services.register(CAPABILITIES.DATABASE, db);
    services.register(CAPABILITIES.RUNTIME, createNodeRuntimeServices());
    const store = createDatabaseNotificationStore()(services);
    const inserted = await store.insert({ recipient: 'a', body: 'b' });
    expect(inserted.id).toBeTruthy();
    expect(inserted.createdAt).toBeInstanceOf(Date);
    expect(await store.list('a')).toEqual({ items: [inserted] });
  });

  it('resolves the default connection spelled out by name', async () => {
    const db = await memoryService();
    const services = new MockServiceRegistry();
    services.register(CAPABILITIES.DATABASE, db);
    services.register(CAPABILITIES.RUNTIME, createNodeRuntimeServices());
    const store = createDatabaseNotificationStore({ database: 'default' })(services);
    await store.insert({ recipient: 'a', body: 'b' });
    expect(await allRows(db)).toHaveLength(1);
  });

  it('resolves a named connection and writes to a custom entity', async () => {
    const db = await memoryService();
    const services = new MockServiceRegistry();
    services.register(createCapabilityToken('database.billing'), db);
    services.register(CAPABILITIES.RUNTIME, createNodeRuntimeServices());
    const store = createDatabaseNotificationStore({
      database: 'billing',
      entity: 'InboxMessages',
    })(services);
    await store.insert({ recipient: 'a', body: 'b' });
    expect(
      await db.getRepository<Record<string, unknown>, EntityKey>('InboxMessages').findAll(),
    ).toHaveLength(1);
    expect(await allRows(db)).toHaveLength(0);
  });

  it('refuses an empty entity or an illegal connection name at the call', () => {
    expect(() => createDatabaseNotificationStore({ entity: '' })).toThrow(TypeError);
    expect(() => createDatabaseNotificationStore({ entity: '  ' })).toThrow('entity');
    expect(() => createDatabaseNotificationStore({ database: 'Bad:Name' })).toThrow(TypeError);
  });
});
