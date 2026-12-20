/**
 * The receiver over the composed application: a bad signature is refused
 * before anything is recorded, a good one is receipted exactly once, a
 * replayed `webhook-id` is acknowledged without a second receipt — and
 * concurrent copies of one message de-duplicate through the tier-C record,
 * whatever the store's latency.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import type { IPlugin } from '@setu-ts/common';
import type { ITransactionalIdempotencyStore } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';
import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { createTestApp, inject } from '@setu-ts/testing';
import { createApp, createPlugins } from '../setu.config.ts';
import { Webhook } from 'standardwebhooks';
import { RECEIPTS_ENTITY } from '../src/modules/entities.ts';
import { registerModules } from '../src/modules/index.ts';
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

/** The receipts one app holds under `webhookId`, through its own store. */
function receiptsFor(app: IKernelApplication, webhookId: string): Promise<WebhookReceipt[]> {
  const store = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  return store.getRepository<WebhookReceipt>(RECEIPTS_ENTITY).findAll({ where: { webhookId } });
}

describe('the receiver', () => {
  let app: IKernelApplication;

  before(async () => {
    app = await createTestApp({ app: createApp() });
  });

  after(async () => {
    await app.stop();
  });

  it('answers 401 on a bad signature, without recording anything', async () => {
    const headers = signedHeaders('msg_bad_1', PAYLOAD);
    const response = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: { ...headers, 'webhook-signature': 'v1,AAAA' },
      body: PAYLOAD,
    });
    assert.equal(response.statusCode, 401);
    assert.equal((await receiptsFor(app, 'msg_bad_1')).length, 0);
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
    assert.equal((await receiptsFor(app, 'msg_dup_1')).length, 1);
    // The replay: same bytes, same signature headers, no new receipt.
    const replay = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: signedHeaders('msg_dup_1', PAYLOAD),
      body: PAYLOAD,
    });
    assert.equal(replay.statusCode, 204);
    assert.equal((await receiptsFor(app, 'msg_dup_1')).length, 1);
    // A different webhook id is a different message: it gets its own receipt.
    const other = await inject(app, {
      method: 'POST',
      url: '/receiver',
      headers: signedHeaders('msg_dup_2', PAYLOAD),
      body: PAYLOAD,
    });
    assert.equal(other.statusCode, 204);
    assert.equal((await receiptsFor(app, 'msg_dup_2')).length, 1);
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
    assert.equal((await receiptsFor(app, 'msg_wrong_key_1')).length, 0);
  });

  it('refuses to start on a receiver secret the signing library rejects', async () => {
    const original = process.env['WEBHOOKS_RECEIVER_SECRET'];
    // 43 unpadded base64 characters: 32 bytes decoded, so the grammar and the
    // length floor pass — the signing library's decoder is what refuses it,
    // and config validation must stop the app before it serves.
    process.env['WEBHOOKS_RECEIVER_SECRET'] = 'whsec_Y2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2M';
    try {
      await assert.rejects(
        createTestApp({ app: createApp() }),
        /Configuration section "WEBHOOKS_" validation failed/,
      );
    } finally {
      if (original === undefined) delete process.env['WEBHOOKS_RECEIVER_SECRET'];
      else process.env['WEBHOOKS_RECEIVER_SECRET'] = original;
    }
  });
});

describe('the receiver body bound', () => {
  let app: IKernelApplication;
  let port = 0;

  before(async () => {
    port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address === null || typeof address === 'string') {
          server.close(() => reject(new Error('no port from the probing server')));
          return;
        }
        server.close(() => resolve(address.port));
      });
    });
    app = createApp();
    await app.start({ port });
  });

  after(async () => {
    await app.stop();
  });

  it('answers 413 for a 2 MiB body before the handler verifies', async () => {
    // Signed headers: if the handler got past its bounded read it would
    // verify and answer 204, so a 413 proves the bound refused the body
    // before the handler could act on it.
    const webhookId = 'msg_too_big_1';
    const at = new Date();
    const response = await fetch(`http://127.0.0.1:${port}/receiver`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': String(Math.floor(at.getTime() / 1_000)),
        'webhook-signature': new Webhook(RECEIVER_SECRET).sign(webhookId, at, PAYLOAD),
      },
      body: new Uint8Array(2 * 1024 * 1024),
    });
    assert.equal(response.status, 413);
    assert.equal((await receiptsFor(app, webhookId)).length, 0);
  });
});

