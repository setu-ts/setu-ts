/**
 * A failed account-mail send logs the error's name and code once, at warn, and
 * never its text, which can repeat the address, the link or the token. A directory outage during the lookup keeps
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
  it('a failed mail logs the name of its error once', async () => {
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
    expect(logger.lines[0]!.metadata).toEqual({ stage: 'send', error: 'Error' });
  });

  it('adds the code of the error or of its cause, and nothing that is not a plain code', async () => {
    const logged = async (error: unknown): Promise<unknown> => {
      const logger = recordingLogger();
      const flows = build(
        failingMailer(() => error as Error),
        directory(ALICE),
        logger,
      );
      await flows.requestPasswordReset(ALICE.email);
      await flows.drain();
      return logger.lines[0]!.metadata;
    };
    const refused = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    expect(await logged(refused)).toEqual({ stage: 'send', error: 'Error', code: 'ECONNREFUSED' });
    expect(await logged(new TypeError('wrapped', { cause: refused }))).toEqual({
      stage: 'send',
      error: 'TypeError',
      code: 'ECONNREFUSED',
    });
    expect(await logged(Object.assign(new Error('x'), { code: 550 }))).toEqual({
      stage: 'send',
      error: 'Error',
      code: 550,
    });
    const hostile = {
      name: ALICE.email,
      code: `https://app.test/${ALICE.email}`,
      get cause(): never {
        throw new Error('no cause');
      },
    };
    for (const value of [hostile, undefined, null, 'refused alice@example.com']) {
      expect(await logged(value)).toEqual({ stage: 'send', error: 'Error' });
    }
  });

  it('never logs the text of the error, which can repeat the address, the link and the token', async () => {
    const logger = recordingLogger();
    const mailer = failingMailer((message) => new Error(`refused ${JSON.stringify(message)}`));
    const flows = build(mailer, directory(ALICE), logger);
    await flows.requestPasswordReset(ALICE.email);
    await flows.drain();
    expect(logger.lines).toEqual([
      {
        message: 'account flows: password reset delivery failed',
        metadata: { stage: 'send', error: 'Error' },
      },
    ]);
  });

  it('an error nothing can inspect leaves no unhandled rejection', async () => {
    const { proxy, revoke } = Proxy.revocable(new Error('smtp down'), {});
    revoke();
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      const flows = build(
        failingMailer(() => proxy),
        directory(ALICE),
        recordingLogger(),
      );
      await expect(flows.requestPasswordReset(ALICE.email)).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await flows.drain();
    } finally {
      process.off('unhandledRejection', record);
    }
    expect(unhandled).toEqual([]);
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
