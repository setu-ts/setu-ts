/**
 * The example end to end over real HTTP: the app LISTENS on a free port, a
 * workspace is bootstrapped, a member is invited and joins through the mailed
 * link, and the escalation and last-owner rules refuse what they must.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import { createApp, TENANT_HEADER } from './setu.config.ts';
import type { MailInterceptor, MailMessage } from '@setu-ts/common';

// Development values, as in `.env.example`; set BEFORE createApp() because
// configuration and secrets snapshot the environment at startup.
process.env['JWT_SECRET'] = 'dev-only-teams-jwt-secret-0123456789abcdef';
process.env['SIGNING_SECRET'] = 'dev-only-teams-signing-secret-fedcba9876543210';
process.env['TEAMS_INVITE_TTL'] = '48h';
process.env['TEAMS_PUBLIC_URL'] = 'http://localhost:3000';
process.env['TEAMS_AUDIT_KEY'] = 'dev-only-teams-audit-key-0123456789abcdef';

/** The tenant the smoke drives. */
const TENANT = 'acme';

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
  options: { tenant?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {};
  if (options.tenant !== undefined) headers[TENANT_HEADER] = options.tenant;
  if (options.token !== undefined) headers['authorization'] = `Bearer ${options.token}`;
  const init: RequestInit =
    options.body === undefined
      ? { method, headers }
      : {
          method,
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(options.body),
        };
  const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
}

/** The port the app listens on, bound in `before` and read by `call`. */
let port = 0;

/** The app, its mail capture, and the services the smoke reads. */
let app: IKernelApplication;
const mails: MailMessage[] = [];

describe('teams example, end to end over HTTP', () => {
  before(async () => {
    port = await freePort();
    const capture: MailInterceptor = (message) => {
      mails.push(message);
      return message;
    };
    app = createApp(undefined, undefined, { interceptors: [capture] });
    await app.start({ port });
    const db = app.services.get(CAPABILITIES.DATABASE);
    const runtime = app.services.get(CAPABILITIES.RUNTIME);
    for (const [id, email] of [
      ['smoke-owner', 'owner@acme.test'],
      ['smoke-admin', 'admin@acme.test'],
      ['smoke-member', 'member@acme.test'],
    ] as const) {
      await db.getRepository('User').create({ id, email, createdAt: runtime.now() });
    }
  });

  after(async () => {
    await app.stop();
  });

  async function tokenFor(userId: string): Promise<string> {
    const jwt = app.services.get(CAPABILITIES.JWT);
    return await jwt.sign({ sub: userId }, { expiresIn: '1h' });
  }

  it('bootstraps a workspace, invites and joins through the mailed link', async () => {
    const ownerToken = await tokenFor('smoke-owner');
    const created = await call('POST', '/workspaces', {
      token: ownerToken,
      body: { id: TENANT, name: 'Acme' },
    });
    assert.equal(created.status, 201);

    const invited = await call('POST', '/invitations', {
      tenant: TENANT,
      token: ownerToken,
      body: { email: 'admin@acme.test', role: 'admin' },
    });
    assert.equal(invited.status, 201);

    const adminToken = await tokenFor('smoke-admin');
    const link = mails.at(-1)?.text ?? '';
    const query = new URL(/https?:\/\/\S+/.exec(link)?.[0] ?? '');
    const invitationId = query.searchParams.get('invitation');
    const token = query.searchParams.get('token');
    assert.ok(invitationId !== null && token !== null, 'the mail carries the accept link');
    const accepted = await call('POST', '/invitations/accept', {
      tenant: TENANT,
      token: adminToken,
      body: { invitationId, token },
    });
    assert.equal(accepted.status, 200);

    const members = await call('GET', '/members', { tenant: TENANT, token: ownerToken });
    assert.equal(members.status, 200);
    const listed = members.body as Array<{ userId: string; role: string }>;
    assert.equal(
      listed.some((row) => row.userId === 'smoke-admin' && row.role === 'admin'),
      true,
    );
  });

  it('refuses an escalation: an admin cannot define a role with billing:manage', async () => {
    const adminToken = await tokenFor('smoke-admin');
    const refused = await call('POST', '/roles/billing-clerk', {
      tenant: TENANT,
      token: adminToken,
      body: { permissions: ['billing:manage'] },
    });
    assert.equal(refused.status, 403);
  });

  it('refuses the last owner leaving', async () => {
    const ownerToken = await tokenFor('smoke-owner');
    const refused = await call('POST', '/members/me/leave', {
      tenant: TENANT,
      token: ownerToken,
    });
    assert.equal(refused.status, 409);
  });
});
