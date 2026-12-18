/**
 * Secret-naming audit integrity keys through REAL kernel apps: the
 * resolution order (secrets manager → configuration → environment) with a
 * fake `ISecretManager` and a fake `IConfig` registered by tiny test
 * plugins, the refusals when nothing is set or the value is under the floor,
 * the provider's error never copied into a refusal, rotation across the
 * literal and named ids, no placeholder window before start finishes, and
 * the caller's `keys` record changing nothing after the factory call.
 *
 * Every precedence row sets the losing sources to DIFFERENT values, so a
 * rule read backwards fails: SECRETS and env both set to different values,
 * CONFIG and env both set to different values.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IApplication,
  IConfig,
  IAuditLogger,
  IPlugin,
  IPluginContext,
  ILogger,
  ISecretManager,
  LogMetadata,
} from '@setu-ts/common';
import { AuditPlugin, verifyAuditEntries } from '../../src/index.ts';
import type {
  AuditIntegrityOptions,
  AuditPluginIntegrityOptions,
  AuditSecretKey,
  StoredAuditEntry,
} from '../../src/index.ts';

/** The secret name the fakes and the environment rows are set under. */
const KEY_NAME = 'SETU_TEST_AUDIT_INTEGRITY_KEY';

/** Distinct ≥32-byte values, one per source: a precedence mistake is observable. */
const MANAGED = 'managed-secret-value-for-the-audit-trail-32b';
const FROM_ENV = 'env-secret-value-for-the-audit-trail-32b';
const FROM_CONFIG = 'config-secret-value-for-the-audit-trail-32';
const ROTATED = 'rotated-secret-value-for-the-audit-trail-32';
const LITERAL = 'literal-secret-value-for-the-audit-trail-32';
/** Exactly 31 UTF-8 bytes — one under the floor. */
const SHORT_VALUE = 'short-secret-value'.padEnd(31, '!');

const previousKey = process.env[KEY_NAME];

afterEach(() => {
  if (previousKey === undefined) delete process.env[KEY_NAME];
  else process.env[KEY_NAME] = previousKey;
});

/**
 * A fake `ISecretManager` for the resolution tests: the read behaviour is
 * injected — a value, a rejection, a synchronous throw, a non-string — and
 * every requested name is recorded, so precedence and fall-through are
 * observable.
 */
class TestSecretManager implements ISecretManager {
  readonly requested: string[] = [];

  constructor(private readonly read: (name: string) => Promise<string>) {}

  get(name: string): Promise<string> {
    this.requested.push(name);
    // NOT `async`: a `read` that throws synchronously throws OUT of `get`,
    // which is the shape the fall-through test needs.
    return this.read(name);
  }

  has(_name: string): Promise<boolean> {
    return Promise.resolve(true);
  }

  rotate(_name: string, _value: string): Promise<void> {
    return Promise.reject(new Error('read-only'));
  }
}

/** A fake `IConfig` over a fixed snapshot, for the CONFIG-source tests. */
class TestConfig implements IConfig {
  constructor(private readonly values: Readonly<Record<string, unknown>>) {}

  get<T>(key: string): T | undefined;
  get<T>(key: string, options: { readonly default: T }): T;
  get<T>(key: string, options?: { readonly default?: T }): T | undefined {
    const value = this.values[key];
    return value === undefined ? options?.default : (value as T);
  }

  getOrThrow<T>(key: string): T {
    const value = this.values[key];
    if (value === undefined) throw new Error(`Configuration key "${key}" is not set.`);
    return value as T;
  }

  has(key: string): boolean {
    return this.values[key] !== undefined;
  }
}

/** A tiny test plugin registering a fake `ISecretManager` under SECRETS. */
function secretsPlugin(manager: ISecretManager): IPlugin {
  return {
    name: 'test-secrets-plugin',
    version: '0.0.0',
    provides: [CAPABILITIES.SECRETS],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.SECRETS, manager);
    },
  };
}

/** A tiny test plugin registering a fake `IConfig` under CONFIG. */
function configPlugin(values: Readonly<Record<string, unknown>>): IPlugin {
  return {
    name: 'test-config-plugin',
    version: '0.0.0',
    provides: [CAPABILITIES.CONFIG],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.CONFIG, new TestConfig(values));
    },
  };
}

