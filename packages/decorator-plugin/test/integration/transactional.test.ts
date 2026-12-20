/**
 * `@Transactional` against the REAL database plugin's memory adapter:
 * commit, rollback, nested join, named database, isolation mismatch, and
 * parity with a hand-written `transaction()` under the same non-default
 * options.
 *
 * @module
 */
/* eslint-disable require-await -- test fixtures use sync methods matching async interface signatures */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  DatabasePlugin,
  NestedTransactionOptionsError,
  TransactionRollbackOnlyError,
} from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';

import { DecoratorPlugin, Inject, Injectable, Transactional } from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/**
 * A service whose decorated methods write one `Note` row through a nested
 * `this.db.transaction(...)` — which JOINS the transaction `@Transactional`
 * opened, so the write commits and rolls back with it. Writes through
 * `db.getRepository()` stay outside an open transaction.
 */
function buildNotesApp(): ReturnType<typeof createApplication> {
  @Injectable({ token: 'notes' })
  @Inject(CAPABILITIES.DATABASE)
  class Notes {
    constructor(readonly db: IDatabaseService) {}

    @Transactional()
    async create(id: string): Promise<string> {
      await this.db.transaction(async (uow) => {
        await uow.getRepository('Note').create({ id });
      });
      return id;
    }

    @Transactional()
    async failAfterWrite(id: string): Promise<never> {
      await this.create(id);
      throw new Error('write failed');
    }
  }
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({ type: 'memory' }),
      DecoratorPlugin({ services: [Notes] }),
    ],
  });
  return app;
}

