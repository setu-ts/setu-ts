import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IAccountFlows, ILogger } from '@setu-ts/common';
import { AccountFlowConfigurationError, PasswordHasher } from '../../src/index.ts';
import { SignedValuesService } from '../../src/signing/signed-values.ts';
import { buildAccountApp, linkOf, START, tokenOf } from '../fixtures/account-app.ts';
import type { AccountApp } from '../fixtures/account-app.ts';
import { spareBitVariants } from '../fixtures/base64url-variants.ts';
import { CookieJar } from '../fixtures/sign-in-app.ts';

let built: AccountApp | undefined;

afterEach(async () => {
  await built?.app.stop();
  built = undefined;
});

function flowsOf(harness: AccountApp): IAccountFlows {
  return harness.app.services.get(CAPABILITIES.ACCOUNT_FLOWS);
}

async function resetToken(harness: AccountApp): Promise<string> {
  await flowsOf(harness).requestPasswordReset('alice@example.com');
  await vi.waitFor(() => expect(harness.mailer.sent).toHaveLength(1));
  return tokenOf(linkOf(harness.mailer.sent[0]!));
}

function recordingLogger(): ILogger & { readonly lines: string[] } {
  const lines: string[] = [];
  const log = (message: string, meta?: unknown): void => {
    lines.push(`${message} ${meta === undefined ? '' : JSON.stringify(meta)}`);
  };
  return {
    lines,
    fatal: log,
    error: log,
    warn: log,
    info: log,
    debug: log,
    trace: log,
    child() {
      return this;
    },
  } as unknown as ILogger & { readonly lines: string[] };
}

