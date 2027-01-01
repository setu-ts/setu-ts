import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import type { FakeFs, Recorder } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';
import {
  BUILT_IN_COMMANDS,
  commandFlagsFor,
  DOCUMENTED_FLAGS,
  suggestName,
} from '../../src/flags.ts';
import { readFile } from 'node:fs/promises';
import { VALUE_FLAGS } from '../../src/constants.ts';

it('V11-15 inventories every dispatched built-in name and its flag spec', async () => {
  const source = await readFile(new URL('../../src/cli.ts', import.meta.url), 'utf8');
  const names = [...source.matchAll(/case '([\w-]+)':/g)].map((match) => match[1]);
  expect([...BUILT_IN_COMMANDS].sort()).toEqual([...new Set(names)].sort());
  for (const name of BUILT_IN_COMMANDS)
    expect(commandFlagsFor(name, undefined), name).toBeDefined();
});

/**
 * The flags `--help` presents, parsed from the RENDERED text — the inventory
 * gate reads what a user reads, not the source literals.
 *
 * Long flags (`--dir`) and short aliases in `--yes, -y` position are captured;
 * the global help flags are dropped by the caller, since the per-command help
 * texts do not present them (the top-level help does).
 */
function parseHelpFlags(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(/--([a-z][a-z0-9-]*)/g)) names.add(match[1]);
  for (const match of text.matchAll(/(?:^|[\s,])-([a-z])\b/g)) names.add(match[1]);
  return names;
}

it('inventories build as a zero-positional command with dir and dry-run flags', () => {
  const spec = commandFlagsFor('build', undefined);
  expect(spec?.documented).toEqual(['dir', 'dry-run']);
  expect(spec?.positionals).toEqual({ fixed: 1, taken: 0, noun: 'no arguments' });
});

