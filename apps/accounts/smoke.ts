/**
 * The example end to end over HTTP: sign up, sign in with and without the
 * remember box, reset a password from the mailed link, verify an address,
 * mint and abuse a signed file link, rotate a refresh token across a reset,
 * suppress a mail, and verify the audit trail before and after an edit.
 *
 * Links are read from the log mail provider's messages in-process; nothing is
 * printed.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CAPABILITIES } from '@setu-ts/common';
import type { MailEvent } from '@setu-ts/common';
import type { IKernelApplication, InjectResponse } from '@setu-ts/kernel';
import { createRuntimeServices } from '@setu-ts/runtime';
import {
  CredentialsFileError,
  generateCredentialsKey,
  sealCredentials,
} from '@setu-ts/secrets-plugin';
import type { OutgoingMail } from '@setu-ts/mail-plugin';
import { createTestApp } from '@setu-ts/testing';
import { createApp } from './setu.config.ts';
import { SUPPRESSED_ADDRESS } from './src/mail/suppression.interceptor.ts';
import { AUDIT_TABLE } from './src/audit/verify.ts';

/** The variable the credentials-file provider reads its key from. */
const KEY_NAME = 'SETU_CREDENTIALS_KEY';
/** The password every smoke account starts with. */
const PASSWORD = 'correct horse battery staple';
/** Bounded polling: 150 attempts 20 ms apart, so at most 3 seconds per wait. */
const POLL_INTERVAL_MS = 20;
const POLL_ATTEMPTS = 150;

/** The four base64url parts of a signed value. */
const SIGNED_VALUE = /sv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;

