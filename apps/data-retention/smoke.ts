/**
 * The example end to end: verifications are created and put on hold over
 * HTTP, the purge runs as the nightly job would (31 days later), and HTTP
 * then shows what was deleted and what was kept.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices, IStorage } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import { createTestApp } from '@setu-ts/testing';
import { createApp } from './setu.config.ts';
import {
  RetentionPurge,
  retentionCapabilities,
  retentionDependencies,
} from './src/modules/verifications/verifications.retention.ts';
import { VerificationResponse } from './src/modules/verifications/verifications.schemas.ts';

describe('data-retention example', () => {
  let app: IKernelApplication;

  before(async () => {
    app = await createTestApp({ app: createApp() });
  });

  after(async () => {
    await app.stop();
  });

  async function create(): Promise<VerificationResponse> {
    const response = await app.inject({
      method: 'POST',
      url: '/verifications',
      body: {
        documents: [
          { name: 'passport.txt', text: 'MRZ line 1' },
          { name: 'selfie.txt', text: 'liveness check' },
        ],
      },
    });
    assert.equal(response.statusCode, 201);
    return VerificationResponse.parse(response.json<unknown>());
  }

  it('purges what has expired and keeps what is on hold', async () => {
    const expired = await create();
    const held = await create();
    const hold = await app.inject({
      method: 'PUT',
      url: `/verifications/${held.id}/hold`,
      body: { legalHold: true },
    });
    assert.equal(hold.statusCode, 200);

    const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
    for (const path of expired.files) assert.equal(await storage.exists(path), true);

    // As the nightly job would, 31 days after the records were created.
    const now = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME).now();
    const purge = new RetentionPurge(retentionDependencies(retentionCapabilities(app.services)));
    const report = await purge.run(now + 31 * 86_400_000);
    assert.equal(report.recordsDeleted, 1);
    assert.equal(report.filesDeleted, 2);
    assert.equal(report.heldKept, 1);

    const gone = await app.inject({ method: 'GET', url: `/verifications/${expired.id}` });
    assert.equal(gone.statusCode, 404);
    for (const path of expired.files) assert.equal(await storage.exists(path), false);
    const kept = await app.inject({ method: 'GET', url: `/verifications/${held.id}` });
    assert.equal(kept.statusCode, 200);
    assert.equal(VerificationResponse.parse(kept.json<unknown>()).legalHold, true);
  });

  it('refuses an unsafe file name', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/verifications',
      body: { documents: [{ name: '../escape', text: 'x' }] },
    });
    assert.equal(response.statusCode, 400);
  });
});
