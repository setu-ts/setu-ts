import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { AuditVerification } from '@setu-ts/audit-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';
import type { Note } from './src/modules/notes/notes.schemas.ts';
import { NOTES_ENTITY } from './src/modules/notes/notes.service.ts';
import { createApp } from './setu.config.ts';

/** A note as the routes return it, with the write-stamp fields added. */
interface StampedNote extends Note {
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The entity the audit plugin stores its rows under. */
const AUDIT_TABLE = 'audit_logs';

/**
 * Polls `probe` until it passes or the deadline passes. The audit rows land
 * inside the notes write's own transaction, so the wait is generous, not
 * load-bearing.
 */
async function waitFor(probe: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(10);
  }
}

describe('database example', () => {
  let app: IKernelApplication;

  before(async () => {
    app = createApp();
    await app.start();
  });

  after(async () => {
    await app.stop();
  });

  it('reads back a note it wrote', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/notes',
      body: { id: 'first', text: 'Write this note' },
    });
    assert.equal(created.statusCode, 201);

    const read = await app.inject({ method: 'GET', url: '/notes/first' });

    assert.equal(read.statusCode, 200);
    assert.equal(read.json<Note>().text, 'Write this note');
  });

  it('persists an update', async () => {
    const updated = await app.inject({
      method: 'PATCH',
      url: '/notes/first',
      body: { text: 'Read the updated note' },
    });
    assert.equal(updated.statusCode, 200);

    const reread = await app.inject({ method: 'GET', url: '/notes/first' });

    assert.equal(reread.json<Note>().text, 'Read the updated note');
  });

  it('answers 404 for a note that does not exist', async () => {
    const read = await app.inject({ method: 'GET', url: '/notes/missing' });
    const patched = await app.inject({
      method: 'PATCH',
      url: '/notes/missing',
      body: { text: 'x' },
    });

    assert.equal(read.statusCode, 404);
    assert.equal(patched.statusCode, 404);
  });

  it('discards the writes of a transaction that throws', async () => {
    const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const notes = database.getRepository<Note>(NOTES_ENTITY);
    const countBefore = await notes.count();

    await assert.rejects(
      database.transaction(async (unitOfWork) => {
        await unitOfWork.getRepository<Note>(NOTES_ENTITY).create({ id: 'rolled-back', text: '-' });
        throw new Error('roll back');
      }),
      /roll back/,
    );

    assert.equal(await notes.count(), countBefore);
  });

  it('answers 500 when a caught inner failure poisoned the outer transaction, and stores neither row', async () => {
    const rollback = await app.inject({
      method: 'POST',
      url: '/notes/rollback-check',
      body: { id: 'rollback-outer', innerId: 'rollback-inner', text: 'doomed either way' },
    });
    assert.equal(rollback.statusCode, 500);

    const outer = await app.inject({ method: 'GET', url: '/notes/rollback-outer' });
    const inner = await app.inject({ method: 'GET', url: '/notes/rollback-inner' });

    assert.equal(outer.statusCode, 404);
    assert.equal(inner.statusCode, 404);
  });

  it('refuses a note whose text marks it locked, and stores nothing', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/notes',
      body: { id: 'locked', text: 'locked: keep this text unchanged' },
    });
    assert.equal(created.statusCode, 500);

    const read = await app.inject({ method: 'GET', url: '/notes/locked' });

    assert.equal(read.statusCode, 404);
  });

  it('stamps createdAt on create, and an update refreshes updatedAt but not createdAt', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/notes',
      body: { id: 'stamped', text: 'Write this note' },
    });
    assert.equal(created.statusCode, 201);
    const createdNote = created.json<StampedNote>();
    // Both stamps come from one clock reading, so create sets them alike.
    assert.equal(createdNote.updatedAt, createdNote.createdAt);
    assert.notEqual(Date.parse(createdNote.createdAt), Number.NaN);

    // A timer never fires early, so this bounds the update's clock reading
    // strictly above the create's on every machine.
    await delay(20);

    const updated = await app.inject({
      method: 'PATCH',
      url: '/notes/stamped',
      body: { text: 'Read the updated note' },
    });
    assert.equal(updated.statusCode, 200);
    const updatedNote = updated.json<StampedNote>();

    assert.equal(updatedNote.createdAt, createdNote.createdAt);
    assert.notEqual(updatedNote.updatedAt, createdNote.updatedAt);
    assert.equal(Date.parse(updatedNote.updatedAt) > Date.parse(createdNote.createdAt), true);
  });

  it('verifies the recorded audit trail, and reports a stored row that was edited', async () => {
    const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const auditRows = database.getRepository<Record<string, unknown>>(AUDIT_TABLE);
    // The recorded rows land inside each notes write's transaction; wait for
    // the writes the smoke above committed.
    await waitFor(async () => (await auditRows.count()) > 0, 'the recorded audit rows');

    const verified = await app.inject({ method: 'GET', url: '/audit/verify' });
    assert.equal(verified.statusCode, 200);
    assert.deepEqual(verified.json<AuditVerification>(), { valid: true, failures: [] });

    // Tamper with one stored row: its body no longer matches its MAC.
    const rows = await auditRows.findAll();
    const victim = rows[0];
    assert.ok(victim, 'the audit table holds no row to tamper with');
    await auditRows.update(victim['id'] as string, { resource: 'tampered' });

    const afterTamper = await app.inject({ method: 'GET', url: '/audit/verify' });
    assert.equal(afterTamper.statusCode, 200);
    const report = afterTamper.json<AuditVerification>();
    assert.equal(report.valid, false);
    assert.equal(report.failures.length, 1);
    assert.equal(report.failures[0]?.reason, 'mac-mismatch');
    assert.equal(report.failures[0]?.id, victim['id']);
  });
});
