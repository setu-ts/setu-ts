/**
 * Unit tests for secret resolution.
 *
 * Every branch is driven, including a secrets manager that THROWS — that is the
 * real shape of a missing secret, since `ISecretManager.get` rejects rather than
 * returning null, and it is the branch the environment fallback depends on.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, SecretNotFoundError } from '@setu-ts/common';
import type { ISecretManager } from '@setu-ts/common';

import { SessionSecretMissingError } from '../../../src/errors.ts';
import { MIN_SECRET_LENGTH, resolveSecrets } from '../../../src/secret/secret-resolver.ts';
import { FakeRegistry } from '../../fixtures/context.ts';

const LONG = 'a'.repeat(MIN_SECRET_LENGTH);
const OTHER = 'b'.repeat(MIN_SECRET_LENGTH);

/** A secret manager whose behaviour per name is scripted. */
function manager(values: Record<string, string | Error>): ISecretManager {
  return {
    get: (name: string) => {
      const value = values[name];
      if (value === undefined) {
        return Promise.reject(new SecretNotFoundError(name));
      }
      if (value instanceof Error) {
        return Promise.reject(value);
      }
      return Promise.resolve(value);
    },
    has: (name: string) => Promise.resolve(typeof values[name] === 'string'),
    rotate: () => Promise.resolve(),
  };
}