/** A capturing `ILogger`: the `log` storage routes every record here. */
function makeCaptureLogger(): { logger: ILogger; records: StoredAuditEntry[] } {
  const records: StoredAuditEntry[] = [];
  const logger: ILogger = {
    level: 'info',
    fatal: () => {},
    error: () => {},
    warn: () => {},
    info: (_message: string, metadata?: LogMetadata) => {
      if (metadata !== undefined) records.push(metadata as unknown as StoredAuditEntry);
    },
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return { logger, records };
}

interface HarnessOptions {
  /** The audit plugin to register; built from `integrity` when absent. */
  readonly plugin?: IPlugin;
  readonly integrity?: AuditPluginIntegrityOptions;
  readonly secrets?: ISecretManager;
  readonly config?: Readonly<Record<string, unknown>>;
  /** The capture to record entries into; a fresh one by default. */
  readonly capture?: { logger: ILogger; records: StoredAuditEntry[] };
}

interface Harness {
  readonly app: IApplication;
  readonly records: StoredAuditEntry[];
  stop(): Promise<void>;
}

/** Starts a real kernel app with the audit plugin over a capturing log sink. */
async function startHarness(options: HarnessOptions): Promise<Harness> {
  const capture = options.capture ?? makeCaptureLogger();
  const integrity = options.integrity;
  const audit =
    options.plugin ??
    AuditPlugin({
      storage: 'log',
      options: { logger: capture.logger },
      ...(integrity === undefined ? {} : { integrity }),
    });
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ...(options.secrets === undefined ? [] : [secretsPlugin(options.secrets)]),
      ...(options.config === undefined ? [] : [configPlugin(options.config)]),
      audit,
    ],
  });
  await app.start();
  return { app, records: capture.records, stop: () => app.stop() };
}

/** Writes one entry through the app's audit service. */
async function logOne(app: IApplication): Promise<void> {
  await app.services.get<IAuditLogger>(CAPABILITIES.AUDIT).log({
    action: 'user.login',
    resource: 'session',
    result: 'success',
  });
}

const NAMED: AuditPluginIntegrityOptions = {
  keys: { '2026-12': { secretName: KEY_NAME } },
  current: '2026-12',
};

