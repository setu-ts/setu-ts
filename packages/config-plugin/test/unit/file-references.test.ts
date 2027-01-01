/**
 * File-only reference expansion: `${NAME}` fills in only in values whose
 * winning source is a file, escapes are a file-value rule, and errors name
 * the holding variable without values.
 *
 * @module
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimePlatform } from '@setu-ts/common';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  ConfigDiagnosticsSnapshot,
  IConfigDiagnosticsSource,
  IPluginContext,
} from '@setu-ts/common';

import { defineConfigSection, getConfigSection } from '../../src/index.ts';
import { ConfigPlugin } from '../../src/plugin/config-plugin.ts';
import type { ConfigPluginOptions } from '../../src/options.ts';
import { loadConfig } from '../../src/services/load-config.ts';
import { loadEnvWithProvenance } from '../../src/services/env-loader.ts';
import { expandVariables } from '../../src/services/variable-expander.ts';
import { createFakeFileSystem, createRuntime } from '../fixtures/fake-runtime.ts';

/** Registers the plugin and returns the provenance source it registered. */
async function registerAndGetSnapshot(
  runtime: ReturnType<typeof createRuntime>,
  options: ConfigPluginOptions,
): Promise<ConfigDiagnosticsSnapshot> {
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
  const source = registry.get(CAPABILITIES.CONFIG_DIAGNOSTICS) as IConfigDiagnosticsSource;
  return source.snapshot('instance-1');
}

const PRELOAD_CASES = [
  {
    line: 'SETU_PLAIN=${SETU_HOST} # note',
    node: '${SETU_HOST}',
    deno: 'local',
    bun: 'local',
    value: 'local',
  },
  {
    line: 'SETU_HASH=${SETU_HOST}#suffix',
    node: '${SETU_HOST}',
    deno: 'local',
    bun: 'local',
    value: 'local',
  },
  {
    line: "SETU_SINGLE='${SETU_HOST} # text'",
    node: '${SETU_HOST} # text',
    deno: '${SETU_HOST} # text',
    bun: 'local # text',
    value: 'local # text',
  },
  {
    line: 'SETU_DOUBLE="${SETU_HOST}\\nend"',
    node: '${SETU_HOST}\nend',
    deno: 'local\nend',
    bun: 'local\nend',
    value: 'local\nend',
  },
  {
    line: 'SETU_TAB="${SETU_HOST}\\tend"',
    node: '${SETU_HOST}\\tend',
    deno: 'local\\tend',
    bun: 'local\\tend',
    value: 'local\tend',
  },
  {
    line: 'export SETU_EXPORT=${SETU_HOST}',
    node: '${SETU_HOST}',
    deno: 'local',
    bun: 'local',
    value: 'local',
  },
  {
    line: 'SETU_ESCAPED="\\${SETU_HOST}"',
    node: '\\${SETU_HOST}',
    deno: '${SETU_HOST}',
    bun: '${SETU_HOST}',
    value: '${SETU_HOST}',
  },
  { line: 'SETU_PRICE="a\\$b"', node: 'a\\$b', deno: 'a$b', bun: 'a$b', value: 'a$b' },
] as const;

const preloadKey = (line: string): string => line.split('=', 1)[0]!.replace('export ', '');
const preloadFile = ['SETU_HOST=local', ...PRELOAD_CASES.map(({ line }) => line)].join('\n');
const preloadPlatforms = ['node', 'deno', 'bun'] as const satisfies readonly RuntimePlatform[];