describe('password reset', () => {
  it('answers a known and an unknown address alike and mails only the known one', async () => {
    built = await buildAccountApp();
    const flows = flowsOf(built);
    await expect(flows.requestPasswordReset('nobody@example.com')).resolves.toBeUndefined();
    await expect(flows.requestPasswordReset('ALICE@example.com')).resolves.toBeUndefined();
    await vi.waitFor(() => expect(built!.mailer.sent).toHaveLength(1));
    const mail = built.mailer.sent[0]!;
    expect(mail.kind).toBe('message');
    if (mail.kind !== 'message') return;
    expect(mail.message.to).toBe('alice@example.com');
    expect(mail.message.subject).toBe('Reset your password');
    expect(mail.message.text).toContain('https://app.test/reset?token=sv1.');
    expect(mail.message.text).toContain(new Date(START + 3_600_000).toISOString());
  });

  it('hands the detached delivery to runtime.waitUntil where the runtime has one', async () => {
    const kept: Promise<unknown>[] = [];
    built = await buildAccountApp({ waitUntil: (promise) => kept.push(promise) });
    await flowsOf(built).requestPasswordReset('alice@example.com');
    expect(kept).toHaveLength(1);
    await kept[0];
    expect(built.mailer.sent).toHaveLength(1);
  });

  it('answers alike and mails once when runtime.waitUntil throws', async () => {
    built = await buildAccountApp({
      waitUntil: () => {
        throw new Error('outside a request');
      },
    });
    await expect(flowsOf(built).requestPasswordReset('alice@example.com')).resolves.toBeUndefined();
    await vi.waitFor(() => expect(built!.mailer.sent).toHaveLength(1));
  });

  it('starts the lookup on a later task, after the request has answered', async () => {
    built = await buildAccountApp();
    const directory = built.directory;
    const findByEmail = directory.findByEmail.bind(directory);
    let looked = false;
    directory.findByEmail = (email) => {
      looked = true;
      return findByEmail(email);
    };
    await flowsOf(built).requestPasswordReset('alice@example.com');
    // Microtasks have run; the lookup has not.
    expect(looked).toBe(false);
    await vi.waitFor(() => expect(built!.mailer.sent).toHaveLength(1));
    expect(looked).toBe(true);
  });

  it('resets the password, ends the session, and refuses a second redemption', async () => {
    built = await buildAccountApp();
    const jar = new CookieJar();
    await jar.fetch(built.app, '/login', { method: 'POST' });
    expect((await jar.fetch(built.app, '/me')).status).toBe(200);
    const token = await resetToken(built);
    const flows = flowsOf(built);
    expect(await flows.resetPassword(token, 'n3w password')).toEqual({
      status: 'reset',
      userId: 'alice',
    });
    const hash = built.directory.users[0]!.passwordHash!;
    expect(await new PasswordHasher(built.runtime).verify(hash, 'n3w password')).toBe(true);
    expect((await jar.fetch(built.app, '/me')).status).toBe(401);
    expect(await flows.resetPassword(token, 'another one')).toEqual({ status: 'invalid' });
  });

  it('refuses a reset link whose MAC is a spare-bit variant of the real one', async () => {
    built = await buildAccountApp();
    const token = await resetToken(built);
    const [v, kid, payload, mac] = token.split('.') as [string, string, string, string];
    const variants = spareBitVariants(mac);
    // A 32-byte MAC carries 2 spare bits, so variants must exist or the loop
    // below is vacuous.
    expect(variants.length).toBeGreaterThan(0);
    const flows = flowsOf(built);
    for (const variant of variants) {
      // The variant decodes to the same MAC bytes, so without the
      // canonicality check in decodeBase64Url the link would reset the
      // password exactly like the canonical one.
      expect(
        await flows.resetPassword([v, kid, payload, variant].join('.'), 'n3w password'),
        variant,
      ).toEqual({
        status: 'invalid',
      });
    }
    // The canonical link still resets.
    expect(await flows.resetPassword(token, 'n3w password')).toEqual({
      status: 'reset',
      userId: 'alice',
    });
  });

  it('ends cookie sessions through accounts.sessionStamp when signIn sets none', async () => {
    built = await buildAccountApp({
      auth: { signIn: { providers: [] } },
      // Read at request time, once the app (and its directory) exists.
      accounts: { sessionStamp: (p) => built!.directory.stamp(p.id) },
    });
    const jar = new CookieJar();
    await jar.fetch(built.app, '/login', { method: 'POST' });
    expect((await jar.fetch(built.app, '/me')).status).toBe(200);
    const token = await resetToken(built);
    expect(await flowsOf(built).resetPassword(token, 'n3w password')).toEqual({
      status: 'reset',
      userId: 'alice',
    });
    expect((await jar.fetch(built.app, '/me')).status).toBe(401);
  });

  it('never accepts a reset token as a Bearer credential, where a JWT-signed one is accepted', async () => {
    built = await buildAccountApp();
    const bearer = async (token: string): Promise<number> =>
      (
        await built!.app.fetch(
          new Request('http://localhost/me', { headers: { authorization: `Bearer ${token}` } }),
        )
      ).status;
    // Control: the hazard the gap hunt found — a reset token minted with the JWT service signs in.
    const jwt = built.app.services.get(CAPABILITIES.JWT);
    expect(await bearer(await jwt.sign({ sub: 'alice', purpose: 'password-reset' }))).toBe(200);
    expect(await bearer(await resetToken(built))).toBe(401);
  });

  it('expires on the injected clock', async () => {
    built = await buildAccountApp({
      accounts: {
        passwordReset: { link: (t) => `https://app.test/r?token=${t}`, expiresIn: '15m' },
      },
    });
    const token = await resetToken(built);
    built.runtime.setNow(START + 15 * 60_000);
    expect(await flowsOf(built).resetPassword(token, 'whatever')).toEqual({ status: 'expired' });
    expect(built.directory.users[0]!.passwordHash).toBe('pbkdf2$old');
  });

  it('refuses a token for another account state, an unknown account, or another purpose', async () => {
    built = await buildAccountApp();
    const flows = flowsOf(built);
    const token = await resetToken(built);
    built.directory.users[0]!.email = 'alice@new.example';
    expect(await flows.resetPassword(token, 'x')).toEqual({ status: 'invalid' });
    built.directory.users[0]!.email = 'alice@example.com';
    built.directory.users[0]!.id = 'renamed';
    expect(await flows.resetPassword(token, 'x')).toEqual({ status: 'invalid' });
    built.directory.users[0]!.id = 'alice';
    expect(await flows.resetPassword('not-a-token', 'x')).toEqual({ status: 'invalid' });
    const signed = built.app.services.get(CAPABILITIES.SIGNED_VALUES);
    const other = await signed.sign('invite', { sub: 'alice' }, { expiresIn: 60 });
    expect(await flows.resetPassword(other, 'x')).toEqual({ status: 'invalid' });
  });

  it('lets only one of two racing redemptions of one token write', async () => {
    built = await buildAccountApp();
    const token = await resetToken(built);
    const flows = flowsOf(built);
    const outcomes = await Promise.all([
      flows.resetPassword(token, 'first password'),
      flows.resetPassword(token, 'second password'),
    ]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['invalid', 'reset']);
    const winner = outcomes[0]!.status === 'reset' ? 'first password' : 'second password';
    const hasher = new PasswordHasher(built.runtime);
    expect(await hasher.verify(built.directory.users[0]!.passwordHash!, winner)).toBe(true);
  });

  it('refuses a reset whose email changes while the new password is hashed', async () => {
    built = await buildAccountApp({
      onPasswordHash: () => {
        // The address changes mid-hash: the token is bound to it, so the
        // conditional write checks the email too and refuses.
        built!.directory.users[0]!.email = 'alice@changed.example';
      },
    });
    const token = await resetToken(built);
    expect(await flowsOf(built).resetPassword(token, 'n3w password')).toEqual({
      status: 'invalid',
    });
    expect(built.directory.users[0]!.email).toBe('alice@changed.example');
    expect(built.directory.users[0]!.passwordHash).toBe('pbkdf2$old');
  });

  it('writes with the state it read when the directory hands back a live record', async () => {
    built = await buildAccountApp({
      onPasswordHash: () => {
        // The live record itself changes mid-hash: the write must still expect
        // the address the token was verified against, so it is refused.
        built!.directory.users[0]!.email = 'alice@changed.example';
      },
    });
    built.directory.live = true;
    const token = await resetToken(built);
    expect(await flowsOf(built).resetPassword(token, 'n3w password')).toEqual({
      status: 'invalid',
    });
    expect(built.directory.users[0]!.passwordHash).toBe('pbkdf2$old');
  });

  it('answers reset on an ordinary write and passes the record email as expectedEmail', async () => {
    built = await buildAccountApp();
    const token = await resetToken(built);
    const setPasswordHash = vi.spyOn(built.directory, 'setPasswordHash');
    expect(await flowsOf(built).resetPassword(token, 'n3w password')).toEqual({
      status: 'reset',
      userId: 'alice',
    });
    expect(setPasswordHash).toHaveBeenCalledWith(
      'alice',
      expect.any(String),
      {
        expectedHash: 'pbkdf2$old',
        expectedEmail: 'alice@example.com',
      },
      { tenantId: null },
    );
  });

  it.each([[undefined], [null], [1], [0], ['true'], [{ count: 1 }]])(
    'throws, naming the callback, when a write answers %j instead of true or false',
    async (answer) => {
      built = await buildAccountApp();
      const flows = flowsOf(built);
      const reset = await resetToken(built);
      vi.spyOn(built.directory, 'setPasswordHash').mockResolvedValue(answer as never);
      const failure = await flows.resetPassword(reset, 'n3w password').catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(AccountFlowConfigurationError);
      expect((failure as Error).message).toContain('setPasswordHash must answer true');
      expect((failure as Error).message).toContain('may have happened');
      await flows.sendEmailVerification('alice');
      await vi.waitFor(() => expect(built!.mailer.sent).toHaveLength(2));
      const verify = tokenOf(linkOf(built.mailer.sent[1]!));
      vi.spyOn(built.directory, 'markEmailVerified').mockResolvedValue(answer as never);
      await expect(flows.verifyEmail(verify)).rejects.toThrow('markEmailVerified must answer true');
    },
  );

  it.each([[undefined], [null], [1], [0], ['f'], [new Date(0)]])(
    'throws, naming emailVerified, when the directory answers it as %j',
    async (answer) => {
      built = await buildAccountApp();
      const flows = flowsOf(built);
      await flows.sendEmailVerification('alice');
      await vi.waitFor(() => expect(built!.mailer.sent).toHaveLength(1));
      const token = tokenOf(linkOf(built.mailer.sent[0]!));
      const record = await built.directory.findById('alice');
      vi.spyOn(built.directory, 'findById').mockResolvedValue({
        ...record!,
        emailVerified: answer as never,
      });
      const write = vi.spyOn(built.directory, 'markEmailVerified');
      await expect(flows.verifyEmail(token)).rejects.toThrow('emailVerified as true or false');
      await expect(flows.sendEmailVerification('alice')).rejects.toThrow(
        AccountFlowConfigurationError,
      );
      expect(write).not.toHaveBeenCalled();
      expect(built.mailer.sent).toHaveLength(1);
    },
  );

  it('reads an undefined record as no account', async () => {
    const logger = recordingLogger();
    built = await buildAccountApp({ logger });
    const token = await resetToken(built);
    const findByEmail = vi.fn(() => Promise.resolve(undefined as never));
    built.directory.findByEmail = findByEmail;
    built.directory.findById = () => Promise.resolve(undefined as never);
    await flowsOf(built).requestPasswordReset('alice@example.com');
    // The lookup runs after the call answered; give what follows it a turn too.
    await vi.waitFor(() => expect(findByEmail).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await flowsOf(built).resetPassword(token, 'n3w password')).toEqual({
      status: 'invalid',
    });
    expect(built.mailer.sent).toHaveLength(1);
    expect(logger.lines).toEqual([]);
  });

  it.each([[42], [''], [null], [undefined]])(
    'mails and writes nothing for a record whose id is %j, and says so in the log',
    async (id) => {
      const logger = recordingLogger();
      built = await buildAccountApp({ logger });
      const token = await resetToken(built);
      const record = { id, email: 'alice@example.com', emailVerified: false, passwordHash: null };
      built.directory.findByEmail = () => Promise.resolve(record as never);
      built.directory.findById = () => Promise.resolve(record as never);
      const write = vi.spyOn(built.directory, 'setPasswordHash');
      await flowsOf(built).requestPasswordReset('alice@example.com');
      await vi.waitFor(() => expect(logger.lines).toHaveLength(1));
      expect(await flowsOf(built).resetPassword(token, 'n3w password')).toEqual({
        status: 'invalid',
      });
      expect(built.mailer.sent).toHaveLength(1);
      expect(write).not.toHaveBeenCalled();
      expect(logger.lines[0]).toContain('id is not a non-empty string');
      expect(logger.lines[0]).toContain('String(row.id)');
      expect(logger.lines.join('\n')).not.toContain('alice');
    },
  );

  it('throws when the session stamp did not change with the password', async () => {
    built = await buildAccountApp();
    built.directory.bumpOnPassword = false;
    const token = await resetToken(built);
    await expect(flowsOf(built).resetPassword(token, 'x')).rejects.toThrow(
      AccountFlowConfigurationError,
    );
  });

  it('refuses an implausible address and an out-of-range password', async () => {
    built = await buildAccountApp();
    const flows = flowsOf(built);
    for (const email of ['', 'no-at-sign', `${'a'.repeat(320)}@x`, 7]) {
      await expect(flows.requestPasswordReset(email as string)).rejects.toThrow(RangeError);
    }
    for (const password of ['', 'x'.repeat(1025), null]) {
      await expect(flows.resetPassword('t', password as string)).rejects.toThrow(RangeError);
    }
  });

  it('logs a failed delivery without the address, and a throwing logger cannot escape', async () => {
    const logger = recordingLogger();
    built = await buildAccountApp({ logger });
    built.mailer.fail = true;
    await flowsOf(built).requestPasswordReset('alice@example.com');
    await vi.waitFor(() => expect(logger.lines).toHaveLength(1));
    // The cause is logged once, with the recipient's address stripped: the
    // fixture mailer's own error text echoes the envelope's `to`.
    expect(logger.lines[0]).toContain(
      'password reset delivery failed {"stage":"send","error":"Error: smtp refused <hidden>"}',
    );
    expect(logger.lines.join('\n')).not.toContain('alice');
    built.directory.findByEmail = () => Promise.reject(new Error('db down for alice@example.com'));
    await flowsOf(built).requestPasswordReset('alice@example.com');
    await vi.waitFor(() => expect(logger.lines).toHaveLength(2));
    expect(logger.lines[1]).toContain('{"stage":"lookup"}');
    expect(logger.lines.join('\n')).not.toContain('alice');
    let thrown = 0;
    logger.warn = () => {
      thrown++;
      throw new Error('logger down');
    };
    await flowsOf(built).requestPasswordReset('alice@example.com');
    await vi.waitFor(() => expect(thrown).toBe(1));
    await built.app.stop();
    built = undefined;
  });

  it('leaves no unhandled rejection when an async logger fails', async () => {
    const logger = recordingLogger();
    built = await buildAccountApp({ logger });
    built.directory.findByEmail = () => Promise.reject(new Error('db down'));
    let calls = 0;
    logger.warn = (): Promise<void> => {
      calls++;
      return Promise.reject(new Error('log sink down'));
    };
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      await flowsOf(built).requestPasswordReset('alice@example.com');
      await vi.waitFor(() => expect(calls).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      process.off('unhandledRejection', record);
    }
    expect(unhandled).toEqual([]);
  });

  it('mails through a template when one is named', async () => {
    built = await buildAccountApp({
      accounts: {
        passwordReset: {
          link: (t) => `https://app.test/reset?token=${t}`,
          mail: { template: 'reset', subject: 'Your reset link' },
        },
      },
    });
    await flowsOf(built).requestPasswordReset('alice@example.com');
    await vi.waitFor(() => expect(built!.mailer.sent).toHaveLength(1));
    const mail = built.mailer.sent[0]!;
    expect(mail).toMatchObject({
      kind: 'template',
      template: 'reset',
      envelope: { to: 'alice@example.com', subject: 'Your reset link' },
    });
  });

  it('waits for a detached delivery when the application stops', async () => {
    built = await buildAccountApp();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = built.mailer.send.bind(built.mailer);
    built.mailer.send = async (message) => {
      await gate;
      return original(message);
    };
    // Scheduled before the request, so a request that waited for delivery
    // would still be released rather than hang the test and its teardown.
    let released = false;
    const releasing = setTimeout(() => {
      released = true;
      release();
    }, 1_000);
    try {
      await flowsOf(built).requestPasswordReset('alice@example.com');
      // Still undelivered when stop() begins: the stop has something to drain.
      expect(released).toBe(false);
      expect(built.mailer.sent).toHaveLength(0);
      let stopped = false;
      const stopping = built.app.stop().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      // The stop is still waiting on the blocked delivery.
      expect(stopped).toBe(false);
      release();
      await stopping;
    } finally {
      clearTimeout(releasing);
      release();
    }
    expect(built.mailer.sent).toHaveLength(1);
    built = undefined;
  });
});

