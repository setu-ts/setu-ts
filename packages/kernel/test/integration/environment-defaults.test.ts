import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { EnvVarSpec, IPlugin, IPluginContext, IRuntimeServices } from '@setu-ts/common';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** Variables this suite restores so a failed assertion cannot leak process state. */
const PROCESS_ENV_KEYS = [
  'SETU_M143S_DEFAULT',
  'SETU_M143S_PRESENT',
  'SETU_M143S_REQUIRED',
] as const;
/** Values present before this module's tests run. */
const ORIGINAL_PROCESS_ENV = new Map(PROCESS_ENV_KEYS.map((key) => [key, process.env[key]]));

/** Restores this suite's environment variables after each test. */
afterEach(() => {
  for (const key of PROCESS_ENV_KEYS) {
    const value = ORIGINAL_PROCESS_ENV.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Builds the kernel's mandatory runtime provider around a supplied environment. */
function runtimePlugin(env: Record<string, string | undefined>): IPlugin {
  const fake = createFakeRuntime({ env });
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, fake.adapter);
    },
  };
}

/** Declares one environment key and optionally reads it from `onInit`. */
function declaringPlugin(
  key: string,
  spec: EnvVarSpec,
  onInit?: (runtime: IRuntimeServices) => void,
  name = 'declaring-plugin',
): IPlugin {
  return {
    name,
    version: '1.0.0',
    register(ctx): void {
      ctx.environment.validate({ [key]: spec });
      if (onInit !== undefined) ctx.lifecycle.onInit(() => onInit(ctx.runtime));
    },
  };
}