describe('runtime dotenv preloading', () => {
  it.each(preloadPlatforms)(
    'gives whole values for what %s read from the file',
    async (platform) => {
      const observed = Object.fromEntries(
        PRELOAD_CASES.map((entry) => [preloadKey(entry.line), entry[platform]]),
      );
      const config = await loadConfig(
        createRuntime({
          platform,
          env: { SETU_HOST: 'local', ...observed },
          fs: createFakeFileSystem({ '.env': preloadFile }),
        }),
        { envFilePath: '.env' },
      );
      for (const entry of PRELOAD_CASES) {
        // Deno and Bun fill the references in themselves, so their value stands.
        const expected = platform === 'node' ? entry.value : entry[platform];
        expect(config.get(preloadKey(entry.line)), entry.line).toBe(expected);
      }
    },
  );

  it('matches the values read by Node with --env-file', async () => {
    await mkdir('.tmp', { recursive: true });
    const dir = await mkdtemp(join('.tmp', 'config-preload-'));
    try {
      const path = join(dir, '.env');
      await writeFile(path, preloadFile);
      const keys = PRELOAD_CASES.map(({ line }) => preloadKey(line));
      const stdout = execFileSync(
        process.execPath,
        [
          `--env-file=${path}`,
          '-p',
          `JSON.stringify(${JSON.stringify(keys)}.map(key => process.env[key]))`,
        ],
        { encoding: 'utf8', env: {} },
      );
      expect(JSON.parse(stdout)).toEqual(PRELOAD_CASES.map((entry) => entry.node));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('uses the winning file origin for a section and records a distinct override as environment', async () => {
    const section = defineConfigSection({
      prefix: 'DB_',
      keys: ['URL'],
      schema: { parse: (input: unknown) => input },
    });
    const runtime = createRuntime({
      platform: 'node',
      env: { DB_HOST: 'local', DB_URL: 'postgres://${DB_HOST}/app', OTHER: 'base-${DB_HOST}' },
      fs: createFakeFileSystem({
        '.env.local': 'DB_HOST=local\nDB_URL=postgres://${DB_HOST}/app\nOTHER=local-${DB_HOST}',
        '.env': 'DB_URL=base-${DB_HOST}\nOTHER=base-${DB_HOST}',
      }),
    });
    const options = {
      envFilePath: ['.env.local', '.env'],
      sections: [section],
      diagnostics: {
        enabled: true as const,
        keys: { DB_HOST: 'host', DB_URL: 'url', OTHER: 'other' },
        files: { '.env.local': 'local', '.env': 'base' },
      },
    };
    expect(getConfigSection(await loadConfig(runtime, options), section)).toEqual({
      URL: 'postgres://local/app',
    });
    const snapshot = await registerAndGetSnapshot(runtime, options);
    expect(snapshot.entries.find((entry) => entry.keyAlias === 'url')).toMatchObject({
      origin: 'file',
      sourceAlias: 'local',
      expanded: true,
      referenceAliases: ['host'],
      overriddenSourceAliases: ['base'],
    });
    expect(snapshot.entries.find((entry) => entry.keyAlias === 'other')).toMatchObject({
      origin: 'environment',
      expanded: false,
    });
    const disabled = await loadConfig(runtime, { ...options, expandVariables: false });
    expect(disabled.get('DB_URL')).toBe('postgres://${DB_HOST}/app');
    expect(disabled.get('OTHER')).toBe('base-${DB_HOST}');
    const all = await loadConfig(runtime, { ...options, expandVariables: 'all' });
    expect(all.get('OTHER')).toBe('base-local');
  });
});

describe('fileKeys from loadEnvWithProvenance', () => {
  it('returns the winning file keys always, without diagnostics', async () => {
    const result = await loadEnvWithProvenance(
      createRuntime({
        env: { SHARED: 'from-env' },
        fs: createFakeFileSystem({ '.env': 'SHARED=from-file\nONLY_FILE=file-value\n' }),
      }),
      { envFilePath: '.env' },
    );
    expect(result.fileKeys).toEqual(new Set(['ONLY_FILE']));
  });

  it('keeps a key in fileKeys when a higher-precedence file wins over a lower one', async () => {
    const result = await loadEnvWithProvenance(
      createRuntime({
        env: {},
        fs: createFakeFileSystem({
          '.env.local': 'SHARED=local\n',
          '.env': 'SHARED=base\n',
        }),
      }),
      { envFilePath: ['.env.local', '.env'] },
    );
    expect(result.values['SHARED']).toBe('local');
    expect(result.fileKeys).toEqual(new Set(['SHARED']));
  });
});

describe('file-only expansion', () => {
  it('fills references only in file values; environment values arrive exactly as set', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { USER: 'env-user', PASSWORD: 'pa${USER}ss', UNKNOWN_REF: '${UNKNOWN}', RAW: 'a\\$b' },
        fs: createFakeFileSystem({
          '.env': 'HOST=file-host\nURL=postgres://${HOST}/app\n',
        }),
      }),
      { envFilePath: '.env' },
    );
    expect(config.get<string>('URL')).toBe('postgres://file-host/app');
    expect(config.get<string>('PASSWORD')).toBe('pa${USER}ss');
    expect(config.get<string>('UNKNOWN_REF')).toBe('${UNKNOWN}');
    expect(config.get<string>('RAW')).toBe('a\\$b');
  });

  it('expands preloaded values from the winning dotenv file', async () => {
    const config = await loadConfig(
      createRuntime({
        platform: 'node',
        env: {
          HOST: 'local',
          URL: 'postgres://${HOST}/app',
          PRICE: 'a\\$b',
          OTHER: 'base-${HOST}',
        },
        fs: createFakeFileSystem({
          '.env.local':
            'HOST=local\nURL=postgres://${HOST}/app # database\nPRICE="a\\$b"\nOTHER=local-${HOST}\n',
          '.env': 'URL=base-${HOST}\nOTHER=base-${HOST}\n',
        }),
      }),
      { envFilePath: ['.env.local', '.env'] },
    );
    expect(config.get<string>('URL')).toBe('postgres://local/app');
    expect(config.get<string>('PRICE')).toBe('a$b');
    expect(config.get<string>('OTHER')).toBe('base-${HOST}');
  });

  it('gives the environment value when a key is in both a file and the environment', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { SHARED: 'env-${HOST}', HOST: 'env-host' },
        fs: createFakeFileSystem({ '.env': 'SHARED=file-${HOST}\nHOST=file-host\n' }),
      }),
      { envFilePath: '.env' },
    );
    expect(config.get<string>('SHARED')).toBe('env-${HOST}');
    expect(config.get<string>('HOST')).toBe('env-host');
  });

  it('resolves a file reference to a file key or an environment variable, inserting the latter as set', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { ENV_HOST: 'env-${UNSET}', ENV_SECRET: 'env-secret-value' },
        fs: createFakeFileSystem({
          '.env':
            'FILE_HOST=file-host\nURL=${FILE_HOST}\nENV_URL=${ENV_HOST}\nSECRET_URL=${ENV_SECRET}\n',
        }),
      }),
      { envFilePath: '.env' },
    );
    expect(config.get<string>('URL')).toBe('file-host');
    // The environment text goes in as it is and is not searched again.
    expect(config.get<string>('ENV_URL')).toBe('env-${UNSET}');
    expect(config.get<string>('SECRET_URL')).toBe('env-secret-value');
  });

  it('does not validate references in an environment value that displaces a file value', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { VALUE: 'runtime-value' },
        fs: createFakeFileSystem({ '.env': 'VALUE=${MISSING}\n' }),
      }),
      { envFilePath: '.env' },
    );
    expect(config.get<string>('VALUE')).toBe('runtime-value');
  });
});

