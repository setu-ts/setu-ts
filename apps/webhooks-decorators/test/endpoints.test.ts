/**
 * The endpoint routes over the composed application: `ftp://` is refused at
 * registration, the listing never shows a secret, and the store holds the
 * secret columns as ciphertext while the repository reads plaintext.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { DatabaseService, MemoryAdapter } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createTestApp, inject } from '@setu-ts/testing';
import { createRuntimeServices } from '@setu-ts/runtime';
import { createApp, createPlugins, TENANT_HEADER } from '../setu.config.ts';
import { ENDPOINTS_ENTITY } from '../src/modules/entities.ts';
import {
  SECRET_MIN_BYTES,
  decodedSecretBytes,
  isUsableWebhookSecret,
} from '../src/modules/config.ts';
import { generateSecret } from '../src/modules/endpoints/endpoints.service.ts';
import { registerModules } from '../src/modules/index.ts';

// Development values, as in `.env.example`, set before createApp() runs.
process.env['WEBHOOKS_FIELD_KEY'] = 'dev-only-webhooks-field-key-0123456789abcdef';
process.env['WEBHOOKS_RECEIVER_SECRET'] = 'whsec_c21va2UtcmVjZWl2ZXItc2VjcmV0LXNtb2tlLXRlc3Q=';
process.env['WEBHOOKS_TRUSTED_ORIGINS'] = '';

const TENANT = 'acme';

describe('the endpoint routes', () => {
  let app: IKernelApplication;

  before(async () => {
    app = await createTestApp({ app: createApp() });
  });

  after(async () => {
    await app.stop();
  });

  it('refuses ftp:// at registration', async () => {
    const response = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: { url: 'ftp://example.com/hook' },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.body ?? '', /http: or https:/);
  });

  it('refuses a URL that is not absolute at registration', async () => {
    const response = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: { url: 'not a url' },
    });
    assert.equal(response.statusCode, 400);
  });

  it('refuses a pre-shared secret the signing library rejects', async () => {
    // 43 UNPADDED base64 characters: 32 bytes decoded, so it passes the
    // grammar and the length floor, and the refusal comes from the signing
    // library itself (it requires canonical padding).
    const response = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: {
        url: 'https://hooks.example.com/x',
        secret: 'whsec_Y2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2M',
      },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.body ?? '', /standardwebhooks library accepts/);
  });

  it('refuses a pre-shared secret whose key is shorter than 32 bytes', async () => {
    // 32 base64 characters = 24 decoded bytes, under the 32-byte floor.
    const response = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: {
        url: 'https://hooks.example.com/short',
        secret: 'whsec_YmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJi',
      },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.body ?? '', /decoding to at least 32 bytes/);
  });

  it('accepts a pre-shared secret whose key is exactly 32 bytes', async () => {
    const response = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: {
        url: 'https://hooks.example.com/full',
        secret: 'whsec_Y2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2M=',
      },
    });
    assert.equal(response.statusCode, 201);
    assert.equal(
      response.json<{ secret: string }>().secret,
      'whsec_Y2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2M=',
    );
  });

  it('never contains a secret in the listing', async () => {
    const created = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: { url: 'https://hooks.example.com/ship' },
    });
    assert.equal(created.statusCode, 201);
    const createdId = created.json<{ id: string }>().id;
    const secret = created.json<{ secret: string }>().secret;
    assert.ok(secret.startsWith('whsec_'));

    const list = await inject(app, {
      method: 'GET',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
    });
    assert.equal(list.statusCode, 200);
    const endpoints = list.json<Array<Record<string, unknown>>>();
    // The tenant's own rows, whatever earlier tests in this suite created.
    const own = endpoints.filter((row) => row['id'] === createdId);
    assert.equal(own.length, 1);
    for (const key of ['secret', 'previousSecret']) {
      assert.equal(Object.hasOwn(own[0] ?? {}, key), false);
    }
    // And the wire body carries neither the secret nor its ciphertext —
    // for this endpoint or any other.
    const wire = list.body ?? '';
    assert.equal(wire.includes(secret), false);
    assert.equal(wire.includes('sfe1:'), false);
    // Another tenant sees nothing at all.
    const other = await inject(app, {
      method: 'GET',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: 'other' },
    });
    assert.deepEqual(other.json<Array<unknown>>(), []);
  });
});

describe('the endpoint secret store', () => {
  let app: IKernelApplication;
  let adapter: MemoryAdapter;
  let endpointId: string;
  let firstSecret: string;

  before(async () => {
    // The same plugins as the composition root, over an adapter the test
    // holds, so the RAW rows are readable the way the field-encryption tests
    // read them: through a second DatabaseService with no encryption view.
    adapter = new MemoryAdapter();
    const composed = createApplication({ plugins: [...createPlugins({ adapter })] });
    app = composed;
    // The decorated routes come from DecoratorPlugin inside createPlugins; the
    // registrar call (no function controllers here) mirrors the composition root.
    registerModules(composed.router, composed.services);
    await composed.start();
  });

  after(async () => {
    await app.stop();
  });

  it('holds ciphertext in the store and plaintext through the repository', async () => {
    const created = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: { url: 'https://hooks.example.com/sealed' },
    });
    assert.equal(created.statusCode, 201);
    endpointId = created.json<{ id: string }>().id;
    firstSecret = created.json<{ secret: string }>().secret;

    // The raw row: both secret columns are `sfe1:` ciphertext, and neither
    // the plaintext nor any slice of it is anywhere in the row.
    const raw = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'memory',
    );
    const stored = (await raw
      .getRepository<Record<string, unknown>>(ENDPOINTS_ENTITY)
      .findById(endpointId)) as Record<string, unknown>;
    assert.match(String(stored['secret']), /^sfe1:v1:/);
    // Even the empty `previousSecret` is sealed (only null/undefined stay raw).
    assert.match(String(stored['previousSecret']), /^sfe1:v1:/);
    assert.equal(JSON.stringify(stored).includes(firstSecret), false);

    // The same row through the repository: plaintext.
    const store = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const readable = await store
      .getRepository<{ secret: string; previousSecret: string }>(ENDPOINTS_ENTITY)
      .findById(endpointId);
    assert.equal(readable?.secret, firstSecret);
    assert.equal(readable?.previousSecret, '');
  });

  it('seals the rotated-in secret too, keeping the old one encrypted', async () => {
    const rotated = await inject(app, {
      method: 'POST',
      url: `/endpoints/${endpointId}/rotate`,
      headers: { [TENANT_HEADER]: TENANT },
    });
    assert.equal(rotated.statusCode, 200);
    const newSecret = rotated.json<{ secret: string }>().secret;
    assert.notEqual(newSecret, firstSecret);

    const raw = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'memory',
    );
    const stored = (await raw
      .getRepository<Record<string, unknown>>(ENDPOINTS_ENTITY)
      .findById(endpointId)) as Record<string, unknown>;
    assert.match(String(stored['secret']), /^sfe1:v1:/);
    assert.match(String(stored['previousSecret']), /^sfe1:v1:/);
    const rowText = JSON.stringify(stored);
    assert.equal(rowText.includes(newSecret), false);
    assert.equal(rowText.includes(firstSecret), false);

    const store = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const readable = await store
      .getRepository<{ secret: string; previousSecret: string }>(ENDPOINTS_ENTITY)
      .findById(endpointId);
    assert.equal(readable?.secret, newSecret);
    assert.equal(readable?.previousSecret, firstSecret);
  });
});

describe('the generated endpoint secrets', () => {
  it('decodes to the 32-byte floor every accepted secret must meet', () => {
    const secret = generateSecret(createRuntimeServices());
    assert.ok(secret.startsWith('whsec_'));
    assert.equal(decodedSecretBytes(secret), SECRET_MIN_BYTES);
    // And the generator's own grammar passes the one shared check.
    assert.equal(isUsableWebhookSecret(secret), true);
  });
});

describe('endpoint rotation conflicts', () => {
  let app: IKernelApplication;

  before(async () => {
    app = await createTestApp({ app: createApp() });
  });

  after(async () => {
    await app.stop();
  });

  async function register(url: string): Promise<string> {
    const created = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: { url },
    });
    assert.equal(created.statusCode, 201);
    return created.json<{ id: string }>().id;
  }

  it('refuses a second rotation inside the 24 h window with 409', async () => {
    const id = await register('https://hooks.example.com/rotate-once');
    assert.equal(
      (
        await inject(app, {
          method: 'POST',
          url: `/endpoints/${id}/rotate`,
          headers: { [TENANT_HEADER]: TENANT },
        })
      ).statusCode,
      200,
    );
    const second = await inject(app, {
      method: 'POST',
      url: `/endpoints/${id}/rotate`,
      headers: { [TENANT_HEADER]: TENANT },
    });
    assert.equal(second.statusCode, 409);
    assert.match(second.body ?? '', /rotation window/);
  });

  it('lets exactly one of two concurrent rotations through', async () => {
    const id = await register('https://hooks.example.com/rotate-race');
    const [first, second] = await Promise.all([
      inject(app, {
        method: 'POST',
        url: `/endpoints/${id}/rotate`,
        headers: { [TENANT_HEADER]: TENANT },
      }),
      inject(app, {
        method: 'POST',
        url: `/endpoints/${id}/rotate`,
        headers: { [TENANT_HEADER]: TENANT },
      }),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    // Both read the same row; the window check lets exactly one write win.
    assert.deepEqual(statuses, [200, 409]);
  });
});