describe('resolveSecrets', () => {
  it('reads configuration before the environment, splitting a rotation list', async () => {
    const registry = new FakeRegistry();
    registry.register(CAPABILITIES.CONFIG, { get: () => `${LONG},${OTHER}` });
    expect(
      await resolveSecrets({}, { services: registry, env: { SESSION_SECRET: OTHER } }),
    ).toEqual([LONG, OTHER]);
    registry.register(CAPABILITIES.SECRETS, manager({ SESSION_SECRET: OTHER }));
    expect(await resolveSecrets({}, { services: registry, env: {} })).toEqual([OTHER]);
  });

  it.each(['', undefined, 42])(
    'falls through an absent/non-string config value %s',
    async (value) => {
      const registry = new FakeRegistry();
      registry.register(CAPABILITIES.CONFIG, { get: () => value });
      expect(
        await resolveSecrets({}, { services: registry, env: { SESSION_SECRET: LONG } }),
      ).toEqual([LONG]);
    },
  );
  it('prefers an explicit string secret over everything else', async () => {
    const registry = new FakeRegistry();
    registry.register(CAPABILITIES.SECRETS, manager({ SESSION_SECRET: OTHER }));

    const secrets = await resolveSecrets(
      { secret: LONG },
      {
        services: registry,
        env: { SESSION_SECRET: OTHER },
      },
    );

    expect(secrets).toEqual([LONG]);
  });

  it('accepts an explicit rotation list in order', async () => {
    const secrets = await resolveSecrets(
      { secret: [LONG, OTHER] },
      {
        services: new FakeRegistry(),
        env: {},
      },
    );
    expect(secrets).toEqual([LONG, OTHER]);
  });

  it('preserves white space in explicit string and list secrets', async () => {
    const spaced = ` ${LONG} `;
    const deps = { services: new FakeRegistry(), env: {} };
    await expect(resolveSecrets({ secret: spaced }, deps)).resolves.toEqual([spaced]);
    await expect(resolveSecrets({ secret: [spaced, OTHER] }, deps)).resolves.toEqual([
      spaced,
      OTHER,
    ]);
  });

  it('reads from the secrets manager when no explicit secret is given', async () => {
    const registry = new FakeRegistry();
    registry.register(CAPABILITIES.SECRETS, manager({ SESSION_SECRET: LONG }));

    const secrets = await resolveSecrets({}, { services: registry, env: {} });
    expect(secrets).toEqual([LONG]);
  });

  it('reads the same ordered keys from managed, configured and environment text', async () => {
    const value = ` ${LONG} , , ${OTHER} , `;
    const configured = new FakeRegistry();
    configured.register(CAPABILITIES.CONFIG, { get: () => value });
    const managed = new FakeRegistry();
    managed.register(CAPABILITIES.SECRETS, manager({ SESSION_SECRET: value }));
    for (const deps of [
      { services: new FakeRegistry(), env: { SESSION_SECRET: value } },
      { services: configured, env: {} },
      { services: managed, env: {} },
    ]) {
      await expect(resolveSecrets({}, deps)).resolves.toEqual([LONG, OTHER]);
    }
    await expect(
      resolveSecrets({ secret: value }, { services: managed, env: {} }),
    ).resolves.toEqual([value]);
    managed.register(CAPABILITIES.SECRETS, manager({ SESSION_SECRET: `${LONG}, short` }));
    await expect(resolveSecrets({}, { services: managed, env: {} })).rejects.toThrow('index 1');
  });

  it('honours a custom secret name', async () => {
    const registry = new FakeRegistry();
    registry.register(CAPABILITIES.SECRETS, manager({ 'app/session': LONG }));

    const secrets = await resolveSecrets(
      { secretName: 'app/session' },
      {
        services: registry,
        env: {},
      },
    );
    expect(secrets).toEqual([LONG]);
  });

  it('falls back to the environment when the manager reports a missing secret', async () => {
    const registry = new FakeRegistry();
    registry.register(CAPABILITIES.SECRETS, manager({}));

    const secrets = await resolveSecrets(
      {},
      {
        services: registry,
        env: { SESSION_SECRET: LONG },
      },
    );
    expect(secrets).toEqual([LONG]);
  });

  it('requires a non-empty value from the secrets manager', async () => {
    const registry = new FakeRegistry();
    registry.register(CAPABILITIES.SECRETS, manager({ SESSION_SECRET: '' }));

    await expect(
      resolveSecrets({}, { services: registry, env: { SESSION_SECRET: LONG } }),
    ).rejects.toThrow("The store gave no text for session secret 'SESSION_SECRET'");
  });

  it('reads the environment when no secrets capability is registered', async () => {
    const secrets = await resolveSecrets(
      {},
      {
        services: new FakeRegistry(),
        env: { SESSION_SECRET: LONG },
      },
    );
    expect(secrets).toEqual([LONG]);
  });

  it('splits a comma-separated environment value into a rotation list', async () => {
    const secrets = await resolveSecrets(
      {},
      {
        services: new FakeRegistry(),
        env: { SESSION_SECRET: `${LONG}, ${OTHER}` },
      },
    );
    expect(secrets).toEqual([LONG, OTHER]);
  });

  it('ignores empty entries in a comma-separated value', async () => {
    const secrets = await resolveSecrets(
      {},
      {
        services: new FakeRegistry(),
        env: { SESSION_SECRET: `${LONG},,` },
      },
    );
    expect(secrets).toEqual([LONG]);
  });

  it('throws when nothing supplies a secret', async () => {
    await expect(resolveSecrets({}, { services: new FakeRegistry(), env: {} })).rejects.toThrow(
      SessionSecretMissingError,
    );
    await expect(resolveSecrets({}, { services: new FakeRegistry(), env: {} })).rejects.toThrow(
      'set SESSION_SECRET in configuration',
    );
  });

  it('treats an empty environment value as absent', async () => {
    await expect(
      resolveSecrets({}, { services: new FakeRegistry(), env: { SESSION_SECRET: '' } }),
    ).rejects.toThrow(SessionSecretMissingError);
  });

  it('names the variable it looked for', async () => {
    await expect(
      resolveSecrets({ secretName: 'MY_SECRET' }, { services: new FakeRegistry(), env: {} }),
    ).rejects.toThrow('MY_SECRET');
  });

  it('rejects a secret shorter than the minimum', async () => {
    await expect(
      resolveSecrets({ secret: 'too-short' }, { services: new FakeRegistry(), env: {} }),
    ).rejects.toThrow(SessionSecretMissingError);
  });

  it('reports which entry of a rotation list is too short', async () => {
    await expect(
      resolveSecrets({ secret: [LONG, 'nope'] }, { services: new FakeRegistry(), env: {} }),
    ).rejects.toThrow('index 1');
  });

  it('rejects a short secret from the environment', async () => {
    await expect(
      resolveSecrets({}, { services: new FakeRegistry(), env: { SESSION_SECRET: 'short' } }),
    ).rejects.toThrow('environment variable SESSION_SECRET');
  });

  it('rejects a short secret from the secrets manager', async () => {
    const registry = new FakeRegistry();
    registry.register(CAPABILITIES.SECRETS, manager({ SESSION_SECRET: 'short' }));

    await expect(resolveSecrets({}, { services: registry, env: {} })).rejects.toThrow(
      'secrets manager',
    );
  });

  it('rejects an empty explicit list', async () => {
    await expect(
      resolveSecrets({ secret: [] }, { services: new FakeRegistry(), env: {} }),
    ).rejects.toThrow('empty secret list');
  });

  it('accepts a secret exactly at the minimum length', async () => {
    const secrets = await resolveSecrets(
      { secret: 'x'.repeat(MIN_SECRET_LENGTH) },
      {
        services: new FakeRegistry(),
        env: {},
      },
    );
    expect(secrets.length).toBe(1);
  });
});

it('rejects a managed list with no keys and preserves validation of explicit entries', async () => {
  const registry = new FakeRegistry();
  registry.register(CAPABILITIES.SECRETS, manager({ SESSION_SECRET: ' , , ' }));
  await expect(resolveSecrets({}, { services: registry, env: {} })).rejects.toThrow(
    'empty secret list',
  );
  for (const secret of [42, [42]]) {
    await expect(
      resolveSecrets({ secret: secret as unknown as string }, { services: registry, env: {} }),
    ).rejects.toThrow('must be a string');
  }
});
