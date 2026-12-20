/**
 * The retention purge on the real composition (memory database and storage),
 * on a fixed clock: `run(now)` is given the time, and records are written
 * with the `createdAt` each case needs.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  AuditEntry,
  IAuditLogger,
  ILogger,
  IServiceRegistry,
  IStorage,
} from '@setu-ts/common';
import {
  DatabaseUnavailableError,
  SerializationConflictError,
  UnsupportedIsolationLevelError,
} from '@setu-ts/database-plugin';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';
import { createTestApp, overrideCapability } from '@setu-ts/testing';
import { createApp } from '../../../setu.config.ts';
import {
  RetentionPurge,
  retentionCapabilities,
  retentionDependencies,
} from './verifications.retention.ts';
import type { RetentionDependencies } from './verifications.retention.ts';
import { barrier, instrumented, withDatabase } from '../../../test/support/transactions.ts';
import {
  createVerification,
  holdVerification,
  verificationsRepository,
} from './verifications.service.ts';
import type { VerificationRecord } from './verifications.service.ts';

const DAY = 86_400_000;
/** The fixed "now" every case runs at. */
const NOW = Date.parse('2025-06-01T01:00:00Z');

/** One stored entry, in the order it was logged. */
type AuditRow = {
  readonly id: string;
  readonly order: number;
  readonly entry: AuditEntry;
};
const AUDIT_TABLE = 'test_audit_entries';
let auditOrder = 0;
/** Set to make the audit store refuse writes. */
let auditDown = false;
/**
 * Writes entries the way `AuditPlugin({ storage: 'database' })` does: with a
 * scope, through the caller's transaction, so a rollback removes the entry
 * too; without one, straight to the database. Keeps the whole entry, so the
 * cases can compare it exactly.
 */
const recordingAudit: IAuditLogger = {
  log: async (entry, options) => {
    if (auditDown) throw new Error('audit store down');
    auditOrder += 1;
    const row: AuditRow = { id: `audit-${auditOrder}`, order: auditOrder, entry };
    if (options?.scope !== undefined) {
      await options.scope.getRepository(AUDIT_TABLE).create(row);
    } else {
      await app.services
        .get<IDatabaseService>(CAPABILITIES.DATABASE)
        .getRepository<AuditRow>(AUDIT_TABLE)
        .create(row);
    }
  },
};

/** The committed entries, in the order they were logged. */
async function audits(): Promise<AuditEntry[]> {
  const rows = await app.services
    .get<IDatabaseService>(CAPABILITIES.DATABASE)
    .getRepository<AuditRow>(AUDIT_TABLE)
    .findAll({ orderBy: { order: 'asc' } });
  return rows.map((row) => row.entry);
}

let app: IKernelApplication;
let deps: RetentionDependencies;
let storage: IStorage;
let counter = 0;

/** Writes a record `ageDays` old with `files` files, as the create route would. */
async function seed(ageDays: number, files = 2, legalHold = false): Promise<VerificationRecord> {
  counter += 1;
  const id = `v-${counter}`;
  const paths: string[] = [];
  for (let i = 0; i < files; i++) {
    const path = `verifications/${id}/${i}-doc.txt`;
    await storage.put(path, new TextEncoder().encode('passport scan'));
    paths.push(path);
  }
  return await deps.repository.create({
    id,
    createdAt: NOW - ageDays * DAY,
    state: legalHold ? 'held' : 'active',
    version: 0,
    lastFailedAt: 0,
    files: paths,
  });
}

/** `deps` with some repository methods replaced; the rest call the real one. */
function withRepository(overrides: {
  [K in keyof RetentionDependencies['repository']]?:
    RetentionDependencies['repository'][K] | undefined;
}): RetentionDependencies {
  const real = deps.repository;
  const repository = {
    findPage: real.findPage.bind(real),
    count: real.count.bind(real),
    findById: real.findById.bind(real),
    update: real.update.bind(real),
    delete: real.delete.bind(real),
    ...overrides,
  } as unknown as RetentionDependencies['repository'];
  return { ...deps, repository };
}