describe('environment defaults', () => {
  it('writes an absent default as a string before onInit', async () => {
    delete process.env.SETU_M143S_DEFAULT;
    let seen: string | undefined;
    const app = createApplication({
      plugins: [
        runtimePlugin(process.env),
        declaringPlugin(
          'SETU_M143S_DEFAULT',
          { required: true, type: 'number', default: 42 },
          (runtime) => {
            seen = runtime.env.SETU_M143S_DEFAULT;
          },
        ),
      ],
    });

    await app.start();
    try {
      expect(process.env.SETU_M143S_DEFAULT).toBe('42');
      expect(seen).toBe('42');
    } finally {
      await app.stop();
    }
  });

  it('keeps a present environment value instead of replacing it with the default', async () => {
    process.env.SETU_M143S_PRESENT = 'kept';
    const app = createApplication({
      plugins: [
        runtimePlugin(process.env),
        declaringPlugin('SETU_M143S_PRESENT', { type: 'string', default: 'replacement' }),
      ],
    });

    await app.start();
    try {
      expect(process.env.SETU_M143S_PRESENT).toBe('kept');
    } finally {
      await app.stop();
    }
  });

  it('rejects a default that fails its declared type', async () => {
    delete process.env.SETU_M143S_DEFAULT;
    const app = createApplication({
      plugins: [
        runtimePlugin(process.env),
        declaringPlugin('SETU_M143S_DEFAULT', {
          required: true,
          type: 'number',
          default: 'not-a-number',
        }),
      ],
    });

    const failure = await app.start().then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(failure?.message).toContain(
      "Environment variable 'SETU_M143S_DEFAULT' expected a number (declared by declaring-plugin).",
    );
    // The value itself is never echoed.
    expect(failure?.message).not.toContain('not-a-number');
  });

  it('reports the variable and plugin when the runtime environment refuses a default write', async () => {
    const env = Object.freeze({}) as Record<string, string | undefined>;
    const app = createApplication({
      plugins: [
        runtimePlugin(env),
        declaringPlugin('SETU_M143S_DEFAULT', { required: true, default: 'value' }),
      ],
    });

    await expect(app.start()).rejects.toThrow(
      /SETU_M143S_DEFAULT.*declaring-plugin|declaring-plugin.*SETU_M143S_DEFAULT/,
    );
  });

  it('still refuses a required variable with no default', async () => {
    delete process.env.SETU_M143S_DEFAULT;
    const app = createApplication({
      plugins: [
        runtimePlugin(process.env),
        declaringPlugin('SETU_M143S_DEFAULT', { required: true }),
      ],
    });

    await expect(app.start()).rejects.toThrow(
      "Required environment variable 'SETU_M143S_DEFAULT' is missing (declared by declaring-plugin).",
    );
  });

  it.each([
    ['required first', true],
    ['default first', false],
  ])(
    'merges a required declaration with a default when registered %s',
    async (_label, requiredFirst) => {
      delete process.env.SETU_M143S_DEFAULT;
      const required = declaringPlugin(
        'SETU_M143S_DEFAULT',
        { required: true, type: 'string' },
        undefined,
        'plugin A',
      );
      const withDefault = declaringPlugin(
        'SETU_M143S_DEFAULT',
        { default: 'merged' },
        undefined,
        'plugin B',
      );
      const app = createApplication({
        plugins: [
          runtimePlugin(process.env),
          ...(requiredFirst ? [required, withDefault] : [withDefault, required]),
        ],
      });

      await app.start();
      try {
        expect(process.env.SETU_M143S_DEFAULT).toBe('merged');
      } finally {
        await app.stop();
      }
    },
  );

  it('rejects different defaults and leaves the variable absent', async () => {
    delete process.env.SETU_M143S_DEFAULT;
    const app = createApplication({
      plugins: [
        runtimePlugin(process.env),
        declaringPlugin('SETU_M143S_DEFAULT', { default: 'one' }, undefined, 'plugin A'),
        declaringPlugin('SETU_M143S_DEFAULT', { default: 'two' }, undefined, 'plugin B'),
      ],
    });

    await expect(app.start()).rejects.toThrow(
      "Environment variable 'SETU_M143S_DEFAULT' has conflicting defaults: one (declared by plugin A) and two (declared by plugin B).",
    );
    expect(process.env.SETU_M143S_DEFAULT).toBeUndefined();
  });

  it('accepts equal defaults from multiple plugins', async () => {
    delete process.env.SETU_M143S_DEFAULT;
    const app = createApplication({
      plugins: [
        runtimePlugin(process.env),
        declaringPlugin('SETU_M143S_DEFAULT', { default: 42 }, undefined, 'plugin A'),
        declaringPlugin('SETU_M143S_DEFAULT', { default: '42' }, undefined, 'plugin B'),
      ],
    });

    await app.start();
    try {
      expect(process.env.SETU_M143S_DEFAULT).toBe('42');
    } finally {
      await app.stop();
    }
  });

  it('does not write defaults when another variable violates its declaration', async () => {
    delete process.env.SETU_M143S_DEFAULT;
    delete process.env.SETU_M143S_REQUIRED;
    const app = createApplication({
      plugins: [
        runtimePlugin(process.env),
        declaringPlugin('SETU_M143S_DEFAULT', { default: 'deferred' }, undefined, 'default-plugin'),
        declaringPlugin('SETU_M143S_REQUIRED', { required: true }, undefined, 'required-plugin'),
      ],
    });

    await expect(app.start()).rejects.toThrow(/SETU_M143S_REQUIRED/);
    expect(process.env.SETU_M143S_DEFAULT).toBeUndefined();
  });

  it('undoes an earlier default write when a later one is refused', async () => {
    const backing: Record<string, string | undefined> = {};
    const env = new Proxy(backing, {
      set(target, key, value: string): boolean {
        if (key === 'SETU_ROLLBACK_SECOND') return false;
        target[key as string] = value;
        return true;
      },
    });
    const app = createApplication({
      plugins: [
        runtimePlugin(env),
        declaringPlugin('SETU_ROLLBACK_FIRST', { default: 'one' }, undefined, 'first-plugin'),
        declaringPlugin('SETU_ROLLBACK_SECOND', { default: 'two' }, undefined, 'second-plugin'),
      ],
    });

    await expect(app.start()).rejects.toThrow(/SETU_ROLLBACK_SECOND.*second-plugin/);
    expect(backing).not.toHaveProperty('SETU_ROLLBACK_FIRST');
  });

  it('reports a refused write when the environment throws on set, and rolls back the rest when one delete throws', async () => {
    const backing: Record<string, string | undefined> = {};
    const env = new Proxy(backing, {
      set(target, key, value: string): boolean {
        if (key === 'SETU_ROLLBACK_THIRD') throw new Error('read-only environment');
        target[key as string] = value;
        return true;
      },
      deleteProperty(target, key): boolean {
        if (key === 'SETU_ROLLBACK_FIRST') throw new Error('cannot delete');
        return Reflect.deleteProperty(target, key);
      },
    });
    const app = createApplication({
      plugins: [
        runtimePlugin(env),
        declaringPlugin('SETU_ROLLBACK_FIRST', { default: 'one' }, undefined, 'first-plugin'),
        declaringPlugin('SETU_ROLLBACK_SECOND', { default: 'two' }, undefined, 'second-plugin'),
        declaringPlugin('SETU_ROLLBACK_THIRD', { default: 'three' }, undefined, 'third-plugin'),
      ],
    });

    await expect(app.start()).rejects.toThrow(/Could not write default.*SETU_ROLLBACK_THIRD/);
    // The refused delete of the first key does not stop the rollback of the second.
    expect(backing).toEqual({ SETU_ROLLBACK_FIRST: 'one' });
  });

  it('puts a blank value back when a later default cannot be written', async () => {
    const backing: Record<string, string | undefined> = { SETU_BLANK: ' ' };
    const env = new Proxy(backing, {
      set: (target, key, value: string) =>
        key !== 'SETU_REFUSED' && Reflect.set(target, key, value),
    });
    const app = createApplication({
      plugins: [
        runtimePlugin(env),
        declaringPlugin('SETU_BLANK', { required: true, default: 'one' }, undefined, 'first'),
        declaringPlugin('SETU_REFUSED', { default: 'two' }, undefined, 'second'),
      ],
    });
    await expect(app.start()).rejects.toThrow(/Could not write default.*SETU_REFUSED/);
    expect(backing).toEqual({ SETU_BLANK: ' ' });
  });

  it('takes earlier defaults back when a later variable cannot be read', async () => {
    const backing: Record<string, string | undefined> = {};
    const env = new Proxy(backing, {
      get: (target, key) => {
        if (key === 'SETU_UNREADABLE' && 'SETU_EARLIER' in target) throw new Error('unreadable');
        return Reflect.get(target, key) as string | undefined;
      },
    });
    const app = createApplication({
      plugins: [
        runtimePlugin(env),
        declaringPlugin('SETU_EARLIER', { default: 'one' }, undefined, 'first'),
        declaringPlugin('SETU_UNREADABLE', { default: 'two' }, undefined, 'second'),
      ],
    });
    await expect(app.start()).rejects.toThrow(/Could not write default.*SETU_UNREADABLE/);
    expect(backing).toEqual({});
  });

  it('checks a variable named like an object member', async () => {
    const spec = JSON.parse('{"__proto__":{"required":true}}') as Record<string, EnvVarSpec>;
    const app = createApplication({
      plugins: [
        runtimePlugin(Object.create(null) as Record<string, string>),
        {
          name: 'declaring-plugin',
          version: '1.0.0',
          register: (ctx) => ctx.environment.validate(spec),
        },
      ],
    });
    await expect(app.start()).rejects.toThrow("'__proto__' is missing");
  });
});