describe('accounts example', () => {
  let app: IKernelApplication;
  let scratch: string;
  let credentialsPath: string;
  let credentialsKey: string;
  let mails: OutgoingMail[];
  let events: MailEvent[];
  let unsubscribe: (() => void) | undefined;

  before(async () => {
    const runtime = createRuntimeServices();
    scratch = await mkdtemp(join(tmpdir(), 'setu-accounts-'));
    credentialsPath = join(scratch, 'credentials.json');
    credentialsKey = generateCredentialsKey(runtime);
    // The same envelope `setu credentials init` writes, sealed in-process with
    // a key this smoke keeps only in the environment.
    await writeFile(
      credentialsPath,
      await sealCredentials(
        runtime.subtle,
        credentialsKey,
        {
          JWT_SECRET: 'accounts-example-jwt-secret-at-least-32-bytes',
          SIGNING_SECRET: 'accounts-example-signing-secret-at-least-32-bytes',
          SESSION_SECRET: 'accounts-example-session-secret-at-least-32-bytes',
        },
        (length) => runtime.randomBytes(length),
      ),
    );
    process.env[KEY_NAME] = credentialsKey;
    mails = [];
    events = [];
    app = await createTestApp({
      app: createApp(undefined, {
        credentialsFile: { path: credentialsPath },
        mailSink: (message) => {
          mails.push(message);
        },
      }),
    });
    unsubscribe = app.services.get(CAPABILITIES.MAIL_EVENTS).subscribe((event) => {
      events.push(event);
    });
  });

  after(async () => {
    unsubscribe?.();
    await app.stop();
    delete process.env[KEY_NAME];
    await rm(scratch, { recursive: true, force: true });
  });

  /** One injected request, with an optional cookie and JSON body. */
  async function call(
    url: string,
    init: { method?: string; body?: Record<string, unknown>; cookie?: string } = {},
  ): Promise<InjectResponse> {
    return await app.inject({
      method: init.method ?? 'GET',
      url,
      ...(init.cookie === undefined ? {} : { headers: { cookie: init.cookie } }),
      ...(init.body === undefined ? {} : { body: init.body }),
    });
  }

  /** The session cookie a response set, if it set a live one. */
  function sessionCookie(response: InjectResponse): string | undefined {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';')[0];
      if (pair?.startsWith('setu_session=') && !pair.endsWith('=')) return pair;
    }
    return undefined;
  }

  /** Creates an account and its verification mail. */
  async function signUp(email: string, password = PASSWORD): Promise<void> {
    const response = await call('/accounts/sign-up', {
      method: 'POST',
      body: { email, password },
    });
    assert.equal(response.statusCode, 201, response.body ?? '');
  }

  /** Signs in and returns the session cookie and the response. */
  async function signIn(
    email: string,
    options: { password?: string; remember?: boolean } = {},
  ): Promise<{ cookie: string; response: InjectResponse }> {
    const response = await call('/accounts/sign-in', {
      method: 'POST',
      body: {
        email,
        password: options.password ?? PASSWORD,
        ...(options.remember === undefined ? {} : { remember: options.remember }),
      },
    });
    assert.equal(response.statusCode, 200, response.body ?? '');
    const cookie = sessionCookie(response);
    assert.ok(cookie, 'sign-in set no session cookie');
    return { cookie, response };
  }

  /** Polls `read` until it answers, or fails the test after the bound. */
  async function waitFor<T>(
    read: () => T | undefined | Promise<T | undefined>,
    what: string,
  ): Promise<T> {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
      const value = await read();
      if (value !== undefined) return value;
      await delay(POLL_INTERVAL_MS);
    }
    assert.fail(`timed out waiting for ${what}`);
  }

  /** The signed token carried by the first mail since `mark` that links to `path`. */
  async function mailToken(mark: number, path: string): Promise<string> {
    return await waitFor(() => {
      for (const mail of mails.slice(mark)) {
        const body = `${mail.text ?? ''}\n${mail.html ?? ''}`;
        if (body.includes(path)) return SIGNED_VALUE.exec(body)?.[0];
      }
      return undefined;
    }, `the ${path} mail`);
  }

  /** Whether an error, or something it wraps, is a credentials-file error. */
  function isCredentialsFileError(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
      if (current instanceof CredentialsFileError) return true;
      current = current.cause;
    }
    return false;
  }

  it('starts from a sealed credentials file and refuses a wrong key', async () => {
    // The application in `before` already started from the sealed file. A
    // second one, with a different key, must refuse to start.
    process.env[KEY_NAME] = generateCredentialsKey(createRuntimeServices());
    const refused = createApp(undefined, { credentialsFile: { path: credentialsPath } });
    try {
      await assert.rejects(refused.start(), isCredentialsFileError);
    } finally {
      process.env[KEY_NAME] = credentialsKey;
      await refused.stop();
    }
  });

  it('sets Max-Age on a remember-me cookie and none without it', async () => {
    await signUp('alice@example.com');
    const remembered = await signIn('alice@example.com', { remember: true });
    const rememberedHeader = remembered.response.headers
      .getSetCookie()
      .find((header) => header.startsWith('setu_session='));
    assert.ok(rememberedHeader);
    assert.match(rememberedHeader, /Max-Age=2592000/);

    const plain = await signIn('alice@example.com', { remember: false });
    const plainHeader = plain.response.headers
      .getSetCookie()
      .find((header) => header.startsWith('setu_session='));
    assert.ok(plainHeader);
    assert.doesNotMatch(plainHeader, /Max-Age=/i);
  });

  it('answers forgot-password 202 for a known and an unknown address', async () => {
    for (const email of ['alice@example.com', 'nobody@example.com']) {
      const response = await call('/accounts/forgot-password', {
        method: 'POST',
        body: { email },
      });
      assert.equal(response.statusCode, 202, response.body ?? '');
    }
  });

  it('resets once and refuses a replay, a tampered token and the old session', async () => {
    const session = await signIn('alice@example.com');
    const mark = mails.length;
    const forgot = await call('/accounts/forgot-password', {
      method: 'POST',
      body: { email: 'alice@example.com' },
    });
    assert.equal(forgot.statusCode, 202);
    const token = await mailToken(mark, '/reset-password');

    const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    const refusedTamper = await call('/accounts/reset-password', {
      method: 'POST',
      body: { token: tampered, password: 'a new password' },
    });
    assert.equal(refusedTamper.statusCode, 400);
    assert.equal(refusedTamper.json<{ status: string }>().status, 'invalid');

    const reset = await call('/accounts/reset-password', {
      method: 'POST',
      body: { token, password: 'a new password' },
    });
    assert.equal(reset.statusCode, 200);
    assert.equal(reset.json<{ status: string }>().status, 'reset');

    const replay = await call('/accounts/reset-password', {
      method: 'POST',
      body: { token, password: 'another password' },
    });
    assert.equal(replay.statusCode, 400);
    assert.equal(replay.json<{ status: string }>().status, 'invalid');

    // The session cookie from before the reset is anonymous now: the reset
    // moved the session stamp.
    const me = await call('/accounts/me', { cookie: session.cookie });
    assert.equal(me.statusCode, 401);
  });

  it('verifies an address once, then reports it already verified', async () => {
    const mark = mails.length;
    await signUp('bob@example.com');
    const token = await mailToken(mark, '/verify-email');

    const first = await call('/accounts/verify-email', { method: 'POST', body: { token } });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json<{ status: string }>().status, 'verified');

    const replay = await call('/accounts/verify-email', { method: 'POST', body: { token } });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json<{ status: string }>().status, 'already-verified');
  });

  it('serves a signed file link and refuses every altered one', async () => {
    await signUp('dave@example.com');
    const session = await signIn('dave@example.com');
    const link = await call('/files/guide/link', { method: 'POST', cookie: session.cookie });
    assert.equal(link.statusCode, 200);
    const url = link.json<{ url: string }>().url;

    const served = await call(url);
    assert.equal(served.statusCode, 200);
    assert.equal(served.json<{ id: string }>().id, 'guide');

    // A genuinely signed link, presented with one query value changed.
    const signed = app.services.get(CAPABILITIES.SIGNED_VALUES);
    const withQuery = await signed.signUrl('/files/guide?download=1', { expiresIn: '10m' });
    const changed = await call(withQuery.replace('download=1', 'download=2'));
    assert.equal(changed.statusCode, 403);

    const added = await call(`${url}&extra=1`);
    assert.equal(added.statusCode, 403);

    const unsigned = await call('/files/guide');
    assert.equal(unsigned.statusCode, 403);

    // The link was signed for GET: the DELETE route refuses it.
    const wrongMethod = await call(url, { method: 'DELETE' });
    assert.equal(wrongMethod.statusCode, 403);

    // A short-lived link, polled until it expires.
    const shortLived = await signed.signUrl('/files/guide', { expiresIn: '1s' });
    let expired = await call(shortLived);
    for (let attempt = 0; attempt < 100 && expired.statusCode === 200; attempt++) {
      await delay(50);
      expired = await call(shortLived);
    }
    assert.equal(expired.statusCode, 403);
    assert.equal(expired.json<{ detail: string }>().detail, 'This link has expired.');
  });

  it('revokes a refresh family when a reset changes the session stamp', async () => {
    await signUp('carol@example.com');
    const issued = await call('/token', {
      method: 'POST',
      body: { email: 'carol@example.com', password: PASSWORD },
    });
    assert.equal(issued.statusCode, 200);
    const first = issued.json<{ refreshToken: string }>();

    const rotatedResponse = await call('/token/refresh', {
      method: 'POST',
      body: { refreshToken: first.refreshToken },
    });
    assert.equal(rotatedResponse.statusCode, 200);
    const rotated = rotatedResponse.json<{ refreshToken: string }>();

    const mark = mails.length;
    const forgot = await call('/accounts/forgot-password', {
      method: 'POST',
      body: { email: 'carol@example.com' },
    });
    assert.equal(forgot.statusCode, 202);
    const token = await mailToken(mark, '/reset-password');
    const reset = await call('/accounts/reset-password', {
      method: 'POST',
      body: { token, password: 'a brand new password' },
    });
    assert.equal(reset.statusCode, 200);

    const refused = await call('/token/refresh', {
      method: 'POST',
      body: { refreshToken: rotated.refreshToken },
    });
    assert.equal(refused.statusCode, 401);
  });

  it('cancels mail to a suppressed address', async () => {
    const mark = events.length;
    await signUp(SUPPRESSED_ADDRESS);
    const cancelled = await waitFor(
      () =>
        events
          .slice(mark)
          .find(
            (event) => event.type === 'cancelled' && event.envelope.to.includes(SUPPRESSED_ADDRESS),
          ),
      'the cancelled mail event',
    );
    assert.equal(cancelled.type, 'cancelled');
  });

  it('verifies the audit trail, then reports a MAC mismatch after one row is edited', async () => {
    const repository = app.services
      .get(CAPABILITIES.DATABASE)
      .getRepository<Record<string, unknown>>(AUDIT_TABLE);
    const row = await waitFor(async () => (await repository.findAll())[0], 'a stored audit entry');

    const valid = await call('/audit/verify');
    assert.equal(valid.statusCode, 200);
    assert.equal(valid.json<{ valid: boolean }>().valid, true);

    // Edit one stored row behind the audit plugin's back.
    await repository.update(String(row['id']), { action: 'edited-by-the-smoke' });

    const tampered = await call('/audit/verify');
    assert.equal(tampered.statusCode, 200);
    const body = tampered.json<{ valid: boolean; failures: readonly { reason: string }[] }>();
    assert.equal(body.valid, false);
    assert.ok(body.failures.some((failure) => failure.reason === 'mac-mismatch'));
  });
});
