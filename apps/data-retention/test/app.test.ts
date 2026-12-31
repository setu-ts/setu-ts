import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseAuditStorage } from '@setu-ts/audit-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices, IScheduler } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createTestApp } from '@setu-ts/testing';
import { createApp } from '../setu.config.ts';
import { databaseAuditClient } from '../src/audit-db-client.ts';
import {
  RetentionPurge,
  retentionCapabilities,
  retentionDependencies,
} from '../src/modules/verifications/verifications.retention.ts';

describe('application composition', () => {
  it('serves its health endpoint', async () => {
    const app = await createTestApp({ app: createApp() });
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });
      assert.equal(response.statusCode, 200);
    } finally {
      await app.stop();
    }
  });

  it('schedules the purge for the next 03:00 on Berlin wall-clock time', async () => {
    const app = await createTestApp({ app: createApp() });
    try {
      const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
      const next = await scheduler.getNextRun('purge');
      // Read back without the scheduler: Berlin's own reading of that instant.
      const berlin = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Berlin',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
      assert.equal(berlin.format(next), '03:00');
      assert.ok(next > Date.now() && next <= Date.now() + 25 * 3_600_000);
    } finally {
      await app.stop();
    }
  });

  it('keeps the audit trail in its own database, hold changes and purge runs alike', async () => {
    const app = await createTestApp({ app: createApp() });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/verifications',
        body: { documents: [{ name: 'passport.txt', text: 'MRZ line 1' }] },
      });
      const { id } = created.json<{ id: string }>();
      const hold = await app.inject({
        method: 'PUT',
        url: `/verifications/${id}/hold`,
        body: { legalHold: true },
      });
      assert.equal(hold.statusCode, 200);
      const now = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME).now();
      await new RetentionPurge(retentionDependencies(retentionCapabilities(app.services))).run(now);

      // Read back the way an owner would, through the plugin's own storage
      // class over the same client and table.
      const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const trail = await new DatabaseAuditStorage({
        client: databaseAuditClient(() => database),
        table: 'audit_logs',
      }).query();
      assert.deepEqual(
        trail.map((entry) => {
          const { requestId, ...metadata } = entry.metadata ?? {};
          // Only the hold came from a request.
          assert.equal(
            typeof requestId,
            entry.action === 'verification.hold' ? 'string' : 'undefined',
          );
          return [entry.action, entry.resourceId, entry.result, metadata];
        }),
        [
          // Written through the hold's transaction.
          ['verification.hold', id, 'success', { version: 1 }],
          // Written without one, through the client's insert.
          [
            'retention.purge',
            undefined,
            'success',
            {
              cutoff: new Date(now - 30 * 86_400_000).toISOString(),
              recordsDeleted: 0,
              filesDeleted: 0,
              heldKept: 0,
              failures: 0,
              conflicts: 0,
              capped: false,
              aborted: false,
            },
          ],
        ],
      );
    } finally {
      await app.stop();
    }
  });

  for (const days of ['0', '36501']) {
    it(`refuses to start with RETENTION_DAYS=${days}`, async () => {
      const original = process.env['RETENTION_DAYS'];
      process.env['RETENTION_DAYS'] = days;
      try {
        await assert.rejects(
          createTestApp({ app: createApp() }),
          /Configuration section "RETENTION_" validation failed/,
        );
      } finally {
        if (original === undefined) delete process.env['RETENTION_DAYS'];
        else process.env['RETENTION_DAYS'] = original;
      }
    });
  }
});
