/**
 * A failed account-mail send logs its cause once, at warn, with no address,
 * link or token in the line — the operator could previously only read
 * "password reset delivery failed". A directory outage during the lookup keeps
 * the cause-free line it always had: a store error's own text may carry the
 * address or the port. The answer to the visitor never changes: the delivery
 * is detached, so the response is unaffected either way.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  ILogger,
  IMailer,
  IServiceRegistry,
  MailMessage,
  MailSendResult,
} from '@setu-ts/common';
import { AccountFlowsService } from '../../src/accounts/account-flows.ts';
import type { AccountDirectory } from '../../src/interfaces/index.ts';
import { SignedValuesService } from '../../src/signing/signed-values.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const SIGNING_SECRET = 'signing-secret-at-least-32-characters!!';

const ALICE = {
  id: 'alice',
  email: 'alice@example.com',
  emailVerified: false,
  passwordHash: 'pbkdf2$old',
};

/** One logged line, with its metadata. */
interface WarnLine {
  readonly message: string;
  readonly metadata: unknown;
}

/** A logger that records every warn with its metadata. */
function recordingLogger(): ILogger & { readonly lines: WarnLine[] } {
  const lines: WarnLine[] = [];
  const log = {
    level: 'warn' as const,
    lines,
    warn(m: string, md?: unknown) {
      lines.push({ message: m, metadata: md });
    },
    fatal(_m: string, _md?: unknown) {},
    error(_m: string, _md?: unknown) {},
    info(_m: string, _md?: unknown) {},
    debug(_m: string, _md?: unknown) {},
    trace(_m: string, _md?: unknown) {},
    child() {
      return log;
    },
  };
  return log as ILogger & { readonly lines: WarnLine[] };
}

/** A mailer whose every send fails with the error built from its message. */
function failingMailer(error: (message: MailMessage) => Error): IMailer {
  return {
    send: (message): Promise<MailSendResult> => Promise.reject(error(message)),
    sendTemplate: (): Promise<MailSendResult> => Promise.reject(new Error('not used')),
  };
}

/** A directory that answers the reset lookup with the given record, or fails. */
function directory(record: typeof ALICE | Error): AccountDirectory {
  return {
    findByEmail: () => (record instanceof Error ? Promise.reject(record) : Promise.resolve(record)),
  } as unknown as AccountDirectory;
}

/** Builds the flows over a failing mailer, a directory and a recording logger. */
function build(
  mailer: IMailer,
  people: AccountDirectory,
  logger: ILogger & { readonly lines: WarnLine[] },
  link = (token: string): string => `https://app.test/reset?token=${token}`,
): AccountFlowsService {
  const runtime = createFakeRuntime();
  return new AccountFlowsService({
    flows: {
      passwordReset: {
        link,
        expiresIn: '15m',
        mail: undefined,
      },
      emailVerification: undefined,
      sessionStamp: undefined,
    },
    directory: people,
    signer: new SignedValuesService(runtime, [SIGNING_SECRET]),
    hasher: { hash: () => Promise.resolve('pbkdf2$new') },
    services: {
      has: (token: string) => token === CAPABILITIES.LOGGER || token === CAPABILITIES.MAIL,
      get: (token: string) => (token === CAPABILITIES.LOGGER ? logger : mailer),
    } as unknown as IServiceRegistry,
    runtime,
  });
}

describe('the detached reset delivery log', () => {
  it('a failed mail logs its cause once', async () => {
    const logger = recordingLogger();
    const flows = build(
      failingMailer(() => new Error('smtp down')),
      directory(ALICE),
      logger,
    );
    await expect(flows.requestPasswordReset(ALICE.email)).resolves.toBeUndefined();
    await flows.drain();
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]!.message).toBe('account flows: password reset delivery failed');
    expect(logger.lines[0]!.metadata).toEqual({ stage: 'send', error: 'Error: smtp down' });
  });

  it('hides a link that carries the address and the token in another form', async () => {
    const logger = recordingLogger();
    let link = '';
    const flows = build(
      failingMailer(() => new Error(`refused ${link} end`)),
      directory(ALICE),
      logger,
      (token) => (link = `https://app.test/${ALICE.email}/reset/${btoa(token)}`),
    );
    await flows.requestPasswordReset(ALICE.email);
    await flows.drain();
    expect(link).not.toBe('');
    expect(logger.lines[0]!.metadata).toEqual({
      stage: 'send',
      error: 'Error: refused <hidden> end',
    });
  });

  it('hides a URL-encoded address, and the part of an address that a long error ends with', async () => {
    const text = async (message: string): Promise<string> => {
      const logger = recordingLogger();
      const flows = build(
        failingMailer(() => new Error(message)),
        directory(ALICE),
        logger,
      );
      await flows.requestPasswordReset(ALICE.email);
      await flows.drain();
      return (logger.lines[0]!.metadata as { error: string }).error;
    };
    expect(await text(`POST /v3/${encodeURIComponent(ALICE.email)}/messages`)).toBe(
      'Error: POST /v3/<hidden>/messages',
    );
    // Every cut position inside the address.
    for (let start = 8150; start < 8192; start++) {
      const shown = await text('x'.repeat(start) + ALICE.email + 'y'.repeat(100));
      expect(shown).toMatch(/^Error: x+(?:<hid?d?e?n?>?|<h?)?… \[truncated\]$/);
    }
  });

  it('hides the address and the token that the mail service repeats in its error', async () => {
    const logger = recordingLogger();
    let token = '';
    const mailer = failingMailer((message) => {
      token = /token=([\w.~-]+)/.exec(JSON.stringify(message))?.[1] ?? '';
      return new Error(`refused ALICE@example.com https://app.test/reset?token=${token} end`);
    });
    const flows = build(mailer, directory(ALICE), logger);
    await flows.requestPasswordReset('Alice@Example.com');
    await flows.drain();
    expect(token.length).toBeGreaterThan(20);
    expect(logger.lines[0]!.metadata).toEqual({
      stage: 'send',
      error: 'Error: refused <hidden> <hidden> end',
    });
  });

  it('hides an address whose domain the mail service writes in Punycode', async () => {
    const logger = recordingLogger();
    const email = 'anna@b\u00fccher.example';
    const flows = build(
      failingMailer(() => new Error(`refused anna@xn--bcher-kva.example and ${email}`)),
      directory({ ...ALICE, email }),
      logger,
    );
    await flows.requestPasswordReset(email);
    await flows.drain();
    expect(logger.lines[0]!.metadata).toEqual({
      stage: 'send',
      error: 'Error: refused <hidden> and <hidden>',
    });
  });

  it('a directory outage during the lookup keeps the cause-free line', async () => {
    const logger = recordingLogger();
    const flows = build(
      failingMailer(() => new Error('smtp down')),
      directory(new Error('connect ECONNREFUSED 127.0.0.1:6379')),
      logger,
    );
    await expect(flows.requestPasswordReset(ALICE.email)).resolves.toBeUndefined();
    await flows.drain();
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]!.message).toBe('account flows: password reset delivery failed');
    expect(logger.lines[0]!.metadata).toEqual({ stage: 'lookup' });
    expect(JSON.stringify(logger.lines)).not.toContain('ECONNREFUSED');
    expect(JSON.stringify(logger.lines)).not.toContain('6379');
  });
});
