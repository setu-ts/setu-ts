/**
 * Factory-time validation of secret-naming integrity entries, the
 * SECRETS/CONFIG ordering edges, and the synchronous register of the
 * literal-only form — all at the factory call or over a fake plugin context,
 * before any application exists. The resolution chain itself is exercised
 * through real kernel apps in the integration suites.
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IPluginContext,
  IRuntimeServices,
  ISecretManager,
  IServiceRegistry,
} from '@setu-ts/common';
import { AuditPlugin } from '../../src/index.ts';
import { resolveIntegrityKeys } from '../../src/integrity/secret-keys.ts';
import type {
  AuditIntegrityOptions,
  AuditPluginIntegrityOptions,
  AuditPluginOptions,
  AuditSecretKey,
} from '../../src/index.ts';

const SECRET = 'integrity-secret-that-is-at-least-32-bytes';

/** A fake runtime for the register tests — `subtle` is never used here. */
function makeTestRuntime(): IRuntimeServices {
  return {
    platform: () => 'node' as never,
    version: () => '1.0.0',
    hostname: () => 'localhost',
    uuid: () => 'test-uuid',
    randomBytes: () => new Uint8Array(),
    subtle: {} as SubtleCrypto,
    now: () => 1700000000000,
    hrtime: () => 0,
    setTimeout: () => 1 as never,
    clearTimeout: () => {},
    setInterval: () => 2 as never,
    clearInterval: () => {},
    env: {},
    exit: () => {
      throw new Error('exit');
    },
  };
}

/**
 * A fake plugin context over a plain service map, in the shape the existing
 * unit tests build: `services` doubles as the assertion target.
 */
function makeFakeContext(services: Record<string, unknown>): {
  ctx: IPluginContext;
  registered: Record<string, unknown>;
} {
  const registered = services;
  const ctx = {
    services: {
      get: (token: string) => registered[token],
      has: (token: string) => token in registered,
      register: (token: string, service: unknown) => {
        registered[token] = service;
      },
    },
    runtime: makeTestRuntime(),
    health: { register: () => {} },
    lifecycle: {
      onInit: () => {},
      onClose: () => {},
    },
  } as unknown as IPluginContext;
  return { ctx, registered };
}

/** A fake secret manager serving one value under any name. */
function fakeSecrets(value: string): ISecretManager {
  return {
    get: () => Promise.resolve(value),
    has: () => Promise.resolve(true),
    rotate: () => Promise.reject(new Error('read-only')),
  };
}

