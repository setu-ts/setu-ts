import { describe, expect, it } from 'vitest';
import { AccountFlowConfigurationError, AuthPlugin } from '../../src/index.ts';
import type { AccountDirectory, AuthPluginOptions } from '../../src/index.ts';
import { resolveAccountFlows } from '../../src/accounts/config.ts';

const directory: AccountDirectory = {
  findByEmail: () => Promise.resolve(null),
  findById: () => Promise.resolve(null),
  setPasswordHash: () => Promise.resolve(true),
  markEmailVerified: () => Promise.resolve(true),
};
const link = (t: string): string => `https://app.test/?token=${t}`;
const stamp = (): string => 'v1';
const base: AuthPluginOptions = { signedValues: { secret: 'x'.repeat(32) } };

describe('resolveAccountFlows', () => {
  it('is absent without accounts', () => {
    expect(resolveAccountFlows(base)).toBeUndefined();
  });

  it('applies the default lifetimes and takes the stamp from signIn or accounts', () => {
    const fromSignIn = resolveAccountFlows({
      ...base,
      signIn: { providers: [], sessionStamp: stamp },
      accounts: { directory, passwordReset: { link }, emailVerification: { link } },
    });
    expect(fromSignIn?.passwordReset?.expiresIn).toBe('1h');
    expect(fromSignIn?.emailVerification?.expiresIn).toBe('24h');
    expect(fromSignIn?.sessionStamp).toBe(stamp);
    const own = (): string => 'own';
    expect(
      resolveAccountFlows({
        ...base,
        accounts: { directory, sessionStamp: own, passwordReset: { link } },
      })?.sessionStamp,
    ).toBe(own);
  });

  it.each(['template', 'subject', 'from'] as const)(
    'refuses an empty or non-string mail.%s by name',
    (field) => {
      for (const value of ['', 7, null]) {
        expect(() =>
          resolveAccountFlows({
            ...base,
            accounts: {
              directory,
              emailVerification: { link, mail: { [field]: value } as Record<string, never> },
            },
          }),
        ).toThrow(`accounts.emailVerification.mail.${field} must be a non-empty string`);
      }
    },
  );

  it('refuses two different stamp readers and accepts one function given to both', () => {
    const other = (): string => 'other';
    expect(() =>
      resolveAccountFlows({
        ...base,
        signIn: { providers: [], sessionStamp: stamp },
        accounts: { directory, sessionStamp: other, passwordReset: { link } },
      }),
    ).toThrow(/different functions; pass the same function to both, or set only one/);
    expect(() =>
      AuthPlugin({
        ...base,
        signIn: { providers: [], sessionStamp: stamp },
        accounts: { directory, sessionStamp: other },
      }),
    ).toThrow(AccountFlowConfigurationError);
    expect(
      resolveAccountFlows({
        ...base,
        signIn: { providers: [], sessionStamp: stamp },
        accounts: { directory, sessionStamp: stamp, passwordReset: { link } },
      })?.sessionStamp,
    ).toBe(stamp);
  });

  it('refuses each incomplete configuration by name', () => {
    const cases: [AuthPluginOptions, RegExp][] = [
      [{ accounts: { directory } }, /needs signedValues/],
      [
        {
          ...base,
          accounts: {
            directory: { ...directory, findById: undefined } as unknown as AccountDirectory,
          },
        },
        /missing findById/,
      ],
      [
        { ...base, accounts: { directory: undefined as unknown as AccountDirectory } },
        /missing findByEmail, findById, setPasswordHash, markEmailVerified/,
      ],
      [
        { ...base, accounts: { directory, passwordReset: { link } } },
        /set signIn.sessionStamp or accounts.sessionStamp/,
      ],
      [
        { ...base, accounts: { directory, emailVerification: {} as never } },
        /emailVerification.link/,
      ],
      [
        { ...base, accounts: { directory, emailVerification: null as never } },
        /emailVerification.link/,
      ],
      [
        { ...base, accounts: { directory, emailVerification: { link, expiresIn: '0s' } } },
        /expiresIn is invalid/,
      ],
      [
        {
          ...base,
          accounts: { directory, emailVerification: { link, expiresIn: null as never } },
        },
        /emailVerification.expiresIn is invalid/,
      ],
      [
        { ...base, accounts: { directory, emailVerification: { link, mail: { template: '' } } } },
        /mail.template/,
      ],
      [
        {
          ...base,
          accounts: { directory, emailVerification: { link, mail: { subject: 7 as never } } },
        },
        /\.subject must be a non-empty/,
      ],
      [
        { ...base, accounts: { directory, sessionStamp: 'v1' as never } },
        /sessionStamp must be a function/,
      ],
    ];
    for (const [options, message] of cases) {
      expect(() => resolveAccountFlows(options)).toThrow(AccountFlowConfigurationError);
      expect(() => resolveAccountFlows(options)).toThrow(message);
    }
  });

  it('runs at plugin construction', () => {
    expect(() => AuthPlugin({ accounts: { directory } })).toThrow(/needs signedValues/);
    expect(() => AuthPlugin({ signedValues: null as never })).toThrow(
      /signedValues must be an object/,
    );
  });

  it('declares the new capabilities and the mail dependency only when configured', () => {
    expect(AuthPlugin({}).provides).not.toContain('signed-values');
    expect(AuthPlugin({}).dependencies).toBeUndefined();
    const signed = AuthPlugin(base);
    expect(signed.provides).toContain('signed-values');
    expect(signed.provides).not.toContain('account-flows');
    const flows = AuthPlugin({ ...base, accounts: { directory, emailVerification: { link } } });
    expect(flows.provides).toEqual(expect.arrayContaining(['signed-values', 'account-flows']));
    expect(flows.dependencies).toEqual(['mail']);
    expect(AuthPlugin({ ...base, accounts: { directory } }).dependencies).toBeUndefined();
  });

  it('refuses non-object accounts and mail options by name', () => {
    expect(() => resolveAccountFlows({ ...base, accounts: null as never })).toThrow(
      /accounts must be an object/,
    );
    for (const mail of [null, 'x']) {
      expect(() =>
        resolveAccountFlows({
          ...base,
          accounts: { directory, emailVerification: { link, mail: mail as never } },
        }),
      ).toThrow(/mail must be an object/);
    }
  });
});