describe('escapes in file values', () => {
  it('turns \\$ into $ and starts no reference, while a bare $ stays', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { NAME: 'expanded' },
        fs: createFakeFileSystem({
          '.env': 'ESCAPED=\\${NAME}\nPRICE=a\\$b\nCOST=$5\nBAD=${x-y}\nDEFAULTED=${X:-default}\n',
        }),
      }),
      { envFilePath: '.env' },
    );
    expect(config.get<string>('ESCAPED')).toBe('${NAME}');
    expect(config.get<string>('PRICE')).toBe('a$b');
    expect(config.get<string>('COST')).toBe('$5');
    expect(config.get<string>('BAD')).toBe('${x-y}');
    expect(config.get<string>('DEFAULTED')).toBe('${X:-default}');
  });

  it('handles escapes and references in one pass, so a filled-in value is never read again', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { INNER: 'inner-value' },
        fs: createFakeFileSystem({
          '.env': 'ESCAPED=\\${INNER}\nUSE=${ESCAPED}\nMIXED=\\$${INNER}\n',
        }),
      }),
      { envFilePath: '.env' },
    );
    // ESCAPED expands to the literal ${INNER}; USE fills it in but does not
    // expand the inserted literal again.
    expect(config.get<string>('ESCAPED')).toBe('${INNER}');
    expect(config.get<string>('USE')).toBe('${INNER}');
    // The escaped $ stays literal while the following real reference fills in.
    expect(config.get<string>('MIXED')).toBe('$inner-value');
  });
});

