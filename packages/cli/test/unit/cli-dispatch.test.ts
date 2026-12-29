import * as nodeFs from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { COMMAND_INTERRUPT_CLAIMS, PLUGIN_COMMAND_ROUTE, runCli } from '../../src/cli.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { createFakeApp } from '../fixtures/fake-app.ts';
import { VALUE_FLAGS } from '../../src/constants.ts';
import { parseArgs } from '../../src/args.ts';
import { BUILT_IN_COMMANDS, commandFlagsFor } from '../../src/flags.ts';
import { interruptClaimed } from '../../src/utils/interruption.ts';
import { type MainProcess, runMain } from '../../src/main.ts';
import type { RuntimeSignal } from '@setu-ts/common';

describe('valued option dispatch', () => {
  it('accepts an equals-form value beginning with a dash', async () => {
    const fs = createFakeFs();
    expect(
      await runCli(['new', 'app', '--dir=-folder'], {
        fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    expect(fs.has('/work/-folder/app/package.json')).toBe(true);
  });
  it('registers dotenv as a valued option in both scaffold inventories', () => {
    expect(VALUE_FLAGS.has('dotenv')).toBe(true);
    expect(VALUE_FLAGS.has('env-file')).toBe(false);
    expect(parseArgs(['--dotenv', 'config/local.env']).flags.dotenv).toBe('config/local.env');
    for (const [command, subcommand] of [
      ['new', undefined],
      ['generate', 'app'],
    ] as const) {
      const spec = commandFlagsFor(command, subcommand)!;
      expect(spec.allowed).toContain('dotenv');
      expect(spec.allowed).not.toContain('env-file');
    }
  });

  it('leaves plugin command values to their own dispatcher', async () => {
    const fs = createFakeFs({ '/work/setu.config.ts': 'x' });
    const err = createRecorder();
    let called = false;
    const app = createFakeApp([
      {
        name: 'probe:run',
        handler: () => {
          called = true;
        },
      },
    ]);
    expect(
      await runCli(['probe:run', '--dir'], {
        fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: err.sink,
        loadApp: () => Promise.resolve({ createApp: () => app }),
      }),
    ).toBe(0);
    expect(called).toBe(true);
    expect(err.lines).toEqual([
      'Cannot read the envFilePath declaration from /work/setu.config.ts; no dotenv file was loaded.',
    ]);
  });
  it.each([
    ['template', ['new', 'app', '--template']],
    ['runtime', ['new', 'app', '--runtime']],
    ['dir', ['new', 'app', '--dir']],
    ['example', ['new', 'app', '--example']],
    ['template', ['new', 'app', '--template=']],
    ['template', ['new', 'app', '--template', '']],
    ['dir', ['new', 'app', '--dir', '']],
    ['dir', ['g', 'service', 'foo', '--dir']],
    ['depends-on', ['g', 'app', 'foo', '--depends-on', 'api', '--depends-on']],
    ['depends-on', ['g', 'app', 'foo', '--depends-on', '--depends-on', 'api']],
    ['depends-on', ['g', 'app', 'foo', '--depends-on', 'api', '--depends-on', '']],
  ])('V13-145 refuses an empty --%s before writing', async (flag, argv) => {
    const fs = createFakeFs();
    const err = createRecorder();
    expect(
      await runCli(argv, { fs, cwd: '/work', now: () => 0, log: () => {}, error: err.sink }),
    ).toBe(2);
    expect(err.lines).toEqual([
      `Option --${flag} needs a value (write --${flag}=<value> when the value begins with "-").`,
    ]);
    expect(fs.writes).toEqual([]);
    expect(fs.mkdirs).toEqual([]);
  });

  it.each([
    ['new', 'app', '--env-file=local.env'],
    ['new', 'app', 'extra', '--env-file'],
  ])(
    'V13-140 refuses the Node-owned option before flag and positional checks: %j',
    async (...argv) => {
      const fs = createFakeFs();
      const err = createRecorder();
      expect(
        await runCli(argv, {
          fs,
          cwd: '/work',
          now: () => 0,
          log: () => {},
          error: err.sink,
        }),
      ).toBe(2);
      expect(err.lines).toEqual([
        "--env-file is Node's own option and never reaches setu under Node; use --dotenv <path>.",
      ]);
      expect(fs.writes).toEqual([]);
    },
  );

  it('V13-140 scaffolds the chosen dotenv through the dispatcher', async () => {
    const fs = createFakeFs();
    const err = createRecorder();
    expect(
      await runCli(['new', 'app', '--template', 'rest', '--dotenv', 'config/local.env'], {
        fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: err.sink,
      }),
      err.text(),
    ).toBe(0);
    expect(fs.has('/work/app/config/local.env')).toBe(true);
    expect(fs.read('/work/app/setu.config.ts')).toContain("envFilePath: 'config/local.env'");
  });
});

describe('the interrupt claim table', () => {
  // The dispatcher's own command list: the built-in names plus the one route no
  // built-in covers (a plugin command). A command added to the dispatch without
  // an entry here fails the first and third tests; a stale entry fails the first.
  it('covers every command the dispatcher routes, and nothing else', () => {
    const routed = [...BUILT_IN_COMMANDS, PLUGIN_COMMAND_ROUTE].sort();
    expect(Object.keys(COMMAND_INTERRUPT_CLAIMS).sort()).toEqual(routed);
  });

  it('routes exactly the listed commands from its dispatch switch', async () => {
    // The switch is the dispatcher's own routing; a case added there without
    // the command being in the list above (and the table) fails here.
    const source = await nodeFs.readFile(new URL('../../src/cli.ts', import.meta.url), 'utf8');
    // Only the dispatch switch: from its `switch (command)` to the end of the file.
    const dispatch = source.slice(source.indexOf('switch (command)'));
    const routed = [
      ...new Set([...dispatch.matchAll(/case '([a-z][a-z0-9-]*)':/g)].map((match) => match[1])),
    ];
    expect(routed.sort()).toEqual([...BUILT_IN_COMMANDS].sort());
  });

  it('has an entry for every command the dispatcher routes, read from the dispatcher itself', () => {
    // The table is read against the dispatcher's OWN command list — not a copy
    // of itself: a command added to BUILT_IN_COMMANDS or the dispatch switch
    // without an entry here fails this test, by name. Whether a command's
    // value is right is decided by its behaviour, not by mirroring the table.
    for (const command of BUILT_IN_COMMANDS) {
      expect(
        Object.hasOwn(COMMAND_INTERRUPT_CLAIMS, command),
        `setu ${command} is routed but has no interrupt-claim entry`,
      ).toBe(true);
    }
    expect(
      Object.hasOwn(COMMAND_INTERRUPT_CLAIMS, PLUGIN_COMMAND_ROUTE),
      'the plugin route has no interrupt-claim entry',
    ).toBe(true);
  });

  it('a claiming command holds the interrupt for its whole run, from its first read to its return', async () => {
    const controller = new AbortController();
    const base = createFakeFs({ '/work/package.json': '{}' });
    // Sampled at the command's FIRST filesystem read — before any write phase
    // begins — so the claim must already be the dispatcher's, not a phase's;
    // the writes sample it again inside the write transaction.
    const seenReads: boolean[] = [];
    const seenWrites: boolean[] = [];
    const fs = {
      ...base,
      readFile: (path: string) => {
        seenReads.push(interruptClaimed(controller.signal));
        return base.readFile(path);
      },
      stat: (path: string) => {
        seenReads.push(interruptClaimed(controller.signal));
        return base.stat(path);
      },
      writeFile: (path: string, data: Uint8Array) => {
        seenWrites.push(interruptClaimed(controller.signal));
        return base.writeFile(path, data);
      },
    };
    const err = createRecorder();
    const code = await runCli(['agents'], {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: err.sink,
      interrupt: controller.signal,
    });
    expect(code, err.text()).toBe(0);
    expect(seenReads.length, 'agents read the project').toBeGreaterThan(0);
    expect(seenWrites.length, 'agents wrote the brief').toBeGreaterThan(0);
    expect(seenReads.every((claimed) => claimed === true)).toBe(true);
    expect(seenWrites.every((claimed) => claimed === true)).toBe(true);
    expect(interruptClaimed(controller.signal)).toBe(false);
  });

  it('a command whose code never reads the interrupt holds no claim at any point', async () => {
    const controller = new AbortController();
    const base = createFakeFs({ '/work/package.json': '{}' });
    const seen: boolean[] = [];
    const fs = {
      ...base,
      readFile: (path: string) => {
        seen.push(interruptClaimed(controller.signal));
        return base.readFile(path);
      },
      stat: (path: string) => {
        seen.push(interruptClaimed(controller.signal));
        return base.stat(path);
      },
    };
    const code = await runCli(['check'], {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: () => {},
      interrupt: controller.signal,
    });
    expect(code).toBeTypeOf('number');
    expect(seen.length, 'check read the project').toBeGreaterThan(0);
    expect(seen.every((claimed) => claimed === false)).toBe(true);
    expect(interruptClaimed(controller.signal)).toBe(false);
  });

  it('aliases carry the claim of the command they abbreviate', () => {
    // `n` and `g` route to the same runners as `new` and `generate`; a claim
    // entry that diverges from its long form would give one spelling a
    // rollback and the other an immediate exit.
    expect(COMMAND_INTERRUPT_CLAIMS['n']).toBe(COMMAND_INTERRUPT_CLAIMS['new']);
    expect(COMMAND_INTERRUPT_CLAIMS['g']).toBe(COMMAND_INTERRUPT_CLAIMS['generate']);
  });

  it('ends a claimed command interrupted during directory validation before entering its body', async () => {
    const controller = new AbortController();
    const error = createRecorder();
    const base = createFakeFs({
      '/work/setu.workspace.json':
        '{"version":2,"name":"ws","runtime":"node","basePort":3000,"members":[]}',
    });
    let claimedDuringValidation = false;
    const stat = vi.fn((path: string) => {
      if (path === '/work') {
        claimedDuringValidation = interruptClaimed(controller.signal);
        controller.abort('SIGINT');
      }
      return base.stat(path);
    });
    const readFile = vi.fn(base.readFile);
    const readRegularFile = vi.fn(base.readFile);
    const runCommand = vi.fn(() => Promise.resolve({ code: 0, stdout: '', stderr: '' }));
    const fs = { ...base, stat, readFile, readRegularFile };

    const code = await runCli(['workspace', 'ports', '--reallocate', '--dir', '/work'], {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: error.sink,
      interrupt: controller.signal,
      runCommand,
    });

    expect(claimedDuringValidation).toBe(true);
    expect(code).toBe(130);
    expect(error.lines).toEqual(['Interrupted; nothing was written.']);
    expect(base.writes).toEqual([]);
    expect(readFile).not.toHaveBeenCalled();
    expect(readRegularFile).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['new', ['new', 'app', '--template', 'rest', '--runtime', 'node']],
    ['n', ['n', 'app', '--template', 'rest', '--runtime', 'node']],
    ['generate', ['generate', 'controller', 'orders']],
    ['g', ['g', 'controller', 'orders']],
    ['add', ['add', 'cache', '--dry-run']],
    ['client', ['client']],
    ['types', ['types']],
    ['credentials', ['credentials', 'init', '--dry-run']],
    ['sync', ['sync', '--dry-run']],
    ['agents', ['agents']],
    ['devtool', ['devtool', 'enable', '--dry-run']],
    ['adopt', ['adopt', '--dry-run']],
    ['workspace', ['workspace', 'build', '--dir', '/work']],
    ['commands', ['commands']],
    ['db:migrate (the plugin route)', ['db:migrate']],
  ] as const)(
    'a signal during setu %s takes the claimed path: abort, not an immediate exit',
    async (_label, argv) => {
      // Two halves, both fail if any table row is flipped to `false`:
      // (a) through the dispatcher, with the interrupt the test owns, the
      // dispatcher's claim is held while the command parks on its first
      // filesystem touch; (b) through the process boundary, the signal then
      // ABORTS the run instead of ending the process, so `exits` stays empty
      // while the run is parked and the rollback the command owes can happen.
      const controller = new AbortController();
      const handlers = new Map<RuntimeSignal, () => void>();
      const err = createRecorder();
      const base = createFakeFs({ '/work/package.json': '{}' });
      const gated = (): {
        readonly fs: typeof base;
        readonly state: { parked: boolean; claimed: boolean };
        release: () => void;
      } => {
        const state = { parked: false, claimed: false };
        let release!: () => void;
        const park = new Promise<void>((resolve) => {
          release = resolve;
        });
        const touch = (): void => {
          state.parked = true;
          state.claimed = interruptClaimed(controller.signal);
          handlers.get('SIGINT')?.();
        };
        const fs = {
          ...base,
          readFile: (path: string) => {
            if (!state.parked) touch();
            return park.then(() => base.readFile(path));
          },
          stat: (path: Parameters<typeof base.stat>[0]) => {
            if (!state.parked) touch();
            return park.then(() => base.stat(path));
          },
          mkdir: (path: string, options?: Parameters<typeof base.mkdir>[1]) => {
            if (!state.parked) touch();
            return park.then(() => base.mkdir(path, options));
          },
          writeFile: (path: string, data: Uint8Array) => {
            if (!state.parked) touch();
            return park.then(() => base.writeFile(path, data));
          },
        };
        return { fs, state, release: () => release() };
      };
      const parkTurns = async (state: { parked: boolean }): Promise<void> => {
        for (let turn = 0; turn < 50 && !state.parked; turn++)
          await new Promise<void>((r) => setImmediate(r));
        expect(state.parked, `the run reached its first filesystem touch; err=${err.text()}`).toBe(
          true,
        );
      };

      // (a) The dispatcher's claim, sampled on the dispatcher's own key.
      const cli = gated();
      const cliRun = runCli([...argv], {
        fs: cli.fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: err.sink,
        interrupt: controller.signal,
        // `workspace` refuses before its first read without a tool runner.
        runCommand: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
      });
      await parkTurns(cli.state);
      expect(cli.state.claimed, `setu ${argv[0]} held the dispatcher's claim`).toBe(true);
      cli.release();
      expect(await cliRun, err.text()).toBeTypeOf('number');

      // (b) The boundary: the signal aborts a claimed run, it does not end it.
      const boundary = gated();
      const exits: number[] = [];
      const process: MainProcess = {
        args: [...argv],
        cwd: () => '/work',
        isTerminal: () => false,
        prompt: () => Promise.resolve(null),
        log: () => {},
        error: err.sink,
        portAvailable: () => Promise.resolve(true),
        exit: (code2) => exits.push(code2),
        // `workspace` refuses before its first read when the host has no tool
        // runner; a never-observed fake keeps it on the normal path.
        runCommand: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
      };
      const run = runMain(
        {
          fs: boundary.fs,
          now: () => 0,
          hrtime: () => 0,
          onSignal: (registered: RuntimeSignal, handler) => {
            handlers.set(registered, handler);
          },
        },
        process,
      );
      await parkTurns(boundary.state);
      expect(handlers.has('SIGINT'), `setu ${argv[0]}: SIGINT handler registered`).toBe(true);
      expect(exits, `setu ${argv[0]}: abort, not an immediate exit`).toEqual([]);
      boundary.release();
      expect(await run, err.text()).toBe(130);
    },
  );
});
