/**
 * The `setu` process boundary on Node.
 *
 * {@linkcode runMain} owns everything a run needs from its host and returns the
 * exit code; {@linkcode nodeProcess} is the real host. The executable entry,
 * `src/bin.ts`, joins the two, and is the only module that runs on load.
 *
 * @module
 */

import { rmdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import process from 'node:process';
import { createServer } from 'node:net';
import type { IFileSystem, RuntimeSignal } from '@setu-ts/common';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { runCli } from './cli.ts';
import { generateSecret } from './templates/secret.ts';
import { EXIT_ERROR } from './constants.ts';
import { interruptedExitCode, interruptClaimed, writePhaseClaimed } from './utils/interruption.ts';

/**
 * Two deliveries of the SAME signal within this many milliseconds count as one:
 * npm's script runner forwards a terminal Ctrl-C to its child, so one keypress
 * arrives twice, a few milliseconds apart. Timed on the runtime's monotonic
 * clock, from the first delivery.
 */
const DUPLICATE_SIGNAL_WINDOW_MS = 100;
import { createTerminalPrompter, type PickerTerminal } from './prompt.ts';
import { createPicker } from './terminal-keys.ts';
import { readSecretValue } from './secret-input.ts';
import { createLineReader } from './terminal-line.ts';
import { watchTerminal } from './terminal-watch.ts';
import { logicalCwdFor } from './utils/logical-cwd.ts';
import { createCommandRunner, type CommandRunner } from './utils/run-command.ts';
import { withRegularFileReads } from './utils/node-regular-file.ts';
import { isSupportedNode, SUPPORTED_NODE } from './utils/node-version.ts';
import type { IProjectLockFileSystem } from './utils/project-lock.ts';

/** @ignore Runtime capabilities used by the executable boundary. */
export interface MainRuntime {
  readonly fs?: IFileSystem;
  readonly now: () => number;
  /**
   * Monotonic milliseconds. The boundary reads it to tell a duplicate signal
   * delivery (one Ctrl-C arriving twice under npm) from a real second press.
   */
  readonly hrtime: () => number;
  readonly onSignal?: (signal: RuntimeSignal, handler: () => void) => void;
}

/** @ignore Host process operations used by the executable boundary. */
export interface MainProcess {
  /** Probes owner liveness only to select the lock refusal message. */
  readonly isProcessAlive?: (pid: number) => boolean;
  /** Host Node version; omitted by Bun and Deno. */
  readonly nodeVersion?: string;
  readonly args: readonly string[];
  readonly cwd: () => string;
  readonly isTerminal: () => boolean;
  /** CI environment value used to decide whether a terminal may prompt. @since 0.14.0 */
  readonly ci?: string;
  /**
   * Reads one answer, resolving `null` when there is none — EOF, an
   * interrupt, or the signal aborting first.
   */
  readonly prompt: (message: string, signal?: AbortSignal) => Promise<string | null>;
  /** Reads one secret: hidden in a terminal, whole from piped input otherwise. */
  readonly readSecret?: (message: string, signal?: AbortSignal) => Promise<string | null>;
  readonly log: (message: string) => void;
  readonly error: (message: string) => void;
  readonly portAvailable: (port: number) => Promise<boolean>;
  /** Runs an external tool for `setu workspace build|deploy` (M122). */
  readonly runCommand?: CommandRunner;
  /** Downloads example files; defaults to globalThis.fetch. */
  readonly fetch?: typeof globalThis.fetch;
  /** Releases anything the host opened for the run (the terminal reader). */
  readonly dispose?: () => void;
  /**
   * Ends the process at once when a signal arrives while no dispatched command
   * claims the interrupt, and when a second signal arrives outside a journaled
   * write phase (the first signal's status is the exit code). Absent hosts
   * (some test doubles) keep the abort-only path.
   */
  readonly exit?: (code: number) => void;
  /** The arrow-key option list, when the terminal can read single keys. */
  readonly picker?: PickerTerminal;
}

/**
 * The Node runtime both executables (`setu` and `npm create @setu-ts`) run with: the runtime
 * services with the CLI's regular-file reader and writer installed, so a write never follows a
 * link and a new file holding a generated secret is created owner-only.
 *
 * @returns The runtime for {@linkcode runMain}
 * @since 0.13.0
 */
export function nodeRuntime(): MainRuntime {
  const runtime = createNodeRuntimeServices();
  if (runtime.fs === undefined) return runtime;
  const fs: IProjectLockFileSystem = {
    ...withRegularFileReads(runtime.fs),
    invokingPid: process.pid,
    releaseOnExit: (lock) => {
      const release = (): void => {
        try {
          rmSync(lock, { recursive: true, force: true });
          // Refuses a folder that holds anything, and a link to one.
          rmdirSync(dirname(lock));
        } catch {
          // The process is ending; the next command names a lock that is left.
        }
      };
      process.once('exit', release);
      return () => void process.off('exit', release);
    },
  };
  return { ...runtime, fs };
}

/**
 * @ignore Runs the CLI boundary, offering prompts on a TTY when CI allows them.
 * @since 0.14.1
 */
export async function runMain(runtime: MainRuntime, host: MainProcess): Promise<number> {
  if (host.nodeVersion !== undefined && !isSupportedNode(host.nodeVersion)) {
    host.error(
      `setu supports Node ${SUPPORTED_NODE}; this is Node ${host.nodeVersion}. Commands may fail; upgrade Node.`,
    );
  }
  const interruption = new AbortController();
  // Every terminating signal the host delivers rolls a claiming command back
  // the same way; the signal travels as the abort reason so the exit status
  // can name it. Registering a listener removes Node's default termination, so
  // a signal that arrives while NO command holds the claim — one whose code
  // never reads the interrupt, such as `setu build` — must end the process at
  // once with the signal's own status, or that command would run to completion
  // and exit 0 after `kill`. One Ctrl-C can arrive TWICE (npm forwards it and
  // the terminal sends it, milliseconds apart), so a repeat of the SAME signal
  // within the window below is one delivery and does nothing. A SECOND signal
  // forces the exit with the FIRST signal's status: a hung run (a bootstrap
  // hook awaiting an unreachable dependency, a hanging import) ends when the
  // user presses Ctrl-C again — except while a journaled write phase holds the
  // write-phase claim, where a signal does nothing so the rollback completes
  // with the tree restored.
  let lastSignal: RuntimeSignal | undefined;
  let lastAt = 0;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    runtime.onSignal?.(signal, () => {
      const now = runtime.hrtime();
      if (signal === lastSignal && now - lastAt < DUPLICATE_SIGNAL_WINDOW_MS) return;
      // One closed terminal hangs up more than once — the kernel, the shell and
      // the end of the input at a question — at no fixed interval, so a repeat
      // never cuts the rollback short; another signal still does.
      if (signal === 'SIGHUP' && interruption.signal.reason === 'SIGHUP') return;
      lastSignal = signal;
      lastAt = now;
      if (interruption.signal.aborted === true) {
        if (writePhaseClaimed(interruption.signal)) return;
        if (host.exit !== undefined) host.exit(interruptedExitCode(interruption.signal.reason));
        // A host without an exit seam (a test double) keeps the abort path:
        // the first signal already aborted, so there is nothing further to do.
        return;
      }
      if (interruptClaimed(interruption.signal)) {
        interruption.abort(signal);
        return;
      }
      if (host.exit !== undefined) host.exit(interruptedExitCode(signal));
      // A host without an exit seam (a test double) keeps the abort path, so
      // the run reports the interrupted status it always has.
      else interruption.abort(signal);
    });

  if (runtime.fs === undefined) {
    host.error('setu requires filesystem access.');
    return EXIT_ERROR;
  }

  const ci = host.ci?.toLowerCase() ?? '';
  const prompter =
    host.isTerminal() && (ci === '' || ci === '0' || ci === 'false')
      ? {
          ...createTerminalPrompter(
            host.isTerminal,
            host.prompt,
            host.log,
            interruption.signal,
            host.picker,
          ),
          readName: () =>
            interruption.signal.aborted || !host.isTerminal()
              ? Promise.resolve(null)
              : host.prompt('Project name? ', interruption.signal),
        }
      : undefined;
  const cwd = host.cwd();
  const logicalCwd = logicalCwdFor(cwd);

  try {
    const code = await runCli(host.args, {
      secret: generateSecret,
      fs: runtime.fs,
      cwd,
      ...(logicalCwd === undefined ? {} : { logicalCwd }),
      now: runtime.now,
      log: host.log,
      error: host.error,
      interrupt: interruption.signal,
      ...(prompter === undefined ? {} : { ask: prompter }),
      // A CI job with a terminal has nobody to answer; one with a pipe has the value.
      ...(host.readSecret === undefined || (host.isTerminal() && prompter === undefined)
        ? {}
        : { readSecret: host.readSecret }),
      portAvailable: host.portAvailable,
      ...(host.isProcessAlive === undefined ? {} : { isProcessAlive: host.isProcessAlive }),
      ...(host.runCommand === undefined ? {} : { runCommand: host.runCommand }),
      ...(host.fetch === undefined ? {} : { fetch: host.fetch }),
    });
    // A delivered signal ends the run with the signal's own status, whatever
    // the command returned: paths inside a claimed command that never read the
    // interrupt — dry runs, refusals, `--check`, `--help` — would otherwise run
    // to completion and exit 0 after `kill`. A command that already returned
    // the interrupted code keeps it: the mapping names the same status.
    return interruption.signal.aborted ? interruptedExitCode(interruption.signal.reason) : code;
  } finally {
    host.dispose?.();
  }
}

/**
 * @ignore Builds the real Node process adapter used by the executable.
 *
 * A Ctrl+C typed at a question arrives inside `readline` as a keystroke, not as
 * a process signal, so it is delivered as one: emitting the `SIGINT` EVENT runs
 * the handler {@linkcode runMain} registered, which aborts the run exactly as an
 * outside signal would, so there is one interrupt path rather than two. It is
 * an event, never `process.kill`: a real signal terminates the process outright
 * on Windows, and on any platform where no handler was registered.
 *
 * A terminal that closes at a question is delivered the same way, as `SIGHUP`:
 * the run may see the end of its input before the real signal, or never see the
 * signal at all.
 *
 * @param onInterrupt - Replaces the `SIGINT` event; for tests
 * @param onHangup - Replaces the `SIGHUP` event; for tests
 * @since 0.14.1
 */
export function nodeProcess(
  onInterrupt: () => void = emitInterrupt,
  onHangup: () => void = emitHangup,
): MainProcess {
  const terminal = process.stdin.isTTY === true;
  // Only a terminal is watched: a pipe that ends is an answer that never came.
  const watch = terminal ? watchTerminal(process.stdin, process.stdout, onHangup) : undefined;
  // The watch answers for a terminal run's output, and for the questions asked on it.
  if (watch === undefined) outliveReader(process.stdout);
  outliveReader(process.stderr);
  const reader = createLineReader({
    input: process.stdin,
    output: process.stdout,
    terminal,
    onInterrupt,
    ...(watch === undefined ? {} : { watch }),
  });
  // One reader owns stdin at a time: a picker read closes the line reader's
  // interface first, and the next text question opens a new one.
  const picker = createPicker(
    process.stdin as Parameters<typeof createPicker>[0],
    process.stdout,
    onInterrupt,
    process.env,
    () => reader.suspend(),
    watch,
  );
  return {
    ...(picker === undefined ? {} : { picker }),
    ...('bun' in process.versions || 'Deno' in globalThis
      ? {}
      : { nodeVersion: process.versions.node }),
    args: process.argv.slice(2),
    ...(process.env.CI === undefined ? {} : { ci: process.env.CI }),
    isProcessAlive: nodeIsProcessAlive,
    cwd: () => process.cwd(),
    isTerminal: () => process.stdin.isTTY === true,
    prompt: (message, signal) => reader.read(message, signal),
    readSecret: (message, signal) => {
      reader.suspend();
      return readSecretValue(
        {
          input: process.stdin,
          output: process.stdout,
          terminal,
          onInterrupt,
          ...(watch === undefined ? {} : { watch }),
        },
        message,
        signal,
      );
    },
    log: (message) => console.log(message),
    error: (message) => console.error(message),
    portAvailable: (port) => portIsFree(port),
    runCommand: createCommandRunner(),
    dispose: () => reader.close(),
    // A signal outside a claiming command terminates here: that command never
    // reads the interrupt, so there is nothing to roll back and the run must
    // not continue to its own exit code. So does a second signal outside a
    // journaled write phase: the first already aborted the run, and pressing
    // Ctrl-C again ends it with the first signal's status. Unlike the ordinary
    // path above (which sets `exitCode` so piped output drains), a signal's
    // 128+n status must land even if a pipe is still open.
    exit: (code) => process.exit(code),
  };
}

/**
 * Lets a run finish when nothing reads its output any more, as in `setu adopt | head -1`.
 *
 * Every write to a closed pipe reports an error on the stream, and unhandled those errors
 * end the process between two of a command's writes, with no rollback. The lines are lost;
 * the work and its exit code are not.
 */
function outliveReader(stream: NodeJS.WriteStream): void {
  if (!stream.listeners('error').includes(ignoreLostReader)) stream.on('error', ignoreLostReader);
}

/**
 * Drops the error of a closed pipe, and of a terminal that hung up (`EIO`, which on any
 * other stream is a failing device). Any other error is thrown, as an unhandled one is.
 */
function ignoreLostReader(this: NodeJS.WriteStream, error: NodeJS.ErrnoException): void {
  if (error.code === 'EPIPE' || (error.code === 'EIO' && this.isTTY)) return;
  throw error;
}

/** Probes without sending a signal; permission and unknown failures count as alive. */
function nodeIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return !(cause instanceof Error && 'code' in cause && cause.code === 'ESRCH');
  }
}

/**
 * @ignore Delivers an interrupt to this process's `SIGINT` handlers as an event.
 *
 * Never a real signal: `process.kill(process.pid, 'SIGINT')` terminates the
 * process outright on Windows, and on any platform where no handler was
 * registered, before output drains or cleanup runs.
 */
export function emitInterrupt(): void {
  process.emit('SIGINT', 'SIGINT');
}

/** Delivers a closed terminal to this process's `SIGHUP` handlers, as an event. */
function emitHangup(): void {
  process.emit('SIGHUP', 'SIGHUP');
}

/** Whether nothing is listening on a loopback port, decided by binding it. */
function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    try {
      server.listen({ host: '127.0.0.1', port }, () => {
        server.close(() => resolve(true));
      });
    } catch {
      // An out-of-range port throws synchronously rather than emitting
      // `'error'`; it is not a port anything can bind either.
      resolve(false);
    }
  });
}
