/**
 * Startup refusals and the pure configuration helpers: the application
 * refuses to start on a runtime without `createGuardedFetch`, the origins
 * list parses as exact origins, and a signature made with anything but the
 * Standard Webhooks grammar is refused before any row exists.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRuntimeServices } from '@setu-ts/runtime';
import {
  buildGuardedFetch,
  GuardedFetchUnavailableError,
} from '../src/plugins/webhooks-fetch.plugin.ts';
import { parseTrustedOrigins } from '../src/modules/config.ts';
import { verifySignature } from '../src/modules/receiver/receiver.service.ts';
import { secretOf } from './support/fakes.ts';

describe('startup', () => {
  it('refuses to start without a guarded fetch', () => {
    const runtime = createRuntimeServices();
    // The Workers shape: the factory member is absent, not a no-op.
    const { createGuardedFetch: _omitted, ...withoutFactory } = runtime;
    assert.throws(() => buildGuardedFetch(withoutFactory, []), GuardedFetchUnavailableError);
  });

  it('builds a guarded fetch when the runtime offers the factory', () => {
    const fetch = buildGuardedFetch(createRuntimeServices(), []);
    assert.equal(typeof fetch, 'function');
  });

  it('refuses a trusted origin that is not an exact origin', () => {
    assert.throws(
      () => buildGuardedFetch(createRuntimeServices(), ['http://127.0.0.1:1/path']),
      RangeError,
    );
  });
});

describe('configuration parsing', () => {
  it('parses WEBHOOKS_TRUSTED_ORIGINS into exact origins', () => {
    assert.deepEqual(parseTrustedOrigins(''), []);
    assert.deepEqual(parseTrustedOrigins('http://a:1, http://b:2'), ['http://a:1', 'http://b:2']);
    assert.deepEqual(parseTrustedOrigins(' , http://c:3 ,, '), ['http://c:3']);
  });
});

describe('signature verification', () => {
  const payload = new TextEncoder().encode('{"ok":true}');
  const headers = {
    'webhook-id': 'msg_1',
    'webhook-timestamp': String(Math.floor(Date.now() / 1_000)),
    'webhook-signature': 'v1,not-a-real-signature',
  };

  it('names the refusal when the signature does not verify', () => {
    assert.throws(
      () => verifySignature(secretOf('the-secret'), payload, headers),
      (error: unknown) => error instanceof Error && error.name === 'SignatureVerificationError',
    );
  });

  it('refuses a secret that is not a usable whsec_ value', () => {
    assert.throws(() => verifySignature('whsec_not-base64!!', payload, headers));
  });
});
