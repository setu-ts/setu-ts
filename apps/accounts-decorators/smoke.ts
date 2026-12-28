/**
 * The example end to end over its routes, in process: sign up, sign in with
 * and without the remember box, reset a password through the mailed form,
 * verify an address through the mailed link, mint and abuse a signed file
 * link, rotate a refresh token across a reset, suppress a mail, and verify the
 * audit trail before and after an edit.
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
import {
  AccountsStore,
  createPasswordVerifier,
  createSessionStampReader,
} from './src/modules/accounts/accounts.service.ts';

/** The variable the credentials-file provider reads its key from. */
const KEY_NAME = 'SETU_CREDENTIALS_KEY';
/** The password every smoke account starts with. */
const PASSWORD = 'correct horse battery staple';
/** Bounded polling: 150 attempts 20 ms apart, so at most 3 seconds per wait. */
const POLL_INTERVAL_MS = 20;
const POLL_ATTEMPTS = 150;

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
    // The same envelope `npm run setup` writes, sealed in-process with a key
    // this smoke keeps only in the environment.
    await writeFile(
      credentialsPath,
      await sealCredentials(
        runtime.subtle,
        credentialsKey,
        {
          JWT_SECRET: 'accounts-example-jwt-secret-at-least-32-bytes',
          SIGNING_SECRET: 'accounts-example-signing-secret-at-least-32-bytes',
          SESSION_SECRET: 'accounts-example-session-secret-at-least-32-bytes',
          AUDIT_SIGNING_KEY: 'accounts-example-audit-signing-key-at-least-32-bytes',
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
        // The smoke's own traffic (many sign-ups and sign-ins) stays well
        // under the limit; the rate-limit case below runs its own app.
        rateLimit: { max: 1_000 },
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

  /** Signs in and returns the session cookie. */
  async function signIn(
    email: string,
    options: { password?: string; remember?: boolean } = {},
  ): Promise<string> {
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
    return cookie;
  }

  /** Posts the mailed reset form, urlencoded as a browser would. */
  async function postResetForm(token: string, password: string): Promise<InjectResponse> {
    return await app.inject({
      method: 'POST',
      url: '/accounts/reset-password',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, password }).toString(),
    });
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

  /** The mailed link to `path`, in the first mail since `mark` that carries one. */
  async function mailLink(mark: number, path: string): Promise<string> {
    return await waitFor(() => {
      const pattern = new RegExp(`https?://[^\\s"'<>]*${path}\\?token=[A-Za-z0-9_.-]+`);
      for (const mail of mails.slice(mark)) {
        const body = `${mail.text ?? ''}\n${mail.html ?? ''}`;
        const link = pattern.exec(body)?.[0];
        if (link !== undefined) return link;
      }
      return undefined;
    }, `the ${path} mail`);
  }

  /** The token carried by a mailed link. */
  function tokenOf(link: string): string {
    const token = new URL(link).searchParams.get('token');
    assert.ok(token, `no token in ${link}`);
    return token;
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

  /** Every message along an error's cause chain, joined: start wraps plugin errors. */
  function messages(error: unknown): string {
    const parts: string[] = [];
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
      parts.push(current.message);
      current = current.cause;
    }
    return parts.join(' | ');
  }

  it('starts from a sealed credentials file and refuses a wrong key', async () => {
    // The application in `before` already started from the sealed file. A
    // second one, with a different key, must refuse to start.
    process.env[KEY_NAME] = generateCredentialsKey(createRuntimeServices());
    const refused = createApp(undefined, {
      credentialsFile: { path: credentialsPath },
    });
    try {
      await assert.rejects(refused.start(), isCredentialsFileError);
    } finally {
      process.env[KEY_NAME] = credentialsKey;
      await refused.stop();
    }
  });

  it('refuses to start without a usable audit signing key in the credentials file', async () => {
    const runtime = createRuntimeServices();
    const secrets = {
      JWT_SECRET: 'accounts-example-jwt-secret-at-least-32-bytes',
      SIGNING_SECRET: 'accounts-example-signing-secret-at-least-32-bytes',
      SESSION_SECRET: 'accounts-example-session-secret-at-least-32-bytes',
    };
    // The audit plugin falls back to the environment; the case needs it unset.
    const saved = process.env['AUDIT_SIGNING_KEY'];
    delete process.env['AUDIT_SIGNING_KEY'];
    try {
      for (const [label, record, expected] of [
        ['missing', secrets, 'which is not set'],
        ['short', { ...secrets, AUDIT_SIGNING_KEY: 'x'.repeat(31) }, '32 bytes'],
      ] as const) {
        const path = join(scratch, `credentials-${label}.json`);
        await writeFile(
          path,
          await sealCredentials(runtime.subtle, credentialsKey, record, (length) =>
            runtime.randomBytes(length),
          ),
        );
        const refused = createApp(undefined, { credentialsFile: { path } });
        try {
          await assert.rejects(
            refused.start(),
            (error: unknown) =>
              error instanceof Error &&
              messages(error).includes("'AUDIT_SIGNING_KEY'") &&
              messages(error).includes(expected) &&
              !messages(error).includes('x'.repeat(31)),
            label,
          );
        } finally {
          await refused.stop();
        }
      }
    } finally {
      if (saved !== undefined) process.env['AUDIT_SIGNING_KEY'] = saved;
    }
  });

  it('accepts one bare email address and refuses a list or a display name', async () => {
    for (const email of ['x@y.com, blocked@example.com', 'Name <blocked@example.com>']) {
      const response = await call('/accounts/sign-up', {
        method: 'POST',
        body: { email, password: PASSWORD },
      });
      assert.equal(response.statusCode, 400, `${email}: ${response.body ?? ''}`);
    }

    // The same Email rule guards every other route an address enters.
    const cases: readonly (readonly [string, Record<string, unknown>])[] = [
      ['/accounts/sign-in', { email: 'x@y.com, blocked@example.com', password: PASSWORD }],
      ['/accounts/forgot-password', { email: 'Name <blocked@example.com>' }],
      ['/token', { email: 'x@y.com, blocked@example.com', password: PASSWORD }],
    ];
    for (const [url, body] of cases) {
      const response = await call(url, { method: 'POST', body });
      assert.equal(response.statusCode, 400, `${url}: ${response.body ?? ''}`);
    }
  });

  it('rate-limits the password routes and answers 429 with Retry-After', async () => {
    const limited = await createTestApp({
      app: createApp(undefined, {
        credentialsFile: { path: credentialsPath },
        // One budget shared by the four routes; two requests exhaust it.
        rateLimit: { max: 2, windowMs: 60_000 },
      }),
    });
    try {
      for (let index = 0; index < 2; index++) {
        const allowed = await limited.inject({
          method: 'POST',
          url: '/accounts/forgot-password',
          body: { email: 'nobody@example.com' },
        });
        assert.equal(allowed.statusCode, 202, allowed.body ?? '');
      }
      const refused = await limited.inject({
        method: 'POST',
        url: '/accounts/forgot-password',
        body: { email: 'nobody@example.com' },
      });
      assert.equal(refused.statusCode, 429, refused.body ?? '');
      assert.match(refused.headers.get('retry-after') ?? '', /^\d+$/);
    } finally {
      await limited.stop();
    }
  });

  it('counts a signed-in caller of the password routes by client address', async () => {
    const limited = await createTestApp({
      app: createApp(undefined, {
        credentialsFile: { path: credentialsPath },
        rateLimit: { max: 3, windowMs: 60_000 },
      }),
    });
    try {
      const email = 'rate-limited@example.com';
      const signedUp = await limited.inject({
        method: 'POST',
        url: '/accounts/sign-up',
        body: { email, password: PASSWORD },
      });
      assert.equal(signedUp.statusCode, 201, signedUp.body ?? '');

      const signedIn = await limited.inject({
        method: 'POST',
        url: '/accounts/sign-in',
        body: { email, password: PASSWORD },
      });
      assert.equal(signedIn.statusCode, 200, signedIn.body ?? '');
      const cookie = sessionCookie(signedIn);
      assert.ok(cookie, 'sign-in set no session cookie');

      const forgot = await limited.inject({
        method: 'POST',
        url: '/accounts/forgot-password',
        body: { email },
      });
      assert.equal(forgot.statusCode, 202, forgot.body ?? '');

      const refused = await limited.inject({
        method: 'POST',
        url: '/accounts/sign-in',
        headers: { cookie },
        body: { email, password: PASSWORD },
      });
      assert.equal(refused.statusCode, 429, refused.body ?? '');

      const profile = await limited.inject({
        method: 'GET',
        url: '/accounts/me',
        headers: { cookie },
      });
      assert.equal(profile.statusCode, 200, profile.body ?? '');
    } finally {
      await limited.stop();
    }
  });

  it('sets Max-Age on a remember-me cookie and none without it', async () => {
    await signUp('alice@example.com');
    const remembered = await call('/accounts/sign-in', {
      method: 'POST',
      body: { email: 'alice@example.com', password: PASSWORD, remember: true },
    });
    assert.equal(remembered.statusCode, 200);
    const rememberedHeader = remembered.headers
      .getSetCookie()
      .find((header) => header.startsWith('setu_session='));
    assert.ok(rememberedHeader);
    assert.match(rememberedHeader, /Max-Age=2592000/);

    const plain = await call('/accounts/sign-in', {
      method: 'POST',
      body: { email: 'alice@example.com', password: PASSWORD, remember: false },
    });
    assert.equal(plain.statusCode, 200);
    const plainHeader = plain.headers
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

  it('resets once through the mailed form and refuses a short password, a tampered token and a replay', async () => {
    const session = await signIn('alice@example.com');
    const signedIn = await call('/accounts/me', { cookie: session });
    assert.equal(signedIn.statusCode, 200);

    const mark = mails.length;
    const forgot = await call('/accounts/forgot-password', {
      method: 'POST',
      body: { email: 'alice@example.com' },
    });
    assert.equal(forgot.statusCode, 202);
    const link = await mailLink(mark, '/reset-password');
    const token = tokenOf(link);

    // The mailed link opens the form, not a 404.
    const page = await call(link);
    assert.equal(page.statusCode, 200);
    assert.match(page.body ?? '', /<form[^>]+action="\/accounts\/reset-password"/);

    // The same 8-character floor as sign-up: refused before the token is read.
    const short = await postResetForm(token, '1234567');
    assert.equal(short.statusCode, 400);

    // One character carrying data differs: a padded last character would not.
    const last = token.at(-1) ?? 'A';
    const tampered = `${token.slice(0, -1)}${last === 'A' ? 'E' : 'A'}`;
    assert.notEqual(tampered, token);
    const refusedTamper = await call('/accounts/reset-password', {
      method: 'POST',
      body: { token: tampered, password: 'a new password' },
    });
    assert.equal(refusedTamper.statusCode, 400);
    assert.equal(refusedTamper.json<{ status: string }>().status, 'invalid');

    const reset = await postResetForm(token, 'a new password');
    assert.equal(reset.statusCode, 200);
    assert.equal(reset.json<{ status: string }>().status, 'reset');

    const replay = await postResetForm(token, 'another password');
    assert.equal(replay.statusCode, 400);
    assert.equal(replay.json<{ status: string }>().status, 'invalid');

    // The cookie from before the reset is anonymous now: the reset moved the
    // session stamp.
    const signedOut = await call('/accounts/me', { cookie: session });
    assert.equal(signedOut.statusCode, 401);
  });

  it('verifies an address once through the mailed link, then reports it already verified', async () => {
    const mark = mails.length;
    await signUp('bob@example.com');
    const link = await mailLink(mark, '/verify-email');

    const page = await call(link);
    assert.equal(page.statusCode, 200);
    assert.match(page.body ?? '', /data-status="verified"/);

    const replay = await call('/accounts/verify-email', {
      method: 'POST',
      body: { token: tokenOf(link) },
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json<{ status: string }>().status, 'already-verified');
  });

  it('serves a signed file link and refuses every altered one', async () => {
    await signUp('dave@example.com');
    const session = await signIn('dave@example.com');
    const link = await call('/files/guide/link', { method: 'POST', cookie: session });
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

    // The guards run before the id validator: a malformed id signed out or
    // unsigned gets the guard's answer, never a validation 400.
    assert.equal((await call('/files/BAD_ID!/link', { method: 'POST' })).statusCode, 401);
    assert.equal((await call('/files/BAD_ID!')).statusCode, 403);
    assert.equal((await call('/files/BAD_ID!', { method: 'DELETE' })).statusCode, 403);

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
    const token = tokenOf(await mailLink(mark, '/reset-password'));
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

  it('binds a sign-in to the stamp it checked when a reset lands during the hash check', async () => {
    const accounts = new AccountsStore();
    accounts.create({ id: 'u1', email: 'race@example.com', passwordHash: 'old-hash' });
    let release: (matches: boolean) => void = () => {};
    const hasher = {
      verify: (): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    };
    const verify = createPasswordVerifier(hasher, accounts);

    const signingIn = verify('race@example.com', 'old password');
    // The reset completes while the hash check is still running.
    const reset = await accounts.setPasswordHash('u1', 'new-hash', {
      expectedHash: 'old-hash',
      expectedEmail: 'race@example.com',
    });
    assert.equal(reset, true);
    release(true);
    const principal = await signingIn;
    assert.ok(principal, 'the old password matched the hash that was checked');

    // The session is issued with the pre-reset stamp, so its next check,
    // against the current stamp, revokes it.
    const sessionStamp = createSessionStampReader(accounts);
    assert.equal(sessionStamp(principal), '0');
    // Used once: a later read of the same object, such as a refresh resolver
    // that hands the stored principal back, sees the reset.
    assert.equal(sessionStamp(principal), '1');
    assert.equal(accounts.stamp('u1'), '1');
    assert.equal(sessionStamp({ id: 'u1', roles: ['user'] }), '1');
  });

  it('cancels mail to a suppressed address, in to and in cc', async () => {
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

    const ccMark = events.length;
    await app.services.get(CAPABILITIES.MAIL).send({
      to: 'reader@example.com',
      cc: [SUPPRESSED_ADDRESS],
      subject: 'A suppressed cc',
      text: 'This must not be sent.',
    });
    const ccCancelled = await waitFor(
      () =>
        events
          .slice(ccMark)
          .find(
            (event) => event.type === 'cancelled' && event.envelope.cc.includes(SUPPRESSED_ADDRESS),
          ),
      'the cancelled cc mail event',
    );
    assert.equal(ccCancelled.type, 'cancelled');
  });

  it('verifies the audit trail, then reports a MAC mismatch after one row is edited', async () => {
    await signUp('erin@example.com');
    const session = await signIn('erin@example.com');

    // Signed in: verifying re-signs the trail.
    const anonymous = await call('/audit/verify');
    assert.equal(anonymous.statusCode, 401);

    const repository = app.services
      .get(CAPABILITIES.DATABASE)
      .getRepository<Record<string, unknown>>(AUDIT_TABLE);
    const row = await waitFor(async () => (await repository.findAll())[0], 'a stored audit entry');

    const valid = await call('/audit/verify', { cookie: session });
    assert.equal(valid.statusCode, 200);
    assert.equal(valid.json<{ valid: boolean }>().valid, true);

    // Edit one stored row behind the audit plugin's back.
    await repository.update(String(row['id']), { action: 'edited-by-the-smoke' });

    const tampered = await call('/audit/verify', { cookie: session });
    assert.equal(tampered.statusCode, 200);
    const body = tampered.json<{ valid: boolean; failures: readonly { reason: string }[] }>();
    assert.equal(body.valid, false);
    assert.ok(body.failures.some((failure) => failure.reason === 'mac-mismatch'));
  });
});
