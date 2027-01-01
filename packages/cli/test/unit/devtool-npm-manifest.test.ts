import { describe, expect, it } from 'vitest';
import {
  nodeDevtoolEnvFileFlag,
  nodeDevtoolDevScript,
  planNodeDevtool,
} from '../../src/devtool/npm-manifest.ts';
import { FRAMEWORK_RANGE } from '../../src/templates/framework-specifier.ts';

const plugin = '@setu-ts/diagnostics-plugin';
const NODE_DEVTOOL_DEV_SCRIPT = nodeDevtoolDevScript(
  '--env-file-if-exists=.env --env-file-if-exists=.env.local ',
);
const base = { devDependencies: { tsx: '^4.20.0' } };
const complete = {
  scripts: { dev: NODE_DEVTOOL_DEV_SCRIPT },
  devDependencies: { ...base.devDependencies, [plugin]: FRAMEWORK_RANGE },
};

describe('nodeDevtoolEnvFileFlag', () => {
  it('defaults to .env and reverses the list, because a later Node flag wins', () => {
    expect(nodeDevtoolEnvFileFlag()).toBe(
      '--env-file-if-exists=.env --env-file-if-exists=.env.local ',
    );
    expect(nodeDevtoolEnvFileFlag(['.env'])).toBe(
      '--env-file-if-exists=.env --env-file-if-exists=.env.local ',
    );
    // ConfigPlugin: the first file wins. Node: the last flag wins. Reversed.
    expect(nodeDevtoolEnvFileFlag(['local.env', '.env'])).toBe(
      '--env-file-if-exists=.env --env-file-if-exists=local.env ',
    );
    expect(nodeDevtoolEnvFileFlag([])).toBe('');
  });
});

