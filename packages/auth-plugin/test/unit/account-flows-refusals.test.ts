/**
 * The account-flow refusals that name a value's kind: the email of
 * `requestPasswordReset`, the new password of `resetPassword` (a secret, so
 * its kind only), and the tenant a token-issuing call states.
 *
 * The collaborators are never reached: every refusal below happens before the
 * directory, the signer or the mailer is touched.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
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

/** The error `run` refuses with, or `null`. */
function refuse(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => null,
    (error: unknown) => error,
  );
}

describe('account flows refuse a wrong value by naming its kind', () => {
  it('requestPasswordReset names the kind of the email', async () => {
    const refusal = await refuse(() => flows().requestPasswordReset(Promise.resolve() as never));
    expect(refusal).toBeInstanceOf(RangeError);
    expect((refusal as Error).message).toBe(
      'account flows: not an email address; received a promise.',
    );
  });

  it('resetPassword names only the kind of the new password', async () => {
    const refusal = await refuse(() => flows().resetPassword('t', Promise.resolve() as never));
    expect(refusal).toBeInstanceOf(RangeError);
    expect((refusal as Error).message).toBe(
      'account flows: a new password is 1 to 1024 characters; received a promise.',
    );
  });

  it('a token-issuing call names the kind of the tenant it stated', async () => {
    const refusal = await refuse(() =>
      flows().requestPasswordReset('alice@example.com', { tenantId: Promise.resolve() } as never),
    );
    expect(refusal).toBeInstanceOf(RangeError);
    expect((refusal as Error).message).toBe(
      'account flows: the tenant must be a non-empty, well-formed string; received a promise.',
    );
  });
});
