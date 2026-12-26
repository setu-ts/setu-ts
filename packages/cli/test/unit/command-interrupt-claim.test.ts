import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { createFakeApp } from '../fixtures/fake-app.ts';
import { type MainProcess, runMain } from '../../src/main.ts';
import { runCli } from '../../src/cli.ts';
import { parseArgs } from '../../src/args.ts';
import { runGenerateCommand } from '../../src/commands/generate.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { REST_TEMPLATE } from '../../src/templates/rest.ts';
import { createKeyReader } from '../../src/terminal-keys.ts';
import type { RuntimeSignal } from '@setu-ts/common';

// Signals reaching commands through the CLI's interrupt claim, driven through
// fake hosts and a fake filesystem. Commands format with Prettier, which the
// Deno lane cannot load, so these run on Node only; the runtime proofs of the
// boundary itself stay in process-boundary.test.ts.

describe('signals through the command-level claim', () => {
  /**
   * A flat Node project with one generated controller — the state `setu g
   * module <name> --adopt-controllers` switches — plus a snapshot of every
   * file it holds, to read the tree back after an interrupted switch.
   */
  async function flatProjectWithController(): Promise<{
    readonly fs: FakeFs;
    readonly snapshot: Readonly<Record<string, string>>;
  }> {
    const seed: Record<string, string> = {};
    for (const file of projectFiles('svc', 'node', resolveHost(REST_TEMPLATE, 'node')))
      seed[`/app/${file.path}`] = file.contents;
    const fs = createFakeFs(seed);
    const out = createRecorder();
    const err = createRecorder();
    expect(
      await runGenerateCommand(parseArgs(['controller', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: out.sink,
        error: err.sink,
      }),
      err.text(),
    ).toBe(0);
    const snapshot: Record<string, string> = {};
    for (const path of [...Object.keys(seed), '/app/src/controllers/orders.controller.ts'])
      snapshot[path] = fs.read(path);
    return { fs, snapshot };
  }

  /** Wraps the mutating calls, reporting each path before the call runs. */
  function gatedMutations(base: FakeFs, onMutation: (path: string) => void): FakeFs {
    return {
      ...base,
      writeFile: (path, data) => {
        onMutation(path);
        return base.writeFile(path, data);
      },
      rm: (path, options) => {
        onMutation(path);
        return base.rm(path, options);
      },
      mkdir: (path, options) => {
        onMutation(path);
        return base.mkdir(path, options);
      },
      createNewFile: (path, data, options) => {
        onMutation(path);
        return base.createNewFile(path, data, options);
      },
    };
  }

  for (const [signal, expected] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const) {
    it(`a ${signal} during the module switch transaction restores every file and returns ${expected}`, async () => {
      const handlers = new Map<RuntimeSignal, () => void>();
      const exits: number[] = [];
      const err = createRecorder();
      const { fs: base, snapshot } = await flatProjectWithController();
      // The signal lands on the transaction's first project mutation — the
      // move's mkdir. The lock's own `.setu-ts` writes come first and are not
      // part of the transaction.
      let fired = false;
      const fs = gatedMutations(base, (path) => {
        if (fired || path.includes('/.setu-ts')) return;
        fired = true;
        handlers.get(signal)?.();
      });
      const process: MainProcess = {
        args: ['g', 'module', 'orders', '--adopt-controllers'],
        cwd: () => '/app',
        isTerminal: () => false,
        prompt: () => Promise.resolve(null),
        log: () => {},
        error: err.sink,
        portAvailable: () => Promise.resolve(true),
        exit: (code) => exits.push(code),
      };
      const run = runMain(
        {
          fs,
          now: () => 0,
          hrtime: () => 0,
          onSignal: (registered: RuntimeSignal, handler) => {
            handlers.set(registered, handler);
          },
        },
        process,
      );
      expect(await run, err.text()).toBe(expected);
      // The command-level claim was held for the whole run: the signal aborted
      // it instead of ending the process mid-transaction, and the transaction
      // restored the tree.
      expect(exits).toEqual([]);
      for (const [path, contents] of Object.entries(snapshot))
        expect(base.read(path), path).toBe(contents);
      for (const path of [
        '/app/src/modules/orders/orders.controller.ts',
        '/app/src/modules/orders/index.ts',
        '/app/src/modules/orders/orders.module.ts',
      ])
        expect(base.has(path), path).toBe(false);
      expect(err.text()).toContain('Interrupted; the files this run wrote were removed.');
    });
  }

  it("a second signal during the restore changes nothing: the restore completes and the first signal's code stands", async () => {
    const handlers = new Map<RuntimeSignal, () => void>();
    const exits: number[] = [];
    const err = createRecorder();
    const { fs: base, snapshot } = await flatProjectWithController();
    // SIGINT first; SIGTERM lands on the first mutation after the abort — the
    // rollback's own removal of the directory the move created. The restore
    // claim is held there, so the second signal does nothing and the restore
    // completes.
    let firstFired = false;
    let secondFired = false;
    const fs = gatedMutations(base, (path) => {
      if (path.includes('/.setu-ts')) return;
      if (!firstFired) {
        firstFired = true;
        handlers.get('SIGINT')?.();
        return;
      }
      if (!secondFired) {
        secondFired = true;
        handlers.get('SIGTERM')?.();
      }
    });
    const process: MainProcess = {
      args: ['g', 'module', 'orders', '--adopt-controllers'],
      cwd: () => '/app',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: () => {},
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
      exit: (code) => exits.push(code),
    };
    const run = runMain(
      {
        fs,
        now: () => 0,
        hrtime: () => 0,
        onSignal: (registered: RuntimeSignal, handler) => {
          handlers.set(registered, handler);
        },
      },
      process,
    );
    // The exit code names the FIRST signal: the aborted controller keeps its
    // reason, and the restore ran to completion under the held write-phase claim.
    expect(await run, err.text()).toBe(130);
    expect(secondFired, 'the second signal landed during the restore').toBe(true);
    expect(exits).toEqual([]);
    for (const [path, contents] of Object.entries(snapshot))
      expect(base.read(path), path).toBe(contents);
  });

  it('a signal during a plugin command stops the application before the exit', async () => {
    // The process boundary has no app-loader seam, so this drives the
    // dispatcher directly: the claim is the dispatcher's, and the abort
    // arrives exactly as a signal would — through the run's interrupt signal.
    const controller = new AbortController();
    const err = createRecorder();
    let handlerStarted = false;
    const app = createFakeApp([
      {
        name: 'db:migrate',
        handler: () => {
          handlerStarted = true;
          return new Promise<void>(() => {});
        },
      },
    ]);
    const run = runCli(['db:migrate'], {
      fs: createFakeFs({ '/work/setu.config.ts': 'x' }),
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: err.sink,
      interrupt: controller.signal,
      loadApp: () => Promise.resolve({ createApp: () => app }),
    });
    for (let turn = 0; turn < 20; turn++) await new Promise<void>((r) => setImmediate(r));
    expect(handlerStarted, `the handler was reached; err=${err.text()}`).toBe(true);
    controller.abort('SIGINT');
    // The handler await rejects, the application's shutdown hooks run before
    // the interrupted status returns, and nothing ends the process early.
    expect(await run).toBe(130);
    expect(app.stopCount()).toBe(1);
    expect(err.text()).toContain('Interrupted; plugin command stopped.');
  });

  it('a signal during setu client stops the application before the exit', async () => {
    const controller = new AbortController();
    const err = createRecorder();
    let releaseStart!: () => void;
    let stops = 0;
    const base = createFakeApp();
    // The gate stands in for a hung `start()`: the signal lands while the
    // application is starting, and the abort race ends the run at once — the
    // teardown still runs `stop()` before the interrupted status returns.
    const app = Object.assign(Object.create(base) as typeof base, {
      start: () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve;
        }),
      stop: () => {
        stops++;
        return Promise.resolve();
      },
    });
    const run = runCli(['client'], {
      fs: createFakeFs({ '/work/package.json': '{}' }),
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: err.sink,
      interrupt: controller.signal,
      loadApp: () => Promise.resolve({ createApp: () => app }),
    });
    for (let turn = 0; turn < 20; turn++) await new Promise<void>((r) => setImmediate(r));
    controller.abort('SIGINT');
    releaseStart();
    expect(await run, err.text()).toBe(130);
    expect(stops).toBe(1);
    // Nothing was written before the write phase: the interruption line must
    // not claim the rollback removed files.
    expect(err.text()).toContain('Interrupted; nothing was written.');
  });

  for (const [signal, expected] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const) {
    it(`a ${signal} during a claimed dry run that writes nothing still ends the run with ${expected}`, async () => {
      // `add` claims the interrupt, but its dry-run path never reads it: the
      // command runs to completion and returns 0. The boundary must still end
      // the run with the signal's own status — the mapping used to only fire
      // for the interrupted code, so a delivered signal exited 0 after `kill`.
      const handlers = new Map<RuntimeSignal, () => void>();
      const exits: number[] = [];
      const err = createRecorder();
      const seed: Record<string, string> = {};
      for (const file of projectFiles('svc', 'node', resolveHost(REST_TEMPLATE, 'node')))
        seed[`/app/${file.path}`] = file.contents;
      const base = createFakeFs(seed);
      let fired = false;
      const fs = {
        ...base,
        readFile: (path: string) => {
          if (!fired) {
            fired = true;
            handlers.get(signal)?.();
          }
          return base.readFile(path);
        },
      };
      const process: MainProcess = {
        args: ['add', 'cache', '--dry-run'],
        cwd: () => '/app',
        isTerminal: () => false,
        prompt: () => Promise.resolve(null),
        log: () => {},
        error: err.sink,
        portAvailable: () => Promise.resolve(true),
        exit: (code) => exits.push(code),
      };
      const run = runMain(
        {
          fs,
          now: () => 0,
          hrtime: () => 0,
          onSignal: (registered: RuntimeSignal, handler) => {
            handlers.set(registered, handler);
          },
        },
        process,
      );
      expect(await run, err.text()).toBe(expected);
      // The claim was held: the signal aborted the run instead of ending the
      // process at once, and the dry run wrote nothing.
      expect(exits).toEqual([]);
      expect(base.writes).toEqual([]);
    });
  }

  it("a second signal during a hung claimed run ends the process at once with the first signal's status", async () => {
    // The first signal aborts the claimed run; the command hangs on a gated
    // read. A second signal forces the exit with the FIRST signal's status: a
    // hung run (a bootstrap hook awaiting an unreachable dependency, a hanging
    // import) ends when the user presses Ctrl-C again.
    const handlers = new Map<RuntimeSignal, () => void>();
    const exits: number[] = [];
    const err = createRecorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = createFakeFs();
    let fired = false;
    const fs = {
      ...base,
      readFile: (path: string) => {
        if (!fired) {
          fired = true;
          handlers.get('SIGINT')?.();
        }
        return gate.then(() => base.readFile(path));
      },
    };
    const process: MainProcess = {
      args: ['add', 'cache', '--dry-run'],
      cwd: () => '/app',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: () => {},
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
      exit: (code) => exits.push(code),
    };
    const run = runMain(
      {
        fs,
        now: () => 0,
        hrtime: () => 0,
        onSignal: (registered: RuntimeSignal, handler) => {
          handlers.set(registered, handler);
        },
      },
      process,
    );
    for (let turn = 0; turn < 50 && !fired; turn++) await new Promise<void>((r) => setImmediate(r));
    expect(fired, 'the command reached its first read').toBe(true);
    handlers.get('SIGTERM')?.();
    expect(exits).toEqual([130]);
    let completed = false;
    void run.then(() => {
      completed = true;
    });
    for (let turn = 0; turn < 5; turn++) await new Promise<void>((r) => setImmediate(r));
    expect(completed, 'the run is still hung on the gated read').toBe(false);
    release();
    // Once the gate lifts, the run drains and reports the first signal's status.
    expect(await run, err.text()).toBe(130);
  });

  it('a terminal that hangs up twice never cuts the rollback short, and another signal still does', async () => {
    // The kernel, the shell and the end of the input each report a closed
    // terminal, at no fixed interval: past the duplicate window a repeat used
    // to end the process with the project lock still held.
    const handlers = new Map<RuntimeSignal, () => void>();
    const exits: number[] = [];
    const err = createRecorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = createFakeFs();
    let fired = false;
    let clock = 0;
    const fs = {
      ...base,
      readFile: (path: string) => {
        if (!fired) {
          fired = true;
          handlers.get('SIGHUP')?.();
        }
        return gate.then(() => base.readFile(path));
      },
    };
    const process: MainProcess = {
      args: ['add', 'cache', '--dry-run'],
      cwd: () => '/app',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: () => {},
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
      exit: (code) => exits.push(code),
    };
    const run = runMain(
      {
        fs,
        now: () => 0,
        // Every delivery falls outside the duplicate window.
        hrtime: () => (clock += 1_000),
        onSignal: (registered: RuntimeSignal, handler) => {
          handlers.set(registered, handler);
        },
      },
      process,
    );
    for (let turn = 0; turn < 50 && !fired; turn++) await new Promise<void>((r) => setImmediate(r));
    expect(fired, 'the command reached its first read').toBe(true);
    handlers.get('SIGHUP')?.();
    expect(exits).toEqual([]);
    handlers.get('SIGTERM')?.();
    expect(exits).toEqual([129]);
    let completed = false;
    void run.then(() => {
      completed = true;
    });
    for (let turn = 0; turn < 5; turn++) await new Promise<void>((r) => setImmediate(r));
    expect(completed, 'the run is still hung on the gated read').toBe(false);
    release();
    // Once the gate lifts, the run drains and reports the first signal's status.
    expect(await run, err.text()).toBe(129);
  });

  it('a second signal during an in-flight write does nothing: the rollback runs and the tree is restored', async () => {
    // One Ctrl-C can arrive twice under npm (its script runner forwards the
    // signal and the terminal sends it, milliseconds apart): the second copy
    // lands while a write is still in flight, BEFORE any rollback has started.
    // The whole journaled phase holds the write-phase claim, so it does nothing
    // — the process used to force-exit there with the project half-written.
    const handlers = new Map<RuntimeSignal, () => void>();
    const exits: number[] = [];
    const err = createRecorder();
    const { fs: base, snapshot } = await flatProjectWithController();
    let gated = false;
    const fs = {
      ...base,
      writeFile: (path: string, data: Uint8Array) => {
        if (gated || path.includes('/.setu-ts')) return base.writeFile(path, data);
        gated = true;
        // Both deliveries land while this write is in flight.
        handlers.get('SIGINT')?.();
        handlers.get('SIGTERM')?.();
        return base.writeFile(path, data);
      },
    };
    const process: MainProcess = {
      args: ['g', 'module', 'orders', '--adopt-controllers'],
      cwd: () => '/app',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: () => {},
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
      exit: (code) => exits.push(code),
    };
    const run = runMain(
      {
        fs,
        now: () => 0,
        hrtime: () => 0,
        onSignal: (registered: RuntimeSignal, handler) => {
          handlers.set(registered, handler);
        },
      },
      process,
    );
    expect(await run, err.text()).toBe(130);
    // The exit code names the FIRST signal, and the boundary never ended the
    // process: the journaled phase held the write-phase claim across the
    // in-flight write and the rollback, and the tree is back.
    expect(exits).toEqual([]);
    expect(gated, 'a journaled write was reached').toBe(true);
    for (const [path, contents] of Object.entries(snapshot))
      expect(base.read(path), path).toBe(contents);
  });

  it('a duplicate of the same signal within the window is one delivery: ignored, then a later one forces the exit', async () => {
    // npm forwards the terminal's Ctrl-C to its child, so one keypress arrives
    // twice, milliseconds apart: the repeat of the SAME signal within 100 ms is
    // one delivery and does nothing. A same-kind signal AFTER the window is a
    // real second press and still ends a hung run at once. The hang here is a
    // gated read — outside any journal — so no claim protects it; the clock is
    // the injected monotonic one, never a wall-clock sleep.
    const handlers = new Map<RuntimeSignal, () => void>();
    const exits: number[] = [];
    const err = createRecorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = createFakeFs();
    let clock = 0;
    let fired = false;
    const fs = {
      ...base,
      readFile: (path: string) => {
        if (!fired) {
          fired = true;
          handlers.get('SIGINT')?.();
        }
        return gate.then(() => base.readFile(path));
      },
    };
    const process: MainProcess = {
      args: ['add', 'cache', '--dry-run'],
      cwd: () => '/app',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: () => {},
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
      exit: (code) => exits.push(code),
    };
    const run = runMain(
      {
        fs,
        now: () => 0,
        hrtime: () => clock,
        onSignal: (registered: RuntimeSignal, handler) => {
          handlers.set(registered, handler);
        },
      },
      process,
    );
    for (let turn = 0; turn < 50 && !fired; turn++) await new Promise<void>((r) => setImmediate(r));
    expect(fired, 'the command reached its first read').toBe(true);
    // The forwarded duplicate: same kind, 2 ms later. Ignored.
    clock = 2;
    handlers.get('SIGINT')?.();
    expect(exits, 'the duplicate did nothing').toEqual([]);
    // A same-kind signal past the window is a real second press: the hung run
    // ends at once with the first signal's status.
    clock = 200;
    handlers.get('SIGINT')?.();
    expect(exits).toEqual([130]);
    release();
    expect(await run, err.text()).toBe(130);
  });

  it('a signal during a hung application start stops the application and returns 130', async () => {
    // `start()` runs the plugins' init and bootstrap hooks and can hang: a
    // bootstrap hook awaiting an unreachable dependency would pin the run
    // forever. The boot is raced against the interrupt, so the abort ends the
    // run and the teardown still runs `stop()` — which the kernel turns into a
    // cancelled start.
    const controller = new AbortController();
    const err = createRecorder();
    let stops = 0;
    const base = createFakeApp([{ name: 'db:migrate', handler: () => Promise.resolve() }]);
    const app = Object.assign(Object.create(base) as typeof base, {
      start: () => new Promise<void>(() => {}),
      stop: () => {
        stops++;
        return Promise.resolve();
      },
    });
    const run = runCli(['db:migrate'], {
      fs: createFakeFs({ '/work/setu.config.ts': 'x' }),
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: err.sink,
      interrupt: controller.signal,
      loadApp: () => Promise.resolve({ createApp: () => app }),
    });
    for (let turn = 0; turn < 20; turn++) await new Promise<void>((r) => setImmediate(r));
    controller.abort('SIGINT');
    expect(await run, err.text()).toBe(130);
    expect(stops).toBe(1);
    expect(err.text()).toContain('Interrupted; plugin command stopped.');
  });

  it('a cancelled start no signal caused is the boot failure it is', async () => {
    // The kernel rejects a pending start with StartCancelledError when stop()
    // cancels it — and stop() can come from a plugin's register(), no signal
    // involved. The check is structural (the kernel is a development-only
    // dependency of the CLI, so the class itself is not importable here), and
    // without OUR signal aborting there is no interrupt: the run exits 1 with
    // the kernel's message, as it did before the interrupted path existed.
    const err = createRecorder();
    const base = createFakeApp([{ name: 'db:migrate', handler: () => Promise.resolve() }]);
    const cancelled = new Error('start() was cancelled by stop()');
    cancelled.name = 'StartCancelledError';
    const app = Object.assign(Object.create(base) as typeof base, {
      start: () => Promise.reject(cancelled),
    });
    const code = await runCli(['db:migrate'], {
      fs: createFakeFs({ '/work/setu.config.ts': 'x' }),
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: err.sink,
      loadApp: () => Promise.resolve({ createApp: () => app }),
    });
    expect(code).toBe(1);
    expect(err.text()).toContain('start() was cancelled by stop()');
    expect(err.text()).not.toContain('Interrupted');
  });

  it('a cancelled start our signal caused is the interrupted path', async () => {
    // The same rejection, but the run's signal has aborted by the time the
    // catch reads it (the teardown's stop lands with the user's Ctrl-C): that
    // is the interrupted path — the interrupted status, not exit 1.
    const controller = new AbortController();
    const err = createRecorder();
    const base = createFakeApp([{ name: 'db:migrate', handler: () => Promise.resolve() }]);
    const cancelled = new Error('start() was cancelled by stop()');
    cancelled.name = 'StartCancelledError';
    const app = Object.assign(Object.create(base) as typeof base, {
      start: () => Promise.reject(cancelled),
      stop: () => {
        // The teardown runs before the caller's catch: a signal delivered
        // while the cancelled start was being cleaned up is read there.
        controller.abort('SIGINT');
        return Promise.resolve();
      },
    });
    const code = await runCli(['db:migrate'], {
      fs: createFakeFs({ '/work/setu.config.ts': 'x' }),
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: err.sink,
      interrupt: controller.signal,
      loadApp: () => Promise.resolve({ createApp: () => app }),
    });
    expect(code, err.text()).toBe(130);
    expect(err.text()).toContain('Interrupted; plugin command stopped.');
  });

  it('a signal during a hanging config import ends the run without an application to stop', async () => {
    // The config module import runs user code: a hanging top-level await ends
    // the run through the race instead of pinning it. No application exists
    // yet, so there is nothing to tear down.
    const controller = new AbortController();
    const err = createRecorder();
    const run = runCli(['db:migrate'], {
      fs: createFakeFs({ '/work/setu.config.ts': 'x' }),
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: err.sink,
      interrupt: controller.signal,
      loadApp: () => new Promise<never>(() => {}),
    });
    for (let turn = 0; turn < 20; turn++) await new Promise<void>((r) => setImmediate(r));
    controller.abort('SIGINT');
    expect(await run, err.text()).toBe(130);
    expect(err.text()).toContain('Interrupted; plugin command stopped.');
  });

  it('an interrupted custom schematic import reports nothing was written', async () => {
    // The custom schematic is user code: its import is raced against the
    // interrupt, and nothing has been written at that point, so the
    // interruption line must not claim the rollback removed files.
    const controller = new AbortController();
    const err = createRecorder();
    const { fs } = await flatProjectWithController();
    let loadCalled = false;
    const run = runCli(['g', 'custom', 'mine', 'orders'], {
      fs,
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: err.sink,
      interrupt: controller.signal,
      load: () => {
        loadCalled = true;
        return new Promise<Record<string, unknown>>(() => {});
      },
    });
    for (let turn = 0; turn < 50 && !loadCalled; turn++)
      await new Promise<void>((r) => setImmediate(r));
    expect(loadCalled, 'the custom schematic import was reached').toBe(true);
    controller.abort('SIGINT');
    expect(await run, err.text()).toBe(130);
    expect(err.text()).toContain('Interrupted; nothing was written.');
  });

  it('a signal at an arrow-key question shows the cursor again and cancels the run', async () => {
    const handlers = new Map<RuntimeSignal, () => void>();
    const exits: number[] = [];
    const err = createRecorder();
    const writes: string[] = [];
    const rawModes: boolean[] = [];
    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: (mode: boolean) => {
        rawModes.push(mode);
      },
      resume: () => {},
      pause: () => {},
    });
    const keys = createKeyReader(input as never, () => {});
    if (keys === undefined) throw new Error('the fixture input must read keys');
    const process: MainProcess = {
      args: ['new', 'app'],
      cwd: () => '/work',
      isTerminal: () => true,
      prompt: () => Promise.resolve(null),
      log: () => {},
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
      exit: (code) => exits.push(code),
      picker: { keys, write: (text) => writes.push(text), color: 'none' },
    };
    const run = runMain(
      {
        fs: createFakeFs(),
        now: () => 0,
        hrtime: () => 0,
        onSignal: (registered: RuntimeSignal, handler) => {
          handlers.set(registered, handler);
        },
      },
      process,
    );
    // The question is drawn and the reader is waiting in raw mode.
    for (let turn = 0; turn < 20 && !rawModes.includes(true); turn++)
      await new Promise<void>((r) => setImmediate(r));
    expect(rawModes, 'the picker was reading a key').toContain(true);
    handlers.get('SIGINT')?.();
    // The claim was held, so the signal aborted instead of ending the process
    // before the picker could clean up: the read settled, the cancellation
    // printed, raw mode is off, and the cursor is shown again.
    expect(await run, err.text()).toBe(130);
    expect(exits).toEqual([]);
    expect(rawModes.at(-1)).toBe(false);
    expect(writes.at(-1)).toBe('\x1b[?25h');
    expect(err.text()).toContain('Cancelled; nothing was written.');
  });
});
