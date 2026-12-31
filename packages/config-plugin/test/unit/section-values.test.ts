/**
 * Tests for section values, first-use section validation, and the
 * ConfigService snapshot shape.
 */
import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IConfig, IPluginContext, IRuntimeServices } from '@setu-ts/common';

import {
  ConfigPlugin,
  defineConfigSection,
  getConfigSection,
  loadConfig,
} from '../../src/index.ts';
import type { ConfigPluginOptions } from '../../src/options.ts';
import { ConfigService } from '../../src/services/config-service.ts';
import type { StructuralSchema } from '../../src/validators/config-validator.ts';
import { createFakeFileSystem, createRuntime } from '../fixtures/fake-runtime.ts';

async function registerPlugin(
  runtime: IRuntimeServices,
  options?: ConfigPluginOptions,
): Promise<IConfig> {
  const registry = new Map<string, unknown>();
  registry.set(CAPABILITIES.RUNTIME, runtime);
  const ctx = {
    services: {
      register(key: string, value: unknown): void {
        registry.set(key, value);
      },
      get(key: string): unknown {
        const value = registry.get(key);
        if (value === undefined) throw new Error(`Service not found: ${key}`);
        return value;
      },
      has(key: string): boolean {
        return registry.has(key);
      },
    },
  } as unknown as IPluginContext;
  await ConfigPlugin(options).register(ctx);
  return registry.get(CAPABILITIES.CONFIG) as IConfig;
}

function identitySchema<T>(): StructuralSchema<T> {
  return { parse: (input: unknown) => input as T };
}

describe('sections see values a schema dropped', () => {
  it('reads loaded text for a key the schema output does not own', async () => {
    const schema: StructuralSchema<unknown> = {
      parse: (input: unknown) => ({
        APP_PORT: Number((input as Record<string, string>)['APP_PORT']),
      }),
    };
    const section = defineConfigSection({
      prefix: 'APP_',
      keys: ['PORT', 'HOST'],
      schema: identitySchema<Record<string, unknown>>(),
    });

    const config = await loadConfig(
      createRuntime({ env: { APP_PORT: '3000', APP_HOST: 'raw-host' } }),
      { validationSchema: schema, sections: [section] },
    );

    expect(getConfigSection(config, section)).toEqual({ PORT: 3000, HOST: 'raw-host' });
    // `config.get()` still answers only what the schema returned.
    expect(config.get<number>('APP_PORT')).toBe(3000);
    expect(config.get<string>('APP_HOST')).toBeUndefined();
    expect(config.has('APP_HOST')).toBe(false);
  });

  it('reads loaded text for a key the schema removed from its input', async () => {
    const schema: StructuralSchema<unknown> = {
      parse: (input: unknown) => {
        delete (input as Record<string, string>)['APP_HOST'];
        return input;
      },
    };
    const section = defineConfigSection({
      prefix: 'APP_',
      keys: ['HOST'],
      schema: identitySchema<Record<string, unknown>>(),
    });
    const config = await loadConfig(createRuntime({ env: { APP_HOST: 'localhost' } }), {
      validationSchema: schema,
      sections: [section],
    });
    expect(config.has('APP_HOST')).toBe(false);
    expect(getConfigSection(config, section)).toEqual({ HOST: 'localhost' });
  });

  it('reads the schema value when the schema output owns the key', async () => {
    const schema: StructuralSchema<unknown> = {
      parse: () => ({ APP_PORT: 3000, APP_HOST: 'schema-host' }),
    };
    const section = defineConfigSection({
      prefix: 'APP_',
      keys: ['PORT', 'HOST'],
      schema: identitySchema<Record<string, unknown>>(),
    });

    const config = await loadConfig(
      createRuntime({ env: { APP_PORT: '3000', APP_HOST: 'raw-host' } }),
      { validationSchema: schema, sections: [section] },
    );

    expect(getConfigSection(config, section)).toEqual({ PORT: 3000, HOST: 'schema-host' });
  });

  it('keeps the dropped-value fallback when the loaded object is handed to the plugin', async () => {
    const schema: StructuralSchema<unknown> = {
      parse: (input: unknown) => ({
        APP_PORT: Number((input as Record<string, string>)['APP_PORT']),
      }),
    };
    const config = await loadConfig(
      createRuntime({ env: { APP_PORT: '3000', APP_HOST: 'raw-host' } }),
      {
        validationSchema: schema,
      },
    );
    const section = defineConfigSection({
      prefix: 'APP_',
      keys: ['PORT', 'HOST'],
      schema: identitySchema<Record<string, unknown>>(),
    });

    const registered = await registerPlugin(createRuntime({ env: {} }), {
      instance: config,
      sections: [section],
    });

    expect(registered).toBe(config);
    expect(getConfigSection(registered, section)).toEqual({ PORT: 3000, HOST: 'raw-host' });
    expect(Object.keys(config)).toEqual([]);
    expect(JSON.stringify(config)).toBe('{}');
    expect(inspect(config)).not.toContain('raw-host');
    expect(inspect(config)).not.toContain('APP_HOST');
  });
});