describe('email verification', () => {
  it('sends, verifies once, then answers already-verified', async () => {
    built = await buildAccountApp();
    const flows = flowsOf(built);
    expect(await flows.sendEmailVerification('alice')).toBe('sent');
    const mail = built.mailer.sent[0]!;
    if (mail.kind === 'message') expect(mail.message.subject).toBe('Verify your email address');
    const token = tokenOf(linkOf(mail));
    expect(await flows.verifyEmail(token)).toEqual({ status: 'verified', userId: 'alice' });
    expect(built.directory.users[0]!.emailVerified).toBe(true);
    expect(await flows.verifyEmail(token)).toEqual({ status: 'already-verified' });
    expect(await flows.sendEmailVerification('alice')).toBe('already-verified');
  });

  it('answers verified when the directory writes the bound address', async () => {
    built = await buildAccountApp();
    const flows = flowsOf(built);
    expect(await flows.sendEmailVerification('alice')).toBe('sent');
    const token = tokenOf(linkOf(built.mailer.sent[0]!));
    const markEmailVerified = vi.spyOn(built.directory, 'markEmailVerified');
    expect(await flows.verifyEmail(token)).toEqual({ status: 'verified', userId: 'alice' });
    expect(markEmailVerified).toHaveBeenCalledWith('alice', 'alice@example.com', {
      tenantId: null,
    });
    expect(built.directory.users[0]!.emailVerified).toBe(true);
  });

  it('refuses a token for an address the account no longer has, and unknown accounts', async () => {
    built = await buildAccountApp();
    const flows = flowsOf(built);
    expect(await flows.sendEmailVerification('nobody')).toBe('unknown-account');
    expect(await flows.sendEmailVerification(7 as unknown as string)).toBe('unknown-account');
    await flows.sendEmailVerification('alice');
    const token = tokenOf(linkOf(built.mailer.sent[0]!));
    built.directory.users[0]!.email = 'alice@new.example';
    expect(await flows.verifyEmail(token)).toEqual({ status: 'invalid' });
    built.runtime.setNow(START + 25 * 3_600_000);
    built.directory.users[0]!.email = 'alice@example.com';
    expect(await flows.verifyEmail(token)).toEqual({ status: 'expired' });
    expect(await flows.verifyEmail('garbage')).toEqual({ status: 'invalid' });
  });

  it('refuses a verification whose write the directory declines', async () => {
    built = await buildAccountApp();
    const flows = flowsOf(built);
    expect(await flows.sendEmailVerification('alice')).toBe('sent');
    const token = tokenOf(linkOf(built.mailer.sent[0]!));
    const directory = built.directory;
    directory.markEmailVerified = (_id, _email) => {
      // The directory's address changed between the lookup and the write: the
      // conditional write checks the bound address, so it declines.
      directory.users[0]!.email = 'alice@changed.example';
      return Promise.resolve(false);
    };
    expect(await flows.verifyEmail(token)).toEqual({ status: 'invalid' });
    expect(built.directory.users[0]!.email).toBe('alice@changed.example');
    expect(built.directory.users[0]!.emailVerified).toBe(false);
  });

  it('mails no link whose token fails to verify right after signing', async () => {
    built = await buildAccountApp();
    vi.spyOn(SignedValuesService.prototype, 'verifyReserved').mockResolvedValueOnce({
      ok: false,
      reason: 'expired',
    });
    await expect(flowsOf(built).sendEmailVerification('alice')).rejects.toThrow(
      'email-verification token just signed did not verify (expired)',
    );
    expect(built.mailer.sent).toEqual([]);
  });

  it('refuses a link callback that returns no absolute http(s) URL, naming no token', async () => {
    for (const make of [
      (t: string) => `/verify?token=${t}`,
      (t: string) => `javascript:${t}`,
      (t: string) => `https:app.example/verify?token=${t}`,
      (t: string) => `https://app.example/verify\n?token=${t}`,
      (t: string) => ` https://app.example/verify?token=${t}`,
      (t: string) => `https:///app.example/verify?token=${t}`,
    ]) {
      built = await buildAccountApp({ accounts: { emailVerification: { link: make } } });
      const error = await flowsOf(built)
        .sendEmailVerification('alice')
        .then(
          () => undefined,
          (cause: unknown) => cause,
        );
      expect(error).toBeInstanceOf(AccountFlowConfigurationError);
      expect((error as Error).message).toContain('emailVerification.link');
      expect((error as Error).message).not.toContain('sv1.');
      expect(built.mailer.sent).toEqual([]);
      await built.app.stop();
    }
    built = undefined;
  });

  it('logs a refused reset link under the configuration stage, naming no token or address', async () => {
    const logger = recordingLogger();
    built = await buildAccountApp({
      logger,
      accounts: { passwordReset: { link: (t) => `/reset?token=${t}` } },
    });
    await flowsOf(built).requestPasswordReset('alice@example.com');
    await vi.waitFor(() => expect(logger.lines).toHaveLength(1));
    expect(logger.lines[0]).toContain('passwordReset.link');
    expect(logger.lines[0]).toContain('configuration');
    expect(logger.lines[0]).not.toContain('sv1.');
    expect(logger.lines[0]).not.toContain('alice@');
    expect(built.mailer.sent).toEqual([]);
  });

  it('logs fixed text when the reset link callback itself throws a configuration error', async () => {
    const logger = recordingLogger();
    built = await buildAccountApp({
      logger,
      accounts: {
        passwordReset: {
          link: (t) => {
            throw new AccountFlowConfigurationError(`bad link for ${t}`);
          },
        },
      },
    });
    await flowsOf(built).requestPasswordReset('alice@example.com');
    await vi.waitFor(() => expect(logger.lines).toHaveLength(1));
    expect(logger.lines[0]).not.toContain('sv1.');
    expect(logger.lines[0]).toContain('passwordReset.link');
  });

  it('propagates a mailer failure to the caller', async () => {
    built = await buildAccountApp();
    built.mailer.fail = true;
    await expect(flowsOf(built).sendEmailVerification('alice')).rejects.toThrow('smtp refused');
  });

  it('never accepts a verification token as a Bearer credential', async () => {
    built = await buildAccountApp();
    await flowsOf(built).sendEmailVerification('alice');
    const token = tokenOf(linkOf(built.mailer.sent[0]!));
    const response = await built.app.fetch(
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${token}` } }),
    );
    expect(response.status).toBe(401);
  });
});

describe('flows that were not configured', () => {
  it('refuse by name', async () => {
    built = await buildAccountApp({
      accounts: { passwordReset: undefined, emailVerification: undefined },
    });
    const flows = flowsOf(built);
    await expect(flows.requestPasswordReset('a@b.c')).rejects.toThrow(
      /passwordReset is not configured/,
    );
    await expect(flows.resetPassword('t', 'p')).rejects.toThrow(AccountFlowConfigurationError);
    await expect(flows.sendEmailVerification('alice')).rejects.toThrow(/emailVerification/);
    await expect(flows.verifyEmail('t')).rejects.toThrow(AccountFlowConfigurationError);
  });

  it('a configured flow without a registered mailer fails start', async () => {
    await expect(buildAccountApp({ withMailer: false })).rejects.toThrow(/mail/);
  });
});
