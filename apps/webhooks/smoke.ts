/**
 * The example end to end over real HTTP: the app LISTENS on a free port, a
 * delivery to its own receiver (a trusted origin) is verified and receipted,
 * and a delivery to the same server through an untrusted origin is refused by
 * the guarded fetch. Secret rotation keeps the receiver verifying inside the
 * rotation window, and redelivery meets the receiver's de-duplication.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';
import { Webhook } from 'standardwebhooks';
import { createApp, TENANT_HEADER } from './setu.config.ts';
import { RECEIPTS_ENTITY } from './src/modules/entities.ts';
import type { WebhookDelivery, WebhookReceipt } from './src/modules/entities.ts';

/** The tenant the smoke drives. */
const TENANT = 'acme';

/**
 * The receiver's configured secret for this run, and the field-encryption
 * key. Development values only (see `.env.example`); the smoke sets them
 * before `createApp()`, because configuration and secrets are read from the
 * environment at startup.
 */
const RECEIVER_SECRET = 'whsec_c21va2UtcmVjZWl2ZXItc2VjcmV0LXNtb2tlLXRlc3Q=';
const FIELD_KEY = 'dev-only-webhooks-field-key-0123456789abcdef';

/** The poll deadline for one bounded wait. */
const SETTLE_MS = 10_000;
/** How often a bounded poll re-reads. */
const POLL_EVERY_MS = 100;

/** Picks a free TCP port by binding a server to port 0 and closing it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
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
}

/** One HTTP request to the app under test; `port` is bound in `before`. */
async function call(
  method: string,
  path: string,
  options: { tenant?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.tenant !== undefined) headers[TENANT_HEADER] = options.tenant;
  let init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init = { ...init, body: JSON.stringify(options.body) };
  }
  const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
}

/** Reads a JSON body through its schema-shaped expectation (assert-guarded). */
function expectObject(body: unknown): Record<string, unknown> {
  assert.equal(typeof body, 'object');
  assert.notEqual(body, null);
  return body as Record<string, unknown>;
}

/** The port the app listens on, bound in `before` and read by `call`. */
let port = 0;

/** The payload of the replayed message the de-duplication check posts. */
const SMOKE_REPLAY_PAYLOAD = JSON.stringify({ id: 'msg_smoke_replay_1', ok: true });

/** Signature headers signed with the receiver's configured secret. */
function signedWebhookHeaders(webhookId: string, payload: string): Record<string, string> {
  const at = new Date();
  return {
    'content-type': 'application/json',
    'webhook-id': webhookId,
    'webhook-timestamp': String(Math.floor(at.getTime() / 1_000)),
    'webhook-signature': new Webhook(RECEIVER_SECRET).sign(webhookId, at, payload),
  };
}