describe('sections on configs that never went through the loader', () => {
  function makeConfig(data: Record<string, unknown>): IConfig {
    return {
      get<T>(key: string, options?: { readonly default: T }): T | undefined {
        const value = data[key];
        return value === undefined ? options?.default : (value as T);
      },
      getOrThrow<T>(key: string): T {
        const value = data[key];
        if (value === undefined) throw new Error(`Configuration key "${key}" is not set.`);
        return value as T;
      },
      has(key: string): boolean {
        return data[key] !== undefined;
      },
    };
  }

  it('validates on first call, keeps a success, and does not keep a failure', () => {
    const data: Record<string, unknown> = { APP_MODE: 'bad-mode' };
    let parses = 0;
    const section = defineConfigSection({
      prefix: 'APP_',
      keys: ['MODE'],
      schema: {
        parse(input: unknown): unknown {
          parses += 1;
          if ((input as Record<string, unknown>)['MODE'] !== 'production') {
            throw Object.assign(new Error('canary-mode-SYNTHETIC'), {
              issues: [{ path: ['MODE'], code: 'invalid_value' }],
            });
          }
          return input;
        },
      },
    });
    const config = makeConfig(data);

    expect(() => getConfigSection(config, section)).toThrow(
      'Configuration section "APP_" validation failed: APP_MODE (invalid_value).',
    );
    expect(parses).toBe(1);

    // The failure was not kept: fixing the value retries the validation.
    data['APP_MODE'] = 'production';
    expect(getConfigSection(config, section)).toEqual({ MODE: 'production' });
    expect(parses).toBe(2);

    // The success is kept: no further parse.
    expect(getConfigSection(config, section)).toEqual({ MODE: 'production' });
    expect(parses).toBe(2);
  });

  it('keeps a section that the schema of another section reads', () => {
    let parses = 0;
    const inner = defineConfigSection({
      prefix: 'DB_',
      keys: ['URL'],
      schema: {
        parse(input: unknown): unknown {
          parses += 1;
          return input;
        },
      },
    });
    const config = makeConfig({ DB_URL: 'memory', APP_MODE: 'test' });
    const outer = defineConfigSection({
      prefix: 'APP_',
      keys: ['MODE'],
      schema: { parse: () => getConfigSection(config, inner) },
    });
    const nested = getConfigSection(config, outer);
    expect(getConfigSection(config, inner)).toBe(nested);
    expect(parses).toBe(1);
  });

  it('reads several sections from one config, each validated once', () => {
    const parsed: string[] = [];
    const section = (prefix: string) =>
      defineConfigSection({
        prefix,
        keys: ['MODE'],
        schema: {
          parse(input: unknown): unknown {
            parsed.push(prefix);
            return input;
          },
        },
      });
    const app = section('APP_');
    const db = section('DB_');
    const config = makeConfig({ APP_MODE: 'a', DB_MODE: 'd' });

    for (let round = 0; round < 2; round++) {
      expect(getConfigSection(config, app)).toEqual({ MODE: 'a' });
      expect(getConfigSection(config, db)).toEqual({ MODE: 'd' });
    }
    expect(parsed).toEqual(['APP_', 'DB_']);
  });

  it('still refuses an undeclared section on a loader-made config', async () => {
    let parses = 0;
    const section = defineConfigSection({
      prefix: 'APP_',
      keys: ['MODE'],
      schema: {
        parse(input: unknown): unknown {
          parses += 1;
          return input;
        },
      },
    });
    const config = await loadConfig(createRuntime({ env: { APP_MODE: 'production' } }));

    expect(() => getConfigSection(config, section)).toThrow(
      'Configuration section "APP_" was not validated at startup.',
    );
    expect(parses).toBe(0);
  });
});

