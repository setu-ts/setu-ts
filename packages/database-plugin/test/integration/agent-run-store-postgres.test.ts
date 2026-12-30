import { describe, it, expect } from 'vitest';
import { createDatabaseAgentRunStore } from '../../src/index.ts';
import { CAPABILITIES } from '@setu-ts/common';
import { MockServiceRegistry } from '@setu-ts/testing';
import { agentRunPostgres } from '../fixtures/agent-run-postgres.ts';
import type { AgentRunRow } from '@setu-ts/common';
describe.skipIf(!process.env['AGENT_RUNS_PG_URL'])('agent run PostgreSQL store', () => {
  it('commits counters, fences stale holders and purges children through Drizzle', async () => {
    const h = await agentRunPostgres(process.env['AGENT_RUNS_PG_URL']!);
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
      ).rejects.toThrow();
      expect(await store.purge((await store.get('run'))!)).toBe(true);
    } finally {
      await h.dispose();
    }
  });
  it('lists runs by tenant and keyset and returns pending approvals with runs', async () => {
    const h = await agentRunPostgres(process.env['AGENT_RUNS_PG_URL']!);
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
      expect((await store.list({ tenantId: '', limit: 10 })).runs.map((r) => r.id)).toEqual(['e1']);
      expect(
        (await store.list({ tenantId: 't1', principalId: null, limit: 10 })).runs,
      ).toHaveLength(2);
      const approvals = h.database.getRepository<Record<string, unknown>>('AgentRunApproval');
      await approvals.create({
        id: 'ap2',
        runId: 'a2',
        tenantId: 't1',
        seq: 0,
        toolCallId: 'c',
        toolName: 't',
        input: {},
        status: 'pending',
        deadline: 5,
        decidedBy: null,
        decidedAt: null,
        reason: null,
        leaseVersion: 0,
      });
      await approvals.create({
        id: 'ap1',
        runId: 'a2',
        tenantId: 't1',
        seq: 0,
        toolCallId: 'c',
        toolName: 't',
        input: {},
        status: 'pending',
        deadline: 10,
        decidedBy: null,
        decidedAt: null,
        reason: null,
        leaseVersion: 0,
      });
      await approvals.create({
        id: 'past',
        runId: 'a2',
        tenantId: 't1',
        seq: 0,
        toolCallId: 'c',
        toolName: 't',
        input: {},
        status: 'pending',
        deadline: 4,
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
