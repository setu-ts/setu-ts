/** MYSQL_URL, like POSTGRES_URL, selects a shared backend: these proofs run in isolation. */
import { describe, expect, it } from 'vitest';
import type { AgentRunRow } from '@setu-ts/common';
import { AgentRunLeaseLostError, CAPABILITIES } from '@setu-ts/common';
import { MockServiceRegistry } from '@setu-ts/testing';
import { createDatabaseAgentRunStore, createDatabaseGrantSource } from '../../src/index.ts';
import { DatabaseOutboxStore } from '../../src/outbox/database-outbox-store.ts';
import { DatabaseInboxStore } from '../../src/inbox/database-inbox-store.ts';
import { DatabaseIdempotencyStore } from '../../src/idempotency/database-idempotency-store.ts';
import { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';
import { describeOutboxStoreContract } from '../fixtures/outbox-store-contract.ts';
import { describeInboxStoreContract } from '../fixtures/inbox-store-contract.ts';
import { claim } from '../fixtures/idempotency-store.ts';
import { marker } from '../fixtures/inbox-store.ts';
import { mysqlHarness } from '../fixtures/mysql-harness.ts';

const skipMysql = !process.env['MYSQL_URL'];
for (const type of ['prisma', 'drizzle'] as const) {
  describeOutboxStoreContract(
    `real MySQL ${type}`,
    async () => {
      const h = await mysqlHarness(type);
      return {
        store: new DatabaseOutboxStore(h.database, 'Outbox'),
        inTransaction: (work) => h.database.transaction((uow) => work(uow)),
        dispose: h.dispose,
      };
    },
    skipMysql,
  );
  describeInboxStoreContract(
    `real MySQL ${type}`,
    async () => {
      const h = await mysqlHarness(type);
      return {
        store: new DatabaseInboxStore(h.database, 'Inbox', () => crypto.randomUUID()),
        dispose: h.dispose,
      };
    },
    skipMysql,
  );
  describe(`real MySQL ${type} stores`, { skip: skipMysql }, () => {
    it('commits counters, fences stale holders and purges children', async () => {
      const h = await mysqlHarness(type);
      try {
        const services = new MockServiceRegistry();
        services.register(CAPABILITIES.DATABASE, h.database);
        const store = await createDatabaseAgentRunStore()(services);
        await store.verify();
        const row: AgentRunRow = {
          id: 'run',
          tenantId: '',
          principalId: null,
          definition: 'demo',
          version: '1',
          status: 'running',
          input: [],
          leaseOwner: 'A',
          leaseVersion: 1,
          leaseUntil: 10,
          entryCount: 0,
          approvalIds: [],
          chunkCount: 0,
          stepChunkStart: 0,
          toolTimeoutKey: '',
          toolTimeouts: 0,
          crashes: 0,
          cancelRequested: false,
          error: null,
          createdAt: 1,
          updatedAt: 1,
        };
        await store.create(row);
        expect(await store.get('run')).toMatchObject({ toolTimeoutKey: '', toolTimeouts: 0 });
        await store.update('run', { leaseVersion: 1 }, { toolTimeoutKey: 'hash', toolTimeouts: 2 });
        expect(await store.get('run')).toMatchObject({ toolTimeoutKey: 'hash', toolTimeouts: 2 });
        const updated = await store.appendChunks(row, {
          id: 'run.000000000000',
          runId: 'run',
          tenantId: '',
          seq: 0,
          leaseVersion: row.leaseVersion,
          chunks: [{ type: 'start' }],
        });
        // The writer's epoch round-trips through the bigint column as a number.
        expect(await store.chunks(updated, 0)).toMatchObject([{ leaseVersion: row.leaseVersion }]);
        expect(await store.chunks(row, 0)).toEqual([]);
        await store.update('run', { leaseVersion: 1 }, { leaseVersion: 2, status: 'completed' });
        await expect(
          store.appendChunks(updated, {
            id: 'stale',
            runId: 'run',
            tenantId: '',
            seq: 1,
            leaseVersion: 1,
            chunks: [],
          }),
        ).rejects.toBeInstanceOf(AgentRunLeaseLostError);
        expect(await store.purge((await store.get('run'))!)).toBe(true);
      } finally {
        await h.dispose();
      }
    });
    it('commits one idempotency begin among six and reads its own result', async () => {
      const h = await mysqlHarness(type);
      try {
        const store = new DatabaseIdempotencyStore(h.database, 'Idempotency', () =>
          crypto.randomUUID(),
        );
        await store.verify();
        const attempts = await Promise.allSettled(
          Array.from({ length: 6 }, () =>
            store.run(claim('race'), () => Promise.resolve({ value: 'winner', result: 'encoded' })),
          ),
        );
        expect(attempts.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
        expect(attempts.filter((entry) => entry.status === 'rejected')).toHaveLength(5);
        expect(await store.find(claim('race').id)).toMatchObject({
          result: 'encoded',
          createdAt: 1000,
          expiresAt: 2000,
        });
      } finally {
        await h.dispose();
      }
    });
    it('records one inbox envelope among two consumers', async () => {
      const h = await mysqlHarness(type);
      try {
        const store = new DatabaseInboxStore(h.database, 'Inbox', () => crypto.randomUUID());
        const outcomes = await Promise.allSettled(
          [0, 1].map(() => store.run(marker('race'), () => Promise.resolve('winner'))),
        );
        expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
        expect((await store.find(marker('race').id))?.status).toBe('processed');
      } finally {
        await h.dispose();
      }
    });
    it('writes nothing for a tenant whose id differs in case, accent or trailing space', async () => {
      const h = await mysqlHarness(type);
      try {
        const repo = h.database.getRepository<Record<string, unknown>>('Row');
        const store = new DatabaseTenantDataStore(h.database);
        // The first collation is the server's default; the second also pads.
        for (const [collation, others] of [
          ['utf8mb4_0900_ai_ci', ['acme', 'ACME', 'Acmé']],
          ['utf8mb4_general_ci', ['acme', 'Acme ']],
          ['utf8mb4_bin', ['Acme ']],
          ['latin1_swedish_ci', ['acme', 'Acme ']],
        ] as const) {
          await h.pool.query(
            `ALTER TABLE \`rows\` MODIFY tenant_id VARCHAR(191) CHARACTER SET ${collation.split('_')[0]} COLLATE ${collation}`,
          );
          const row = { id: 'r', tenant_id: 'Acme', name: 'old', version: 1, balance: 1 };
          await repo.create(row);
          for (const other of others) {
            // The column itself calls the two ids equal.
            expect(await repo.count({ where: { tenant_id: other } })).toBe(1);
            expect(await store.update(other, 'Row', 'r', { name: 'stolen' })).toBeNull();
            expect(await store.delete(other, 'Row', 'r')).toBe(false);
            expect(
              await store.updateWhere(other, 'Row', 'r', { version: 1 }, { name: 'stolen' }),
            ).toBeNull();
            expect(await store.deleteWhere(other, 'Row', 'r', { version: 1 })).toBe(false);
          }
          expect(await repo.findById('r')).toMatchObject(row);
          expect(
            await store.updateWhere('Acme', 'Row', 'r', { version: 1 }, { name: 'new' }),
          ).toMatchObject({ name: 'new' });
          await h.database.transaction(async (uow) => {
            const bound = store.withUnitOfWork(uow);
            expect(await bound.update(others[0], 'Row', 'r', { name: 'stolen' })).toBeNull();
            expect(await bound.delete('Acme', 'Row', 'r')).toBe(true);
          });
          expect(await repo.findById('r')).toBeNull();
        }
      } finally {
        await h.dispose();
      }
    });
    it('rejects cross-tenant changes, reads grants, and reports a concurrent revoke only once', async () => {
      const h = await mysqlHarness(type);
      try {
        const repo = h.database.getRepository<Record<string, unknown>>('Row');
        await repo.create({
          id: 'tenant',
          tenant_id: 'b',
          name: 'secret',
          version: 1,
          balance: 100,
        });
        const store = new DatabaseTenantDataStore(h.database);
        expect(await store.update('a', 'Row', 'tenant', { name: 'bad' })).toBeNull();
        expect(await store.delete('a', 'Row', 'tenant')).toBe(false);
        expect(await repo.findById('tenant')).toMatchObject({ name: 'secret', tenant_id: 'b' });
        const grants = h.database.getRepository('Grant');
        await grants.create({
          id: 'grant',
          subject: 'user',
          role: 'reader',
          scopeType: 'tenant',
          scopeId: 'a',
        });
        const services = new MockServiceRegistry();
        services.register(CAPABILITIES.DATABASE, h.database);
        const source = createDatabaseGrantSource({ entity: 'Grant' })(services);
        expect(
          await source.grantsFor(
            { id: 'user' },
            { kind: 'chain', scopes: [{ type: 'tenant', id: 'a' }] },
            new AbortController().signal,
          ),
        ).toEqual([{ role: 'reader', scope: { type: 'tenant', id: 'a' } }]);
        expect(
          (
            await Promise.all([0, 1].map(() => grants.deleteWhere!('grant', { subject: 'user' })))
          ).filter(Boolean),
        ).toHaveLength(1);
        expect(
          await source.grantsFor(
            { id: 'user' },
            { kind: 'chain', scopes: [{ type: 'tenant', id: 'a' }] },
            new AbortController().signal,
          ),
        ).toEqual([]);
      } finally {
        await h.dispose();
      }
    });
    it('verifies the agent-run sweep queries on MySQL', async () => {
      const h = await mysqlHarness(type);
      try {
        const services = new MockServiceRegistry();
        services.register(CAPABILITIES.DATABASE, h.database);
        await (await createDatabaseAgentRunStore()(services)).verify();
      } finally {
        await h.dispose();
      }
    });
    it('lists runs by tenant and keyset and returns pending approvals with runs', async () => {
      const h = await mysqlHarness(type);
      try {
        const services = new MockServiceRegistry();
        services.register(CAPABILITIES.DATABASE, h.database);
        const store = await createDatabaseAgentRunStore()(services);
        await store.verify();
        const base: AgentRunRow = {
          id: 'run',
          tenantId: 't1',
          principalId: null,
          definition: 'demo',
          version: '1',
          status: 'running',
          input: [],
          leaseOwner: 'A',
          leaseVersion: 1,
          leaseUntil: 10,
          entryCount: 0,
          approvalIds: [],
          chunkCount: 0,
          stepChunkStart: 0,
          toolTimeoutKey: '',
          toolTimeouts: 0,
          crashes: 0,
          cancelRequested: false,
          error: null,
          createdAt: 1,
          updatedAt: 1,
        };
        await store.create({ ...base, id: 'a1', createdAt: 100 });
        await store.create({ ...base, id: 'b1', tenantId: 't2', createdAt: 100 });
        await store.create({
          ...base,
          id: 'a2',
          createdAt: 100,
          approvalIds: ['ap1', 'ap2', 'past'],
        });
        await store.create({ ...base, id: 'e1', tenantId: '', createdAt: 100 });
        const first = await store.list({ tenantId: 't1', limit: 1 });
        expect(first.runs.map((r) => r.id)).toEqual(['a2']);
        expect(first.next).toEqual({ createdAt: 100, id: 'a2' });
        const second = await store.list({ tenantId: 't1', limit: 1, after: first.next! });
        expect(second.runs.map((r) => r.id)).toEqual(['a1']);
        const third = await store.list({ tenantId: 't1', limit: 1, after: second.next! });
        expect(third).toEqual({ runs: [] });
        expect((await store.list({ tenantId: '', limit: 10 })).runs.map((r) => r.id)).toEqual([
          'e1',
        ]);
        expect(
          (await store.list({ tenantId: 't1', principalId: null, limit: 10 })).runs,
        ).toHaveLength(2);
        const approvals = h.database.getRepository<Record<string, unknown>>('AgentRunApproval');
        for (const item of [
          { id: 'ap2', deadline: 5 },
          { id: 'ap1', deadline: 10 },
          { id: 'past', deadline: 4 },
        ])
          await approvals.create({
            id: item.id,
            runId: 'a2',
            tenantId: 't1',
            seq: 0,
            toolCallId: 'c',
            toolName: 't',
            input: {},
            status: 'pending',
            deadline: item.deadline,
            decidedBy: null,
            decidedAt: null,
            reason: null,
            leaseVersion: 0,
          });
        const page = await store.pendingApprovals({ tenantId: 't1', now: 5, limit: 10 });
        expect(page.approvals.map((item) => item.approval.id)).toEqual(['ap2', 'ap1']);
        expect(page.approvals.map((item) => item.run.id)).toEqual(['a2', 'a2']);
      } finally {
        await h.dispose();
      }
    });
  });
}
