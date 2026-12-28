/**
 * The account-flow refusals that name a value's kind: the email of
 * `requestPasswordReset`, the new password of `resetPassword` (a secret, so
 * its kind only), and the tenant a token-issuing call states. Each reads a
 * refused promise's later failure, so it is never reported as unhandled.
 *
 * The collaborators are never reached: every refusal below happens before the
 * directory, the signer or the mailer is touched.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { AccountFlowsService } from '../../src/accounts/account-flows.ts';

/** A service whose collaborators are never reached by the refusals below. */
const flows = (): AccountFlowsService =>
  new AccountFlowsService({
    flows: {
      passwordReset: {
        link: (token: string) => `https://app.test/reset?token=${token}`,
      },
    },
    directory: {},
    signer: {},
    hasher: {},
    services: { has: () => false },
    runtime: {},
  } as never);

/** Runs `run` with a promise that fails 5 ms in, and reports what happened. */
async function refuse(run: (late: Promise<never>) => unknown) {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  const late = new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error('late')), 5);
  });
  try {
    // A synchronous throw and a rejection both arrive here.
    const refusal = await Promise.resolve()
      .then(() => run(late))
      .then(
        () => null,
        (error: unknown) => error,
      );
    // Nothing here handles the promise: only the refused place may.
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    return { refusal, unhandled };
  } finally {
    process.off('unhandledRejection', unhandled);
  }
}

describe('account flows refuse a wrong value by naming its kind', () => {
  it('requestPasswordReset names the kind of the email', async () => {
    const { refusal, unhandled } = await refuse((late) =>
      flows().requestPasswordReset(late as never),
    );
    expect(refusal).toBeInstanceOf(RangeError);
    expect((refusal as Error).message).toBe(
      'account flows: not an email address; received a promise.',
    );
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('resetPassword names only the kind of the new password', async () => {
    const { refusal, unhandled } = await refuse((late) =>
      flows().resetPassword('t', late as never),
    );
    expect(refusal).toBeInstanceOf(RangeError);
    expect((refusal as Error).message).toBe(
      'account flows: a new password is 1 to 1024 characters; received a promise.',
    );
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('a token-issuing call names the kind of the tenant it stated', async () => {
    const { refusal, unhandled } = await refuse((late) =>
      flows().requestPasswordReset('alice@example.com', { tenant: late } as never),
    );
    expect(refusal).toBeInstanceOf(RangeError);
    expect((refusal as Error).message).toBe(
      'account flows: the tenant must be a non-empty, well-formed string; received a promise.',
    );
    expect(unhandled).not.toHaveBeenCalled();
  });
});