describe('ConfigService snapshot shape', () => {
  it('keeps values out of inspection, JSON, and enumerable keys', () => {
    const config = new ConfigService({ SECRET: 'canary-secret-SYNTHETIC' });

    expect(Object.keys(config)).toEqual([]);
    expect(JSON.stringify(config)).toBe('{}');
    expect(inspect(config)).not.toContain('canary-secret-SYNTHETIC');
    expect(inspect(config)).not.toContain('SECRET');
  });

  it('treats prototype names as absent unless set', () => {
    const unset = new ConfigService({});
    expect(unset.get<string>('constructor')).toBeUndefined();
    expect(unset.get<string>('toString')).toBeUndefined();
    expect(unset.get<string>('__proto__')).toBeUndefined();
    expect(unset.has('constructor')).toBe(false);
    expect(unset.has('toString')).toBe(false);
    expect(unset.has('__proto__')).toBe(false);
    expect(() => unset.getOrThrow<string>('constructor')).toThrow(/"constructor"/);

    const set = new ConfigService(
      Object.fromEntries([
        ['constructor', 'set-constructor'],
        ['toString', 'set-toString'],
        ['__proto__', 'set-proto'],
      ]),
    );
    expect(set.get<string>('constructor')).toBe('set-constructor');
    expect(set.get<string>('toString')).toBe('set-toString');
    expect(set.get<string>('__proto__')).toBe('set-proto');
    expect(set.has('constructor')).toBe(true);
    expect(set.has('toString')).toBe(true);
    expect(set.has('__proto__')).toBe(true);
  });

  it('returns a null default and keeps a stored null', () => {
    const unset = new ConfigService({});
    expect(unset.get<string | null>('MISSING', { default: null })).toBeNull();

    const stored = new ConfigService({ KEY: null });
    expect(stored.get<string | null>('KEY')).toBeNull();
    expect(stored.get<string | null>('KEY', { default: 'fallback' })).toBeNull();
    expect(stored.has('KEY')).toBe(true);
    expect(stored.getOrThrow<string | null>('KEY')).toBeNull();
  });
});

describe('loading behaviour that stays as it is', () => {
  it('keeps earlier files ahead of later files', async () => {
    const config = await loadConfig(
      createRuntime({
        env: {},
        fs: createFakeFileSystem({
          '.env.local': 'SHARED=local\n',
          '.env': 'SHARED=base\n',
        }),
      }),
      { envFilePath: ['.env.local', '.env'] },
    );

    expect(config.get<string>('SHARED')).toBe('local');
  });

  it('keeps the environment ahead of files', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { SHARED: 'environment' },
        fs: createFakeFileSystem({ '.env': 'SHARED=file\n' }),
      }),
      { envFilePath: '.env' },
    );

    expect(config.get<string>('SHARED')).toBe('environment');
  });

  it('keeps missing-file rules', async () => {
    const runtime = createRuntime({ env: {}, fs: createFakeFileSystem({}) });
    await expect(loadConfig(runtime, { envFilePath: '.env' })).rejects.toThrow(
      "unable to read env file '.env'",
    );
    const skipped = await loadConfig(runtime, { envFilePath: '.env', envFileOptional: true });
    expect(skipped.has('ANYTHING')).toBe(false);
  });

  it('keeps refusing files on a runtime without a filesystem', async () => {
    await expect(
      loadConfig(createRuntime({ env: { MODE: 'production' } }), { envFilePath: '.env' }),
    ).rejects.toThrow('requires a runtime with filesystem support');
    const fromEnv = await loadConfig(createRuntime({ env: { MODE: 'production' } }));
    expect(fromEnv.get<string>('MODE')).toBe('production');
  });
});