describe('AuditPlugin integrity named keys — resolution order (real kernel app)', () => {
  it('uses the secret found in SECRETS, even when the environment holds a different value', async () => {
    // The opposite precedence rule would sign with the env value; the entry
    // below verifies with the managed one and NOT with the env one.
    process.env[KEY_NAME] = FROM_ENV;
    const manager = new TestSecretManager(() => Promise.resolve(MANAGED));
    const harness = await startHarness({ integrity: NAMED, secrets: manager });
    try {
      await logOne(harness.app);
      const [entry] = harness.records;
      expect(entry?.integrity?.keyId).toBe('2026-12');
      // Read under the configured name, once.
      expect(manager.requested).toEqual([KEY_NAME]);
      expect((await verifyAuditEntries([entry!], { '2026-12': MANAGED })).valid).toBe(true);
      const wrong = await verifyAuditEntries([entry!], { '2026-12': FROM_ENV });
      expect(wrong.valid).toBe(false);
      expect(wrong.failures).toEqual([{ id: entry!.id, reason: 'mac-mismatch' }]);
    } finally {
      await harness.stop();
    }
  });

  it('falls through to CONFIG when SECRETS rejects, and CONFIG beats the environment', async () => {
    process.env[KEY_NAME] = FROM_ENV;
    const manager = new TestSecretManager(() => Promise.reject(new Error('provider down')));
    const harness = await startHarness({
      integrity: NAMED,
      secrets: manager,
      config: { [KEY_NAME]: FROM_CONFIG },
    });
    try {
      await logOne(harness.app);
      const [entry] = harness.records;
      expect(manager.requested).toEqual([KEY_NAME]);
      // The CONFIG value signed it — not the env value the opposite rule
      // would have used, and not a refusal.
      expect((await verifyAuditEntries([entry!], { '2026-12': FROM_CONFIG })).valid).toBe(true);
      const wrong = await verifyAuditEntries([entry!], { '2026-12': FROM_ENV });
      expect(wrong.valid).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it('falls through to the environment when SECRETS holds none and CONFIG holds none', async () => {
    const rows: ReadonlyArray<readonly [string, (name: string) => Promise<string>]> = [
      ['an empty string', () => Promise.resolve('')],
      ['a non-string', () => Promise.resolve(7 as unknown as string)],
      ['a rejection', () => Promise.reject(new Error('no such secret'))],
    ];
    for (const [label, read] of rows) {
      process.env[KEY_NAME] = FROM_ENV;
      const manager = new TestSecretManager(read);
      const harness = await startHarness({ integrity: NAMED, secrets: manager });
      try {
        await logOne(harness.app);
        const [entry] = harness.records;
        // The env value signed it: the manager's "none" fell through.
        expect((await verifyAuditEntries([entry!], { '2026-12': FROM_ENV })).valid, label).toBe(
          true,
        );
        const wrong = await verifyAuditEntries([entry!], { '2026-12': MANAGED });
        expect(wrong.valid, label).toBe(false);
      } finally {
        await harness.stop();
      }
    }
  });

  it('falls through to the environment when CONFIG holds a non-string', async () => {
    process.env[KEY_NAME] = FROM_ENV;
    const harness = await startHarness({
      integrity: NAMED,
      config: { [KEY_NAME]: 7 },
    });
    try {
      await logOne(harness.app);
      const [entry] = harness.records;
      expect((await verifyAuditEntries([entry!], { '2026-12': FROM_ENV })).valid).toBe(true);
      const wrong = await verifyAuditEntries([entry!], { '2026-12': FROM_CONFIG });
      expect(wrong.valid).toBe(false);
    } finally {
      await harness.stop();
    }
  });

  it('refuses to start with the named message when nothing is set under the name', async () => {
    const rows: ReadonlyArray<readonly [string, string | undefined, ISecretManager | undefined]> = [
      ['no source at all', undefined, undefined],
      ['an empty environment value', '', undefined],
      [
        'SECRETS holding none',
        undefined,
        new TestSecretManager(() => Promise.reject(new Error('none'))),
      ],
    ];
    for (const [label, envValue, secrets] of rows) {
      if (envValue === undefined) delete process.env[KEY_NAME];
      else process.env[KEY_NAME] = envValue;
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          ...(secrets === undefined ? [] : [secretsPlugin(secrets)]),
          AuditPlugin({
            storage: 'log',
            options: { logger: makeCaptureLogger().logger },
            integrity: NAMED,
          }),
        ],
      });
      // ONE start attempt: a start that failed after registration is refused
      // by name on a second call, so the error is captured from the first.
      let error: unknown;
      try {
        await app.start();
      } catch (caught) {
        error = caught;
      }
      expect(error, label).toBeInstanceOf(RangeError);
      expect((error as Error).message, label).toBe(
        `AuditPlugin integrity key '2026-12' names secret '${KEY_NAME}', which is not set`,
      );
    }
  });

  it('builds no storage when a named key refuses the start', async () => {
    // A 'log' storage with no logger throws as soon as it is built. The secret
    // refusal must win: the storage is created only after every named key
    // resolved, so a refused start leaves nothing open without its close hook.
    delete process.env[KEY_NAME];
    const app = createApplication({
      plugins: [RuntimePlugin(), AuditPlugin({ storage: 'log', integrity: NAMED })],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe(
      `AuditPlugin integrity key '2026-12' names secret '${KEY_NAME}', which is not set`,
    );
  });

  it('refuses to start on a 31-byte secret and puts no part of the value in the refusal', async () => {
    process.env[KEY_NAME] = SHORT_VALUE;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        AuditPlugin({
          storage: 'log',
          options: { logger: makeCaptureLogger().logger },
          integrity: NAMED,
        }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RangeError);
    const message = (error as Error).message;
    // The floor's own message, plus the secret the key was read from.
    expect(message).toContain('shorter than 32 bytes');
    expect(message).toContain(`(secret '${KEY_NAME}')`);
    // The bare value — and a distinctive slice of it — appear nowhere.
    expect(message).not.toContain(SHORT_VALUE);
    expect(message).not.toContain(SHORT_VALUE.slice(0, 16));
  });

  it('falls through when a SECRETS get throws synchronously', async () => {
    process.env[KEY_NAME] = FROM_ENV;
    const manager = new TestSecretManager(() => {
      throw new Error('manager down');
    });
    const harness = await startHarness({ integrity: NAMED, secrets: manager });
    try {
      await logOne(harness.app);
      const [entry] = harness.records;
      expect(manager.requested).toEqual([KEY_NAME]);
      // The synchronous throw was "not found here": the env value signed it.
      expect((await verifyAuditEntries([entry!], { '2026-12': FROM_ENV })).valid).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it('never copies a provider error into the refusal', async () => {
    const MARKER = 'MARKER_PROVIDER_ERROR';
    delete process.env[KEY_NAME];
    const manager = new TestSecretManager(() =>
      Promise.reject(
        new Error(`provider down at /secure/path/${MARKER}: could not read ${KEY_NAME}`),
      ),
    );
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        secretsPlugin(manager),
        AuditPlugin({
          storage: 'log',
          options: { logger: makeCaptureLogger().logger },
          integrity: NAMED,
        }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RangeError);
    // The refusal is the plugin's own named message: the provider's marker
    // and its path are nowhere in it.
    expect((error as Error).message).toBe(
      `AuditPlugin integrity key '2026-12' names secret '${KEY_NAME}', which is not set`,
    );
    expect((error as Error).message).not.toContain(MARKER);
    expect((error as Error).message).not.toContain('/secure/path');
  });
});

describe('AuditPlugin integrity named keys — rotation', () => {
  it('signs new entries under the named keyId while entries signed earlier under the literal id still verify with both keys', async () => {
    const keys: AuditPluginIntegrityOptions['keys'] = {
      '2025-12': LITERAL,
      '2026-12': { secretName: KEY_NAME },
    };
    // First run: `current` is still the literal id.
    const first = await startHarness({
      integrity: { keys, current: '2025-12' },
      secrets: new TestSecretManager(() => Promise.resolve(ROTATED)),
    });
    try {
      await logOne(first.app);
    } finally {
      await first.stop();
    }
    // Second run: `current` moved to the named id.
    const second = await startHarness({
      integrity: { keys, current: '2026-12' },
      secrets: new TestSecretManager(() => Promise.resolve(ROTATED)),
    });
    try {
      await logOne(second.app);
    } finally {
      await second.stop();
    }
    const trail = [...first.records, ...second.records];
    expect(trail.map((entry) => entry.integrity?.keyId)).toEqual(['2025-12', '2026-12']);
    // Both keys supplied: the whole trail verifies.
    const both = await verifyAuditEntries(trail, { '2025-12': LITERAL, '2026-12': ROTATED });
    expect(both.valid).toBe(true);
    // With only the old literal key, the newer entry is unknown-key.
    const oldOnly = await verifyAuditEntries(trail, { '2025-12': LITERAL });
    expect(oldOnly.valid).toBe(false);
    expect(oldOnly.failures).toEqual([{ id: trail[1]!.id, reason: 'unknown-key' }]);
  });
});

describe('AuditPlugin integrity named keys — no placeholder window', () => {
  it('registers CAPABILITIES.AUDIT only after every named key is resolved', async () => {
    const gate = Promise.withResolvers<string>();
    const requested = Promise.withResolvers<void>();
    const manager: ISecretManager = {
      get(_name: string): Promise<string> {
        requested.resolve();
        return gate.promise;
      },
      has: () => Promise.resolve(true),
      rotate: () => Promise.reject(new Error('read-only')),
    };
    const { logger, records } = makeCaptureLogger();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        secretsPlugin(manager),
        AuditPlugin({ storage: 'log', options: { logger }, integrity: NAMED }),
      ],
    });
    const starting = app.start();
    try {
      // The resolution is in flight: the audit capability must not exist yet,
      // and no entry may have been written.
      await requested.promise;
      expect(app.services.has(CAPABILITIES.AUDIT)).toBe(false);
      expect(records).toHaveLength(0);
      gate.resolve(ROTATED);
      await starting;
      expect(app.services.has(CAPABILITIES.AUDIT)).toBe(true);
      await logOne(app);
      const [entry] = records;
      expect((await verifyAuditEntries([entry!], { '2026-12': ROTATED })).valid).toBe(true);
    } finally {
      // Release the gate even on a failed assertion, so start cannot hang.
      gate.resolve(ROTATED);
      await starting.catch(() => {});
      await app.stop().catch(() => {});
    }
  });
});

describe('AuditPlugin integrity named keys — caller mutation', () => {
  it('keeps no reference to the caller keys record: mutating it after the factory call changes nothing', async () => {
    process.env[KEY_NAME] = FROM_ENV;
    const capture = makeCaptureLogger();
    const literalBytes = new Uint8Array(new TextEncoder().encode(LITERAL));
    const keys: Record<string, string | Uint8Array | AuditSecretKey> = {
      '2025-12': literalBytes,
      '2026-12': { secretName: KEY_NAME },
    };
    // `current` on the literal id, so the copied bytes are what signs. The
    // plugin is built HERE, then its caller record is mutated below.
    const plugin = AuditPlugin({
      storage: 'log',
      options: { logger: capture.logger },
      integrity: { keys, current: '2025-12' },
    });
    // Mutate the caller's record AFTER the factory call: the ref's name, the
    // literal's bytes, a replacement value, and an entry that would have
    // failed validation had the record been read again.
    (keys['2026-12'] as AuditSecretKey & { secretName: string }).secretName = 'MUTATED_NAME';
    literalBytes[0] ^= 0xff;
    keys['2025-12'] = 'mutated-literal-value-that-is-long-enough';
    keys['injected'] = 'x';
    delete keys['2026-12'];
    const manager = new TestSecretManager(() => Promise.resolve(ROTATED));
    const harness = await startHarness({ plugin, secrets: manager, capture });
    try {
      await logOne(harness.app);
      const [entry] = harness.records;
      // The ref was resolved under the ORIGINAL name — the snapshot's, not
      // the mutated record's.
      expect(manager.requested).toEqual([KEY_NAME]);
      // The literal that signed carries the ORIGINAL bytes: the entry
      // verifies with LITERAL, not with the mutated byte string.
      expect((await verifyAuditEntries([entry!], { '2025-12': LITERAL })).valid).toBe(true);
      const wrong = await verifyAuditEntries([entry!], {
        '2025-12': 'mutated-literal-value-that-is-long-enough',
      });
      expect(wrong.valid).toBe(false);
      // Start did not fail over the injected short key or the deleted ref:
      // the plugin validates and resolves its own frozen copy, made at the
      // factory call.
    } finally {
      await harness.stop();
    }
  });
});

describe('AuditPlugin integrity key ids — an own `__proto__` id', () => {
  /**
   * Key ids are free strings the operator picks, so a record loaded from JSON
   * can carry `__proto__` as one: `JSON.parse` defines it as a real OWN
   * property, and the base validators and sinks all accept it. The factory's
   * and the resolver's copies used to go through plain `{}` records, where an
   * assignment to `'__proto__'` runs the prototype setter instead — a string
   * value is silently dropped, an object value re-parents the copy — so a
   * `__proto__` key was refused with a message claiming it was not
   * configured, or dropped from the snapshot without a word.
   */
  it('signs and verifies when the `__proto__` literal is the current key', async () => {
    const keys = JSON.parse(
      `{"__proto__": ${JSON.stringify(LITERAL)}}`,
    ) as AuditPluginIntegrityOptions['keys'];
    const harness = await startHarness({ integrity: { keys, current: '__proto__' } });
    try {
      await logOne(harness.app);
      const [entry] = harness.records;
      expect(entry?.integrity?.keyId).toBe('__proto__');
      // The verifier takes the literal form; this record holds only literals.
      expect(
        (await verifyAuditEntries([entry!], keys as AuditIntegrityOptions['keys'])).valid,
      ).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it('resolves, signs and verifies when the `__proto__` named entry is the current key', async () => {
    process.env[KEY_NAME] = FROM_ENV;
    const keys = JSON.parse(
      `{"__proto__": {"secretName": ${JSON.stringify(KEY_NAME)}}}`,
    ) as AuditPluginIntegrityOptions['keys'];
    const harness = await startHarness({
      integrity: { keys, current: '__proto__' },
      secrets: new TestSecretManager(() => Promise.resolve(MANAGED)),
    });
    try {
      await logOne(harness.app);
      const [entry] = harness.records;
      expect(entry?.integrity?.keyId).toBe('__proto__');
      // The MANAGED value signed it, not the env value it must fall past.
      expect(
        (await verifyAuditEntries([entry!], JSON.parse(`{"__proto__": "${MANAGED}"}`))).valid,
      ).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it('keeps the `__proto__` key beside another current key, and the trail verifies', async () => {
    const keys = JSON.parse(
      `{"__proto__": ${JSON.stringify(LITERAL)}, "alt": ${JSON.stringify(ROTATED)}}`,
    ) as AuditPluginIntegrityOptions['keys'];
    const harness = await startHarness({ integrity: { keys, current: 'alt' } });
    try {
      await logOne(harness.app);
      const [entry] = harness.records;
      expect(entry?.integrity?.keyId).toBe('alt');
      // The whole record — the `__proto__` key included — is the keyset the
      // trail verifies under.
      expect(
        (await verifyAuditEntries([entry!], keys as AuditIntegrityOptions['keys'])).valid,
      ).toBe(true);
    } finally {
      await harness.stop();
    }
  });
});
