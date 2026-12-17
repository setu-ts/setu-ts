/**
 * The receiver over the composed application: a bad signature is refused
 * before anything is recorded, a good one is receipted exactly once, and a
 * replayed `webhook-id` is acknowledged without a second receipt.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createTestApp, inject } from '@setu-ts/testing';
import type { IKernelApplication } from '@setu-ts/kernel';
import { Webhook } from 'standardwebhooks';
import { createApp } from '../setu.config.ts';
import { RECEIPTS_ENTITY } from '../src/modules/entities.ts';
import type { WebhookReceipt } from '../src/modules/entities.ts';

// Set before createApp() runs in `before`: config and secrets snapshot the
// environment at startup. Development values, as in `.env.example`.
process.env['WEBHOOKS_FIELD_KEY'] = 'dev-only-webhooks-field-key-0123456789abcdef';
process.env['WEBHOOKS_RECEIVER_SECRET'] = 'whsec_c21va2UtcmVjZWl2ZXItc2VjcmV0LXNtb2tlLXRlc3Q=';

/** The payload bytes one signed delivery carries. */
const PAYLOAD = JSON.stringify({ id: 'msg_test_1', type: 'order.changed', data: { ok: true } });

/** The receiver secret the tests verify against. */
const RECEIVER_SECRET = process.env['WEBHOOKS_RECEIVER_SECRET'] ?? '';

/** Signature headers for `webhookId`, signed with `secret` over `payload`. */
function signedHeaders(
  webhookId: string,
  payload: string,
  secret: string = RECEIVER_SECRET,
): Record<string, string> {
  const at = new Date();
  return {
    'content-type': 'application/json',
    'webhook-id': webhookId,
    'webhook-timestamp': String(Math.floor(at.getTime() / 1_000)),
    'webhook-signature': new Webhook(secret).sign(webhookId, at, payload),
  };
}

describe('the receiver', () => {
  let app: IKernelApplication;

  before(async () => {
    app = await createTestApp({ app: createApp() });
  });

  after(async () => {
    await app.stop();
  });

  function receiptsFor(webhookId: string): Promise<WebhookReceipt[]> {
    const store = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    return store.getRepository<WebhookReceipt>(RECEIPTS_ENTITY).findAll({ where: { webhookId } });
  }
  it('answers 401 on a bad signature, without recording anything', async () => {
    const headers = signedHeaders('msg_bad_1', PAYLOAD);
    const response = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: { ...headers, 'webhook-signature': 'v1,AAAA' },
      body: PAYLOAD,
    });
    assert.equal(response.statusCode, 401);
    assert.equal((await receiptsFor('msg_bad_1')).length, 0);
  });

  it('answers 401 when a signature header is missing', async () => {
    const headers = signedHeaders('msg_missing_1', PAYLOAD);
    const { 'webhook-signature': _dropped, ...withoutSignature } = headers;
    const response = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: withoutSignature,
      body: PAYLOAD,
    });
    assert.equal(response.statusCode, 401);
  });

  it('answers 204 once and de-duplicates a replayed webhook-id', async () => {
    const first = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: signedHeaders('msg_dup_1', PAYLOAD),
      body: PAYLOAD,
    });
    assert.equal(first.statusCode, 204);
    assert.equal((await receiptsFor('msg_dup_1')).length, 1);
    // The replay: same bytes, same signature headers, no new receipt.
    const replay = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: signedHeaders('msg_dup_1', PAYLOAD),
      body: PAYLOAD,
    });
    assert.equal(replay.statusCode, 204);
    assert.equal((await receiptsFor('msg_dup_1')).length, 1);
    // A different webhook id is a different message: it gets its own receipt.
    const other = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: signedHeaders('msg_dup_2', PAYLOAD),
      body: PAYLOAD,
    });
    assert.equal(other.statusCode, 204);
    assert.equal((await receiptsFor('msg_dup_2')).length, 1);
  });

  it('refuses a signature made with another secret', async () => {
    const otherSecret = 'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const response = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: signedHeaders('msg_wrong_key_1', PAYLOAD, otherSecret),
      body: PAYLOAD,
    });
    assert.equal(response.statusCode, 401);
    assert.equal((await receiptsFor('msg_wrong_key_1')).length, 0);
  });
});
