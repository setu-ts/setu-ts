import * as nodeFs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { createServer } from 'node:net';
import { PassThrough } from 'node:stream';
import { tempDir } from '../../../../test/node-helpers.ts';
import { emitInterrupt, type MainProcess, nodeProcess, runMain } from '../../src/main.ts';
import type { RuntimeSignal } from '@setu-ts/common';
import { logicalCwdFor } from '../../src/utils/logical-cwd.ts';
import { renderWorkspaceManifest, WORKSPACE_VERSION } from '../../src/workspace/manifest.ts';
import {
  claimInterrupt,
  interruptClaimed,
  releaseInterrupt,
  withInterruptClaim,
} from '../../src/utils/interruption.ts';

// Host process reads and exits: Deno's (generated Deno source is emitted by the
// allowlisted modules as text) and Node's. Only the boundary may touch them.
const PATTERNS = [
  /prompt\(/,
  /confirm\(/,
  /Deno\.stdin/,
  /Deno\.exit/,
  /process\.exit\(/,
  /process\.stdin/,
  /node:readline/,
] as const;

const ALLOWLIST = [
  'src/bin.ts',
  'src/main.ts',
  'src/terminal-keys.ts',
  'src/terminal-line.ts',
  'src/workspace/dev-runner.ts',
  'src/devtool/dev-entry.ts',
  // Generated source only: the page's own confirm() and the user:add script.
  'src/schematics/module-record-pages.ts',
  'src/templates/sign-in-files.ts',
] as const;

const SRC_DIR = new URL('../../src', import.meta.url).pathname.replace(/\/$/, '');

describe('the process boundary of packages/cli/src', () => {
  it('carries no prompt, stdin or exit reference outside the allowlist', async () => {
    const offenders: string[] = [];
    for await (const entry of walk(SRC_DIR)) {
      const relative = `src/${entry.slice(SRC_DIR.length + 1)}`;
      if ((ALLOWLIST as readonly string[]).includes(relative)) continue;
      const source = stripComments(await nodeFs.readFile(entry, 'utf8'));
      for (const pattern of PATTERNS) {
        if (pattern.test(source)) offenders.push(`${relative}: ${pattern}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('holds the allowlist to exactly its named entries', () => {
    expect([...ALLOWLIST].sort()).toEqual([
      'src/bin.ts',
      'src/devtool/dev-entry.ts',
      'src/main.ts',
      'src/schematics/module-record-pages.ts',
      'src/templates/sign-in-files.ts',
      'src/terminal-keys.ts',
      'src/terminal-line.ts',
      'src/workspace/dev-runner.ts',
    ]);
  });

  it('registers SIGINT, SIGTERM and SIGHUP through runtime services, not Deno directly', async () => {
    const source = await nodeFs.readFile(new URL('../../src/main.ts', import.meta.url), 'utf8');
    expect(source).toContain("for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)");
    expect(source).toContain('interruptClaimed(interruption.signal)');
    expect(source).toContain('host.exit !== undefined');
    expect(source).toContain('exit: (code) => process.exit(code)');
    expect(source).not.toContain('Deno.addSignalListener');
  });

  for (const [signal, expected] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const) {
    it(`a ${signal} ends an unclaimed command at once with ${expected}, and its later work does not run`, async () => {
      // `setu build` never reads the interrupt, so no claim is taken and the
      // listener ends the process at the signal with the signal's own status.
      // The listener used to only abort the run, which such a command never
      // observes, so it ran to completion and exited 0 after `kill`.
      const handlers = new Map<RuntimeSignal, () => void>();
      const exits: number[] = [];
      const err = createRecorder();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const base = createFakeFs();
      // The command's first filesystem call gates the run (a stat precedes any
      // read), so the signal arrives mid-command, while the build is still
      // reading the project.
      const fs = {
        ...base,
        stat: (path: Parameters<typeof base.stat>[0]) => gate.then(() => base.stat(path)),
        readFile: (path: string) => gate.then(() => base.readFile(path)),
      };
      const process: MainProcess = {
        args: ['build'],
        cwd: () => '/work',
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
      for (let turn = 0; turn < 20; turn++) await new Promise<void>((r) => setImmediate(r));
      handlers.get(signal)?.();
      expect(exits).toEqual([expected]);
      // The process ended at the signal: the run never reaches its own exit, so
      // the command's later work — here, everything past the first read — does
      // not happen either.
      let completed = false;
      void run.then(() => {
        completed = true;
      });
      for (let turn = 0; turn < 5; turn++) await new Promise<void>((r) => setImmediate(r));
      expect(completed).toBe(false);
      expect(err.text()).toBe('');
      expect(base.projectWrites).toEqual([]);
      release();
    });
  }

  it('the claim counts nested phases and clears when the last one releases', () => {
    const controller = new AbortController();
    expect(interruptClaimed(controller.signal)).toBe(false);
    claimInterrupt(controller.signal);
    claimInterrupt(controller.signal);
    releaseInterrupt(controller.signal);
    expect(interruptClaimed(controller.signal)).toBe(true);
    releaseInterrupt(controller.signal);
    expect(interruptClaimed(controller.signal)).toBe(false);
  });

  it('runs a phase under a claim with withInterruptClaim', async () => {
    const controller = new AbortController();
    const seen: boolean[] = [];
    await withInterruptClaim(controller.signal, () => {
      seen.push(interruptClaimed(controller.signal));
      return Promise.resolve();
    });
    expect(seen).toEqual([true]);
    expect(interruptClaimed(controller.signal)).toBe(false);
  });

  // A workspace build holds the interrupt for the whole operation: a signal
  // cancels the running child (the runner's signal), the interruption line
  // prints, and the run reports the signal's own status — instead of the
  // process ending at once with docker still building and no report.
  for (const [signal, expected] of [
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const) {
    it(`a ${signal} during a claimed child-process build aborts it and reports ${expected}`, async () => {
      const handlers = new Map<RuntimeSignal, () => void>();
      const exits: number[] = [];
      const err = createRecorder();
      const out = createRecorder();
      let childStarted = false;
      let released = false;
      const process: MainProcess = {
        args: ['workspace', 'build', '--tag', 'v1', '--dir', '/ws'],
        cwd: () => '/work',
        isTerminal: () => false,
        prompt: () => Promise.resolve(null),
        log: out.sink,
        error: err.sink,
        portAvailable: () => Promise.resolve(true),
        exit: (code) => exits.push(code),
        runCommand: (_command, _args, options) =>
          new Promise((resolve) => {
            childStarted = true;
            options.signal?.addEventListener(
              'abort',
              () => {
                released = true;
                resolve({ code: 1, stdout: '', stderr: '' });
              },
              { once: true },
            );
          }),
      };
      const run = runMain(
        {
          fs: workspaceFs(),
          now: () => 0,
          hrtime: () => 0,
          onSignal: (registered: RuntimeSignal, handler) => {
            handlers.set(registered, handler);
          },
        },
        process,
      );
      for (let turn = 0; turn < 20; turn++) await new Promise<void>((r) => setImmediate(r));
      expect(childStarted, 'the build child was reached').toBe(true);
      handlers.get(signal)?.();
      expect(await run).toBe(expected);
      expect(err.text()).toContain('Interrupted while building; nothing was applied.');
      expect(released).toBe(true);
      // The claimed branch aborted the run; the instant exit never fired.
      expect(exits).toEqual([]);
    });
  }

  it('a signal during the claimed example download aborts the fetch and reports', async () => {
    // The --example download loop reads the interrupt to cancel a pending
    // fetch and report; while it runs it holds the claim, so the signal takes
    // the abort path and the report prints instead of the process ending.
    const handlers = new Map<RuntimeSignal, () => void>();
    const exits: number[] = [];
    const err = createRecorder();
    const out = createRecorder();
    let fetchStarted = false;
    const process: MainProcess = {
      args: ['new', 'app', '--example', 'rest-api'],
      cwd: () => '/work',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: out.sink,
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
      exit: (code) => exits.push(code),
      fetch: ((_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          fetchStarted = true;
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted.', 'AbortError')),
            { once: true },
          );
        })) as typeof globalThis.fetch,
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
    for (let turn = 0; turn < 20; turn++) await new Promise<void>((r) => setImmediate(r));
    expect(fetchStarted, `the download was reached; err=${err.text()} out=${out.text()}`).toBe(
      true,
    );
    handlers.get('SIGTERM')?.();
    // The command reports its interrupted status; the boundary names the signal.
    expect(await run).toBe(143);
    expect(err.text()).toContain('Interrupted; nothing was written.');
    expect(exits).toEqual([]);
  });

  function workspaceFs(): ReturnType<typeof createFakeFs> {
    return createFakeFs({
      '/ws/setu.workspace.json': renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'node',
        basePort: 3000,
        broker: 'redis',
        members: [
          { name: 'orders', port: 3000 },
          { name: 'billing', port: 3001 },
        ],
      }),
      '/ws/package-lock.json': '{}',
      '/ws/apps/orders/.setu-member': '',
      '/ws/apps/billing/.setu-member': '',
    });
  }

  it('returns 130 without writes when SIGINT is already delivered at startup', async () => {
    const fs = createFakeFs();
    const err = createRecorder();
    const handlers = new Map<string, () => void>();
    const process: MainProcess = {
      args: ['new', 'app'],
      cwd: () => '/work',
      isTerminal: () => true,
      prompt: () => Promise.resolve(''),
      log: () => {},
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
    };
    expect(
      await runMain(
        {
          fs,
          now: () => 0,
          hrtime: () => 0,
          onSignal: (signal, handler) => {
            handlers.set(signal, handler);
            // Deliver SIGINT specifically, as if it arrived at startup; the other
            // registered signals stay pending.
            if (signal === 'SIGINT') handler();
          },
        },
        process,
      ),
    ).toBe(130);
    expect(handlers.has('SIGINT')).toBe(true);
    expect(fs.projectWrites).toEqual([]);
    expect(err.text()).toContain('Cancelled; nothing was written.');
  });

  it('reports missing filesystem access and runs non-terminal informational commands', async () => {
    const errors = createRecorder();
    const output = createRecorder();
    const process: MainProcess = {
      args: ['--version'],
      cwd: () => '/work',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: output.sink,
      error: errors.sink,
      portAvailable: () => Promise.resolve(true),
    };
    expect(await runMain({ now: () => 0, hrtime: () => 0 }, process)).toBe(1);
    expect(errors.text()).toContain('requires filesystem access');
    expect(await runMain({ fs: createFakeFs(), now: () => 0, hrtime: () => 0 }, process)).toBe(0);
    expect(output.lines).not.toEqual([]);
  });

  it("hands the host's command runner to the workspace commands, and the Node host has one", async () => {
    const hostWith = (
      errors: ReturnType<typeof createRecorder>,
      withRunner: boolean,
    ): MainProcess => ({
      args: ['workspace', 'build', '--dir', '/ws'],
      cwd: () => '/work',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: () => {},
      error: errors.sink,
      portAvailable: () => Promise.resolve(true),
      ...(withRunner
        ? { runCommand: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }) }
        : {}),
    });
    // No workspace at /ws, so the command stops before running anything — but it reaches the
    // manifest check only once it has a runner.
    const withRunner = createRecorder();
    expect(
      await runMain(
        { fs: createFakeFs(), now: () => 0, hrtime: () => 0 },
        hostWith(withRunner, true),
      ),
    ).toBe(1);
    expect(withRunner.text()).toContain('not a Setu workspace');
    const without = createRecorder();
    expect(
      await runMain(
        { fs: createFakeFs(), now: () => 0, hrtime: () => 0 },
        hostWith(without, false),
      ),
    ).toBe(1);
    expect(without.text()).toContain('cannot run docker');
    expect(typeof nodeProcess(() => {}).runCommand).toBe('function');
  });

  it('builds a Node adapter whose port probe reports bind success and refusal', async () => {
    const originalLog = console.log;
    const originalError = console.error;
    const messages: string[] = [];
    console.log = (message) => messages.push(String(message));
    console.error = (message) => messages.push(String(message));
    const held = createServer();
    await new Promise<void>((resolve) => held.listen({ host: '127.0.0.1', port: 0 }, resolve));
    try {
      const host = nodeProcess(() => {});
      expect(host.args).toEqual(process.argv.slice(2));
      expect(host.cwd()).toBe(process.cwd());
      expect(typeof host.isTerminal()).toBe('boolean');
      host.log('out');
      host.error('err');
      expect(messages).toEqual(['out', 'err']);
      const address = held.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      expect(await host.portAvailable(port)).toBe(false);
      expect(await host.portAvailable(0)).toBe(true);
      expect(await host.portAvailable(-1)).toBe(false);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      await new Promise<void>((resolve) => held.close(() => resolve()));
    }
  });

  it('drops the error of output nobody reads, and throws any other', () => {
    nodeProcess(() => {});
    const listeners = process.stderr.listeners('error');
    nodeProcess(() => {});
    // One listener serves every host built in the process.
    expect(process.stderr.listeners('error')).toEqual(listeners);
    const failWith = (code: string, isTTY: boolean) => () =>
      listeners.at(-1)!.call({ isTTY }, Object.assign(new Error(code), { code }));
    expect(failWith('EPIPE', false)).not.toThrow();
    expect(failWith('EPIPE', true)).not.toThrow();
    expect(failWith('EIO', true)).not.toThrow();
    expect(failWith('EIO', false)).toThrow('EIO');
    expect(failWith('ENOSPC', false)).toThrow('ENOSPC');
    expect(failWith('ENOSPC', true)).toThrow('ENOSPC');
  });

  it("routes the Node host's prompt through its reader, and releases it on dispose", async () => {
    const host = nodeProcess(() => {});
    const interrupted = new AbortController();
    interrupted.abort();
    // An already-interrupted run never asks: no reader is opened on stdin.
    expect(await host.prompt('Template? ', interrupted.signal)).toBeNull();
    host.dispose?.();
    // Disposed: every later question answers "no answer" rather than reading.
    expect(await host.prompt('Again? ')).toBeNull();
  });

  // A loop, because the Deno lane's test shim has no `it.each`.
  for (const [how, isTTY, sent, expected] of [
    ['typed in a terminal, without showing it', true, 's3cret\r', 's3cret'],
    ['piped, whole', false, 'line 1\nline 2\n', 'line 1\nline 2'],
  ] as const) {
    it(`reads a secret ${how}`, async () => {
      const streams = {
        stdin: Object.getOwnPropertyDescriptor(process, 'stdin')!,
        stdout: Object.getOwnPropertyDescriptor(process, 'stdout')!,
      };
      const stream = () =>
        Object.assign(new PassThrough(), { isTTY, setRawMode: () => {}, columns: 80 });
      const input = stream();
      const output = stream();
      let shown = '';
      output.on('data', (chunk) => (shown += String(chunk)));
      try {
        Object.defineProperty(process, 'stdin', { value: input, configurable: true });
        Object.defineProperty(process, 'stdout', { value: output, configurable: true });
        const host = nodeProcess(() => {});
        const answer = host.readSecret!('Value? ');
        input.write(sent);
        if (!isTTY) input.end();
        expect(await answer).toBe(expected);
        host.dispose?.();
        expect(shown.includes('Value? ')).toBe(isTTY);
        expect(shown).not.toContain(expected);
      } finally {
        Object.defineProperty(process, 'stdin', streams.stdin);
        Object.defineProperty(process, 'stdout', streams.stdout);
      }
    });
  }

  it('delivers a terminal that closes at a question as one SIGHUP event', async () => {
    const streams = {
      stdin: Object.getOwnPropertyDescriptor(process, 'stdin')!,
      stdout: Object.getOwnPropertyDescriptor(process, 'stdout')!,
    };
    const terminal = () =>
      Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, columns: 80 });
    const input = terminal();
    let hangups = 0;
    const handler = (): void => {
      hangups++;
    };
    process.on('SIGHUP', handler);
    const replace = (name: 'stdin' | 'stdout', value: unknown): void => {
      Object.defineProperty(process, name, { value, configurable: true });
    };
    try {
      replace('stdin', input);
      replace('stdout', terminal());
      const host = nodeProcess(() => {});
      const answer = host.prompt('Name? ');
      input.emit('end');
      input.emit('close');
      expect(hangups).toBe(1);
      host.dispose?.();
      expect(await answer).toBeNull();
    } finally {
      Object.defineProperty(process, 'stdin', streams.stdin);
      Object.defineProperty(process, 'stdout', streams.stdout);
      process.off('SIGHUP', handler);
    }
  });

  it('disposes the host after the run, so an open terminal reader cannot keep it alive', async () => {
    let disposed = 0;
    const host: MainProcess = {
      args: ['--version'],
      cwd: () => '/work',
      isTerminal: () => false,
      prompt: () => Promise.resolve(null),
      log: () => {},
      error: () => {},
      portAvailable: () => Promise.resolve(true),
      dispose: () => {
        disposed++;
      },
    };
    expect(await runMain({ fs: createFakeFs(), now: () => 0, hrtime: () => 0 }, host)).toBe(0);
    expect(disposed).toBe(1);
  });

  it('delivers a Ctrl+C at a question as the SIGINT event, never as a real signal', () => {
    // process.kill would terminate the process outright on Windows, and on any
    // platform where no handler is registered; the event only runs handlers.
    const originalKill = process.kill;
    let killed = false;
    process.kill = (() => {
      killed = true;
      return true;
    }) as typeof process.kill;
    let handled = 0;
    const handler = (): void => {
      handled++;
    };
    process.on('SIGINT', handler);
    try {
      emitInterrupt();
    } finally {
      process.off('SIGINT', handler);
      process.kill = originalKill;
    }
    expect(handled).toBe(1);
    expect(killed).toBe(false);
  });

  it('never ends the process itself; the executable sets the exit code', async () => {
    const bin = await nodeFs.readFile(new URL('../../src/bin.ts', import.meta.url), 'utf8');
    expect(bin.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(stripComments(bin)).toContain(
      'process.exitCode = refusal === undefined ? await start() : refuse(refusal);',
    );
    expect(stripComments(bin)).toContain('return await runMain(');
    expect(stripComments(bin)).not.toContain('process.exit(');
  });
});

async function* walk(dir: string): AsyncGenerator<string> {
  for await (const entry of await nodeFs.opendir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      yield* walk(path);
    } else if (entry.name.endsWith('.ts')) {
      yield path;
    }
  }
}

function stripComments(source: string): string {
  let out = '';
  let quote: string | undefined;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const next = source[i + 1];
    if (inLine) {
      if (char === '\n') {
        inLine = false;
        out += char;
      }
      continue;
    }
    if (inBlock) {
      if (char === '*' && next === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (quote !== undefined) {
      out += char;
      if (char === '\\') {
        out += next ?? '';
        i++;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      inLine = true;
      i++;
      continue;
    }
    if (char === '/' && next === '*') {
      inBlock = true;
      i++;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') quote = char;
    out += char;
  }
  return out;
}

describe('the shell logical working directory', () => {
  it('trusts PWD only when it is absolute and resolves to the physical cwd', async () => {
    const root = await tempDir({ prefix: 'm119h-pwd-' });
    const real = `${root}/real`;
    const link = `${root}/link`;
    const other = `${root}/other`;
    await nodeFs.mkdir(real);
    await nodeFs.mkdir(other);
    await nodeFs.symlink(real, link);
    const previous = process.env['PWD'];
    try {
      process.env['PWD'] = link;
      expect(logicalCwdFor(real)).toBe(link);
      process.env['PWD'] = real;
      expect(logicalCwdFor(real)).toBe(real);
      process.env['PWD'] = other;
      expect(logicalCwdFor(real)).toBeUndefined();
      process.env['PWD'] = `${root}/elsewhere`;
      expect(logicalCwdFor(real)).toBeUndefined();
      process.env['PWD'] = 'relative/path';
      expect(logicalCwdFor(real)).toBeUndefined();
      delete process.env['PWD'];
      expect(logicalCwdFor(real)).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env['PWD'];
      else process.env['PWD'] = previous;
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('threads a trusted PWD into the run, so a symlinked member is refused', async () => {
    const root = await nodeFs.realpath(await tempDir({ prefix: 'm119h-pwd-link-' }));
    const real = `${root}/real`;
    const link = `${root}/ws/apps/a`;
    await nodeFs.mkdir(real);
    await nodeFs.mkdir(`${root}/ws/apps`, { recursive: true });
    await nodeFs.symlink(real, link);
    const previous = process.env['PWD'];
    try {
      process.env['PWD'] = link;
      const fs = createFakeFs({
        [`${root}/ws/setu.workspace.json`]: JSON.stringify({
          version: 1,
          basePort: 3000,
          runtime: 'node',
          transport: 'http',
          members: [{ name: 'a', port: 3000 }],
        }),
        [`${real}/package.json`]: '{}',
      });
      // The fake resolves every path to itself; the member is a link, so it resolves the link
      // to its target the way realpath does on disk.
      const linked = {
        ...fs,
        realPath: (path: string) =>
          path === link || path.startsWith(`${link}/`)
            ? Promise.resolve(real + path.slice(link.length))
            : (fs.realPath?.(path) ?? Promise.resolve(path)),
      };
      const errors: string[] = [];
      const host: MainProcess = {
        args: ['agents'],
        cwd: () => real,
        isTerminal: () => false,
        prompt: () => Promise.resolve(null),
        log: () => {},
        error: (message) => errors.push(message),
        portAvailable: () => Promise.resolve(true),
      };
      expect(await runMain({ fs: linked, now: () => 0, hrtime: () => 0 }, host)).toBe(1);
      expect(errors.join('\n')).toContain('is a symlinked member of the workspace at');
      expect(linked.projectWrites).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env['PWD'];
      else process.env['PWD'] = previous;
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('threads a trusted PWD into the run instead of dropping it', async () => {
    const root = await tempDir({ prefix: 'm119h-pwd-thread-' });
    const previous = process.env['PWD'];
    try {
      process.env['PWD'] = root;
      const fs = createFakeFs({ [`${root}/package.json`]: '{}' });
      const host: MainProcess = {
        args: ['agents'],
        cwd: () => root,
        isTerminal: () => false,
        prompt: () => Promise.resolve(null),
        log: () => {},
        error: () => {},
        portAvailable: () => Promise.resolve(true),
      };
      expect(await runMain({ fs, now: () => 0, hrtime: () => 0 }, host)).toBe(0);
      expect(fs.projectWrites).toEqual([`${root}/AGENTS.md`]);
    } finally {
      if (previous === undefined) delete process.env['PWD'];
      else process.env['PWD'] = previous;
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

it('prints exactly one cancellation line when SIGINT stops an add question', async () => {
  const fs = createFakeFs({ '/work/package.json': '{}' });
  const errors = createRecorder();
  const handlers = new Map<RuntimeSignal, () => void>();
  const host: MainProcess = {
    args: ['add', 'cache'],
    cwd: () => '/work',
    isTerminal: () => true,
    prompt: () => {
      handlers.get('SIGINT')!();
      return Promise.resolve(null);
    },
    log: () => {},
    error: errors.sink,
    portAvailable: () => Promise.resolve(true),
  };
  expect(
    await runMain(
      {
        fs,
        now: () => 0,
        hrtime: () => 0,
        onSignal: (signal, handler) => {
          handlers.set(signal, handler);
        },
      },
      host,
    ),
  ).toBe(130);
  expect(errors.lines).toEqual(['Cancelled; nothing was written.']);
  expect(fs.read('/work/package.json')).toBe('{}');
});