async function exists(record: VerificationRecord): Promise<boolean> {
  return (await deps.repository.findById(record.id)) !== null;
}

describe('retention purge', () => {
  before(async () => {
    app = await createTestApp({
      app: createApp(),
      overrides: [overrideCapability(CAPABILITIES.AUDIT, recordingAudit)],
    });
    storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
  });

  after(async () => {
    await app.stop();
  });

  beforeEach(async () => {
    deps = retentionDependencies(retentionCapabilities(app.services));
    // Start each case from an empty store.
    for (const record of await deps.repository.findAll()) {
      for (const path of record.files) await storage.delete(path);
      await deps.repository.delete(record.id);
    }
    for (const row of await app.services
      .get<IDatabaseService>(CAPABILITIES.DATABASE)
      .getRepository<AuditRow>(AUDIT_TABLE)
      .findAll()) {
      await app.services
        .get<IDatabaseService>(CAPABILITIES.DATABASE)
        .getRepository<AuditRow>(AUDIT_TABLE)
        .delete(row.id);
    }
    auditDown = false;
  });

  it('deletes expired records with their files and keeps newer ones', async () => {
    const old = await seed(31);
    const fresh = await seed(29);
    const report = await new RetentionPurge(deps).run(NOW);

    assert.equal(await exists(old), false);
    for (const path of old.files) assert.equal(await storage.exists(path), false);
    assert.equal(await exists(fresh), true);
    for (const path of fresh.files) assert.equal(await storage.exists(path), true);
    assert.deepEqual(report, {
      cutoff: new Date(NOW - 30 * DAY).toISOString(),
      recordsDeleted: 1,
      filesDeleted: 2,
      heldKept: 0,
      failures: 0,
      conflicts: 0,
      capped: false,
      aborted: false,
    });
  });

  it('keeps expired records under legal hold, and counts them', async () => {
    const held = await seed(90, 1, true);
    const report = await new RetentionPurge(deps).run(NOW);
    assert.equal(await exists(held), true);
    assert.equal(await storage.exists(held.files[0]!), true);
    assert.equal(report.heldKept, 1);
    assert.equal(report.recordsDeleted, 0);
  });

  it('pages by cursor and stops at maxPerRun; the next run continues', async () => {
    for (let i = 0; i < 7; i++) await seed(40 + i, 0);
    const capped = { ...deps, settings: { ...deps.settings, batchSize: 2, maxPerRun: 5 } };
    const first = await new RetentionPurge(capped).run(NOW);
    assert.equal(first.recordsDeleted, 5);
    assert.equal(first.capped, true);
    const second = await new RetentionPurge(capped).run(NOW);
    assert.equal(second.recordsDeleted, 2);
    assert.equal(second.capped, false);
    assert.equal((await deps.repository.findAll()).length, 0);
  });

  it('finishes after a crash between the file and the record delete', async () => {
    const record = await seed(31, 2);
    let crashed = false;
    const crashing = withRepository({
      delete: (id) => {
        if (!crashed) {
          crashed = true;
          return Promise.reject(new Error('process killed'));
        }
        return deps.repository.delete(id);
      },
    });

    const first = await new RetentionPurge(crashing).run(NOW);
    assert.equal(first.failures, 1);
    // The files are gone, the record is still there.
    assert.equal(await exists(record), true);
    for (const path of record.files) assert.equal(await storage.exists(path), false);
    // A claimed record is not served: it names files that are gone.
    const read = await app.inject({ method: 'GET', url: `/verifications/${record.id}` });
    assert.equal(read.statusCode, 404);
    const release = await app.inject({
      method: 'PUT',
      url: `/verifications/${record.id}/hold`,
      body: { legalHold: false },
    });
    assert.equal(release.statusCode, 404);

    const second = await new RetentionPurge(crashing).run(NOW);
    // Files already gone count as done; the record goes; nothing is left.
    assert.deepEqual([second.recordsDeleted, second.filesDeleted, second.failures], [1, 0, 0]);
    assert.equal(await exists(record), false);
    assert.equal((await deps.repository.findAll()).length, 0);
  });

  it('passes over a record whose files cannot be deleted, and counts it', async () => {
    const stuck = await seed(60, 1);
    const ok = await seed(50, 1);
    const failing = {
      ...deps,
      storage: {
        ...storage,
        delete: (path: string): Promise<boolean> =>
          stuck.files.includes(path)
            ? Promise.reject(new Error(`storage refused ${path}`))
            : storage.delete(path),
      },
    } as RetentionDependencies;

    const report = await new RetentionPurge(failing).run(NOW);
    assert.equal(report.failures, 1);
    assert.equal(report.recordsDeleted, 1);
    assert.equal(await exists(stuck), true);
    assert.equal(await exists(ok), false);
  });

  it('writes one audit entry per run with counts and the cutoff, and no ids or paths', async () => {
    const record = await seed(31, 1);
    await new RetentionPurge(deps).run(NOW);
    const logged = await audits();
    assert.equal(logged.length, 1);
    const [entry] = logged;
    assert.deepEqual(entry, {
      action: 'retention.purge',
      resource: 'verification',
      result: 'success',
      metadata: {
        cutoff: new Date(NOW - 30 * DAY).toISOString(),
        recordsDeleted: 1,
        filesDeleted: 1,
        heldKept: 0,
        failures: 0,
        conflicts: 0,
        capped: false,
        aborted: false,
      },
    });
    const text = JSON.stringify(entry);
    assert.equal(text.includes(record.id), false);
    assert.equal(text.includes(record.files[0]!), false);
  });

  it('keeps a record held after its page was read and before the purge claimed it', async () => {
    const record = await seed(31, 1);
    // The hold lands between the page read and the claim: the claim, which
    // reads the record again, leaves it.
    const racing = withRepository({
      findPage: async (query) => {
        const page = await deps.repository.findPage(query);
        const held = await holdVerification(app.services, record.id, true);
        assert.equal(held?.state, 'held');
        return page;
      },
    });
    const report = await new RetentionPurge(racing).run(NOW);
    assert.equal(report.recordsDeleted, 0);
    assert.equal(report.heldKept, 1);
    assert.equal(await exists(record), true);
    assert.equal(await storage.exists(record.files[0]!), true);
  });

  it('refuses a hold that arrives after the purge claimed the record', async () => {
    const record = await seed(31, 1);
    let hold: { statusCode: number } | undefined;
    // The hold arrives while the claimed record's files are being deleted.
    const racing: RetentionDependencies = {
      ...deps,
      storage: {
        ...storage,
        delete: async (path: string): Promise<boolean> => {
          hold ??= await app.inject({
            method: 'PUT',
            url: `/verifications/${record.id}/hold`,
            body: { legalHold: true },
          });
          return await storage.delete(path);
        },
      } as IStorage,
    };
    const report = await new RetentionPurge(racing).run(NOW);
    // Never a 200 for a hold the purge then ignores.
    assert.equal(hold?.statusCode, 409);
    assert.equal(report.recordsDeleted, 1);
    assert.equal(await exists(record), false);
    // The refused hold is on the trail.
    assert.deepEqual(
      (await audits()).find((entry) => entry.action === 'verification.hold'),
      {
        action: 'verification.hold',
        resource: 'verification',
        resourceId: record.id,
        result: 'failure',
        metadata: { version: 0, reason: 'purging' },
      },
    );
  });

  it('counts a record only when this run removed it', async () => {
    await seed(31, 0);
    // An overlapping run removes the record first: delete answers false.
    const overlapped = withRepository({
      delete: async (id) => {
        await deps.repository.delete(id);
        return false;
      },
    });
    const report = await new RetentionPurge(overlapped).run(NOW);
    assert.equal(report.recordsDeleted, 0);
    assert.equal(report.failures, 0);
  });

  it('never deletes the files of a held row, even if the query returns one', async () => {
    const held = await seed(31, 1, true);
    // A query that ignores the state filter: the loop's own check must hold.
    const leaky = withRepository({
      findPage: () => Promise.resolve({ rows: [held], nextCursor: null }),
    });
    const report = await new RetentionPurge(leaky).run(NOW);
    assert.equal(report.recordsDeleted, 0);
    assert.equal(await storage.exists(held.files[0]!), true);
    assert.equal(await exists(held), true);
  });

  it('writes its audit entry when an error stops the run, then rethrows', async () => {
    for (let i = 0; i < 3; i++) await seed(40 + i, 0);
    let pages = 0;
    const failing = withRepository({
      findPage: (query) => {
        pages += 1;
        if (pages === 2) return Promise.reject(new Error('database went away'));
        return deps.repository.findPage(query);
      },
    });
    const paged = { ...failing, settings: { ...failing.settings, batchSize: 1 } };
    await assert.rejects(new RetentionPurge(paged).run(NOW), /database went away/);
    const logged = await audits();
    assert.equal(logged.length, 1);
    assert.deepEqual(logged[0], {
      action: 'retention.purge',
      resource: 'verification',
      result: 'failure',
      metadata: {
        cutoff: new Date(NOW - 30 * DAY).toISOString(),
        recordsDeleted: 1,
        filesDeleted: 0,
        heldKept: null,
        failures: 0,
        conflicts: 0,
        capped: false,
        aborted: true,
      },
    });
  });

  it('reports both errors when the audit entry of a stopped run cannot be written', async () => {
    await seed(40, 0);
    const failing = withRepository({
      count: () => Promise.reject(new Error('count failed')),
    });
    const noAudit = {
      ...failing,
      audit: { log: () => Promise.reject(new Error('audit store down')) },
    };
    await assert.rejects(new RetentionPurge(noAudit).run(NOW), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(
        error.errors.map((e: Error) => e.message),
        ['count failed', 'audit store down'],
      );
      return true;
    });
  });

  it('deletes the files already written when creating a verification fails', async () => {
    const written: string[] = [];
    let puts = 0;
    const failingStorage = {
      ...storage,
      put: async (path: string, data: Uint8Array): Promise<void> => {
        puts += 1;
        if (puts === 2) throw new Error('disk full');
        written.push(path);
        await storage.put(path, data);
      },
      delete: (path: string): Promise<boolean> => storage.delete(path),
    } as IStorage;
    const services = {
      get: (token: string) =>
        token === CAPABILITIES.STORAGE ? failingStorage : app.services.get(token),
    } as unknown as IServiceRegistry;
    await assert.rejects(
      createVerification(services, {
        documents: [
          { name: 'a.txt', text: 'a' },
          { name: 'b.txt', text: 'b' },
        ],
      }),
      /disk full/,
    );
    assert.equal(written.length, 1);
    assert.equal(await storage.exists(written[0]!), false);
    assert.equal((await deps.repository.findAll()).length, 0);
  });

  it('keeps the files when the record write fails, since it may still land', async () => {
    const real = deps.repository;
    let landLater: (() => Promise<unknown>) | undefined;
    // A timed-out write: the call rejects first, and the row is stored after.
    const timedOut = {
      create: (data: VerificationRecord) => {
        landLater = () => real.create(data);
        return Promise.reject(new Error('database call timed out; outcome unknown'));
      },
    };
    const services = {
      get: (token: string) =>
        token === CAPABILITIES.DATABASE
          ? { getRepository: () => timedOut }
          : app.services.get(token),
    } as unknown as IServiceRegistry;

    await assert.rejects(
      createVerification(services, { documents: [{ name: 'a.txt', text: 'a' }] }),
      /outcome unknown/,
    );
    await landLater!();
    const [stored] = await real.findAll();
    // The late record names a file that still exists.
    assert.equal(await storage.exists(stored!.files[0]!), true);
  });

  for (const [reason, kept] of [
    ['pool-saturated', false],
    ['unreachable', true],
  ] as const) {
    it(`${kept ? 'keeps' : 'deletes'} the files after the record write's ${reason} refusal`, async () => {
      const refusing = {
        create: () => Promise.reject(new DatabaseUnavailableError('database refused', { reason })),
      };
      const written: string[] = [];
      const watching = {
        ...storage,
        put: async (path: string, data: Uint8Array): Promise<void> => {
          written.push(path);
          await storage.put(path, data);
        },
        delete: (path: string): Promise<boolean> => storage.delete(path),
      } as IStorage;
      const services = {
        get: (token: string) =>
          token === CAPABILITIES.DATABASE
            ? { getRepository: () => refusing }
            : token === CAPABILITIES.STORAGE
              ? watching
              : app.services.get(token),
      } as unknown as IServiceRegistry;

      try {
        await assert.rejects(
          createVerification(services, { documents: [{ name: 'a.txt', text: 'a' }] }),
          DatabaseUnavailableError,
        );
        assert.equal(written.length, 1);
        // Only pool saturation is raised before the write is sent.
        assert.equal(await storage.exists(written[0]!), kept);
      } finally {
        for (const path of written) await storage.delete(path);
      }
    });
  }

  it('answers 404 for a hold on a verification that is gone', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: '/verifications/missing/hold',
      body: { legalHold: true },
    });
    assert.equal(response.statusCode, 404);
    assert.equal(await holdVerification(app.services, 'missing', false), null);
  });

  it('clears a hold, and treats a repeated hold or clear as done', async () => {
    const record = await seed(31, 0, true);
    assert.equal((await holdVerification(app.services, record.id, true))?.state, 'held');
    assert.equal((await holdVerification(app.services, record.id, false))?.state, 'active');
    assert.equal((await holdVerification(app.services, record.id, false))?.state, 'active');
    // Only the change that applied is audited, with the id and nothing else.
    assert.deepEqual(await audits(), [
      {
        action: 'verification.release',
        resource: 'verification',
        resourceId: record.id,
        result: 'success',
        metadata: { version: 1 },
      },
    ]);
  });

  it('rolls back a hold whose audit entry cannot be written, so a retry audits it', async () => {
    const record = await seed(31, 0);
    auditDown = true;
    await assert.rejects(holdVerification(app.services, record.id, true), /audit store down/);
    assert.equal((await deps.repository.findById(record.id))?.state, 'active');
    auditDown = false;
    assert.equal((await holdVerification(app.services, record.id, true))?.state, 'held');
    assert.deepEqual(
      (await audits()).map((entry) => [entry.action, entry.result]),
      [['verification.hold', 'success']],
    );
  });

  it("writes the entry through the change's own transaction, unseen until it commits", async () => {
    const record = await seed(31, 0);
    const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    let seenBeforeCommit: AuditEntry[] | undefined;
    const services = withDatabase(
      app.services,
      instrumented(database, {
        afterCreate: {
          entity: AUDIT_TABLE,
          hook: async () => {
            seenBeforeCommit = await audits();
          },
        },
      }),
    );
    await holdVerification(services, record.id, true);
    // Written through the transaction's repository, and not visible outside
    // it until the change commits with it.
    assert.deepEqual(seenBeforeCommit, []);
    assert.equal((await audits()).length, 1);
  });

  it('keeps the hold when a release cannot be audited, and the purge cannot take it', async () => {
    const record = await seed(31, 1, true);
    auditDown = true;
    await assert.rejects(holdVerification(app.services, record.id, false), /audit store down/);
    assert.equal((await deps.repository.findById(record.id))?.state, 'held');
    auditDown = false;
    const report = await new RetentionPurge(deps).run(NOW);
    assert.equal(report.recordsDeleted, 0);
    assert.equal(report.heldKept, 1);
    assert.equal(await storage.exists(record.files[0]!), true);
  });

  it('applies concurrent hold changes one at a time, each from what the last one wrote', async () => {
    const record = await seed(31, 1);
    const asked = [true, false, true, false, true];
    await Promise.all(
      asked.map((legalHold) => holdVerification(app.services, record.id, legalHold)),
    );
    const changes = (await audits()).map((entry) => [entry.action, entry.metadata?.['version']]);
    // Every request saw the previous one's change: alternating requests all
    // apply, with versions 1 to 5 in the order they were logged.
    assert.deepEqual(changes, [
      ['verification.hold', 1],
      ['verification.release', 2],
      ['verification.hold', 3],
      ['verification.release', 4],
      ['verification.hold', 5],
    ]);
    const stored = await deps.repository.findById(record.id);
    assert.deepEqual([stored?.state, stored?.version], ['held', 5]);
  });

  it('negative control: without the isolation, two changes apply from the same read', async () => {
    const record = await seed(31, 1);
    const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const services = withDatabase(
      app.services,
      instrumented(database, { afterRead: barrier(2), isolation: false }),
    );
    await Promise.all([
      holdVerification(services, record.id, true),
      holdVerification(services, record.id, true),
    ]);
    // Both read version 0 and both wrote version 1: the race the isolation
    // closes, shown by the same code with only the isolation taken away.
    assert.deepEqual(
      (await audits()).map((entry) => entry.metadata?.['version']),
      [1, 1],
    );
  });

  it('leaves a record whose claim loses to a concurrent hold, logs once, and retries', async () => {
    const lost = await seed(31, 1);
    const other = await seed(40, 1);
    const warnings: unknown[][] = [];
    const logger = { ...deps.logger, warn: (...args: unknown[]) => warnings.push(args) } as ILogger;
    let claims = 0;
    const database = Object.assign(Object.create(deps.database) as IDatabaseService, {
      transaction: <T>(work: (scope: IUnitOfWork) => Promise<T>): Promise<T> => {
        claims += 1;
        // PostgreSQL's answer to the losing claim, as the database plugin throws it.
        if (claims <= 2)
          return Promise.reject(
            new SerializationConflictError('could not serialize access due to concurrent update'),
          );
        return deps.database.transaction(work);
      },
    });
    const conflicted = { ...deps, database, logger };
    const report = await new RetentionPurge(conflicted).run(NOW);
    assert.deepEqual([report.conflicts, report.failures, report.recordsDeleted], [2, 0, 0]);
    assert.equal(await exists(lost), true);
    assert.equal(await exists(other), true);
    assert.equal(await storage.exists(lost.files[0]!), true);
    // One warning for the run, with a count and no record id.
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0]?.[1], { conflicts: 2 });
    assert.equal(JSON.stringify(warnings).includes(lost.id), false);
    // Not marked as failed: the next run takes both again.
    assert.equal((await deps.repository.findById(lost.id))?.lastFailedAt, 0);
    const next = await new RetentionPurge(conflicted).run(NOW);
    assert.deepEqual([next.recordsDeleted, next.conflicts], [2, 0]);
  });

  it('stops the run, audited, when the database cannot run a serializable claim', async () => {
    const record = await seed(31, 1);
    const database = Object.assign(Object.create(deps.database) as IDatabaseService, {
      transaction: (): Promise<never> =>
        Promise.reject(new UnsupportedIsolationLevelError('drizzle', 'serializable')),
    });
    await assert.rejects(
      new RetentionPurge({ ...deps, database }).run(NOW),
      UnsupportedIsolationLevelError,
    );
    // Not counted as a failure of the record, and not moved back in the order.
    const [entry] = await audits();
    assert.deepEqual(
      [entry?.result, entry?.metadata?.['aborted'], entry?.metadata?.['failures']],
      ['failure', true, 0],
    );
    assert.equal((await deps.repository.findById(record.id))?.lastFailedAt, 0);
    assert.equal(await storage.exists(record.files[0]!), true);
  });

  it('counts a conflict after the claim as a failure, not as a lost claim', async () => {
    const record = await seed(31, 1);
    const conflicting = withRepository({
      delete: () => Promise.reject(new SerializationConflictError('could not serialize access')),
    });
    const report = await new RetentionPurge(conflicting).run(NOW);
    assert.deepEqual([report.failures, report.conflicts], [1, 0]);
    assert.equal((await deps.repository.findById(record.id))?.lastFailedAt, NOW);
  });

  it('writes the run entry even when the conflict warning cannot be logged', async () => {
    await seed(31, 1);
    let claims = 0;
    const database = Object.assign(Object.create(deps.database) as IDatabaseService, {
      transaction: <T>(work: (scope: IUnitOfWork) => Promise<T>): Promise<T> => {
        claims += 1;
        if (claims === 1) {
          return Promise.reject(new SerializationConflictError('could not serialize access'));
        }
        return deps.database.transaction(work);
      },
    });
    const logger = {
      warn: () => {
        throw new Error('logger down');
      },
    } as unknown as ILogger;
    const report = await new RetentionPurge({ ...deps, database, logger }).run(NOW);
    assert.equal(report.conflicts, 1);
    assert.deepEqual(
      (await audits()).map((entry) => entry.metadata?.['conflicts']),
      [1],
    );
  });

  it('answers 409 when the database refuses a hold for a concurrent change', async () => {
    const record = await seed(31, 1);
    const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const transaction = database.transaction.bind(database);
    database.transaction = () =>
      Promise.reject(
        new SerializationConflictError('could not serialize access due to concurrent update'),
      );
    try {
      const response = await app.inject({
        method: 'PUT',
        url: `/verifications/${record.id}/hold`,
        body: { legalHold: true },
      });
      assert.equal(response.statusCode, 409);
    } finally {
      database.transaction = transaction;
    }
    assert.equal((await deps.repository.findById(record.id))?.state, 'active');
  });

  it('moves a record that keeps failing behind the others, so they still get deleted', async () => {
    const stuck = await seed(60, 1);
    const fresh = await seed(40, 1);
    const failing = {
      ...deps,
      storage: {
        ...storage,
        delete: (path: string): Promise<boolean> =>
          stuck.files.includes(path)
            ? Promise.reject(new Error('storage refused'))
            : storage.delete(path),
      } as IStorage,
      settings: { ...deps.settings, maxPerRun: 1 },
    };
    const first = await new RetentionPurge(failing).run(NOW);
    assert.deepEqual([first.recordsDeleted, first.failures], [0, 1]);
    assert.equal((await deps.repository.findById(stuck.id))?.lastFailedAt, NOW);
    // The next run takes the record that has not failed first.
    const second = await new RetentionPurge(failing).run(NOW + DAY);
    assert.deepEqual([second.recordsDeleted, second.failures], [1, 0]);
    assert.equal(await exists(fresh), false);
    assert.equal(await exists(stuck), true);
  });

  it('does not take a failed record twice in one run', async () => {
    const stuck = await seed(60, 1);
    // A second record makes the run read past the failed one's new position.
    const other = await seed(40, 1);
    const failing = {
      ...deps,
      storage: {
        ...storage,
        delete: (path: string): Promise<boolean> =>
          stuck.files.includes(path)
            ? Promise.reject(new Error('storage refused'))
            : storage.delete(path),
      } as IStorage,
      settings: { ...deps.settings, batchSize: 1 },
    };
    const report = await new RetentionPurge(failing).run(NOW);
    assert.deepEqual([report.failures, report.recordsDeleted], [1, 1]);
    assert.equal(await exists(stuck), true);
    assert.equal(await exists(other), false);
  });

  it('finishes a claimed record even after the retention period grows', async () => {
    // Claimed when it was 31 days old under a 30-day period; now under 60.
    const record = await seed(31, 1);
    await deps.repository.update(record.id, { state: 'purging' });
    const longer = { ...deps, settings: { ...deps.settings, days: 60 } };
    const report = await new RetentionPurge(longer).run(NOW);
    assert.equal(report.recordsDeleted, 1);
    assert.equal(await exists(record), false);
    // An unclaimed record of the same age stays under the longer period.
    const kept = await seed(31, 1);
    assert.equal((await new RetentionPurge(longer).run(NOW)).recordsDeleted, 0);
    assert.equal(await exists(kept), true);
  });

  it('shows both counters on /metrics at 0 before the first run', async () => {
    // A fresh app: the shared one has run purges already.
    const fresh = await createTestApp({ app: createApp() });
    try {
      const response = await fresh.inject({ method: 'GET', url: '/metrics' });
      const text = response.body ?? '';
      assert.match(text, /^retention_records_purged_total 0$/m);
      assert.match(text, /^retention_records_failed_total 0$/m);
    } finally {
      await fresh.stop();
    }
  });

  it('reads the repository the routes write to', () => {
    assert.ok(verificationsRepository(app.services));
  });
});