/** Wraps every store call with `delayMs` of latency, like a real backend. */
function withLatency(
  store: ITransactionalIdempotencyStore,
  delayMs: number,
): ITransactionalIdempotencyStore {
  const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, delayMs));
  return {
    find: async (id) => {
      await pause();
      return store.find(id);
    },
    run: async (claim, work) => {
      await pause();
      return store.run(claim, async (scope) => {
        await pause();
        return work(scope);
      });
    },
    purge: async (before, limit) => {
      await pause();
      return store.purge(before, limit);
    },
    verify: async () => {
      await pause();
      return store.verify();
    },
  };
}

/** The idempotency plugin over the real store, every call delayed. */
function latencyIdempotencyPlugin(delayMs: number): IPlugin {
  return IdempotencyPlugin({
    transactional: {
      store: (services: IServiceRegistry) =>
        withLatency(createDatabaseIdempotencyStore()(services), delayMs),
    },
  });
}

describe('the receiver de-duplicates concurrent copies', () => {
  /** Twenty copies of one signed message, fired together. */
  async function postRace(app: IKernelApplication, webhookId: string): Promise<number[]> {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        inject(app, {
          method: 'POST',
          url: '/receiver',
          headers: signedHeaders(webhookId, PAYLOAD),
          body: PAYLOAD,
        }),
      ),
    );
    return responses.map((response) => response.statusCode);
  }

  it('20 concurrent copies over the composed app keep one receipt, all 2xx', async () => {
    const app = await createTestApp({ app: createApp() });
    try {
      const statuses = await postRace(app, 'msg_race_plain_1');
      assert.deepEqual(
        statuses.filter((status) => status < 200 || status >= 300),
        [],
      );
      assert.equal((await receiptsFor(app, 'msg_race_plain_1')).length, 1);
    } finally {
      await app.stop();
    }
  });

  it('a store that adds latency per call does not change that', async () => {
    const composed = createApplication({
      plugins: [...createPlugins({ idempotency: latencyIdempotencyPlugin(5) })],
    });
    registerModules(composed.router, composed.services);
    await composed.start();
    try {
      const statuses = await postRace(composed, 'msg_race_latency_1');
      assert.deepEqual(
        statuses.filter((status) => status < 200 || status >= 300),
        [],
      );
      assert.equal((await receiptsFor(composed, 'msg_race_latency_1')).length, 1);
    } finally {
      await composed.stop();
    }
  });

  it('a replay with the same id but different bytes is refused 422', async () => {
    const app = await createTestApp({ app: createApp() });
    try {
      assert.equal(
        (
          await inject(app, {
            method: 'POST',
            url: '/receiver',
            headers: signedHeaders('msg_race_fp_1', PAYLOAD),
            body: PAYLOAD,
          })
        ).statusCode,
        204,
      );
      const tampered = `${PAYLOAD} `;
      const tamperedResponse = await inject(app, {
        method: 'POST',
        url: '/receiver',
        headers: signedHeaders('msg_race_fp_1', tampered),
        body: tampered,
      });
      assert.equal(tamperedResponse.statusCode, 422);
      assert.equal((await receiptsFor(app, 'msg_race_fp_1')).length, 1);
    } finally {
      await app.stop();
    }
  });

  it('refuses a webhook-id outside the key grammar with 400', async () => {
    const app = await createTestApp({ app: createApp() });
    try {
      const headers = signedHeaders('msg with "quote"', PAYLOAD);
      const response = await inject(app, {
        method: 'POST',
        url: '/receiver',
        headers,
        body: PAYLOAD,
      });
      assert.equal(response.statusCode, 400);
    } finally {
      await app.stop();
    }
  });
});