describe('reference errors', () => {
  it('names the holding variable and the missing name for an unknown reference, with no values', async () => {
    await expect(
      loadConfig(
        createRuntime({
          env: { DB_PASSWORD: 'test-token-1' },
          fs: createFakeFileSystem({ '.env': 'DATABASE_URL=postgres://${DB_HOST}/app\n' }),
        }),
        { envFilePath: '.env' },
      ),
    ).rejects.toThrow(/'DATABASE_URL' refers to 'DB_HOST', which is not set/);
    let message = '';
    try {
      await loadConfig(
        createRuntime({
          env: { DB_PASSWORD: 'test-token-1' },
          fs: createFakeFileSystem({ '.env': 'DATABASE_URL=postgres://${DB_HOST}/app\n' }),
        }),
        { envFilePath: '.env' },
      );
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).not.toContain('test-token-1');
  });

  it('names the immediate holder when a chain reaches an unknown reference', async () => {
    await expect(
      loadConfig(
        createRuntime({
          env: {},
          fs: createFakeFileSystem({ '.env': 'URL=${HOST}\nHOST=${MISSING}\n' }),
        }),
        { envFilePath: '.env' },
      ),
    ).rejects.toThrow(/'HOST' refers to 'MISSING', which is not set/);
  });

  it('says how to write a dollar sign for a file value only', async () => {
    const hint = "write '\\$' for a dollar sign";
    await expect(
      loadConfig(
        createRuntime({ env: {}, fs: createFakeFileSystem({ '.env': 'A=${MISSING}\n' }) }),
        { envFilePath: '.env' },
      ),
    ).rejects.toThrow(hint);
    await expect(
      loadConfig(createRuntime({ env: { A: '${MISSING}' } }), { expandVariables: 'all' }),
    ).rejects.not.toThrow(hint);
  });

  it('stops on a circular reference, naming the holder and the cycle', async () => {
    await expect(
      loadConfig(
        createRuntime({
          env: {},
          fs: createFakeFileSystem({ '.env': 'A=${B}\nB=${A}\n' }),
        }),
        { envFilePath: '.env' },
      ),
    ).rejects.toThrow(/refers to 'A', which is part of a circular reference: A -> B -> A/);
  });

  it('treats inherited names as unknown', async () => {
    for (const name of ['constructor', 'toString', '__proto__']) {
      await expect(
        loadConfig(
          createRuntime({
            env: {},
            fs: createFakeFileSystem({ '.env': `VALUE=\${${name}}\n` }),
          }),
          { envFilePath: '.env' },
        ),
      ).rejects.toThrow(new RegExp(`'VALUE' refers to '${name}', which is not set`));
    }
  });

  it('treats an own __proto__ key as an ordinary key', () => {
    const values: Record<string, string> = {};
    Object.defineProperty(values, '__proto__', {
      value: 'proto-value',
      enumerable: true,
      writable: true,
      configurable: true,
    });
    values['USE'] = 'prefix-${__proto__}';
    const expanded = expandVariables(values, undefined, {
      fileKeys: new Set(['__proto__', 'USE']),
    });
    expect(Object.hasOwn(expanded, '__proto__')).toBe(true);
    expect(expanded['__proto__']).toBe('proto-value');
    expect(expanded['USE']).toBe('prefix-proto-value');
  });
});

describe('expandVariables option', () => {
  it('expands file values by default', async () => {
    const config = await loadConfig(
      createRuntime({
        env: {},
        fs: createFakeFileSystem({ '.env': 'HOST=file-host\nURL=http://${HOST}\n' }),
      }),
      { envFilePath: '.env' },
    );
    expect(config.get<string>('URL')).toBe('http://file-host');
  });

  it("'all' also fills references in environment values, as before", async () => {
    const config = await loadConfig(
      createRuntime({ env: { HOST: 'env-host', URL: 'http://${HOST}' } }),
      {
        expandVariables: 'all',
      },
    );
    expect(config.get<string>('URL')).toBe('http://env-host');
  });

  it("'all' never unescapes environment values", async () => {
    const config = await loadConfig(createRuntime({ env: { RAW: 'a\\$b', HOST: 'env-host' } }), {
      expandVariables: 'all',
    });
    expect(config.get<string>('RAW')).toBe('a\\$b');
  });

  it('false changes nothing at all, backslashes included', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { HOST: 'env-host' },
        fs: createFakeFileSystem({ '.env': 'URL=http://${HOST}\nESCAPED=\\${HOST}\n' }),
      }),
      { envFilePath: '.env', expandVariables: false },
    );
    expect(config.get<string>('URL')).toBe('http://${HOST}');
    expect(config.get<string>('ESCAPED')).toBe('\\${HOST}');
  });

  it.each(['yes', 1, null, 'ALL'] as const)('refuses expandVariables %s', async (value) => {
    await expect(
      loadConfig(createRuntime({ env: {} }), {
        expandVariables: value as unknown as boolean | 'all',
      }),
    ).rejects.toThrow('expandVariables');
  });
});