it('dispatches standalone add broker and queue selections through the real CLI', async () => {
  const h = harness();
  expect(await h.run(['new', 'api', '--template', 'rest', '--runtime', 'node'])).toBe(0);
  expect(await h.run(['add', 'messaging', '--broker', 'redis', '--dir', '/work/api'])).toBe(0);
  expect(await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/api'])).toBe(0);
  const config = h.fs.read('/work/api/setu.config.ts');
  expect(config).toContain("broker: 'redis-streams'");
  expect(config).toContain("adapter: 'redis'");
  expect(h.fs.read('/work/api/package.json')).toContain('ioredis');
});

describe('a value on a flag that takes none', () => {
  /** One invocation per spec, positionals included, by the label refusals use. */
  const INVOCATIONS: Readonly<Record<string, readonly string[]>> = {
    new: ['new', 'shop'],
    generate: ['generate', 'route', 'orders'],
    'generate app': ['generate', 'app', 'orders'],
    'generate library': ['generate', 'library', 'shared'],
    'credentials init': ['credentials', 'init'],
    'credentials set': ['credentials', 'set'],
    devtool: ['devtool', 'enable'],
    'workspace ports': ['workspace', 'ports'],
    'workspace build': ['workspace', 'build'],
    'workspace deploy': ['workspace', 'deploy'],
    'workspace broker': ['workspace', 'broker', 'redis'],
    'workspace rpc': ['workspace', 'rpc', 'orders', 'http'],
  };

  it('is refused for every documented plain flag of every command, before anything runs', async () => {
    let checked = 0;
    for (const [label, documented] of DOCUMENTED_FLAGS) {
      const argv = INVOCATIONS[label] ?? [label];
      for (const flag of [...documented, 'help', 'h']) {
        if (VALUE_FLAGS.has(flag)) continue;
        for (const value of ['true', 'false', '1']) {
          const option = `${flag.length === 1 ? '-' : '--'}${flag}`;
          const h = harness();
          expect(await h.run([...argv, `${option}=${value}`]), `${label} ${option}`).toBe(2);
          expect(h.err.lines).toEqual([`Option ${option} takes no value; write the flag alone.`]);
          expect(h.fs.writes).toEqual([]);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it('keeps an empty value as the flag alone, a misspelling as unknown, and a refused flag as its own guidance', async () => {
    const h = harness();
    expect(await h.run(['new', 'shop', '--template', 'rest', '--dry-run='])).toBe(0);
    expect(h.fs.writes).toEqual([]);
    expect(await h.run(['new', 'shop', '--dryrun=true'])).toBe(2);
    expect(h.err.lines.join('\n')).toContain('--dry-run');
    expect(h.err.lines.join('\n')).not.toContain('takes no value');
    expect(await h.run(['new', 'shop', '--di=container'])).toBe(2);
    expect(h.err.lines.join('\n')).toContain('--style class-based');
  });
});

interface IHarness {
  readonly fs: FakeFs;
  readonly out: Recorder;
  readonly err: Recorder;
  run(argv: readonly string[]): Promise<number>;
}

function harness(seed: Readonly<Record<string, string>> = {}): IHarness {
  const fs = createFakeFs({ '/work/deno.json': '{}', ...seed });
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    run: (argv) =>
      runCli(argv, {
        fs,
        cwd: '/work',
        now: () => Date.UTC(2026, 8, 5),
        log: out.sink,
        error: err.sink,
      }),
  };
}

const WORKSPACE_SEED = {
  '/work/setu.workspace.json': JSON.stringify({
    version: 1,
    runtime: 'deno',
    basePort: 3000,
    transport: 'http',
    members: [{ name: 'orders', port: 3000 }],
  }),
  // The workspace root manifest `generate library` may edit; an unparseable or
  // absent one is refused before any plan is printed.
  '/work/deno.json': '{"workspace": ["./apps/*"]}',
  '/work/apps/orders/.setu-member': '',
};

/**
 * A harness whose project has a config module, booted through an injected
 * loader. `wasBooted()` reports whether the loader ran — the seam a plugin
 * command's refusal must not reach.
 */
function withApp(commands: readonly { name: string; handler: () => void }[]): {
  readonly fs: FakeFs;
  readonly err: Recorder;
  wasBooted(): boolean;
  run(argv: readonly string[]): Promise<number>;
} {
  const fs = createFakeFs({
    '/work/deno.json': '{}',
    '/work/node_modules/@setu-ts/kernel/package.json': '{}',
    '/work/setu.config.ts': 'export function createApp() {}',
  });
  const err = createRecorder();
  let booted = false;
  const appModule = () => {
    booted = true;
    return Promise.resolve({
      createApp: () => ({
        services: { getAll: () => commands },
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(),
      }),
    });
  };
  return {
    fs,
    err,
    wasBooted: () => booted,
    run: (argv) =>
      runCli(argv, {
        fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: err.sink,
        loadApp: appModule,
      }),
  };
}

describe('unknown-option refusal', () => {
  it('refuses --templat rest on new even under --dry-run, with a suggestion, writing nothing', async () => {
    const h = harness();
    expect(await h.run(['new', 'app', '--dry-run', '--templat', 'rest'])).toBe(2);
    expect(h.err.text()).toContain(
      'Unknown option `--templat` for `setu new`. Did you mean `--template`?',
    );
    expect(h.out.text()).not.toContain('would create');
    expect(h.fs.writes).toEqual([]);
  });

  it('refuses a bare unknown flag without manufacturing a suggestion', async () => {
    const h = harness();
    expect(await h.run(['new', 'app', '--totally-bogus-flag'])).toBe(2);
    expect(h.err.text()).toContain('Unknown option `--totally-bogus-flag` for `setu new`.');
    expect(h.err.text()).not.toContain('Did you mean');
    expect(h.fs.writes).toEqual([]);
  });

  for (const flag of ['--__proto__', '--__proto__=value']) {
    it(`refuses ${flag} before new can write files`, async () => {
      const h = harness();
      expect(await h.run(['new', 'app', flag])).toBe(2);
      expect(h.err.text()).toContain('Unknown option `--__proto__` for `setu new`.');
      expect(h.fs.writes).toEqual([]);
    });
  }

  it('suggests --port for --base-port on new', async () => {
    const h = harness();
    expect(await h.run(['new', 'acme', '--workspace', '--base-port', '9999'])).toBe(2);
    expect(h.err.text()).toContain('Unknown option `--base-port` for `setu new`.');
    expect(h.err.text()).toContain('Did you mean `--port`?');
  });

  it('names each command and its alias in the refusal, subcommand-aware', async () => {
    const cases: readonly (readonly [readonly string[], string])[] = [
      [['new', 'app', '--templat'], 'setu new'],
      [['n', 'app', '--templat'], 'setu new'],
      [['generate', 'service', 'x', '--runtim', 'bun'], 'setu generate'],
      [['generate', 'app', 'x', '--dryrun'], 'setu generate app'],
      [['generate', 'library', 'x', '--scop', 'acme'], 'setu generate library'],
      [['add', 'auth', '--dryrun'], 'setu add'],
      [['adopt', '--dryrun'], 'setu adopt'],
      [['workspace', 'ports', '--reallocat'], 'setu workspace ports'],
      [['workspace', '--reallocat'], 'setu workspace'],
      [['workspace', 'bogus-sub', '--bogus'], 'setu workspace'],
      [['commands', '--bogus'], 'setu commands'],
      [['help', '--bogus'], 'setu help'],
      [['check', '--bogus'], 'setu check'],
      [['sync', '--json'], 'setu sync'],
    ];
    for (const [argv, label] of cases) {
      const h = harness(WORKSPACE_SEED);
      expect(await h.run(argv), `${argv.join(' ')}`).toBe(2);
      expect(h.err.lines[0], argv.join(' ')).toContain(`Unknown option `);
      expect(h.err.lines[0], argv.join(' ')).toContain(`for \`${label}\`.`);
      expect(h.fs.writes, argv.join(' ')).toEqual([]);
    }
  });

  it('never reports `--` terminator tokens or -k=value keys as unknown flags', async () => {
    // Round 2: everything after `--` is a POSITIONAL ([`parseArgs`]), so this
    // invocation now carries three names where `new` takes one — refused as
    // the positional twin of this module's flag check, never misreported as
    // an unknown option.
    const terminated = harness();
    expect(await terminated.run(['new', 'app', '--dry-run', '--', '--templat', 'rest'])).toBe(2);
    expect(terminated.err.text()).toContain('setu new takes one project name; got 3.');
    expect(terminated.err.text()).not.toContain('Unknown option');
    expect(terminated.out.text()).not.toContain('would create');
    expect(terminated.fs.writes).toEqual([]);

    const shortValue = harness({ '/other/deno.json': '{}' });
    expect(await shortValue.run(['g', 'service', 'billing', '--dir=/other', '--dry-run'])).toBe(0);
    expect(shortValue.err.text()).not.toContain('Unknown option');
    expect(shortValue.out.text()).toContain('would create /other/src/services/billing.service.ts');
  });

  it('does not disturb the paths without a flag problem', async () => {
    const unknownCommand = harness();
    expect(await unknownCommand.run(['frobnicate', '--bogus'])).toBe(2);
    expect(unknownCommand.err.text()).toContain('Unknown command: frobnicate');

    const bare = harness();
    expect(await bare.run([])).toBe(2);
    expect(bare.out.text()).toContain('Usage:');
  });
});

describe('every documented flag is accepted', () => {
  const standalone: readonly (readonly [string, readonly string[]])[] = [
    ['template', ['--template', 'rest']],
    ['runtime', ['--runtime', 'bun']],
    ['dotenv', ['--template', 'rest', '--dotenv', 'config/.env.local']],
    ['broker', ['--template', 'microservice', '--broker', 'memory']],
    ['queue', ['--template', 'microservice', '--queue', 'memory']],
    ['yes', ['--yes']],
    ['y', ['-y']],
    ['dir', ['--dir', '/elsewhere']],
    ['dry-run', ['--dry-run']],
  ];

  for (const [name, flags] of standalone) {
    it(`accepts new --${name}`, async () => {
      const h = harness();
      expect(await h.run(['new', `probe-${name}`, ...flags]), h.err.text()).toBe(0);
      expect(h.err.text()).not.toContain('Unknown option');
    });
  }

  it('accepts the workspace-only new flags together', async () => {
    const h = harness();
    expect(
      await h.run([
        'new',
        'acme',
        '--workspace',
        '--port',
        '4100',
        '--broker',
        'redis',
        '--broker-url',
        'redis://localhost:6379',
      ]),
      h.err.text(),
    ).toBe(0);
  });

  it('accepts the generate flags', async () => {
    const h = harness({ '/other/deno.json': '{}' });
    expect(
      await h.run(['g', 'service', 'billing', '--runtime', 'bun', '--dir', '/other', '--dry-run']),
      h.err.text(),
    ).toBe(0);
  });

  it('accepts every generate app flag', async () => {
    const h = harness(WORKSPACE_SEED);
    expect(
      await h.run([
        'generate',
        'app',
        'billing',
        '--template',
        'rest',
        '--port',
        '3100',
        '--dotenv',
        'config/.env',
        '--depends-on',
        'orders',
        '--dir',
        '/work',
        '--dry-run',
      ]),
      h.err.text(),
    ).toBe(0);
    expect(h.err.text()).not.toContain('Unknown option');
  });

  it('accepts every generate library flag', async () => {
    const h = harness(WORKSPACE_SEED);
    expect(
      await h.run([
        'generate',
        'library',
        'shared',
        '--scope',
        'acme',
        '--dir',
        '/work',
        '--dry-run',
      ]),
      h.err.text(),
    ).toBe(0);
  });

  it('accepts every add flag', async () => {
    const h = harness({ '/work/deno.json': '{}' });
    expect(await h.run(['add', 'auth', '--dir', '/work', '--dry-run']), h.err.text()).toBe(0);
  });

  it('accepts every adopt flag', async () => {
    const h = harness({
      '/work/setu.config.ts': 'export function createApp() {}',
      '/work/main.ts': 'await app.start({ port: 3000 });',
    });
    expect(
      await h.run(['adopt', '--name', 'acme', '--port', '3100', '--dir', '/work', '--dry-run']),
      h.err.text(),
    ).toBe(0);
  });

  it('accepts every workspace ports flag', async () => {
    const fs = createFakeFs(WORKSPACE_SEED);
    const out = createRecorder();
    expect(
      await runCli(['workspace', 'ports', '--reallocate', '--dir', '/work', '--dry-run'], {
        fs,
        cwd: '/work',
        now: () => 0,
        log: out.sink,
        error: createRecorder().sink,
        portAvailable: () => Promise.resolve(true),
      }),
    ).toBe(0);
    expect(out.text()).toContain('would update');
  });

  it('accepts the global flags, bare and with a command', async () => {
    for (const argv of [
      ['--version'],
      ['-v'],
      ['--help'],
      ['-h'],
      ['help'],
      ['new', 'app', '--version'],
      ['new', '--help'],
      ['g', 'service', 'x', '-h'],
      ['workspace', '--help'],
    ]) {
      const h = harness();
      expect(await h.run(argv), argv.join(' ')).toBe(0);
    }
  });

  it('accepts dir and config on the commands verb', async () => {
    const h = harness();
    expect(await h.run(['commands', '--dir', '/work', '--config', 'other.ts'])).toBe(1);
    expect(h.err.text()).toContain('No setu.config.ts');
    expect(h.err.text()).not.toContain('Unknown option');
  });

  for (const flag of ['--help', '-h']) {
    it(`prints top-level help for commands ${flag} without loading a project`, async () => {
      const h = harness();
      expect(await h.run(['commands', flag])).toBe(0);
      expect(h.out.text()).toContain('Usage:');
      expect(h.err.text()).toBe('');
    });
  }

  it('refuses an unsupported flag alongside commands help before printing it', async () => {
    const h = harness();
    expect(await h.run(['commands', '--help', '--templat'])).toBe(2);
    expect(h.err.text()).toContain('Unknown option `--templat` for `setu commands`.');
    expect(h.out.text()).toBe('');
  });
});

describe('help text agrees with the inventory', () => {
  const gateCases: readonly (readonly [string, readonly string[]])[] = [
    ['new', ['new', '--help']],
    ['generate', ['generate', '--help']],
    ['generate app', ['generate', 'app', '--help']],
    ['generate library', ['generate', 'library', '--help']],
    ['add', ['add', '--help']],
    ['agents', ['agents', '--help']],
    ['check', ['check', '--help']],
    ['client', ['client', '--help']],
    ['types', ['types', '--help']],
    ['credentials set', ['credentials', 'set', '--help']],
    ['sync', ['sync', '--help']],
    ['adopt', ['adopt', '--help']],
    ['workspace ports', ['workspace', 'ports', '--help']],
    ['workspace build', ['workspace', 'build', '--help']],
    ['workspace deploy', ['workspace', 'deploy', '--help']],
  ];

  for (const [label, argv] of gateCases) {
    it(`${label}: the rendered --help and the allowlist agree in both directions`, async () => {
      const h = harness();
      expect(await h.run(argv), h.err.text()).toBe(0);
      const parsed = parseHelpFlags(h.out.text());
      // The global help flags live in the top-level help, not the per-command
      // one, so they are exempt from this comparison in both directions.
      parsed.delete('help');
      parsed.delete('h');
      const documented = DOCUMENTED_FLAGS.get(label);
      if (documented === undefined) throw new Error(`no inventory entry for ${label}`);
      // Direction 1: every flag the help text presents is in the allowlist.
      expect([...parsed].sort(), `${label}: help text flags`).toEqual([...documented].sort());
      // Direction 2: every documented allowlist flag appears in the help text.
      expect([...documented].sort(), `${label}: inventory flags`).toEqual([...parsed].sort());
    });
  }

  it('keeps the named-refusal flags recognized even though no help text presents them', () => {
    const newFlags = commandFlagsFor('new', undefined);
    expect(newFlags?.allowed).toContain('di');
    expect(newFlags?.allowed).toContain('depends-on');
    const appFlags = commandFlagsFor('generate', 'app');
    expect(appFlags?.allowed).toContain('transport');
    expect(appFlags?.allowed).toContain('broker-url');
    expect(newFlags?.allowed).toContain('transport');
    expect(newFlags?.allowed).toContain('rpc');
    expect(appFlags?.allowed).toContain('runtime');
    expect(appFlags?.allowed).toContain('di');
  });
});

describe('named refusals keep precedence over the generic check', () => {
  it('workspace --reallocate with ports omitted reaches the body teaching usage, not the generic refusal', async () => {
    // The subcommand omission is what the usage line teaches: the body's own
    // message names `workspace ports --reallocate`, so it — not "Unknown
    // option" — is the answer to the invocation.
    const h = harness();
    expect(await h.run(['workspace', '--reallocate'])).toBe(2);
    expect(h.err.text()).toContain('Usage: setu workspace ports --reallocate');
    expect(h.err.text()).not.toContain('Unknown option');
    expect(h.fs.writes).toEqual([]);
  });

  it('a genuinely foreign flag on bare workspace stays strictly refused', async () => {
    const h = harness();
    expect(await h.run(['workspace', '--totally-bogus'])).toBe(2);
    expect(h.err.text()).toContain('Unknown option `--totally-bogus` for `setu workspace`.');
    expect(h.err.text()).not.toContain('Did you mean');
    expect(h.fs.writes).toEqual([]);
  });

  it('setu new --di keeps its specific M65 guidance', async () => {
    const h = harness();
    expect(await h.run(['new', 'app', '--di'])).toBe(2);
    expect(h.err.text()).toContain('no longer supported. Use `--style class-based`');
    expect(h.err.text()).not.toContain('Unknown option');
  });

  it('setu new --workspace --di keeps it on the workspace path too', async () => {
    const h = harness();
    expect(await h.run(['new', 'acme', '--workspace', '--di'])).toBe(2);
    expect(h.err.text()).toContain('no longer supported. Use `--style class-based`');
    expect(h.err.text()).not.toContain('Unknown option');
  });

  it('setu new --depends-on keeps its specific guidance', async () => {
    const h = harness();
    expect(await h.run(['new', 'app', '--depends-on', 'orders'])).toBe(2);
    expect(h.err.text()).toContain('--depends-on applies to');
    expect(h.err.text()).toContain('generate app');
    expect(h.err.text()).not.toContain('Unknown option');
  });

  it('generate app --transport keeps its named guidance', async () => {
    const h = harness(WORKSPACE_SEED);
    expect(await h.run(['generate', 'app', 'billing', '--transport', 'http'])).toBe(2);
    expect(h.err.text()).toContain('--transport no longer exists');
    expect(h.err.text()).not.toContain('Unknown option');
  });

  it('generate app --runtime keeps its workspace-toolchain guidance', async () => {
    const h = harness(WORKSPACE_SEED);
    expect(await h.run(['generate', 'app', 'billing', '--runtime', 'node'])).toBe(1);
    expect(h.err.text()).toContain('deno workspace');
    expect(h.err.text()).not.toContain('Unknown option');
  });

  it('generate app --di keeps its specific M65 guidance', async () => {
    const h = harness(WORKSPACE_SEED);
    expect(await h.run(['generate', 'app', 'billing', '--di'])).toBe(2);
    expect(h.err.text()).toContain('no longer supported. Use `--style class-based`');
    expect(h.err.text()).not.toContain('Unknown option');
  });

  it('the renamed-template refusal survives (a template VALUE, not a flag)', async () => {
    const h = harness();
    expect(await h.run(['new', 'app', '--template', 'nest'])).toBe(2);
    expect(h.err.text()).toContain('renamed to "class-based"');
    expect(h.err.text()).not.toContain('Unknown option');
  });
});

describe('suggestion mechanics', () => {
  it('suggests the nearest long name within the documented threshold', () => {
    const candidates = ['template', 'runtime', 'dir', 'dry-run', 'port', 'queue'];
    expect(suggestName('templat', candidates)).toBe('template');
    expect(suggestName('dryrun', candidates)).toBe('dry-run');
    expect(suggestName('base-port', candidates)).toBe('port');
  });

  it('suggests nothing for junk far from every candidate', () => {
    const candidates = ['template', 'runtime', 'dir', 'dry-run', 'port', 'queue', 'yes', 'y'];
    expect(suggestName('totally-bogus-flag', candidates)).toBeUndefined();
    expect(suggestName('xyz', candidates)).toBeUndefined();
    expect(suggestName('xyzzyq', [...BUILT_IN_COMMANDS])).toBeUndefined();
  });

  it('never suggests a single-letter alias, however close', () => {
    expect(suggestName('z', ['y', 'h', 'dir'])).toBeUndefined();
  });

  it('suggests the nearest candidate from the list it is given', () => {
    expect(suggestName('genrate', [...BUILT_IN_COMMANDS])).toBe('generate');
    expect(suggestName('chek', [...BUILT_IN_COMMANDS])).toBe('check');
    // `db:migrat` is one edit from the plugin command `db:migrate`, but
    // suggestName only matches it when the caller supplies it as a candidate:
    // with built-ins alone it suggests nothing. These calls pass their own
    // lists, so they test suggestName, not which list the dispatcher passes.
    expect(suggestName('db:migrat', [...BUILT_IN_COMMANDS])).toBeUndefined();
    expect(suggestName('db:migrat', [...BUILT_IN_COMMANDS, 'db:migrate'])).toBe('db:migrate');
  });

  it('gives no suggestion for an input over 64 characters', () => {
    const long = 'a'.repeat(64);
    expect(suggestName(`${long}b`, [long])).toBeUndefined();
    expect(suggestName('a'.repeat(63) + 'b', [long])).toBe(long);
    expect(suggestName('g'.repeat(65), ['generate', 'template'])).toBeUndefined();
  });
});

describe('plugin commands', () => {
  for (const flag of ['--__proto__', '--__proto__=value']) {
    it(`refuses ${flag} before the plugin command boots`, async () => {
      const h = withApp([{ name: 'db:migrate', handler: () => {} }]);
      expect(await h.run(['db:migrate', flag])).toBe(2);
      expect(h.err.text()).toContain('Unknown option `--__proto__` for `setu db:migrate`.');
      expect(h.wasBooted()).toBe(false);
    });
  }

  it('refuses a flag the dispatcher does not consume, before the app boots and the handler runs', async () => {
    let ran = false;
    const h = withApp([
      {
        name: 'db:migrate',
        handler: () => {
          ran = true;
        },
      },
    ]);
    expect(await h.run(['db:migrate', '--verbose'])).toBe(2);
    expect(h.err.text()).toContain('Unknown option `--verbose` for `setu db:migrate`.');
    // The refusal sits ABOVE the boot in `dispatchPluginCommand`: the loader is
    // never invoked, so no plugin init/bootstrap hook runs for a typo'd flag.
    expect(h.wasBooted()).toBe(false);
    expect(ran).toBe(false);
  });

  it('accepts dir and config, the flags its dispatcher consumes', async () => {
    let ran = false;
    const h = withApp([
      {
        name: 'db:migrate',
        handler: () => {
          ran = true;
        },
      },
    ]);
    expect(await h.run(['db:migrate', '--dir', '/work', '--config', 'setu.config.ts'])).toBe(0);
    // A valid plugin command still boots and dispatches.
    expect(h.wasBooted()).toBe(true);
    expect(ran).toBe(true);
  });

  it('refuses --help, which no plugin-command path handles', async () => {
    const h = withApp([{ name: 'db:migrate', handler: () => {} }]);
    expect(await h.run(['db:migrate', '--help'])).toBe(2);
    expect(h.err.text()).toContain('Unknown option `--help` for `setu db:migrate`.');
    expect(h.wasBooted()).toBe(false);
  });

  it('keeps the missing-config messages even when the flag is unknown too', async () => {
    // No config module and no loader injected: the missing-config refusal keeps
    // its precedence over the flag check, and nothing is ever loaded.
    const h = harness();
    expect(await h.run(['db:migrate', '--verbse'])).toBe(2);
    expect(h.err.lines[0]).toContain('Unknown command: db:migrate');
    expect(h.err.text()).toContain('No setu.config.ts found');
    expect(h.err.text()).not.toContain('Unknown option');
  });

  it('refuses a typo flag on a command the app does not register either — the flag wins', async () => {
    // The one message this round moves: with the config module present, a
    // typo'd flag refuses before the boot that would have discovered the
    // command was absent.
    const h = withApp([{ name: 'db:migrate', handler: () => {} }]);
    expect(await h.run(['db:nope', '--verbse'])).toBe(2);
    expect(h.err.text()).toContain('Unknown option `--verbse` for `setu db:nope`.');
    expect(h.wasBooted()).toBe(false);
    expect(h.err.text()).not.toContain('Unknown command');
  });
});