describe('AuditPlugin integrity secret names — factory-time validation', () => {
  /** Every refusal below names the key id and carries no key bytes. */
  function refusalMessage(build: () => unknown): string {
    let message = '';
    try {
      build();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    return message;
  }

  it('refuses a ref whose secretName is empty, missing or not a string, naming the key id', () => {
    const rows: ReadonlyArray<readonly [string, unknown]> = [
      ['an empty secretName', { secretName: '' }],
      ['a missing secretName', {}],
      ['an undefined secretName', { secretName: undefined }],
      ['a numeric secretName', { secretName: 42 }],
      ['a null secretName', { secretName: null }],
      ['an object with no secretName at all', new ArrayBuffer(64)],
    ];
    for (const [label, entry] of rows) {
      const build = () =>
        AuditPlugin({ integrity: { keys: { k1: entry as AuditSecretKey }, current: 'k1' } });
      expect(build, label).toThrow(RangeError);
      // The refusal names the key id — the operator's identifier — and the
      // setting, never a value.
      expect(refusalMessage(build), label).toContain("'k1'");
      expect(refusalMessage(build), label).toContain('secretName');
    }
  });

  it('refuses a current that names no key in a mixed literal and ref set', () => {
    const keys: AuditPluginIntegrityOptions['keys'] = {
      k1: SECRET,
      k2: { secretName: 'AUDIT_SIGNING_KEY' },
    };
    expect(() => AuditPlugin({ integrity: { keys, current: 'k3' } })).toThrow(
      "AuditPlugin integrity current key 'k3' is not one of the configured keys",
    );
    // `current` may name the ref: the id is in the set even though its bytes
    // are not read until start.
    expect(() => AuditPlugin({ integrity: { keys, current: 'k2' } })).not.toThrow();
  });

  it('accepts a mixed literal and ref set', () => {
    const plugin = AuditPlugin({
      integrity: {
        keys: { k1: SECRET, k2: new Uint8Array(32), k3: { secretName: 'AUDIT_SIGNING_KEY' } },
        current: 'k3',
      },
    });
    expect(plugin.name).toBe('audit-plugin');
  });

  it('still refuses a short literal key at factory time, before start', () => {
    // The negative control, unchanged by secret names: a literal under the
    // floor refuses when the factory is called, with no key bytes in the
    // message.
    const short = 'TOO-SHORT-SECRET';
    const build = () => AuditPlugin({ integrity: { keys: { k1: short }, current: 'k1' } });
    expect(build).toThrow(RangeError);
    expect(refusalMessage(build)).toContain('shorter than 32 bytes');
    expect(refusalMessage(build)).not.toContain(short);
    expect(refusalMessage(build)).not.toContain(SECRET);
  });

  it('refuses an entry that is neither a literal nor a ref, as before', () => {
    const rows: ReadonlyArray<readonly [string, unknown]> = [
      ['a number', 64],
      ['a null entry', null],
      ['a boolean', true],
    ];
    for (const [label, entry] of rows) {
      const build = () =>
        AuditPlugin({ integrity: { keys: { k1: entry as Uint8Array }, current: 'k1' } });
      expect(build, label).toThrow(RangeError);
      expect(refusalMessage(build), label).toContain("'k1'");
    }
  });
});

describe('AuditPlugin integrity secret names — plugin declaration', () => {
  it('declares the SECRETS and CONFIG edges only when an entry names a secret', () => {
    // No integrity, and literal-only: no new edges — existing applications
    // declare nothing new.
    expect(AuditPlugin().optionalDependencies).toEqual(['logger']);
    expect(
      AuditPlugin({ integrity: { keys: { k1: SECRET }, current: 'k1' } }).optionalDependencies,
    ).toEqual(['logger']);
    // A named entry orders SecretsPlugin and ConfigPlugin before this one.
    expect(
      AuditPlugin({
        integrity: { keys: { k1: { secretName: 'AUDIT_SIGNING_KEY' } }, current: 'k1' },
      }).optionalDependencies,
    ).toEqual(['logger', CAPABILITIES.SECRETS, CAPABILITIES.CONFIG]);
    // A mixed set names too.
    expect(
      AuditPlugin({
        integrity: { keys: { k1: SECRET, k2: { secretName: 'AUDIT_SIGNING_KEY' } }, current: 'k2' },
      }).optionalDependencies,
    ).toEqual(['logger', CAPABILITIES.SECRETS, CAPABILITIES.CONFIG]);
  });
});

describe('AuditPlugin integrity secret names — register stays synchronous without refs', () => {
  it('register returns undefined and registers the service synchronously for literal-only keys', () => {
    const { ctx, registered } = makeFakeContext({ [CAPABILITIES.RUNTIME]: makeTestRuntime() });
    const plugin = AuditPlugin({ integrity: { keys: { k1: SECRET }, current: 'k1' } });
    const result = plugin.register!(ctx);
    // Not a Promise: the literal-only form keeps its synchronous register.
    expect(result).toBeUndefined();
    expect(registered[CAPABILITIES.AUDIT]).toBeDefined();
  });

  it('register returns a Promise and resolves named keys at start', async () => {
    const { ctx, registered } = makeFakeContext({
      [CAPABILITIES.RUNTIME]: makeTestRuntime(),
      [CAPABILITIES.SECRETS]: fakeSecrets(SECRET),
    });
    const plugin = AuditPlugin({
      integrity: { keys: { k1: { secretName: 'AUDIT_SIGNING_KEY' } }, current: 'k1' },
    });
    const result = plugin.register!(ctx);
    expect(result).toBeInstanceOf(Promise);
    // The service does not exist while the keys are being resolved: nothing
    // can be written unsigned or under a placeholder key.
    expect(registered[CAPABILITIES.AUDIT]).toBeUndefined();
    await result;
    expect(registered[CAPABILITIES.AUDIT]).toBeDefined();
  });
});

describe('AuditPlugin integrity secret names — barrel exports', () => {
  it('the secret-naming integrity types are nameable from the barrel', () => {
    const secretKey: AuditSecretKey = { secretName: 'AUDIT_SIGNING_KEY' };
    const pluginIntegrity: AuditPluginIntegrityOptions = {
      keys: { '2026-12': secretKey, k1: SECRET },
      current: '2026-12',
    };
    const opts: AuditPluginOptions = { integrity: pluginIntegrity };
    expect(opts.integrity?.current).toBe('2026-12');
    // The literal-only form is unchanged and still accepted by the factory.
    const literal: AuditIntegrityOptions = { keys: { k1: SECRET }, current: 'k1' };
    const literalOpts: AuditPluginOptions = { integrity: literal };
    expect(literalOpts.integrity).toBe(literal);
  });
});

describe('AuditPlugin integrity key ids — an own `__proto__` id', () => {
  /**
   * Key ids are free strings the operator picks, so a record loaded from JSON
   * can carry `__proto__` as one: `JSON.parse` defines it as a real OWN
   * property. Copying the entries into a plain `{}` runs the prototype
   * setter instead, silently dropping the entry (or re-parenting the copy).
   */
  it('is kept in the resolved record beside another current key', async () => {
    const keys = JSON.parse(
      `{"__proto__": ${JSON.stringify(SECRET)}, "alt": ${JSON.stringify(SECRET)}}`,
    ) as AuditPluginIntegrityOptions['keys'];
    const resolved = await resolveIntegrityKeys(
      { keys, current: 'alt' },
      { has: () => false } as unknown as IServiceRegistry,
      makeTestRuntime(),
    );
    // The id survives the copy as a real own property, with its value — and
    // `current` still names a key of the resolved record.
    expect(Object.hasOwn(resolved.keys, '__proto__')).toBe(true);
    expect(resolved.keys['__proto__']).toBe(SECRET);
    expect(Object.hasOwn(resolved.keys, 'alt')).toBe(true);
    expect(resolved.keys['alt']).toBe(SECRET);
  });
});