describe('webhooks example, end to end over HTTP', () => {
  let app: IKernelApplication;

  before(async () => {
    port = await freePort();
    // Set BEFORE createApp(): config and secrets snapshot the environment at
    // startup. The only trusted origin is the app's own receiver address; the
    // `localhost` spelling of the same server is deliberately NOT trusted.
    process.env['WEBHOOKS_FIELD_KEY'] = FIELD_KEY;
    process.env['WEBHOOKS_RECEIVER_SECRET'] = RECEIVER_SECRET;
    process.env['WEBHOOKS_TRUSTED_ORIGINS'] = `http://127.0.0.1:${port}`;
    process.env['PORT'] = String(port);
    app = createApp();
    await app.start({ port });
  });

  after(async () => {
    await app.stop();
  });

  function runtime(): IRuntimeServices {
    return app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  }

  /**
   * Bounded wait: re-reads until `until` holds or the deadline passes, then
   * asserts — a stalled pipeline fails the smoke instead of hanging it.
   */
  async function settle(label: string, until: () => Promise<boolean>): Promise<void> {
    const deadline = runtime().now() + SETTLE_MS;
    for (;;) {
      if (await until()) return;
      if (runtime().now() > deadline) assert.fail(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, POLL_EVERY_MS));
    }
  }

  async function deliveries(): Promise<WebhookDelivery[]> {
    const response = await call('GET', '/deliveries', { tenant: TENANT });
    assert.equal(response.status, 200);
    return response.body as WebhookDelivery[];
  }

  function receiptsFor(webhookId: string): Promise<WebhookReceipt[]> {
    const store = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    return store.getRepository<WebhookReceipt>(RECEIPTS_ENTITY).findAll({ where: { webhookId } });
  }

  it('delivers through the trusted origin, refuses the untrusted one', async () => {
    // Endpoint A is registered with the receiver's configured secret: the
    // receiver verifies against the one secret its configuration holds, so
    // the endpoint that reaches it must sign with exactly that secret. (The
    // alternative — reconfiguring the receiver after learning a generated
    // secret — would need a second, admin-shaped API. Provisioning a shared
    // secret at registration is the honest one-step wiring, and it is what
    // `POST /endpoints` accepts `secret` for.)
    const createdA = await call('POST', '/endpoints', {
      tenant: TENANT,
      body: { url: `http://127.0.0.1:${port}/receiver`, secret: RECEIVER_SECRET },
    });
    assert.equal(createdA.status, 201);
    const endpointA = expectObject(createdA.body);
    assert.equal(endpointA['secret'], RECEIVER_SECRET);

    // Endpoint B: the same server, the untrusted spelling. No address is
    // checked here; the guard refuses it at send time.
    const createdB = await call('POST', '/endpoints', {
      tenant: TENANT,
      body: { url: `http://localhost:${port}/receiver` },
    });
    assert.equal(createdB.status, 201);
    const endpointB = expectObject(createdB.body);
    assert.ok(String(endpointB['secret']).startsWith('whsec_'));

    const order = await call('POST', '/orders', { tenant: TENANT, body: { total: 2_500 } });
    assert.equal(order.status, 201);
    const orderId = expectObject(order.body)['id'];
    assert.equal(typeof orderId, 'string');

    let rows: WebhookDelivery[] = [];
    await settle('both deliveries to settle', async () => {
      rows = await deliveries();
      return rows.length === 2 && rows.every((row) => row.status !== 'pending');
    });
    const delivered = rows.find((row) => row.endpointId === endpointA['id']);
    const refused = rows.find((row) => row.endpointId === endpointB['id']);
    assert.notEqual(delivered, undefined);
    assert.notEqual(refused, undefined);
    assert.equal(delivered?.status, 'delivered');
    assert.equal(delivered?.lastStatus, 204);
    assert.equal(delivered?.attempts, 0);

    // The guarded fetch refused B before any socket: permanent, no retry.
    assert.equal(refused?.status, 'refused');
    assert.equal(refused?.lastError, 'address');

    // A's receipt exists, exactly once, under the delivery's webhook id.
    const receipts = await receiptsFor(delivered?.webhookId ?? '');
    assert.equal(receipts.length, 1);

    // A second tenant sees none of this.
    const other = await call('GET', '/deliveries', { tenant: 'other' });
    assert.deepEqual(other.body, []);
  });

  it('keeps verifying across a secret rotation, inside the window', async () => {
    const beforeRotation = await deliveries();
    const delivered = beforeRotation.find((row) => row.status === 'delivered');
    assert.notEqual(delivered, undefined);
    const endpointId = delivered?.endpointId ?? '';

    const rotated = await call('POST', `/endpoints/${endpointId}/rotate`, { tenant: TENANT });
    assert.equal(rotated.status, 200);
    const newSecret = expectObject(rotated.body)['secret'] as string;
    assert.ok(newSecret.startsWith('whsec_'));
    assert.notEqual(newSecret, RECEIVER_SECRET);

    // The receiver still verifies with its configured secret: the endpoint
    // signs with it as the PREVIOUS secret for the rotation window.
    const order = await call('POST', '/orders', { tenant: TENANT, body: { total: 100 } });
    assert.equal(order.status, 201);
    const orderId = expectObject(order.body)['id'] as string;
    const changed = await call('PATCH', `/orders/${orderId}`, {
      tenant: TENANT,
      body: { total: 300 },
    });
    assert.equal(changed.status, 200);

    let newest: WebhookDelivery | undefined;
    await settle('the rotated delivery to settle', async () => {
      const rows = await deliveries();
      newest = rows.find((row) => row.endpointId === endpointId && row.id !== delivered?.id);
      return newest !== undefined && newest.status !== 'pending';
    });
    assert.equal(newest?.status, 'delivered');
    assert.equal(await receiptsFor(newest?.webhookId ?? '').then((rows) => rows.length), 1);
  });

  it('de-duplicates a replayed message and redelivers only settled deliveries', async () => {
    const rows = await deliveries();
    const delivered = rows.find((row) => row.status === 'delivered');
    const refused = rows.find((row) => row.status === 'refused');
    assert.notEqual(delivered, undefined);
    assert.notEqual(refused, undefined);

    // A delivered (or pending) delivery is not redeliverable: it answers 409,
    // and no second job is added — the message already has its chain.
    const redelivered = await call('POST', `/deliveries/${delivered?.id}/redeliver`, {
      tenant: TENANT,
    });
    assert.equal(redelivered.status, 409);

    // The receiver de-duplicates on webhook-id: the SAME signed message is
    // posted twice over real HTTP, both posts answer 204, and exactly one
    // receipt stands.
    const replayId = 'msg_smoke_replay_1';
    const replayHeaders = signedWebhookHeaders(replayId, SMOKE_REPLAY_PAYLOAD);
    for (const _ of [1, 2]) {
      const replay = await fetch(`http://127.0.0.1:${port}/receiver`, {
        method: 'POST',
        headers: replayHeaders,
        body: SMOKE_REPLAY_PAYLOAD,
      });
      assert.equal(replay.status, 204);
    }
    assert.equal((await receiptsFor(replayId)).length, 1);

    // Redelivery belongs to a SETTLED delivery: the refused one re-queues,
    // runs, and the guard refuses it again — permanently.
    const redeliverRefused = await call('POST', `/deliveries/${refused?.id}/redeliver`, {
      tenant: TENANT,
    });
    assert.equal(redeliverRefused.status, 200);
    const reset = expectObject(redeliverRefused.body);
    assert.equal(reset['webhookId'], refused?.webhookId);
    assert.equal(reset['status'], 'pending');
    assert.equal(reset['attempts'], 0);
    await settle('the redelivered refusal to settle', async () => {
      const after = await deliveries();
      const again = after.find((row) => row.id === refused?.id);
      return again !== undefined && again.status === 'refused';
    });
    const reRefused = (await deliveries()).find((row) => row.id === refused?.id);
    assert.equal(reRefused?.status, 'refused');
    assert.equal(reRefused?.lastError, 'address');
  });
});
