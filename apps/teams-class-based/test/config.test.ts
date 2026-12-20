/**
 * The `TEAMS_*` configuration: a value the signed-values service would
 * refuse stops the application at startup, before the first invitation.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestApp } from '@setu-ts/testing';
import { createApp } from '../setu.config.ts';
import { parseTtlMs } from '../src/modules/config.ts';

// The development secrets (JWT and signing) the composition needs at start.
import './support/app.ts';

/** The values the configuration must refuse at startup. */
const REFUSED_TTLS: readonly string[] = ['', '0', '0s', '1.5', '401d', '500d', 'abc', '1h30m'];

/** The values the configuration must accept (the signer takes the NUMBER of
 * seconds the parser computes, so zero-padded bare integers work too). */
const ACCEPTED_TTLS: readonly string[] = ['48h', '30s', '1', '400d', '07', '0048'];

describe('the TEAMS_INVITE_TTL configuration', () => {
  const original = process.env['TEAMS_INVITE_TTL'];

  before(() => {
    process.env['TEAMS_INVITE_TTL'] = '48h';
  });

  after(() => {
    process.env['TEAMS_INVITE_TTL'] = original;
  });

  for (const ttl of REFUSED_TTLS) {
    it(`refuses '${ttl}' at startup`, async () => {
      process.env['TEAMS_INVITE_TTL'] = ttl;
      await assert.rejects(
        () => createTestApp({ app: createApp() }),
        /Configuration section "TEAMS_" validation failed/,
      );
    });
  }

  for (const ttl of ACCEPTED_TTLS) {
    it(`accepts '${ttl}'`, async () => {
      process.env['TEAMS_INVITE_TTL'] = ttl;
      const app = await createTestApp({ app: createApp() });
      await app.stop();
    });
  }

  it('parses lifetimes into whole milliseconds the row stores', () => {
    assert.equal(parseTtlMs('48h'), 48 * 3_600_000);
    assert.equal(parseTtlMs('30s'), 30_000);
    assert.equal(parseTtlMs('1'), 1_000);
    assert.equal(parseTtlMs('400d'), 400 * 24 * 3_600_000);
    // Zero-padded bare integers are 7 and 48 SECONDS — the signer is given
    // the number, so its stricter string grammar never sees them.
    assert.equal(parseTtlMs('07'), 7_000);
    assert.equal(parseTtlMs('0048'), 48_000);
    assert.throws(() => parseTtlMs(''));
    assert.throws(() => parseTtlMs('0'));
    assert.throws(() => parseTtlMs('0s'));
    assert.throws(() => parseTtlMs('1.5'));
    assert.throws(() => parseTtlMs('401d'));
  });
});

describe('the token lifetime the signer receives (round-3)', () => {
  it('signs a zero-padded TTL successfully — the signer gets the number of seconds', async () => {
    process.env['TEAMS_INVITE_TTL'] = '07';
    const support = await import('./support/app.ts');
    const { seedUser, signIn, call, invite, bearer } = support;
    const box = await support.startApp();
    try {
      await seedUser(box, 'ttl-owner-1', 'owner@acme.test');
      const ownerToken = await signIn(box, 'ttl-owner-1');
      const created = await call(box, 'POST', '/workspaces', {
        headers: bearer(ownerToken),
        body: { id: 'ttl', name: 'Ttl' },
      });
      assert.equal(created.statusCode, 201);
      await seedUser(box, 'ttl-1', 'seven@acme.test');
      const invited = await invite(box, ownerToken, 'seven@acme.test', 'viewer', 'ttl');
      assert.equal(invited.statusCode, 201);
      const invitedRow = await box.db
        .getRepository<Record<string, unknown>>('Invitation')
        .findAll({ where: { tenantId: 'ttl', email: 'seven@acme.test' } });
      assert.equal(invitedRow[0]?.status, 'pending');
    } finally {
      await box.app.stop();
      process.env['TEAMS_INVITE_TTL'] = '48h';
    }
  });
});