describe('planNodeDevtool setu-shaped dev scripts', () => {
  // Row 1 is a shape the CLI once wrote. The others are
  // hand-written lines in the same grammar, or the M140d shape checked against
  // a flag list this run does not compute: the shape alone does not say who
  // wrote it, which is the point.
  const earlier: readonly { script: string; envFileFlag?: string }[] = [
    { script: 'tsx main.dev.ts' },
    { script: 'tsx --import ./instrumentation.mjs main.dev.ts' },
    { script: 'tsx --env-file-if-exists=.env --env-file-if-exists=.env.local main.dev.ts' },
    {
      script:
        'tsx --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local main.dev.ts',
      envFileFlag: '--env-file-if-exists=local.env ',
    },
  ];
  for (const { script, envFileFlag } of earlier) {
    it(`refuses ${script} as a setu-shaped script, showing the line to use`, () => {
      const result = planNodeDevtool(
        JSON.stringify({ ...base, scripts: { dev: script } }),
        'package.json',
        envFileFlag ?? '--env-file-if-exists=.env --env-file-if-exists=.env.local ',
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected a refusal');
      expect(result.message).toContain(`current: ${script}`);
      expect(result.message).toContain('has the shape `setu` writes');
      expect(result.message).toContain(
        `use instead: ${nodeDevtoolDevScript(envFileFlag ?? '--env-file-if-exists=.env --env-file-if-exists=.env.local ')}`,
      );
      expect(result.message).not.toContain('A script you wrote is yours');
    });
  }

  it('keeps the script written before .env.local was loaded', () => {
    const dev = 'tsx --import ./instrumentation.mjs --env-file-if-exists=.env main.dev.ts';
    const result = planNodeDevtool(
      JSON.stringify({ ...complete, scripts: { dev } }),
      'package.json',
      nodeDevtoolEnvFileFlag(),
    );
    expect(result).toEqual({ ok: true });
    // Another file list never came with that script.
    const other = planNodeDevtool(
      JSON.stringify({ ...complete, scripts: { dev } }),
      'package.json',
      nodeDevtoolEnvFileFlag(['.env.local']),
    );
    expect(other.ok).toBe(false);
  });

  it('refuses the current script when envFilePath changed since it was written', () => {
    // The current CLI wrote this line for `.env`; the config now lists two
    // files, so the recomputed line differs. The refusal must not claim the
    // developer hand-wrote it.
    const current = nodeDevtoolDevScript(nodeDevtoolEnvFileFlag(['.env']));
    const needed = nodeDevtoolDevScript(nodeDevtoolEnvFileFlag(['local.env', '.env']));
    const result = planNodeDevtool(
      JSON.stringify({ ...base, scripts: { dev: current } }),
      'package.json',
      nodeDevtoolEnvFileFlag(['local.env', '.env']),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a refusal');
    expect(result.message).toContain(`current: ${current}`);
    expect(result.message).toContain('change to `envFilePath`');
    expect(result.message).toContain(`use instead: ${needed}`);
    expect(result.message).not.toContain('A script you wrote is yours');
  });

  it('keeps the developer-owned wording byte for byte', () => {
    expect(
      planNodeDevtool(JSON.stringify({ ...base, scripts: { dev: 'my-server' } })),
    ).toStrictEqual({
      ok: false,
      message:
        `Refusing to replace the existing "dev" script in package.json:\n` +
        `  current: my-server\n` +
        `  would write: ${NODE_DEVTOOL_DEV_SCRIPT}\n` +
        `A script you wrote is yours to change; update it to match, or remove it, and run this again.`,
    });
  });
});

describe('planNodeDevtool manifest shapes', () => {
  const rows: readonly {
    name: string;
    source: string;
    outcome: 'write' | 'noop' | 'refuse';
    message?: string;
  }[] = [
    {
      name: 'adds both entries without a scripts or dependencies map',
      source: JSON.stringify(base),
      outcome: 'write',
    },
    {
      name: 'strips a UTF-8 BOM before parsing',
      source: '\uFEFF' + JSON.stringify(base),
      outcome: 'write',
    },
    {
      name: 'refuses invalid JSON',
      source: '{',
      outcome: 'refuse',
      message: 'Invalid JSON in package.json',
    },
    {
      name: 'refuses a non-object root',
      source: 'null',
      outcome: 'refuse',
      message: 'JSON object',
    },
    { name: 'refuses an array root', source: '[]', outcome: 'refuse', message: 'JSON object' },
    {
      name: 'refuses a malformed dependency map',
      source: JSON.stringify({ ...base, dependencies: [] }),
      outcome: 'refuse',
      message: 'dependencies must be an object of strings',
    },
    {
      name: 'refuses a non-string devDependency',
      source: JSON.stringify({ devDependencies: { tsx: false } }),
      outcome: 'refuse',
      message: 'devDependencies must be an object of strings',
    },
    {
      name: 'refuses a malformed scripts map',
      source: JSON.stringify({ ...base, scripts: { dev: null } }),
      outcome: 'refuse',
      message: 'scripts must be an object of strings',
    },
    {
      name: 'refuses a framework pin in dependencies',
      source: JSON.stringify({ ...base, dependencies: { '@setu-ts/common': '^0.1.0' } }),
      outcome: 'refuse',
      message: '@setu-ts/common: ^0.1.0',
    },
    {
      name: 'refuses a framework pin in devDependencies',
      source: JSON.stringify({
        devDependencies: { ...base.devDependencies, '@setu-ts/cli': '^0.1.0' },
      }),
      outcome: 'refuse',
      message: '@setu-ts/cli: ^0.1.0',
    },
    {
      name: 'refuses a different diagnostics pin',
      source: JSON.stringify({ devDependencies: { ...base.devDependencies, [plugin]: '^0.1.0' } }),
      outcome: 'refuse',
      message: '@setu-ts/diagnostics-plugin: ^0.1.0',
    },
    {
      name: 'refuses diagnostics in production dependencies',
      source: JSON.stringify({ ...base, dependencies: { [plugin]: FRAMEWORK_RANGE } }),
      outcome: 'refuse',
      message: 'Move it to devDependencies',
    },
    {
      name: 'refuses diagnostics in both sections',
      source: JSON.stringify({ ...complete, dependencies: { [plugin]: FRAMEWORK_RANGE } }),
      outcome: 'refuse',
      message: 'Move it to devDependencies',
    },
    {
      name: 'requires tsx as a devDependency',
      source: '{}',
      outcome: 'refuse',
      message: 'requires tsx in devDependencies',
    },
    {
      name: 'refuses tsx present only in dependencies',
      source: JSON.stringify({ dependencies: { tsx: '^4.20.0' } }),
      outcome: 'refuse',
      message: 'requires tsx in devDependencies',
    },
    {
      name: 'refuses a developer-owned dev script',
      source: JSON.stringify({ ...base, scripts: { dev: 'my-server' } }),
      outcome: 'refuse',
      message: 'A script you wrote is yours',
    },
    {
      name: 'adds only the dependency to a matching dev script',
      source: JSON.stringify({ ...base, scripts: complete.scripts }),
      outcome: 'write',
    },
    {
      name: 'adds only the script to an existing dependency',
      source: JSON.stringify({ devDependencies: complete.devDependencies }),
      outcome: 'write',
    },
    {
      name: 'leaves a complete manifest byte-for-byte',
      source: JSON.stringify(complete),
      outcome: 'noop',
    },
    {
      name: 'leaves a complete BOM manifest byte-for-byte',
      source: '\uFEFF' + JSON.stringify(complete),
      outcome: 'noop',
    },
  ];
  for (const row of rows) {
    it(row.name, () => {
      const result = planNodeDevtool(row.source);
      if (row.outcome === 'refuse') {
        expect(result).toMatchObject({ ok: false, message: expect.stringContaining(row.message!) });
      } else {
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.message);
        if (row.outcome === 'noop') expect(result.contents).toBeUndefined();
        else {
          expect(result.contents).toBeDefined();
          const written = JSON.parse(result.contents!);
          expect(written.scripts.dev).toBe(NODE_DEVTOOL_DEV_SCRIPT);
          expect(written.devDependencies[plugin]).toBe(FRAMEWORK_RANGE);
          expect(written.dependencies?.[plugin]).toBeUndefined();
          expect(planNodeDevtool(result.contents!)).toEqual({ ok: true });
        }
      }
    });
  }

  it('names every mismatched pin and the upgrade guide, escaping terminal controls', () => {
    const result = planNodeDevtool(
      JSON.stringify({
        ...base,
        dependencies: { '@setu-ts/common': '^0.1.0\nCANARY' },
        devDependencies: { ...base.devDependencies, '@setu-ts/cli': 'latest' },
      }),
      'apps/a\nBAD/package.json',
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a refusal');
    expect(result.message).toContain('docs/upgrading.md');
    expect(result.message).toContain('@setu-ts/common');
    expect(result.message).toContain('@setu-ts/cli');
    expect(result.message).not.toContain('\nCANARY');
    expect(result.message).not.toContain('\nBAD');
  });

  it('preserves unrelated keys, scripts and dependencies and ignores root overrides', () => {
    const extra = {
      ...base,
      scripts: { check: 'my-check', start: 'my-start' },
      dependencies: { '@setu-ts/common': FRAMEWORK_RANGE, other: '1.0.0' },
      overrides: { '@setu-ts/common': 'workspace:*' },
      private: true,
    };
    const result = planNodeDevtool(JSON.stringify(extra));
    if (!result.ok || result.contents === undefined) throw new Error('expected a write');
    expect(JSON.parse(result.contents)).toMatchObject(extra);
  });
});
