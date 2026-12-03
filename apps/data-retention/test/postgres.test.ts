/**
 * The hold path and the purge's claim on a real PostgreSQL, through the
 * database plugin's Drizzle arm, with the audit trail in the same database.
 *
 * Runs when `OUTBOX_POSTGRES_URL` is set (CI sets it for its PostgreSQL
 * service); each run works in a schema of its own and drops it afterwards.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import { bigint, integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { CAPABILITIES } from '@setu-ts/common';
import type { IStorage, TransactionIsolationLevel } from '@setu-ts/common';
import {
  createDrizzleDatabase,
  DatabasePlugin,
  SerializationConflictError,
  withIsolationSupport,
} from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';
import { createTestApp } from '@setu-ts/testing';
import { createApp } from '../setu.config.ts';
import {
  RetentionPurge,
  retentionCapabilities,
  retentionDependencies,
} from '../src/modules/verifications/verifications.retention.ts';
import {
  holdVerification,
  verificationsRepository,
} from '../src/modules/verifications/verifications.service.ts';
import type { VerificationRecord } from '../src/modules/verifications/verifications.service.ts';
import { barrier, instrumented, withDatabase } from './support/transactions.ts';

const URL = process.env['OUTBOX_POSTGRES_URL'];
const DAY = 86_400_000;

/** The tables as the README gives them. */
const verifications = pgTable('verifications', {
  id: text('id').primaryKey(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  state: text('state').notNull(),
  version: integer('version').notNull(),
  lastFailedAt: bigint('last_failed_at', { mode: 'number' }).notNull(),
  files: jsonb('files').$type<string[]>().notNull(),
});
const auditLogs = pgTable('audit_logs', {
  id: text('id').primaryKey(),
  timestamp: bigint('timestamp', { mode: 'number' }).notNull(),
  action: text('action').notNull(),
  resource: text('resource').notNull(),
  resource_id: text('resource_id'),
  user_id: text('user_id'),
  result: text('result').notNull(),
  before: text('before'),
  after: text('after'),
  metadata: text('metadata'),
});

/** Drizzle's spelling of each isolation level. */
const DRIZZLE_LEVEL = {
  'read-uncommitted': 'read uncommitted',
  'read-committed': 'read committed',
  'repeatable-read': 'repeatable read',
  serializable: 'serializable',
} as const satisfies Record<TransactionIsolationLevel, string>;

describe('on PostgreSQL', { skip: URL === undefined && 'set OUTBOX_POSTGRES_URL' }, () => {
  const schema = `data_retention_${randomUUID().replaceAll('-', '')}`;
  let pool: Pool;
  let app: IKernelApplication;
  let database: IDatabaseService;
  let counter = 0;

  before(async () => {
    const admin = new Pool({ connectionString: URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new Pool({ connectionString: URL, max: 6, options: `-c search_path=${schema}` });
    await pool.query(`CREATE TABLE verifications (
      id text PRIMARY KEY, created_at bigint NOT NULL, state text NOT NULL,
      version integer NOT NULL, last_failed_at bigint NOT NULL DEFAULT 0, files jsonb NOT NULL)`);
    await pool.query(`CREATE TABLE audit_logs (
      id text PRIMARY KEY, timestamp bigint NOT NULL, action text NOT NULL,
      resource text NOT NULL, resource_id text, user_id text,
      result text NOT NULL CHECK (result IN ('success', 'failure')),
      before text, after text, metadata text)`);

    const drizzleDatabase = drizzle(pool);
    app = await createTestApp({
      app: createApp(),
      without: ['database-plugin'],
      overrides: [
        DatabasePlugin({
          type: 'drizzle',
          options: {
            // The bridge passes the requested isolation to Drizzle, and says so.
            drizzleInstance: createDrizzleDatabase(
              drizzleDatabase,
              withIsolationSupport((db, work, options) =>
                db.transaction(
                  work,
                  options?.isolation === undefined
                    ? undefined
                    : { isolationLevel: DRIZZLE_LEVEL[options.isolation] },
                ),
              ),
            ),
            drizzleTables: { verifications, audit_logs: auditLogs },
          },
        }),
      ],
    });
    database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  });

  after(async () => {
    await app?.stop();
    await pool?.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool?.end();
  });

  async function seed(ageDays = 31): Promise<VerificationRecord> {
    counter += 1;
    const id = `pg-${counter}`;
    const path = `verifications/${id}/0-doc.txt`;
    await app.services
      .get<IStorage>(CAPABILITIES.STORAGE)
      .put(path, new TextEncoder().encode('scan'));
    return await verificationsRepository(app.services).create({
      id,
      createdAt: Date.now() - ageDays * DAY,
      state: 'active',
      version: 0,
      lastFailedAt: 0,
      files: [path],
    });
  }

  async function row(id: string): Promise<{ state: string; version: number } | undefined> {
    const result = await pool.query<{ state: string; version: number }>(
      'SELECT state, version FROM verifications WHERE id = $1',
      [id],
    );
    return result.rows[0];
  }

  async function trail(id: string): Promise<Array<[string, string, unknown]>> {
    const result = await pool.query<{ action: string; result: string; metadata: string }>(
      'SELECT action, result, metadata FROM audit_logs WHERE resource_id = $1 ORDER BY timestamp',
      [id],
    );
    return result.rows.map((r) => [r.action, r.result, JSON.parse(r.metadata) as unknown]);
  }

  it('lets one of two concurrent hold changes apply; the other gets 409 and applies nothing', async () => {
    const record = await seed();
    // Both read version 0 before either writes.
    const services = withDatabase(app.services, instrumented(database, { afterRead: barrier(2) }));
    const outcomes = await Promise.allSettled([
      holdVerification(services, record.id, true),
      holdVerification(services, record.id, true),
    ]);

    const won = outcomes.filter((o) => o.status === 'fulfilled');
    const lost = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.ok(lost[0]!.reason instanceof SerializationConflictError, String(lost[0]!.reason));
    assert.deepEqual(await row(record.id), { state: 'held', version: 1 });
    assert.deepEqual(await trail(record.id), [['verification.hold', 'success', { version: 1 }]]);
  });

  it('negative control: without serializable isolation, both apply from the same read', async () => {
    const record = await seed();
    const services = withDatabase(
      app.services,
      instrumented(database, { afterRead: barrier(2), isolation: false }),
    );
    const outcomes = await Promise.allSettled([
      holdVerification(services, record.id, true),
      holdVerification(services, record.id, true),
    ]);

    // Read committed lets the second update through once the first commits:
    // two acknowledged changes, both claiming version 1.
    assert.deepEqual(
      outcomes.map((o) => o.status),
      ['fulfilled', 'fulfilled'],
    );
    assert.deepEqual(await trail(record.id), [
      ['verification.hold', 'success', { version: 1 }],
      ['verification.hold', 'success', { version: 1 }],
    ]);
  });

  it('rolls the change back when its audit entry cannot be written', async () => {
    const record = await seed();
    await pool.query('ALTER TABLE audit_logs RENAME TO audit_logs_away');
    try {
      await assert.rejects(holdVerification(app.services, record.id, true));
      assert.deepEqual(await row(record.id), { state: 'active', version: 0 });
    } finally {
      await pool.query('ALTER TABLE audit_logs_away RENAME TO audit_logs');
    }
    // A retry applies and audits it.
    assert.equal((await holdVerification(app.services, record.id, true))?.state, 'held');
    assert.deepEqual(await trail(record.id), [['verification.hold', 'success', { version: 1 }]]);
  });

  it("writes the entry in the change's transaction, unseen by other connections until commit", async () => {
    const record = await seed();
    let seenBeforeCommit: unknown[] | undefined;
    const services = withDatabase(
      app.services,
      instrumented(database, {
        afterCreate: {
          entity: 'audit_logs',
          hook: async () => {
            seenBeforeCommit = await trail(record.id);
          },
        },
      }),
    );
    await holdVerification(services, record.id, true);
    assert.deepEqual(seenBeforeCommit, []);
    assert.deepEqual(await trail(record.id), [['verification.hold', 'success', { version: 1 }]]);
  });

  it('lets either the purge claim or a concurrent hold win, never both', async () => {
    const record = await seed();
    const paused = instrumented(database, { afterRead: barrier(2) });
    const deps = retentionDependencies(retentionCapabilities(app.services));
    const [purge, hold] = await Promise.allSettled([
      new RetentionPurge({ ...deps, database: paused }).run(Date.now()),
      holdVerification(withDatabase(app.services, paused), record.id, true),
    ]);
    assert.equal(purge.status, 'fulfilled');
    const report = purge.status === 'fulfilled' ? purge.value : undefined;
    const stored = await row(record.id);
    if (hold.status === 'fulfilled') {
      // The hold won: the claim was refused and the record is kept.
      assert.equal(report?.conflicts, 1);
      assert.equal(report?.recordsDeleted, 0);
      assert.deepEqual(stored, { state: 'held', version: 1 });
    } else {
      // The claim won: the hold got 409 and the record is gone.
      assert.ok(hold.reason instanceof SerializationConflictError, String(hold.reason));
      assert.equal(report?.recordsDeleted, 1);
      assert.equal(stored, undefined);
      assert.deepEqual(await trail(record.id), []);
    }
  });
});
