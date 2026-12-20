import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';
import type { Note } from './src/modules/notes/notes.service.ts';
import { createApp, TENANT_HEADER } from './setu.config.ts';

/** Reads one tenant's whole note list. */
async function listNotes(app: IKernelApplication, tenant: string): Promise<Note[]> {
  const response = await app.inject({
    method: 'GET',
    url: '/notes',
    headers: { [TENANT_HEADER]: tenant },
  });
  assert.equal(response.statusCode, 200);
  return response.json<Note[]>();
}

/** The texts of a note list, in stored order. */
function titles(notes: readonly Note[]): string[] {
  return notes.map((note) => note.text);
}

describe('multi-tenant example', () => {
  let app: IKernelApplication;

  before(async () => {
    app = createApp();
    await app.start();
  });

  after(async () => {
    await app.stop();
  });

  it("keeps one tenant's writes invisible to another", async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/notes',
      headers: { [TENANT_HEADER]: 'acme' },
      body: { text: 'only Acme can read this' },
    });
    assert.equal(created.statusCode, 201);

    const acme = await app.inject({
      method: 'GET',
      url: '/notes',
      headers: { [TENANT_HEADER]: 'acme' },
    });
    const globex = await app.inject({
      method: 'GET',
      url: '/notes',
      headers: { [TENANT_HEADER]: 'globex' },
    });

    assert.equal(acme.json<unknown[]>().length, 1);
    assert.equal(globex.json<unknown[]>().length, 0);
  });

  it('serves each tenant from its own database, so each reads only its own writes', async () => {
    const acmeBefore = await listNotes(app, 'acme');
    const globexBefore = await listNotes(app, 'globex');

    const acmeWrite = await app.inject({
      method: 'POST',
      url: '/notes',
      headers: { [TENANT_HEADER]: 'acme' },
      body: { text: 'Acme note' },
    });
    const globexWrite = await app.inject({
      method: 'POST',
      url: '/notes',
      headers: { [TENANT_HEADER]: 'globex' },
      body: { text: 'Globex note' },
    });
    assert.equal(acmeWrite.statusCode, 201);
    assert.equal(globexWrite.statusCode, 201);

    const acmeAfter = await listNotes(app, 'acme');
    const globexAfter = await listNotes(app, 'globex');

    // Each tenant's list grew by its own write alone: the rows live in the
    // tenant's own database, so no other tenant's write can appear in it.
    assert.deepEqual(titles(acmeAfter), [...titles(acmeBefore), 'Acme note']);
    assert.deepEqual(titles(globexAfter), [...titles(globexBefore), 'Globex note']);

    // Only the per-tenant arm satisfies this: the tenants wrote into their own
    // databases, so the shared default database holds none of their rows.
    const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    assert.equal(await database.getRepository<Note>('notes').count(), 0);
  });

  it('refuses a tenant that is not listed, and creates nothing for it', async () => {
    const refused = await app.inject({
      method: 'POST',
      url: '/notes',
      headers: { [TENANT_HEADER]: 'initech' },
      body: { text: 'this tenant does not exist' },
    });
    assert.equal(refused.statusCode, 404);
    assert.deepEqual(refused.json(), {
      error: 'Unknown Tenant',
      detail: 'The request names a tenant that does not exist',
    });

    const read = await app.inject({
      method: 'GET',
      url: '/notes',
      headers: { [TENANT_HEADER]: 'initech' },
    });
    assert.equal(read.statusCode, 404);
  });
});
