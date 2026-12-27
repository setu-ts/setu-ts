import { describe, expect, it } from 'vitest';

import { compilePasskeys } from '../../src/passkeys/ceremonies.ts';
import { MemoryPasskeyStore } from '../../src/stores/passkey-store.ts';
import { AuthPluginConfigurationError } from '../../src/errors.ts';
import { AuthPlugin } from '../../src/plugin/auth-plugin.ts';
import type { PasskeyOptions } from '../../src/interfaces/index.ts';

/** A valid option the refusals mutate. */
function valid(overrides: Partial<PasskeyOptions> = {}): PasskeyOptions {
  return {
    rpId: 'localhost',
    rpName: 'Setu Test',
    origins: ['https://localhost'],
    store: new MemoryPasskeyStore(),
    resolvePrincipal: () => Promise.resolve(null),
    ...overrides,
  };
}

describe('compilePasskeys', () => {
  it('applies the userVerification default', () => {
    const compiled = compilePasskeys(valid());
    expect(compiled.userVerification).toBe('required');
    expect(compilePasskeys(valid({ userVerification: 'preferred' })).userVerification).toBe(
      'preferred',
    );
  });

  it('lowercases the rpId', () => {
    const compiled = compilePasskeys(
      valid({ rpId: 'Example.com', origins: ['https://app.example.com'] }),
    );
    expect(compiled.rpId).toBe('example.com');
  });

  it('accepts an rpId that is a registrable suffix of the origin host', () => {
    const compiled = compilePasskeys(
      valid({ rpId: 'example.com', origins: ['https://app.example.com'] }),
    );
    expect(compiled.rpId).toBe('example.com');
  });

  it('accepts an http origin on a loopback host', () => {
    const compiled = compilePasskeys(
      valid({ rpId: 'localhost', origins: ['http://localhost:8443'] }),
    );
    expect(compiled.origins).toEqual(['http://localhost:8443']);
  });

  it('refuses an empty rpId or rpName', () => {
    expect(() => compilePasskeys(valid({ rpId: '' }))).toThrow(AuthPluginConfigurationError);
    expect(() => compilePasskeys(valid({ rpName: '' }))).toThrow(AuthPluginConfigurationError);
  });

  it('refuses an rpId carrying a scheme, port or path', () => {
    expect(() => compilePasskeys(valid({ rpId: 'https://example.com' }))).toThrow(
      AuthPluginConfigurationError,
    );
    expect(() => compilePasskeys(valid({ rpId: 'example.com:443' }))).toThrow(
      AuthPluginConfigurationError,
    );
  });

  it('refuses an rpId that is not the origin host or a suffix of it', () => {
    expect(() =>
      compilePasskeys(valid({ rpId: 'other.com', origins: ['https://example.com'] })),
    ).toThrow(AuthPluginConfigurationError);
  });

  it('refuses an empty origin list', () => {
    expect(() => compilePasskeys(valid({ origins: [] }))).toThrow(AuthPluginConfigurationError);
  });

  it('refuses a non-https origin off loopback', () => {
    expect(() =>
      compilePasskeys(valid({ rpId: 'example.com', origins: ['http://example.com'] })),
    ).toThrow(AuthPluginConfigurationError);
  });

  it('refuses an origin carrying a path', () => {
    expect(() =>
      compilePasskeys(valid({ rpId: 'example.com', origins: ['https://example.com/app'] })),
    ).toThrow(AuthPluginConfigurationError);
  });

  it('refuses a store that does not implement the port', () => {
    expect(() => compilePasskeys(valid({ store: {} as unknown as MemoryPasskeyStore }))).toThrow(
      AuthPluginConfigurationError,
    );
  });

  it('refuses a non-function resolvePrincipal', () => {
    expect(() =>
      compilePasskeys(
        valid({ resolvePrincipal: undefined as unknown as PasskeyOptions['resolvePrincipal'] }),
      ),
    ).toThrow(AuthPluginConfigurationError);
  });

  it('refuses a userVerification outside the three defined values', () => {
    expect(() =>
      compilePasskeys(valid({ userVerification: 'sometimes' as unknown as 'required' })),
    ).toThrow(AuthPluginConfigurationError);
  });

  it('refuses a malformed option when AuthPlugin(...) is called, before any application exists', () => {
    // Construction, not register(): the refusal must not wait for app.start().
    expect(() =>
      AuthPlugin({
        signIn: {
          providers: [],
          passkeys: {
            rpId: 'localhost',
            rpName: 'Test',
            origins: ['ftp://localhost'],
            store: new MemoryPasskeyStore(),
            resolvePrincipal: () => null,
          },
        },
      }),
    ).toThrow(AuthPluginConfigurationError);
  });

  it('refuses a userName that is not a function', () => {
    expect(() => compilePasskeys(valid({ userName: 'alice' as never }))).toThrow(
      'signIn.passkeys userName must be a function',
    );
  });

  it('refuses a mayRegister that is not a function', () => {
    expect(() =>
      compilePasskeys({
        ...{
          rpId: 'localhost',
          rpName: 'Test',
          origins: ['http://localhost'],
          store: new MemoryPasskeyStore(),
          resolvePrincipal: () => null,
        },
        mayRegister: 'yes',
      } as unknown as PasskeyOptions),
    ).toThrow(AuthPluginConfigurationError);
  });
});

describe('M139a passkey localhost names', () => {
  it('verifies a ceremony issued for a localhost subdomain', async () => {
    const { createCeremoniesHarness, registrationOptionsOf } =
      await import('../fixtures/passkey-ceremonies.ts');
    const { VirtualAuthenticator, toBase64Url } =
      await import('../fixtures/virtual-authenticator.ts');
    const harness = createCeremoniesHarness({
      passkeys: { rpId: 'acme.localhost', origins: ['http://acme.localhost:3000'] },
    });
    const options = await registrationOptionsOf(harness);
    const authenticator = await VirtualAuthenticator.create('ES256');
    const config = harness.ceremonies.config;
    const body = await authenticator.registrationResult({
      challenge: options.challenge,
      rpId: config.rpId,
      origin: config.origins[0]!,
    });
    expect(await harness.ceremonies.verifyRegistration(harness.ctx, body, { id: 'alice' })).toEqual(
      { ok: true, credentialId: toBase64Url(authenticator.credentialId) },
    );
  });
  it('accepts localhost subdomains and still refuses IPv6 RP IDs', () => {
    expect(
      compilePasskeys(valid({ rpId: 'acme.localhost', origins: ['http://acme.localhost:3000'] }))
        .origins,
    ).toEqual(['http://acme.localhost:3000']);
    expect(() => compilePasskeys(valid({ origins: ['http://[::1]'] }))).toThrow(
      AuthPluginConfigurationError,
    );
  });
});

describe('passkey client-data refusal controls', () => {
  it.each([null, 42])('refuses JSON primitives in clientDataJSON: %j', async (value) => {
    const { createCeremoniesHarness } = await import('../fixtures/passkey-ceremonies.ts');
    const { VirtualAuthenticator, toBase64Url } =
      await import('../fixtures/virtual-authenticator.ts');
    const harness = createCeremoniesHarness();
    const options = await harness.ceremonies.authenticationOptions(harness.ctx);
    const authenticator = await VirtualAuthenticator.create('ES256');
    const body = await authenticator.assertionResult({
      challenge: options.challenge,
      rpId: 'localhost',
      origin: 'http://localhost',
    });
    body.response.clientDataJSON = toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
    expect(await harness.ceremonies.verifyAuthentication(harness.ctx, body)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});