describe('@Transactional on the memory database', () => {
  it('commits when the method resolves, and the row reads back', async () => {
    metadataStore.clear();
    const app = buildNotesApp();
    await app.start();
    try {
      const notes = app.services.get<{ create(id: string): Promise<string> }>('notes');
      await expect(notes.create('n1')).resolves.toBe('n1');
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(await db.getRepository('Note').findById('n1')).not.toBeNull();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it("rolls back and propagates the method's error", async () => {
    metadataStore.clear();
    const app = buildNotesApp();
    await app.start();
    try {
      const notes = app.services.get<{
        failAfterWrite(id: string): Promise<never>;
      }>('notes');
      const outcome = await notes.failAfterWrite('n2').then(
        () => 'resolved',
        (error: unknown) => error,
      );
      // The method's OWN error propagates, not a transaction wrapper.
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe('write failed');
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(await db.getRepository('Note').findById('n2')).toBeNull();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('joins a nested decorated call into the outer transaction', async () => {
    metadataStore.clear();

    @Injectable({ token: 'nested-notes' })
    @Inject(CAPABILITIES.DATABASE)
    class NestedNotes {
      constructor(readonly db: IDatabaseService) {}

      @Transactional()
      async outer(id: string): Promise<void> {
        await this.db.transaction(async (uow) => {
          await uow.getRepository('Note').create({ id });
        });
        try {
          await this.inner();
        } catch {
          // Swallowed on purpose: the JOIN is what makes the commit below
          // refuse — an inner throw marks the shared unit of work
          // rollback-only, so an independent inner transaction would not.
        }
      }

      @Transactional()
      async inner(): Promise<never> {
        throw new Error('inner failed');
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        DecoratorPlugin({ services: [NestedNotes] }),
      ],
    });
    await app.start();
    try {
      const notes = app.services.get<{ outer(id: string): Promise<void> }>('nested-notes');
      // The outer work returned, but the join it held is rollback-only: the
      // commit refuses.
      const outcome = await notes.outer('n3').then(
        () => 'resolved',
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(TransactionRollbackOnlyError);
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(await db.getRepository('Note').findById('n3')).toBeNull();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('uses the database.reports service for database: "reports"', async () => {
    metadataStore.clear();
    // The method body needs the named service to write inside the joined
    // transaction; a small holder the test fills after start keeps the class
    // free of an `@Inject` for a token built at plugin-construction time.
    const NamedDb: { db: IDatabaseService } = { db: undefined as unknown as IDatabaseService };

    @Injectable({ token: 'reports-notes' })
    class ReportsNotes {
      @Transactional({ database: 'reports' })
      async create(id: string): Promise<void> {
        // The named service is resolved through the binding, not injected;
        // the write runs through a nested call on the SAME service the
        // decorator opened the transaction on, so this method resolves the
        // token itself.
        await NamedDb.db.transaction(async (uow) => {
          await uow.getRepository('Note').create({ id });
        });
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ name: 'reports', type: 'memory' }),
        DecoratorPlugin({ services: [ReportsNotes] }),
      ],
    });
    await app.start();
    NamedDb.db = app.services.get<IDatabaseService>('database.reports');
    try {
      const notes = app.services.get<{ create(id: string): Promise<void> }>('reports-notes');
      await expect(notes.create('r1')).resolves.toBeUndefined();
      // The row lives in the NAMED database, not in any default one.
      const reports = app.services.get<IDatabaseService>('database.reports');
      expect(await reports.getRepository('Note').findById('r1')).not.toBeNull();
      expect(app.services.has(CAPABILITIES.DATABASE)).toBe(false);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('refuses a nested decorated call that names a different isolation', async () => {
    metadataStore.clear();

    @Injectable({ token: 'isolation-notes' })
    @Inject(CAPABILITIES.DATABASE)
    class IsolationNotes {
      constructor(readonly db: IDatabaseService) {}

      @Transactional({ isolation: 'serializable' })
      async outer(): Promise<void> {
        await this.inner();
      }

      @Transactional({ isolation: 'read-committed' })
      async inner(): Promise<void> {}
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        DecoratorPlugin({ services: [IsolationNotes] }),
      ],
    });
    await app.start();
    try {
      const notes = app.services.get<{ outer(): Promise<void> }>('isolation-notes');
      const outcome = await notes.outer().then(
        () => 'resolved',
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(NestedTransactionOptionsError);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('matches a hand-written transaction() on the same named database, isolation included', async () => {
    metadataStore.clear();
    const ParityDb: { db: IDatabaseService } = { db: undefined as unknown as IDatabaseService };

    @Injectable({ token: 'parity-notes' })
    class ParityNotes {
      @Transactional({ database: 'reports', isolation: 'serializable' })
      async create(id: string): Promise<void> {
        await ParityDb.db.transaction(async (uow) => {
          await uow.getRepository('Note').create({ id });
        });
      }

      @Transactional({ database: 'reports', isolation: 'serializable' })
      async fail(id: string): Promise<never> {
        await this.create(id);
        throw new Error('parity failed');
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ name: 'reports', type: 'memory' }),
        DecoratorPlugin({ services: [ParityNotes] }),
      ],
    });
    await app.start();
    const reports = app.services.get<IDatabaseService>('database.reports');
    ParityDb.db = reports;
    try {
      const notes = app.services.get<{
        create(id: string): Promise<void>;
        fail(id: string): Promise<never>;
      }>('parity-notes');

      // Same rows: the decorated path and the hand-written path, driven
      // through the SAME named database with the SAME non-default isolation,
      // produce the same committed rows.
      await notes.create('d1');
      await reports.transaction(
        async (uow) => {
          await uow.getRepository('Note').create({ id: 'h1' });
        },
        { isolation: 'serializable' },
      );
      expect(await reports.getRepository('Note').findById('d1')).not.toBeNull();
      expect(await reports.getRepository('Note').findById('h1')).not.toBeNull();

      // Same errors: a throwing decorated call and a throwing hand-written
      // call reject with the method's own error and commit nothing.
      const decoratedOutcome = await notes.fail('d2').then(
        () => 'resolved',
        (error: unknown) => error,
      );
      const handOutcome = await reports
        .transaction(
          async () => {
            throw new Error('parity failed');
          },
          { isolation: 'serializable' },
        )
        .then(
          () => 'resolved',
          (error: unknown) => error,
        );
      expect((decoratedOutcome as Error).message).toBe('parity failed');
      expect((handOutcome as Error).message).toBe('parity failed');
      expect(await reports.getRepository('Note').findById('d2')).toBeNull();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('refuses a non-Promise method at compile time', () => {
    metadataStore.clear();
    class SyncJob {
      // @ts-expect-error -- @Transactional requires an async method: a plain
      // `void` method must fail the compile, not silently run undecorated.
      @Transactional()
      run(): void {}
    }
    expect(new SyncJob()).toBeDefined();
    metadataStore.clear();
  });
});