describe('provenance expansion evidence', () => {
  it('reports expansions only for values that were expanded, by default', async () => {
    const snapshot = await registerAndGetSnapshot(
      createRuntime({
        env: { A: 'a', B: 'prefix-${A}' },
        fs: createFakeFileSystem({ '.env': 'C=prefix-${A}\nD=\\${A}\n' }),
      }),
      {
        envFilePath: '.env',
        diagnostics: {
          enabled: true,
          keys: { A: 'a', B: 'b', C: 'c', D: 'd' },
          files: { '.env': 'dotenv' },
        },
      },
    );
    const byAlias = new Map(snapshot.entries.map((entry) => [entry.keyAlias, entry]));
    expect(byAlias.get('c')).toMatchObject({ expanded: true, referenceAliases: ['a'] });
    // B came from the environment and was not expanded under the default.
    expect(byAlias.get('b')).toMatchObject({ expanded: false, referenceAliases: [] });
    expect(byAlias.get('a')).toMatchObject({ expanded: false });
    // An escaped reference is not an expansion.
    expect(byAlias.get('d')).toMatchObject({ expanded: false, referenceAliases: [] });
  });

  it("reports environment expansions under 'all'", async () => {
    const snapshot = await registerAndGetSnapshot(
      createRuntime({ env: { A: 'a', B: 'prefix-${A}' }, fs: createFakeFileSystem({}) }),
      {
        expandVariables: 'all',
        diagnostics: { enabled: true, keys: { A: 'a', B: 'b' } },
      },
    );
    const byAlias = new Map(snapshot.entries.map((entry) => [entry.keyAlias, entry]));
    expect(byAlias.get('b')).toMatchObject({ expanded: true, referenceAliases: ['a'] });
  });

  it('reports no expansions when expansion is disabled', async () => {
    const snapshot = await registerAndGetSnapshot(
      createRuntime({
        env: {},
        fs: createFakeFileSystem({ '.env': 'C=prefix-${A}\nA=a\n' }),
      }),
      {
        envFilePath: '.env',
        expandVariables: false,
        diagnostics: { enabled: true, keys: { A: 'a', C: 'c' } },
      },
    );
    const byAlias = new Map(snapshot.entries.map((entry) => [entry.keyAlias, entry]));
    expect(byAlias.get('c')).toMatchObject({ expanded: false, referenceAliases: [] });
  });
});

describe('file errors', () => {
  it('names the path and the parser text for an unparseable file, with no value', async () => {
    await expect(
      loadConfig(
        createRuntime({
          env: {},
          fs: createFakeFileSystem({ '.env': 'NOT_AN_ENTRY\nSECRET_TOKEN=test-token-1\n' }),
        }),
        { envFilePath: '.env' },
      ),
    ).rejects.toThrow(
      "ConfigPlugin: env file '.env' failed to parse: Malformed env entry at line 1: missing '=' separator.",
    );
    let message = '';
    try {
      await loadConfig(
        createRuntime({
          env: {},
          fs: createFakeFileSystem({ '.env': 'NOT_AN_ENTRY\nSECRET_TOKEN=test-token-1\n' }),
        }),
        { envFilePath: '.env' },
      );
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).not.toContain('test-token-1');
  });

  it('carries the parser line for an unterminated quoted value', async () => {
    await expect(
      loadConfig(
        createRuntime({
          env: {},
          fs: createFakeFileSystem({ '.env': 'A="unterminated\n' }),
        }),
        { envFilePath: '.env' },
      ),
    ).rejects.toThrow(
      "ConfigPlugin: env file '.env' failed to parse: Unterminated double-quoted value at line 1.",
    );
  });
});

describe('unchanged behaviour', () => {
  it('keeps file order: earlier paths win over later ones', async () => {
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

  it('keeps environment over files', async () => {
    const config = await loadConfig(
      createRuntime({
        env: { SHARED: 'env' },
        fs: createFakeFileSystem({ '.env': 'SHARED=file\n' }),
      }),
      { envFilePath: '.env' },
    );
    expect(config.get<string>('SHARED')).toBe('env');
  });

  it('throws for a missing file by default and skips it when optional', async () => {
    await expect(
      loadConfig(createRuntime({ env: {}, fs: createFakeFileSystem({}) }), {
        envFilePath: '.env',
      }),
    ).rejects.toThrow("unable to read env file '.env'");
    const config = await loadConfig(
      createRuntime({ env: { MODE: 'production' }, fs: createFakeFileSystem({}) }),
      {
        envFilePath: '.env',
        envFileOptional: true,
      },
    );
    expect(config.get<string>('MODE')).toBe('production');
  });

  it('throws when envFilePath is set on a runtime without a filesystem', async () => {
    await expect(loadConfig(createRuntime({ env: {} }), { envFilePath: '.env' })).rejects.toThrow(
      'requires a runtime with filesystem support',
    );
  });
});
