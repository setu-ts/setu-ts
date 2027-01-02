import {
  denoBinary,
  run as runProcess,
  spawnProcess,
  tempDir,
} from '../../../../test/node-helpers.ts';
import { fileURLToPath } from 'node:url';
import * as nodeFs from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { type AddressInfo, createServer, type Socket } from 'node:net';
/**
 * The gate M63 exists for: a stock scaffold is installed, formatted, linted,
 * type-checked, BOOTED under its own declared permissions, and asked for the
 * endpoints it advertises.
 *
 * Every defect this milestone repairs passed the existing drift gate, which
 * stops at `deno check`. Three of them could not have been caught by a
 * type-checker at all:
 *
 * - the generated `start` task never requested `--allow-sys`, so a stock `rest`
 *   project answered **500 on `/health`** — the path the generated Kubernetes
 *   probes point at;
 * - the `full-stack` member's `deno.json` carried the decorator option it does
 *   not use and no `jsx`, so every `.tsx` route failed to type-check while
 *   `vite build` succeeded;
 * - a fresh scaffold failed `deno fmt --check` on 62 of 74 files the CLI itself
 *   had just written.
 *
 * So the assertions here are behavioural, and the boot deliberately does NOT use
 * `-A`: see {@linkcode bootWithGeneratedPermissions}.
 *
 * @module
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import type { IFileSystem } from '@setu-ts/common';
import { runCli } from '../../src/cli.ts';
import { createCommandRunner } from '../../src/utils/run-command.ts';
import { VERSION } from '../../src/version.ts';
import type { Prompter } from '../../src/prompt.ts';
import { BROKERS, brokerSpec } from '../../src/workspace/transport.ts';
import {
  bootAndProbe,
  bootWithGeneratedPermissions,
  unusedPort,
  useWorkspacePackages,
  withGeneratedServer,
} from '../fixtures/generated-project.ts';
import {
  type CommandResult,
  npmInstall,
  npmRun,
  type RegistryOverlay,
  runIn,
  startOverlay,
  withNodeServer,
} from '../fixtures/node-project.ts';
import { expectRepairResolves } from './repair-pointer.ts';
import {
  renderReleaseAgeBunInstall,
  renderReleaseAgeNpmrc,
} from '../../src/templates/root-settings.ts';

const runtime = createNodeRuntimeServices();
const fs: IFileSystem = runtime.fs!;

/** Templates that wire an HTTP surface and boot without an npm build. */
// X5-3's fix and its gate are the same change: `full-stack` was excluded from
// this list because it could not boot — it had no `build` task, so `deno task
// start` died on a missing server build. The one template that could not boot
// was the one the boot gate skipped. It now emits `install`/`build` and `start`
// depends on `build`, so it belongs here.
const BOOTABLE = ['rest', 'microservice', 'class-based', 'full-stack'] as const;
const DOCS_PATHS = [
  '/docs',
  '/docs/swagger-ui.css',
  '/docs/swagger-ui-bundle.js',
  '/docs/swagger-ui-standalone-preset.js',
] as const;

/**
 * Every host a scaffold can produce, including the no-template one.
 *
 * The Workers arms are here because this gate only ever scaffolded the DEFAULT
 * runtime, so nothing checked a `--runtime cloudflare-workers` project at all —
 * and one shipped failing its own `deno fmt --check` on two files, which is
 * exactly the defect class X2-4 reported for `--transport`. A target the gate
 * does not scaffold is a target with no gate.
 */
const HOSTS: readonly (readonly [label: string, args: readonly string[]])[] = [
  ['no-template', []],
  ['rest', ['--template', 'rest']],
  ['microservice', ['--template', 'microservice']],
  ['class-based', ['--template', 'class-based']],
  ['full-stack', ['--template', 'full-stack']],
  ['rest on workers', ['--template', 'rest', '--runtime', 'cloudflare-workers']],
  // The one that failed: its Cloudflare wiring is the longest emitted plugin
  // call, and it emits a Durable Object class of its own.
  ['microservice on workers', ['--template', 'microservice', '--runtime', 'cloudflare-workers']],
  // The styled host: the same microservice recipe composed with the decorator
  // and DI pair. A `HOSTS` entry alone only reaches `fmt` and `lint` — the boot
  // gets its own case in `BOOTABLE_STYLED` below.
  ['microservice class-based', ['--template', 'microservice', '--style', 'class-based']],
  [
    'microservice class-based on workers',
    ['--template', 'microservice', '--style', 'class-based', '--runtime', 'cloudflare-workers'],
  ],
];

let root = '';

/**
 * Runs the CLI with the temp root as its working directory.
 *
 * @param args - Arguments after the program name
 * @returns The exit code
 */
async function run(args: readonly string[]): Promise<number> {
  return await runCli(args, {
    fs,
    cwd: root,
    now: () => runtime.now(),
    log: () => {},
    error: () => {},
    // As the published binary has it: a Deno project's files go through `deno fmt`.
    runCommand: createCommandRunner(),
  });
}

/**
 * Runs one Deno subcommand inside a project.
 *
 * @param project - The project directory
 * @param args - The subcommand and its flags
 * @returns Its exit code and combined output
 */
async function denoRun(
  project: string,
  args: readonly string[],
): Promise<{ code: number; output: string }> {
  return await runDenoOnce(project, args);
}

/**
 * The longest a single `deno` subprocess may run before it is killed and the
 * attempt counted as a transient failure. Generous on purpose: a cold
 * `deno install` that downloads the whole framework graph can take minutes on a
 * contended runner, and a premature timeout would turn a slow-but-valid install
 * into a spurious failure.
 */
const DENO_RUN_TIMEOUT_MS = 300_000;

/** How many times a transient `deno install` failure is retried. */
const DENO_INSTALL_ATTEMPTS = 3;

/** The pause between retry attempts, so a momentary registry blip can clear. */
const DENO_INSTALL_RETRY_DELAY_MS = 2_000;

/** Two Deno retry series at 3 x 300 s, four retry waits, and two minutes to boot and assert. */
const FULL_STACK_DENO_TIMEOUT_MS =
  2 * DENO_INSTALL_ATTEMPTS * DENO_RUN_TIMEOUT_MS +
  (DENO_INSTALL_ATTEMPTS - 1) * 2 * DENO_INSTALL_RETRY_DELAY_MS +
  120_000;

/**
 * A `deno install` failure that is a transient network condition rather than a
 * deterministic one: the registry connection is dropped or reset mid-download,
 * or the request times out. These are the failures the full-suite parallel load
 * produces. Every other failure — a version the registry does not publish, a
 * `minimum dependency age` refusal, a lock or resolution error — is
 * deterministic and must NOT be retried, because retrying it would mask a real
 * defect and burn the whole attempt budget.
 */
function isTransientInstallFailure(output: string): boolean {
  const haystack = output.toLowerCase();
  const markers = [
    'network error',
    'error sending request',
    'error trying to connect',
    'connection reset',
    'connection refused',
    'timed out',
    'tls error',
    'temporarily unavailable',
  ];
  return markers.some((m) => haystack.includes(m));
}

/**
 * Runs one `deno` subprocess, killing it if it exceeds
 * {@linkcode DENO_RUN_TIMEOUT_MS} so a blackholed network can never hang the
 * whole suite. A timed-out attempt reports a non-zero code with a marker in its
 * output, so the caller can treat it as a transient failure.
 *
 * @param project - The project directory
 * @param args - The subcommand and its flags
 * @returns Its exit code and combined output
 */
async function runDenoOnce(
  project: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<{ code: number; output: string }> {
  const child = spawnProcess(denoBinary(), {
    args: [...args],
    cwd: project,
    env: { ...env },
    stdout: 'piped',
    stderr: 'piped',
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill('SIGKILL');
    } catch {
      // The child may already have exited; the status read below still resolves.
    }
  }, DENO_RUN_TIMEOUT_MS);

  // Drain both pipes CONCURRENTLY with the status wait, never after it. A pipe
  // holds ~64 KB; past that the child blocks on write until someone reads, so
  // awaiting `status` first deadlocks on any subprocess with more output than
  // that. It would then be SIGKILLed at the timeout and — because the timeout
  // marker reads as a network condition — retried to exhaustion, turning a
  // merely chatty command into a multi-minute spurious failure.
  const [status, stdout, stderr] = await Promise.all([
    child.status,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);

  if (timedOut) {
    return {
      code: 1,
      output: `deno subprocess timed out after ${DENO_RUN_TIMEOUT_MS}ms:\n${stdout}${stderr}`,
    };
  }
  return { code: status.code ?? 1, output: `${stdout}${stderr}` };
}

/**
 * Runs one Deno subcommand inside a project, retrying transient network
 * failures.
 *
 * `deno install` is the only subprocess this gate runs that performs real
 * registry I/O, and it runs while the rest of the suite is spawning dozens of
 * other `deno` processes in parallel. Under that load a single install can lose
 * its connection to the registry mid-download and exit non-zero, even though
 * the same install succeeds on its own or on a quieter run — the flake this
 * helper absorbs. Only a failure that looks like a transient network condition
 * is retried; a deterministic failure (a missing version, a dependency-age
 * refusal, a resolution error) is returned on its first attempt so the test
 * still fails on a real defect.
 *
 * @param project - The project directory
 * @param args - The subcommand and its flags
 * @returns Its exit code and combined output
 */
async function denoRunRetry(
  project: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<{ code: number; output: string }> {
  let result = await runDenoOnce(project, args, env);
  for (let attempt = 1; attempt < DENO_INSTALL_ATTEMPTS; attempt++) {
    if (result.code === 0 || !isTransientInstallFailure(result.output)) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, DENO_INSTALL_RETRY_DELAY_MS));
    result = await runDenoOnce(project, args, env);
  }
  return result;
}

/**
 * Runs Prettier's check over an npm-target project with the CLI's own Prettier,
 * which reads the project's `.prettierrc.json` and `.prettierignore` — so the
 * check needs no install.
 *
 * @param project - The project directory
 * @returns Its exit code and combined output
 */
async function prettierCheck(project: string): Promise<{ code: number; output: string }> {
  const bin = fileURLToPath(
    new URL('../../node_modules/prettier/bin/prettier.cjs', import.meta.url),
  );
  const result = await runProcess(process.execPath, {
    args: [bin, '--check', '.'],
    cwd: project,
    stdout: 'piped',
    stderr: 'piped',
  });
  const decoder = new TextDecoder();
  return {
    code: result.code,
    output: `${decoder.decode(result.stdout)}${decoder.decode(result.stderr)}`,
  };
}

/**
 * The paths a generated README's "What it serves" section lists, with each
 * `:name` segment filled in, so they can be requested as written.
 */
async function advertisedPaths(project: string): Promise<string[]> {
  const readme = await nodeFs.readFile(`${project}/README.md`, 'utf8');
  const section = readme.split('## What it serves')[1]?.split('\n## ')[0] ?? '';
  return [...section.matchAll(/^- `([^`]+)`/gm)].map((match) =>
    (match[1] as string).replaceAll(/:[a-z]+/g, 'Setu'),
  );
}

/**
 * Collects the cookies a response set, as one `Cookie` request header value.
 *
 * @param response - The response carrying `Set-Cookie`
 * @returns The name=value pairs, joined
 */
function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';', 1)[0])
    .join('; ');
}

/**
 * Boots a freshly adopted workspace member through its own `start` script.
 *
 * The adopted member binds the port it was adopted with (`SERVICE_PORT` from its
 * discovery module — `--port` is recorded in the manifest), so the `PORT`
 * environment variable the generated `start` script reads is not what binds.
 * Polls the member's own port and kills the process group when `drive` resolves.
 *
 * @param member - The member directory (`apps/<name>`)
 * @param port - The port the member bound
 * @param drive - Called once the member is serving
 * @param pollPath - The path polled for readiness — `/health` for a host that wires
 *   `HealthPlugin`, `/` for the template-less host that serves neither (its
 *   only advertised path)
 * @returns The output the process wrote while serving
 */
async function withAdoptedMember<T>(
  member: string,
  port: number,
  drive: (origin: string) => Promise<T>,
  pollPath: string = '/health',
): Promise<{ readonly result: T | undefined; readonly output: string }> {
  const child = spawn('npm', ['start', '--silent'], {
    cwd: member,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  // A launch failure (npm not found) is an `error` event with no exit code: it
  // stops the polling, and the status settles on it as well as on `close`.
  let launchError: Error | undefined;
  const status = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
    child.once('error', (error) => {
      launchError = error;
      resolve();
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  let served = false;
  for (let attempt = 0; attempt < 600; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null || launchError !== undefined) break;
    try {
      const response = await fetch(`${origin}${pollPath}`, { signal: AbortSignal.timeout(1_000) });
      await response.body?.cancel();
      if (response.ok) {
        served = true;
        break;
      }
    } catch {
      /* Not bound yet, or the attempt timed out. */
    }
    // Every unsuccessful attempt waits, a 503 while warming up included.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  let result: T | undefined;
  let failure: unknown;
  try {
    if (served) result = await drive(origin);
  } catch (error) {
    failure = error;
  } finally {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    }
  }
  await status;
  if (launchError !== undefined) {
    throw new Error(`The member could not be started:\n${output}`, { cause: launchError });
  }
  if (!served) throw new Error(`The member never served a request:\n${output}`);
  if (failure !== undefined) {
    throw new Error(`Driving the member failed:\n${output}`, { cause: failure });
  }
  return { result, output };
}

/** A command spawned in a process group of its own, with everything it wrote. */
interface GroupedProcess {
  /**
   * Settles when the whole process group has exited, or rejects with the
   * launch error when the process never started.
   */
  readonly status: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Everything the process wrote so far, for waiting on output before a kill. */
  readonly output: () => string;
  /** Signals the process group; a group so `npm`-style wrappers cannot eat it. */
  signal(signal: NodeJS.Signals): void;
}

/**
 * Spawns a command in a process group of its own and drains both pipes at once.
 *
 * The group matters for the signal cases: `tsx main.ts` relays only SIGINT and
 * SIGTERM, so a SIGHUP or a cancelled-start assertion must reach the
 * application's own process, and the group kill in the caller must also reach
 * anything the command spawned.
 *
 * @param command - The executable, resolved (the project's own `.bin`, `node`)
 * @param args - Its arguments
 * @param cwd - The directory to run in
 * @param env - Extra child environment entries over the inherited ones
 * @returns The process handle
 */
function spawnGrouped(
  command: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>> = {},
): GroupedProcess {
  const child = spawn(command, [...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  const status = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      // The launch-failure listener goes FIRST: an 'error' event with no
      // listener is an uncaught exception, and a spawn that never started
      // (ENOENT and friends) must not leave the callers waiting on a 'close'
      // that may never arrive. Rejecting settles every caller with the launch
      // error; a spawn that DID start still settles on 'close', with its final
      // output and exit status.
      child.once('error', (error: Error) => reject(error));
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  return {
    status,
    output: () => output,
    signal(signal) {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone; its status and output remain.
      }
    },
  };
}

/**
 * Polls an origin until any response arrives — a 500 is served — or gives up.
 *
 * The whole loop carries a wall-clock deadline of `attempts * 100` ms, and
 * each poll's abort signal is cut to the time left, so a server that accepts
 * the connection but never answers cannot outlive the deadline: when it
 * passes, the helper fails with the child's captured output instead of
 * polling on for `attempts * 5.1 s` worst case. Polling also stops the moment
 * the child exits: a server that is gone will not come back, and the caller
 * gets its exit status and captured output instead of waiting out the
 * remaining attempts. Any HTTP response, error statuses included, counts as
 * the server having answered. The helper resolves only once the URL answered
 * — every other exit is a throw — so a caller whose spawned process must die
 * on failure wraps the call and kills the child on the throwing path.
 *
 * @param url - The URL to poll
 * @param attempts - The poll budget: at most `attempts` polls, and at most
 *   `attempts * 100` ms of wall clock from the call
 * @param child - The process expected to serve the URL
 * @throws If the child exits — or fails to launch — before the URL answers, or
 *   the polls run out: the attempt budget or the wall-clock deadline, whichever
 *   the loop hits first
 */
async function waitForUrl(url: string, attempts: number, child: GroupedProcess): Promise<void> {
  const deadline = Date.now() + attempts * 100;
  for (let attempt = 0; attempt < attempts; attempt++) {
    // A rejected `status` (a launch failure) propagates through the race:
    // the caller gets the launch error, not another poll of a dead process.
    const probe = await Promise.race([
      fetch(url, {
        signal: AbortSignal.timeout(Math.max(1, Math.min(5_000, deadline - Date.now()))),
      }).then(
        (response): { kind: 'answered'; response: Response } => ({ kind: 'answered', response }),
        (): { kind: 'silent' } => ({ kind: 'silent' }),
      ),
      child.status.then(
        (
          exit,
        ): {
          kind: 'exited';
          exit: { code: number | null; signal: NodeJS.Signals | null };
        } => ({ kind: 'exited', exit }),
      ),
    ]);
    if (probe.kind === 'answered') {
      await probe.response.body?.cancel();
      return;
    }
    if (probe.kind === 'exited') {
      throw new Error(
        `the server exited before ${url} answered (code ${probe.exit.code}, signal ${probe.exit.signal}):\n${child.output()}`,
      );
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Exhausting the attempts is a throw too — the wall-clock deadline and the
  // poll budget can disagree when the wall clock steps backwards — so the
  // helper resolves only when the URL answered.
  throw new Error(
    `the server never served ${url} within ${attempts} attempts / ${
      attempts * 100
    } ms:\n${child.output()}`,
  );
}

/**
 * Installs a fresh full-stack Node project and boots its development server.
 *
 * The dev entry (not a production build) is the vehicle for the render cases:
 * Vite re-reads an edited route on every request, so one boot drives several
 * route variants with no rebuild. The home page is warmed once BEFORE the route
 * edit is written, so a measured request starts from a transformed module graph
 * rather than a cold Vite pipeline.
 *
 * @param name - The scaffolded project's name
 * @param route - What to write over `app/routes/_app/_index.tsx` once the
 *   server is up, or the empty string to keep the scaffold's home route
 * @param drive - Called once the server is serving, with its origin, a reader
 *   for what it has written so far, and the project directory
 * @param files - Extra files written after `setu new` and before the server
 *   spawns, so a route this test requests is never a file the server has
 *   already loaded and would need to reload
 * @returns Everything the dev server wrote
 */
async function withFullStackDevServer(
  name: string,
  route: string,
  drive: (origin: string, output: () => string, project: string) => Promise<void>,
  files: Readonly<Record<string, string>> = {},
): Promise<{ readonly output: string }> {
  expect(await run(['new', name, '--template', 'full-stack', '--runtime', 'node'])).toBe(0);
  const project = `${root}/${name}`;
  // Route files the case drives, written BEFORE the dev server spawns: the
  // server never loads a file this test rewrites, so no reload invalidation is
  // involved and every route answers at its own path from the first request.
  for (const [path, contents] of Object.entries(files)) {
    await nodeFs.writeFile(`${project}/${path}`, contents);
  }
  const overlay = await startOverlay();
  try {
    const installed = await npmInstall(project, overlay);
    expect(installed.code, installed.output).toBe(0);
    const origin = `http://127.0.0.1:${await unusedPort()}`;
    const server = spawnGrouped(
      `${project}/node_modules/.bin/tsx`,
      ['--import', './instrumentation.mjs', 'dev.ts'],
      project,
      { PORT: new URL(origin).port, VITE_PORT: String(await unusedPort()) },
    );
    let failure: unknown;
    try {
      // waitForUrl resolves only once /health answered — every other exit is a
      // throw, caught below, whose finally kills the server.
      await waitForUrl(`${origin}/health`, 600, server);
      // Warm the module graph on the scaffold's own home route.
      const warm = await fetch(`${origin}/`, { signal: AbortSignal.timeout(120_000) });
      await warm.body?.cancel();
      if (route !== '') {
        await nodeFs.writeFile(`${project}/app/routes/_app/_index.tsx`, route);
      }
      await drive(origin, server.output, project);
    } catch (error) {
      failure = error;
    } finally {
      // In a `finally`, so a probe that rejects cannot leave the server bound.
      server.signal('SIGKILL');
    }
    await server.status;
    if (failure !== undefined) {
      throw new Error(`Driving the dev server failed:\n${server.output()}`, { cause: failure });
    }
    return { output: server.output() };
  } finally {
    await overlay.close();
  }
}

/**
 * The parsed `SSR request failed` records a boot's output carries.
 *
 * Only NEWLINE-TERMINATED lines are parsed: pino's destination writes
 * asynchronously, and a poll can read the stream while a record is still
 * arriving split across stdout chunks, so the trailing fragment is dropped
 * until its newline arrives. A complete line that carries the marker but is
 * not JSON (a progress line naming the record, say) is skipped too.
 *
 * Counts one record per REQUEST id, not per line: D2's dedupe rule is per
 * request — a fixture's readiness poll also fails a request before the
 * drive's own, so the total is not 1, but each request must appear exactly
 * once.
 *
 * @param output - Everything the server wrote
 * @returns Each record's fields, in log order
 */
function ssrRecords(
  output: string,
): readonly { requestId?: string; error?: string; stack?: string }[] {
  const lines = output.split('\n');
  // The last segment is the record still being written, until its newline
  // proves otherwise.
  if (!output.endsWith('\n')) lines.pop();
  const records: { requestId?: string; error?: string; stack?: string }[] = [];
  for (const line of lines) {
    if (!line.includes('SSR request failed')) continue;
    try {
      records.push(JSON.parse(line) as { requestId?: string; error?: string });
    } catch {
      // Not JSON: a marker-bearing progress line, or a complete record the
      // server wrote in a form this fixture never asserts on.
    }
  }
  return records;
}

/**
 * Counts one failure record per request id, so a case can assert D2's dedupe
 * rule: one failure, one report.
 *
 * @param output - Everything the server wrote
 * @returns Request id → how many failure records it produced
 */
function ssrReportsPerRequest(output: string): Map<string, number> {
  const reports = new Map<string, number>();
  for (const record of ssrRecords(output)) {
    const requestId = record.requestId ?? '';
    reports.set(requestId, (reports.get(requestId) ?? 0) + 1);
  }
  return reports;
}

/**
 * Collects the `error` field of every `SSR request failed` record, so a case
 * can tie each record to the error its own route threw.
 *
 * @param output - Everything the server wrote
 * @returns The `describeError` text of each record, in log order
 */
function ssrErrorMessages(output: string): string[] {
  const messages: string[] = [];
  for (const record of ssrRecords(output)) {
    messages.push(record.error ?? '');
  }
  return messages;
}

/**
 * The parsed `request completed` records a boot's output carries.
 *
 * The same complete-line rule {@linkcode ssrRecords} applies: only
 * NEWLINE-TERMINATED lines are parsed, because pino's destination writes
 * asynchronously and a poll can read the stream while a record is still
 * split across stdout chunks — a trailing fragment is dropped until its
 * newline arrives. A complete line that carries the marker but is not JSON
 * (a progress line naming the record, say) is skipped too.
 *
 * @param output - Everything the server wrote
 * @returns Each record's parsed fields, in log order
 */
function completedRecords(output: string): readonly Record<string, unknown>[] {
  const lines = output.split('\n');
  // The last segment is the record still being written, until its newline
  // proves otherwise.
  if (!output.endsWith('\n')) lines.pop();
  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    if (!line.includes('"msg":"request completed"')) continue;
    try {
      records.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Not JSON: a marker-bearing progress line, or a complete record the
      // server wrote in a form this fixture never asserts on.
    }
  }
  return records;
}

/**
 * Asserts D2's dedupe rule on a boot's output: at least one failing request,
 * and each failing request reported exactly once.
 *
 * @param output - Everything the server wrote
 * @param label - What failed, for the failure message
 */
function expectEachReportedOnce(output: string, label: string): void {
  const reports = ssrReportsPerRequest(output);
  expect(reports.size, `${label}: ${output.slice(-2_000)}`).toBeGreaterThanOrEqual(1);
  for (const [requestId, count] of reports) {
    expect(count, `${label}: request ${requestId} reported ${count} times`).toBe(1);
  }
}

/** A loopback SMTP server that accepts every message and keeps what it was sent. */
async function smtpSink(): Promise<{
  readonly port: number;
  readonly received: () => string;
  readonly close: () => Promise<void>;
}> {
  let received = '';
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let inData = false;
    let pending = '';
    socket.write('220 sink\r\n');
    socket.on('data', (chunk) => {
      pending += chunk.toString('utf8');
      for (let end = pending.indexOf('\r\n'); end >= 0; end = pending.indexOf('\r\n')) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        received += `${line}\n`;
        if (inData) {
          if (line !== '.') continue;
          inData = false;
          socket.write('250 stored\r\n');
        } else if (line === 'DATA') {
          inData = true;
          socket.write('354 go on\r\n');
        } else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    received: () => received,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/**
 * Registers one part of the scaffold gate. The gate is split across four test files so that
 * Vitest, which shards by whole file, can spread it over the CLI shards.
 *
 * @param part - Which part this test file runs
 */
export function registerScaffoldCases(part: 1 | 2 | 3 | 4): void {
  beforeEach(async () => {
    root = await tempDir({ prefix: 'setu-scaffold-runs-' });
  });

  afterEach(async () => {
    await nodeFs.rm(root, { recursive: true }).catch(() => {});
  }, 30_000);
  if (part === 1) {
    describe('first-command scaffold gates', () => {
      const hasNpm = spawnSync('npm', ['--version']).status === 0;
      const hasBun = spawnSync('bun', ['--version']).status === 0;
      const hasDeno = spawnSync('deno', ['--version']).status === 0;
      const noNpm = !hasNpm && process.env['CI'] !== 'true';
      const workspace = fileURLToPath(new URL('../../../../', import.meta.url));

      beforeAll(() => {
        const built = spawnSync(
          process.execPath,
          [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '-b', 'packages/cli'],
          {
            cwd: workspace,
            encoding: 'utf8',
            timeout: 120_000,
          },
        );
        expect(built.status, built.stdout + built.stderr).toBe(0);
      }, 150_000);

      /** Runs member tooling and checks the generated root runner with that same configuration. */
      async function checkTooling(project: string, installRoot = project): Promise<void> {
        for (const script of ['format:check', 'lint']) {
          const checked = await npmRun(project, script);
          expect(checked.code, checked.output).toBe(0);
        }
        if (installRoot !== project) {
          const config = project.slice(installRoot.length + 1);
          const formatted = await runIn(installRoot, `${installRoot}/node_modules/.bin/prettier`, [
            '--check',
            'scripts/test.mjs',
            '--config',
            `${config}/.prettierrc.json`,
            '--ignore-path',
            `${config}/.prettierignore`,
          ]);
          expect(formatted.code, formatted.output).toBe(0);
          const linted = await runIn(installRoot, `${installRoot}/node_modules/.bin/eslint`, [
            '--config',
            `${config}/eslint.config.js`,
            'scripts/test.mjs',
          ]);
          expect(linted.code, linted.output).toBe(0);
        }
      }

      /** Checks all CLI-emitted files before npm can reserialize the root manifest. */
      async function checkWorkspaceFormat(project: string, installRoot: string): Promise<void> {
        const config = project.slice(installRoot.length + 1);
        const checked = await runIn(installRoot, process.execPath, [
          `${workspace}node_modules/prettier/bin/prettier.cjs`,
          '--check',
          '.',
          '--config',
          `${config}/.prettierrc.json`,
          '--ignore-path',
          `${config}/.prettierignore`,
        ]);
        expect(checked.code, checked.output).toBe(0);
      }

      it('V13-140 built Node launcher accepts a custom dotenv path', async () => {
        const result = await runIn(root, process.execPath, [
          `${workspace}packages/cli/dist/bin.js`,
          'new',
          'chosen',
          '--template',
          'rest',
          '--dotenv',
          'config/.env.local',
          '--yes',
        ]);
        expect(result.code, result.output).toBe(0);
        expect(await nodeFs.readFile(`${root}/chosen/setu.config.ts`, 'utf8')).toContain(
          "envFilePath: 'config/.env.local'",
        );
        await nodeFs.stat(`${root}/chosen/config/.env.local`);
      });

      it.skipIf(!hasBun)('Bun test accepts a custom dotenv file before its test path', async () => {
        await nodeFs.writeFile(`${root}/custom.env`, 'DOTENV_PROBE=chosen-file\n');
        await nodeFs.writeFile(
          `${root}/probe.test.ts`,
          "import { expect, test } from 'bun:test';\ntest('dotenv probe', () => { expect(process.env.DOTENV_PROBE).toBe('chosen-file'); });\n",
        );
        const result = await runIn(root, 'bun', ['test', '--env-file=custom.env', 'probe.test.ts']);
        expect(result.code, result.output).toBe(0);
      });

      it.skipIf(!hasBun).each([
        ['a custom dotenv', ['--dotenv', 'local.env'], 'local.env'],
        ['the default dotenv', [], '.env'],
      ] as const)(
        'generated Bun test scripts load .env.test and .env.test.local, never %s',
        async (_, flags, appFile) => {
          expect(
            await run(['new', 'svc', '--template', 'rest', '--runtime', 'bun', ...flags]),
          ).toBe(0);
          const manifest = JSON.parse(
            await nodeFs.readFile(`${root}/svc/package.json`, 'utf8'),
          ) as {
            scripts: Record<string, string>;
          };
          // The generated commands themselves, run where only probes and the two dotenv files exist.
          const probe = `${root}/probe`;
          await nodeFs.mkdir(probe);
          await nodeFs.writeFile(`${probe}/${appFile}`, 'APP_VALUE=app\nSHARED=app\n');
          await nodeFs.writeFile(
            `${probe}/.env.test`,
            'TEST_VALUE=test\nSHARED=test\nLOCAL=test\n',
          );
          await nodeFs.writeFile(`${probe}/.env.test.local`, 'LOCAL=test-local\n');
          const body =
            "import { expect, test } from 'bun:test';\n" +
            "test('dotenv layers', () => { expect([process.env.APP_VALUE, process.env.TEST_VALUE, process.env.SHARED, process.env.LOCAL]).toEqual([undefined, 'test', 'test', 'test-local']); });\n";
          await nodeFs.writeFile(`${probe}/layers.test.ts`, body);
          await nodeFs.writeFile(`${probe}/layers.e2e.test.ts`, body);
          for (const name of ['test', 'test:e2e']) {
            const result = await runIn(probe, 'sh', ['-c', manifest.scripts[name]!]);
            expect(result.code, `${name}: ${manifest.scripts[name]}\n${result.output}`).toBe(0);
            expect(result.output).toContain('1 pass');
          }
        },
      );

      it(
        'V13-36 Workers telemetry registration passes the project own workerd tests',
        { skip: noNpm, timeout: 900_000 },
        async () => {
          expect(
            await run(['new', 'edge', '--template', 'rest', '--runtime', 'cloudflare-workers']),
          ).toBe(0);
          const project = `${root}/edge`;
          const output: string[] = [];
          expect(
            await runCli(['add', 'telemetry'], {
              fs,
              cwd: project,
              now: () => 0,
              log: (line) => output.push(line),
              error: (line) => output.push(line),
            }),
            output.join('\n'),
          ).toBe(0);
          // On Workers, too, `setu add telemetry` writes the registration itself.
          const config = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');
          expect(config).toContain("import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';");
          expect(config).toContain(
            "TelemetryPlugin({ excludePaths: ['/live', '/ready', '/health', '/metrics'] }),",
          );
          expect(output.join('\n')).not.toContain('Register TelemetryPlugin(');
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            const tested = await npmRun(project, 'test');
            expect(tested.code, tested.output).toBe(0);
          } finally {
            await overlay.close();
          }
        },
      );

      for (const member of [false, true]) {
        it(
          `V13-142 microservice Bigtable installs with telemetry, workspace member ${member}`,
          { skip: noNpm, timeout: 900_000 },
          async () => {
            expect(
              await run([
                'new',
                'svc',
                ...(member ? ['--workspace'] : ['--template', 'microservice']),
              ]),
            ).toBe(0);
            const installRoot = `${root}/svc`;
            const project = member ? `${installRoot}/apps/api` : installRoot;
            if (member)
              expect(
                await run(['g', 'app', 'api', '--template', 'microservice', '--dir', installRoot]),
              ).toBe(0);
            expect(await run(['add', 'database', '--type', 'bigtable', '--dir', project])).toBe(0);
            if (member) {
              const manifest = JSON.parse(
                await nodeFs.readFile(`${installRoot}/package.json`, 'utf8'),
              );
              expect(manifest.dependencies?.['@opentelemetry/resources']).toBe('^3.1.2');
              await checkWorkspaceFormat(project, installRoot);
            }
            const overlay = await startOverlay();
            try {
              const installed = await npmInstall(installRoot, overlay);
              expect(installed.code, installed.output).toBe(0);
              await checkTooling(project, installRoot);
            } finally {
              await overlay.close();
            }
          },
        );
      }

      for (const [target, template] of [
        ['node', 'rest'],
        ['cloudflare-workers', 'rest'],
        ['cloudflare-workers', 'full-stack'],
      ] as const) {
        it(
          `a fresh ${target} ${template} clone tests without its dotenv file, and never starts on the test secret`,
          { skip: noNpm, timeout: 900_000 },
          async () => {
            expect(await run(['new', 'shop', '--template', template, '--runtime', target])).toBe(0);
            const project = `${root}/shop`;
            if (template === 'rest') expect(await run(['add', 'auth', '--dir', project])).toBe(0);
            await nodeFs.rm(`${project}/${target === 'node' ? '.env' : '.dev.vars'}`);
            const overlay = await startOverlay();
            try {
              const installed = await npmInstall(project, overlay);
              expect(installed.code, installed.output).toBe(0);
              for (const script of ['check', 'test', 'test:e2e']) {
                const tested = await npmRun(project, script);
                expect(tested.code, tested.output).toBe(0);
              }
              if (target !== 'node') return;
              const built = await npmRun(project, 'build');
              expect(built.code, built.output).toBe(0);
              const started = await npmRun(project, 'start');
              expect(started.code, started.output).not.toBe(0);
              expect(started.output).toContain('JWT_SECRET');
            } finally {
              await overlay.close();
            }
          },
        );
      }

      for (const target of ['node', 'deno'] as const) {
        it(
          `V13-141 ${target} view tests build CSS from a clean tree`,
          { skip: target === 'deno' ? !hasDeno : noNpm, timeout: 900_000 },
          async () => {
            expect(await run(['new', 'views', '--template', 'rest', '--runtime', target])).toBe(0);
            const project = `${root}/views`;
            expect(await run(['add', 'view', '--dir', project])).toBe(0);
            await nodeFs.rm(`${project}/build`, { recursive: true, force: true });
            if (target === 'deno') {
              await useWorkspacePackages(project);
              const result = await denoRun(project, ['task', 'test']);
              expect(result.code, result.output).toBe(0);
            } else {
              const overlay = await startOverlay();
              try {
                const installed = await npmInstall(project, overlay);
                expect(installed.code, installed.output).toBe(0);
                const tested = await npmRun(project, 'test');
                expect(tested.code, tested.output).toBe(0);
              } finally {
                await overlay.close();
              }
            }
            await nodeFs.stat(`${project}/build/assets/app.css`);
          },
        );
      }

      for (const add of [false, true]) {
        it(
          `V13-143 Pub/Sub dotenv reaches the project own tests, add ${add}`,
          { skip: noNpm, timeout: 900_000 },
          async () => {
            expect(
              await run([
                'new',
                'pubsub',
                '--template',
                add ? 'rest' : 'microservice',
                ...(add ? [] : ['--broker', 'pubsub']),
              ]),
            ).toBe(0);
            const project = `${root}/pubsub`;
            if (add)
              expect(await run(['add', 'messaging', '--broker', 'pubsub', '--dir', project])).toBe(
                0,
              );
            expect(await nodeFs.readFile(`${project}/.env`, 'utf8')).toContain(
              'PUBSUB_EMULATOR_HOST=127.0.0.1:8085\n',
            );
            // The generated tests boot the app against the broker, and no emulator runs
            // here: the row proves only that the project's own test script loads the dotenv.
            await nodeFs.rm(`${project}/test`, { recursive: true, force: true });
            await nodeFs.writeFile(
              `${project}/dotenv-probe.test.ts`,
              "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('emulator dotenv', () => { assert.equal(process.env.PUBSUB_EMULATOR_HOST, '127.0.0.1:8085'); });\n",
            );
            const overlay = await startOverlay();
            try {
              const installed = await npmInstall(project, overlay);
              expect(installed.code, installed.output).toBe(0);
              const tested = await runIn(project, 'npm', ['run', '--silent', 'test'], undefined, {
                PUBSUB_EMULATOR_HOST: undefined,
                PUBSUB_PROJECT_ID: undefined,
              });
              expect(tested.code, tested.output).toBe(0);
            } finally {
              await overlay.close();
            }
          },
        );
      }

      for (const target of ['node', 'bun'] as const) {
        it(
          `V13-154 ${target} workspace root skips an empty tree and propagates a member failure`,
          { skip: noNpm || (target === 'bun' && !hasBun), timeout: 900_000 },
          async () => {
            expect(await run(['new', 'ws', '--workspace', '--runtime', target])).toBe(0);
            const workspace = `${root}/ws`;
            const command = target === 'bun' ? 'bun' : 'npm';
            const empty = await runIn(workspace, command, ['run', 'test']);
            expect(empty.code, empty.output).toBe(0);
            expect(empty.output).toContain('No members or libraries yet; nothing to test.');
            expect(await run(['g', 'app', 'api', '--template', 'rest', '--dir', workspace])).toBe(
              0,
            );
            await checkWorkspaceFormat(`${workspace}/apps/api`, workspace);
            const overlay = await startOverlay();
            try {
              const installed = await npmInstall(workspace, overlay);
              expect(installed.code, installed.output).toBe(0);
              await checkTooling(`${workspace}/apps/api`, workspace);
              await nodeFs.writeFile(
                `${workspace}/apps/api/root-failure.test.ts`,
                "throw new Error('intentional member failure');\n",
              );
              const failed = await runIn(workspace, command, ['run', 'test']);
              expect(failed.code, failed.output).not.toBe(0);
              expect(failed.output).toContain('intentional member failure');
            } finally {
              await overlay.close();
            }
          },
        );
      }
    });
  }
  if (part === 2) {
    it('the full-stack Node production preload defaults NODE_ENV before imports and preserves a preset value', async () => {
      expect(
        await run(['new', 'production-start', '--template', 'full-stack', '--runtime', 'node']),
      ).toBe(0);
      const manifest = JSON.parse(
        await nodeFs.readFile(`${root}/production-start/package.json`, 'utf8'),
      ) as { scripts: Record<string, string> };
      // \x22 for the double quote: the manifest generator's import scanner misreads a quote
      // inside a regex literal as a string opening.
      const token = new RegExp('--import \\x22([^\\x22]+)\\x22').exec(
        manifest.scripts['start']!,
      )?.[1];
      expect(token).toBeDefined();
      for (const preset of [false, true]) {
        const result = await runProcess(process.execPath, {
          args: ['--import', token!, '-p', 'process.env.NODE_ENV'],
          clearEnv: true,
          env: preset ? { NODE_ENV: 'test' } : {},
          stdout: 'piped',
          stderr: 'piped',
        });
        expect(result.code, new TextDecoder().decode(result.stderr)).toBe(0);
        expect(new TextDecoder().decode(result.stdout).trim()).toBe(preset ? 'test' : 'production');
      }
    });

    it(
      'setu add auth then the project own tests boot with JWT_SECRET from config',
      { timeout: 900_000 },
      async () => {
        expect(await run(['new', 'auth-app', '--template', 'rest', '--runtime', 'node'])).toBe(0);
        const project = `${root}/auth-app`;
        const output: string[] = [];
        expect(
          await runCli(['add', 'auth'], {
            fs,
            cwd: project,
            now: () => runtime.now(),
            log: (line) => output.push(line),
            error: (line) => output.push(line),
          }),
          output.join('\n'),
        ).toBe(0);
        const configPath = `${project}/setu.config.ts`;
        const config = await nodeFs.readFile(configPath, 'utf8');
        expect(config).toContain('plugins: [');
        // `setu add auth` writes the registration itself, beside the JWT_SECRET it
        // planned into .env; the project's own test boots that config as it stands.
        const registration = 'AuthPlugin({ jwt: {}, rbac: { roles: {} } })';
        expect(config.split(registration).length - 1).toBe(1);
        expect(config).toContain("import { AuthPlugin } from '@setu-ts/auth-plugin';");
        expect(output.join('\n')).toContain(`setu.config.ts now registers ${registration}.`);
        await nodeFs.writeFile(
          `${project}/test/auth-config.test.ts`,
          `import { it } from 'node:test';
import assert from 'node:assert/strict';
import { CAPABILITIES } from '@setu-ts/common';
import { createApp } from '../setu.config.ts';
it('boots JWT from dotenv configuration without process JWT_SECRET', async () => {
  delete process.env.JWT_SECRET;
  assert.equal(process.env.JWT_SECRET, undefined);
  const app = createApp();
  await app.start();
  try {
    const jwt = app.services.get(CAPABILITIES.JWT);
    const token = await jwt.sign({ sub: 'config-user' });
    assert.equal((await jwt.verify(token)).sub, 'config-user');
  } finally { await app.stop(); }
});
`,
        );
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const env: Record<string, string> = {};
          for (const [key, value] of Object.entries(process.env))
            if (key !== 'JWT_SECRET' && value !== undefined) env[key] = value;
          const tested = await runProcess('npm', {
            args: ['test'],
            cwd: project,
            clearEnv: true,
            env,
          });
          const text =
            new TextDecoder().decode(tested.stdout) + new TextDecoder().decode(tested.stderr);
          expect(tested.code, text).toBe(0);
          expect(text).toContain('boots JWT from dotenv configuration without process JWT_SECRET');
        } finally {
          await overlay.close();
        }
      },
    );

    // `class-based` runs the same request logger behind DI and decorator dispatch,
    // so it gets the same one-line proof rather than relying on `rest`'s.
    for (const template of ['rest', 'class-based'] as const) {
      it(
        `boots a pino-default ${template} scaffold and emits one numeric-level JSON request log`,
        { timeout: 900_000 },
        async () => {
          expect(await run(['new', 'pino-app', '--template', template, '--runtime', 'node'])).toBe(
            0,
          );
          const project = `${root}/pino-app`;
          if (template === 'rest') {
            const configPath = `${project}/setu.config.ts`;
            const config = await nodeFs.readFile(configPath, 'utf8');
            await nodeFs.writeFile(
              configPath,
              config.replace(
                '  return app;',
                `  app.router.post('/body-probe', async (ctx) => {
    const body = await ctx.request.text();
    return ctx.response.text(String(body.length));
  });
  return app;`,
              ),
            );
          }
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            // M120: `npm start` runs the compiled bundle, so build first — which also
            // proves the pino logger works from the bundle (pino stays external).
            const built = await npmRun(project, 'build');
            expect(built.code, built.output).toBe(0);
            const result = await withNodeServer(project, async (origin, output) => {
              if (template === 'rest') {
                for (const chunked of [false, true]) {
                  const body = 'x'.repeat(1_048_577);
                  const response = await fetch(`${origin}/body-probe`, {
                    method: 'POST',
                    ...(chunked
                      ? {
                          body: new ReadableStream({
                            start(controller) {
                              controller.enqueue(new TextEncoder().encode(body));
                              controller.close();
                            },
                          }),
                          duplex: 'half',
                        }
                      : { body }),
                  } as RequestInit);
                  expect(response.status).toBe(413);
                  await response.body?.cancel();
                }
                const within = await fetch(`${origin}/body-probe`, {
                  method: 'POST',
                  body: 'x'.repeat(1_048_576),
                });
                expect(within.status).toBe(200);
                expect(await within.text()).toBe('1048576');
              }
              const response = await fetch(`${origin}/greetings/log-probe`);
              await response.body?.cancel();
              // Pino's default stdout destination writes asynchronously, and the
              // server is SIGKILLed when this returns: wait (bounded) for the line.
              for (let waited = 0; waited < 10_000; waited += 50) {
                if (output().includes('"path":"/greetings/log-probe"')) break;
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              return response.status;
            });
            expect(result.result, result.output).toBe(200);
            const lines = result.output
              .split('\n')
              .filter((line) => line.startsWith('{'))
              .map((line) => JSON.parse(line) as Record<string, unknown>);
            expect(
              lines.filter((line) => line['path'] === '/greetings/log-probe'),
              result.output,
            ).toEqual([
              expect.objectContaining({
                level: 30,
                msg: 'request completed',
                requestId: expect.any(String),
                method: 'GET',
                path: '/greetings/log-probe',
                status: 200,
                duration: expect.any(Number),
              }),
            ]);
            expect(
              lines.filter((line) => line['msg'] === 'request received'),
              result.output,
            ).toEqual([]);
          } finally {
            await overlay.close();
          }
        },
      );
    }

    for (const target of ['deno', 'bun'] as const) {
      it(
        `runs the ${target} scaffold check task and catches a removed barrel import`,
        { timeout: 900_000 },
        async () => {
          expect(await run(['new', 'shop', '--runtime', target, '--template', 'rest'])).toBe(0);
          const project = `${root}/shop`;
          const overlay = await startOverlay();
          try {
            const install = await runIn(project, target, ['install'], overlay);
            expect(install.code, install.output).toBe(0);
            const args = target === 'deno' ? ['task', 'check'] : ['run', 'check'];
            const fresh = await runIn(project, target, args, overlay);
            expect(fresh.code, fresh.output).toBe(0);
            const path = `${project}/src/controllers/index.ts`;
            const source = await nodeFs.readFile(path, 'utf8');
            const removed = source.replace(
              /import\s+\{[^}]*\}\s+from\s*[\x27\x22]\.\/greeting\.controller\.ts[\x27\x22];?/,
              '',
            );
            expect(removed).not.toBe(source);
            // Keep the barrel type-correct so the wiring gate is the failing half.
            const emptied = removed.replace(/\[\s*registerGreetingRoutes,?\s*\]/, '[]');
            expect(emptied).not.toBe(removed);
            await nodeFs.writeFile(path, emptied);
            const broken = await runIn(project, target, args, overlay);
            expect(broken.code, broken.output).not.toBe(0);
            expect(broken.output).toContain('setu.E003');
            expect(broken.output).toContain('greeting.controller.ts');
            await nodeFs.writeFile(path, source);
            // A deleted module index fails the runtime's own check script, and sync
            // restores it. The parser is resolved from this runtime's install of the
            // CLI: Deno runs the CLI itself, while Bun's `bun x` honours the bin's
            // Node shebang, so on Bun the lane proves the install, not a Bun parse.
            expect(await run(['g', 'module', 'orders', '--dir', project])).toBe(0);
            await nodeFs.rm(`${project}/src/modules/orders/index.ts`);
            // The check script type-checks first, which the missing file fails; the
            // CLI half is run the way that script runs it on this runtime.
            const setuCheck =
              target === 'deno'
                ? ['run', '-A', '--no-lock', `npm:@setu-ts/cli@${VERSION}`, 'check']
                : ['x', 'setu', 'check'];
            const missing = await runIn(project, target, setuCheck, overlay);
            expect(missing.code, missing.output).not.toBe(0);
            expect(missing.output).toContain(
              'src/modules/orders is missing its CLI-owned index.ts; run setu sync to restore it.',
            );
            expect(await run(['sync', '--dir', project])).toBe(0);
            const restored = await runIn(project, target, args, overlay);
            expect(restored.code, restored.output).toBe(0);
          } finally {
            await overlay.close();
          }
        },
      );
    }

    for (const target of ['node', 'deno'] as const) {
      it(
        `removes the devtool key before ${target} config and app runtime are created`,
        { timeout: 900_000 },
        async () => {
          expect(
            await run([
              'new',
              'key-probe',
              '--template',
              'rest',
              '--runtime',
              target,
              '--devtool',
              '--devtool-port',
              String(await unusedPort()),
            ]),
          ).toBe(0);
          const project = `${root}/key-probe`;
          const entryPath = `${project}/main.dev.ts`;
          await nodeFs.appendFile(
            entryPath,
            `
// The entry's boot resolves to the started app, or undefined when a stop
// signal cancelled the start.
const app = await startup;
if (app === undefined) throw new Error('The devtool entry did not start');
const appConfig = app.services.get(CAPABILITIES.CONFIG);
const appRuntime = app.services.get(CAPABILITIES.RUNTIME);
if (appConfig.get('SETU_DEVTOOL_SESSION_KEY') !== undefined || appRuntime.env['SETU_DEVTOOL_SESSION_KEY'] !== undefined) {
  throw new Error('The launcher key reached application configuration');
}
console.log('M140a key absent from config and application environment');
await app.stop();
`,
          );
          const overlay = await startOverlay();
          try {
            const installed = await runIn(
              project,
              target === 'node' ? 'npm' : 'deno',
              ['install'],
              overlay,
            );
            expect(installed.code, installed.output).toBe(0);
            const probe = await runIn(
              project,
              target === 'node' ? 'npm' : 'deno',
              [target === 'node' ? 'run' : 'task', 'dev'],
              overlay,
              {
                PORT: String(await unusedPort()),
                SETU_DEVTOOL_SESSION_ID: 'a'.repeat(32),
                SETU_DEVTOOL_SESSION_KEY: 'b'.repeat(64),
              },
            );
            expect(probe.code, probe.output).toBe(0);
            expect(probe.output).toContain(
              'M140a key absent from config and application environment',
            );
          } finally {
            await overlay.close();
          }
        },
      );
    }

    // The full-stack Deno manifest is the other `denoTasks` arm (it has an npm
    // build), so its `check` task is proven separately: it must pass on a fresh
    // install without a prior build, and say it found no CLI-owned seams.
    it('runs the deno full-stack scaffold check task', { timeout: 900_000 }, async () => {
      expect(await run(['new', 'shop', '--runtime', 'deno', '--template', 'full-stack'])).toBe(0);
      const project = `${root}/shop`;
      const overlay = await startOverlay();
      try {
        const install = await runIn(project, 'deno', ['task', 'install'], overlay);
        expect(install.code, install.output).toBe(0);
        const checked = await runIn(project, 'deno', ['task', 'check'], overlay);
        expect(checked.code, checked.output).toBe(0);
        expect(checked.output).toContain('setu check: 0 error(s)');
      } finally {
        await overlay.close();
      }
    });

    it(
      'the Deno rest check task runs locked and the boot writes no legacy-abort notice (V12-120)',
      {
        skip: spawnSync('deno', ['--version']).status !== 0,
        // Two retrying Deno runs (install, then the check task).
        timeout: FULL_STACK_DENO_TIMEOUT_MS,
      },
      async () => {
        expect(await run(['new', 'shop', '--runtime', 'deno', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        const overlay = await startOverlay();
        try {
          // D6: `deno install` writes the lock the check task resolves through —
          // the CLI and its dependencies pinned, no `--no-lock`, no `-A`.
          const installed = await denoRunRetry(project, ['install'], {
            NPM_CONFIG_REGISTRY: overlay.url,
          });
          expect(installed.code, installed.output).toBe(0);
          await nodeFs.stat(`${project}/deno.lock`);
          const checked = await denoRunRetry(project, ['task', 'check'], {
            NPM_CONFIG_REGISTRY: overlay.url,
          });
          expect(checked.code, checked.output).toBe(0);
          expect(checked.output).toContain('setu check: 0 error(s)');
        } finally {
          await overlay.close();
        }
        // D5: the boot runs with the generated permissions and logs every
        // request, and the request logger reads `request.signal` on Deno — the
        // first access that used to print the runtime's legacy-abort notice.
        await useWorkspacePackages(project);
        const result = await bootWithGeneratedPermissions(project, ['/', '/health']);
        expect(result.statuses['/'], result.output).toBe(200);
        expect(result.statuses['/health'], result.output).toBe(200);
        expect(result.output).not.toContain('legacy behavior');
      },
    );

    // M130 §7 on Deno and Bun (the Node half, with the boot, is
    // `full-stack-modules-e2e.test.ts`): a generated module and page must leave the
    // project formatted, checked and its generated tests passing with no hand edit.
    // The Deno half is the one that caught generated imports `deno fmt` reorders.
    for (const target of ['deno', 'bun'] as const) {
      it(
        `g module --page (and --page --api) keeps a ${target} full-stack project formatted, checked and tested`,
        { timeout: 900_000 },
        async () => {
          expect(
            await run(['new', 'shop', '--runtime', target, '--template', 'full-stack', '--agents']),
          ).toBe(0);
          const project = `${root}/shop`;
          expect(await run(['g', 'module', 'articles', '--page', '--dir', project])).toBe(0);
          expect(await run(['g', 'module', 'notes', '--page', '--api', '--dir', project])).toBe(0);
          // Names the page template and the module index use themselves.
          expect(await run(['g', 'module', 'form', '--page', '--dir', project])).toBe(0);
          expect(await run(['g', 'module', 'request', '--dir', project])).toBe(0);
          const overlay = await startOverlay();
          try {
            if (target === 'deno') {
              const formatted = await denoRun(project, ['fmt', '--check']);
              expect(formatted.code, formatted.output).toBe(0);
              const linted = await denoRun(project, ['lint']);
              expect(linted.code, linted.output).toBe(0);
            }
            const install = await runIn(
              project,
              target,
              target === 'deno' ? ['task', 'install'] : ['install'],
              overlay,
            );
            expect(install.code, install.output).toBe(0);
            // A new src/shared/ changes the brief's directory list, and g module wrote both.
            expect(await run(['agents', '--check', '--strict', '--dir', project])).toBe(0);
            const task = (name: string): string[] =>
              target === 'deno' ? ['task', name] : ['run', name];
            const checked = await runIn(project, target, task('check'), overlay);
            expect(checked.code, checked.output).toBe(0);
            // A fresh clone has no dotenv file: the committed `.env.test` stands in.
            await nodeFs.rm(`${project}/.env`);
            const tested = await runIn(project, target, task('test'), overlay);
            expect(tested.code, tested.output).toBe(0);
          } finally {
            await overlay.close();
          }
        },
      );
    }

    it(
      'keeps deno fmt --check clean over long names, model fields, and a devtool on a brokered scaffold',
      { timeout: 300_000 },
      async () => {
        const base = ['--runtime', 'deno'];
        expect(await run(['new', 'plain', ...base, '--template', 'rest'])).toBe(0);
        const plain = `${root}/plain`;
        expect(await run(['g', 'module', 'customer-invoice', '--dir', plain])).toBe(0);
        expect(
          await run([
            'g',
            'module',
            'tickets',
            '--fields',
            'title:string,priority:number,resolved:boolean',
            '--dir',
            plain,
          ]),
        ).toBe(0);
        expect(await run(['new', 'classes', ...base, '--template', 'class-based'])).toBe(0);
        const classes = `${root}/classes`;
        expect(await run(['g', 'module', 'billing', '--dir', classes])).toBe(0);
        for (const name of ['customer-refund', 'payment-reminder', 'subscription-renewal'])
          expect(
            await run(['g', 'controller', name, '--module', 'billing', '--dir', classes]),
          ).toBe(0);
        expect(
          await run([
            'new',
            'bus',
            ...base,
            '--template',
            'microservice',
            '--broker',
            'service-bus',
            '--devtool',
          ]),
        ).toBe(0);
        for (const kind of ['subscription', 'responder'])
          for (const name of ['paid', 'customer-refund-confirmation-requested'])
            expect(await run(['g', kind, name, '--dir', `${root}/bus`])).toBe(0);
        for (const project of [plain, classes, `${root}/bus`]) {
          const formatted = await denoRun(project, ['fmt', '--check']);
          expect(formatted.code, formatted.output).toBe(0);
        }
      },
    );

    it('V12-59 fresh scaffolds of every host have no unregistered provider warning', async () => {
      for (const [label, args] of HOSTS) {
        const name = label.replaceAll(' ', '-');
        expect(await run(['new', name, ...args])).toBe(0);
        const output: string[] = [];
        const code = await runCli(['check', '--dir', `${root}/${name}`], {
          fs,
          cwd: root,
          now: () => runtime.now(),
          log: (line) => output.push(line),
          error: (line) => output.push(line),
        });
        expect(code, output.join('\n')).toBe(0);
        expect(output.join('\n'), label).not.toContain('setu.W006');
      }
    });

    for (const spec of BROKERS.map((name) => brokerSpec(name))) {
      for (const flag of ['broker', 'queue'] as const) {
        if ((flag === 'broker' ? spec.messagingArgs : spec.queueArgs) === undefined) continue;
        for (const target of ['deno', 'node'] as const) {
          it(
            `formats full-stack ${target} --${flag} ${spec.name} as rendered`,
            { timeout: 120_000 },
            async () => {
              expect(
                await run([
                  'new',
                  'portal',
                  '--runtime',
                  target,
                  '--template',
                  'full-stack',
                  `--${flag}`,
                  spec.name,
                ]),
              ).toBe(0);
              const project = `${root}/portal`;
              const result =
                target === 'deno'
                  ? await denoRun(project, ['fmt', '--check'])
                  : await runIn(project, process.execPath, [
                      fileURLToPath(
                        new URL(
                          '../../../../node_modules/prettier/bin/prettier.cjs',
                          import.meta.url,
                        ),
                      ),
                      '--check',
                      '.',
                    ]);
              expect(result.code, result.output).toBe(0);
              if (target === 'deno' && spec.name === 'redis') {
                await useWorkspacePackages(project);
                const checked = await denoRun(project, ['check', 'setu.config.ts']);
                expect(checked.code, checked.output).toBe(0);
              }
            },
          );
        }
      }
    }

    describe('a scaffolded project is formatted and lints clean', () => {
      for (const [label, args] of HOSTS) {
        it(`holds for ${label}`, async () => {
          // Deno unless the host names its own target: this gate formats and lints
          // with Deno, and the npm hosts get the same treatment on Node in
          // `node-scaffold-e2e.test.ts`.
          const workers = args.includes('cloudflare-workers');
          const runtime = workers ? [] : ['--runtime', 'deno'];
          expect(await run(['new', 'shop', ...runtime, ...args])).toBe(0);
          const project = `${root}/shop`;

          // The generated project carries its own formatter config; this asserts
          // the CLI's output already satisfies it, so a developer's first format
          // run does not rewrite files they did not write. A Workers project is an
          // npm target, formatted with Prettier — `deno fmt` is not its formatter.
          const formatted = workers
            ? await prettierCheck(project)
            : await denoRun(project, ['fmt', '--check']);
          expect(formatted.code, formatted.output).toBe(0);

          const linted = await denoRun(project, ['lint']);
          expect(linted.code, linted.output).toBe(0);
        });
      }
    });

    describe('a scaffolded project serves its own advertised endpoints', () => {
      it('uses TRUSTED_PROXIES for a full-stack TLS action (V10-17)', async () => {
        expect(
          await run(['new', '--runtime', 'node', 'proxy-shop', '--template', 'full-stack']),
        ).toBe(0);
        const project = `${root}/proxy-shop`;
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const built = await runIn(project, 'npm', ['run', 'build']);
          expect(built.code, built.output).toBe(0);
          await nodeFs.writeFile(
            `${project}/proxy-probe.ts`,
            `
import assert from 'node:assert/strict';
import { requestOriginOf, CLIENT_IP_STATE_KEY } from '@setu-ts/common';
import { createApp } from './setu.config.ts';
// §8a.1.5-6: unset/empty lists add no IP security; a listed peer is trusted;
// an unmatched or malformed-but-literal entry (compared literally) trusts nothing.
const options = [undefined, '', ',', ' , ', '192.0.2.1/32', '127.0.0.1/32', 'example', '10.0.0.0/33', '::1/129'];
const port = Number(process.argv[2]);
const origin = 'http://127.0.0.1:' + port;
const csrfTokenOf = (html: string) => /name="_csrf"\\s+value="([^"]+)"/.exec(html)?.[1];
delete process.env['TRUST_FORWARDED_HOST'];
for (const proxies of options) {
  if (proxies === undefined) delete process.env['TRUSTED_PROXIES'];
  else process.env['TRUSTED_PROXIES'] = proxies;
  const app = await createApp();
  const middlewareNames: (string | undefined)[] = [];
  const addMiddleware = app.middleware.add.bind(app.middleware);
  app.middleware.add = (fn, options) => { middlewareNames.push(options?.name); addMiddleware(fn, options); };
  app.router.get('/identity-probe', (ctx) => ctx.response.json({ ip: ctx.state.get(CLIENT_IP_STATE_KEY) ?? ctx.request.ip, origin: requestOriginOf(ctx).origin }));
  await app.start({ port, hostname: '127.0.0.1' });
  try {
    const listed = (proxies ?? '').split(',').some((entry) => entry.trim() !== '');
    assert.equal(middlewareNames.includes('IpSecurityMiddleware'), listed);
    const headers = { 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Host': 'public.example', 'X-Forwarded-Proto': 'https' };
    const trusted = proxies === '127.0.0.1/32';
    const identity = await fetch(origin + '/identity-probe', { headers });
    // With TRUST_FORWARDED_HOST unset, even a trusted peer cannot change the host.
    assert.deepEqual(await identity.json(), { ip: trusted ? '203.0.113.9' : '127.0.0.1', origin: trusted ? 'https://127.0.0.1:' + port : origin });
    const page = await fetch(origin + '/login', { headers });
    assert.equal(page.status, 200);
    const token = csrfTokenOf(await page.text());
    assert.ok(token);
    const cookie = page.headers.getSetCookie().map((line) => line.split(';', 1)[0]).join('; ');
    // The scaffold uses the session plugin's secure:true default on both paths.
    assert.equal(page.headers.getSetCookie().some((line) => /; Secure/i.test(line)), true);
    const action = await fetch(origin + '/login', { method: 'POST', redirect: 'manual', headers: {
      // V10-17 is TLS termination: the browser posts from the host it addressed, over https.
      // X-Forwarded-Host stays in headers and is ignored without trustForwardedHost.
      ...headers, cookie, Origin: 'https://127.0.0.1:' + port, 'Sec-Fetch-Site': 'same-origin',
    }, body: new URLSearchParams({ _csrf: token, email: 'ada@example.com' }) });
    assert.equal(action.status, trusted ? 302 : 400, String(proxies) + ': ' + await action.text());
    console.log('PROXY_CASE', JSON.stringify(proxies), action.status);
  } finally { await app.stop(); }
}
// V12-61: opt in only behind a peer that overwrites the forwarded host.
process.env['TRUSTED_PROXIES'] = '127.0.0.1/32';
process.env['TRUST_FORWARDED_HOST'] = 'true';
{
  const app = await createApp();
  app.router.get('/identity-probe', (ctx) => ctx.response.json({ origin: requestOriginOf(ctx).origin }));
  await app.start({ port, hostname: '127.0.0.1' });
  try {
    // The forwarded origin is believed only once the walk resolves a client (M113n F2).
    const headers = { 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Host': 'public.example', 'X-Forwarded-Proto': 'https' };
    assert.deepEqual(await (await fetch(origin + '/identity-probe', { headers })).json(), { origin: 'https://public.example' });
    const page = await fetch(origin + '/login', { headers });
    const token = csrfTokenOf(await page.text());
    assert.ok(token);
    const cookie = page.headers.getSetCookie().map((line) => line.split(';', 1)[0]).join('; ');
    const action = await fetch(origin + '/login', { method: 'POST', redirect: 'manual', headers: {
      ...headers, cookie, Origin: 'https://public.example', 'Sec-Fetch-Site': 'same-origin',
    }, body: new URLSearchParams({ _csrf: token, email: 'ada@example.com' }) });
    assert.equal(action.status, 302, await action.text());
    console.log('FORWARDED_HOST_CASE', action.status);
  } finally { await app.stop(); }
}
delete process.env['TRUST_FORWARDED_HOST'];
// §8a.1.6: a CIDR width that is not plain digits fails start() with the named
// error rather than compiling to a mask that trusts every address.
for (const proxies of ['10.0.0.1/', '10.0.0.0/0x20']) {
  process.env['TRUSTED_PROXIES'] = proxies;
  // Refused at construction or at start(), whichever builds the middleware.
  await assert.rejects(async () => {
    const app = await createApp();
    try { await app.start({ port, hostname: '127.0.0.1' }); } finally { await app.stop(); }
  }, /malformed CIDR width/);
  console.log('PROXY_CASE', JSON.stringify(proxies), 'refused');
}
`,
          );
          const proof = await runIn(project, `${project}/node_modules/.bin/tsx`, [
            'proxy-probe.ts',
            String(await unusedPort()),
          ]);
          expect(proof.code, proof.output).toBe(0);
          expect(proof.output.match(/PROXY_CASE/g)).toHaveLength(11);
          expect(proof.output).toContain('FORWARDED_HOST_CASE 302');
        } finally {
          await overlay.close();
        }
      }, 900_000);

      it('boots the written setu add telemetry registration with its installed peers (V10-6)', async () => {
        expect(await run(['new', '--runtime', 'node', 'traced'])).toBe(0);
        const project = `${root}/traced`;
        const output: string[] = [];
        expect(
          await runCli(['add', 'telemetry'], {
            fs,
            cwd: project,
            now: () => runtime.now(),
            log: (line) => output.push(line),
            error: (line) => output.push(line),
          }),
          output.join('\n'),
        ).toBe(0);
        const configPath = `${project}/setu.config.ts`;
        const config = await nodeFs.readFile(configPath, 'utf8');
        // The registration is written by `setu add telemetry` itself; the project
        // boots it as it stands, with the peers the run installed.
        expect(config.split('TelemetryPlugin({ excludePaths: [').length - 1).toBe(1);
        expect(config).toContain("import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';");
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const built = await npmRun(project, 'build');
          expect(built.code, built.output).toBe(0);
          const booted = await withNodeServer(
            project,
            async (origin) => (await fetch(origin)).status,
          );
          expect(booted.result, booted.output).toBe(200);
        } finally {
          await overlay.close();
        }
      }, 900_000);

      it('runs two generated migrations twice in one serving app and reflects the ledger in /ready', async () => {
        expect(await run(['new', 'shop', '--runtime', 'deno', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        expect(await run(['add', 'database', '--dir', project])).toBe(0);
        expect(await run(['g', 'migration', 'one', '--dir', project])).toBe(0);
        expect(await run(['g', 'migration', 'two', '--dir', project])).toBe(0);
        const configPath = `${project}/setu.config.ts`;
        const config = await nodeFs.readFile(configPath, 'utf8');
        expect(config).toContain('...GENERATED_PLUGINS,');
        // `setu add database` writes the memory registration itself; the readiness
        // options are edited into that one call, not added as a second one.
        const written = "DatabasePlugin({ type: 'memory' })";
        expect(config.split(written).length - 1).toBe(1);
        await nodeFs.writeFile(
          configPath,
          "import { MIGRATION_NAMES } from './src/migrations/index.ts';\n" +
            config.replace(
              written,
              "DatabasePlugin({ type: 'memory', readiness: { migrations: MIGRATION_NAMES } })",
            ),
        );
        await useWorkspacePackages(project);
        await nodeFs.writeFile(
          `${project}/migration-proof.ts`,
          `
import { CAPABILITIES } from '@setu-ts/common';
import { createMigrationLedger } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createApp } from './setu.config.ts';
import { runMigrations } from './src/migrations/run.ts';
import { MIGRATION_NAMES } from './src/migrations/index.ts';
const app = await createApp();
try {
  await app.start();
  const ready = () => app.inject({ method: 'GET', url: 'http://127.0.0.1/ready' });
  if ((await ready()).statusCode !== 503) throw new Error('pending must be unready');
  const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  const ledger = createMigrationLedger(database);
  await runMigrations('up', { database, ledger });
  await runMigrations('up', { database, ledger });
  if (JSON.stringify(await ledger.applied()) !== JSON.stringify(MIGRATION_NAMES)) throw new Error('history differs');
  await new Promise((resolve) => setTimeout(resolve, 5100));
  if ((await ready()).statusCode !== 200) throw new Error('current must be ready');
} finally { await app.stop(); }
`,
        );
        const formatted = await denoRun(project, ['fmt']);
        expect(formatted.code, formatted.output).toBe(0);
        const linted = await denoRun(project, ['lint']);
        expect(linted.code, linted.output).toBe(0);
        const checked = await denoRun(project, ['check', 'migration-proof.ts']);
        expect(checked.code, checked.output).toBe(0);
        const proof = await denoRun(project, [
          'run',
          '-A',
          '--node-modules-dir=none',
          'migration-proof.ts',
        ]);
        expect(proof.code, proof.output).toBe(0);
        expect(proof.output.match(/^up /gm)).toHaveLength(2);
      });

      it('boots a Node REST scaffold with self-hosted Swagger assets', async () => {
        expect(
          await run(['new', '--runtime', 'node', 'shop', '--template', 'rest', '--agents']),
        ).toBe(0);
        const project = `${root}/shop`;
        // The brief follows the package: nothing refreshes it between the add and the checks.
        expect(await run(['add', 'cache', '--dir', project])).toBe(0);
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const formatting = await npmRun(project, 'format:check');
          expect(formatting.code, formatting.output).toBe(0);
          expect(await run(['agents', '--check', '--strict', '--dir', project])).toBe(0);
          expect(await run(['check', '--strict', '--dir', project])).toBe(0);
          const readme = await nodeFs.readFile(`${project}/README.md`, 'utf8');
          const command = readme
            .split('\n')
            .find((line) => /^npx @setu-ts\/cli@\S+ generate module billing$/.test(line));
          expect(command).toBeDefined();
          const [executable, ...args] = command!.split(' ');
          const generated = await runIn(project, executable!, args, overlay);
          expect(generated.code, generated.output).toBe(0);
          expect(
            await nodeFs.readFile(`${project}/src/modules/billing/billing.service.ts`, 'utf8'),
          ).toContain('billing');
          expect(await run(['g', 'middleware', 'timing', '--dir', project])).toBe(0);
          const built = await npmRun(project, 'build');
          expect(built.code, built.output).toBe(0);
          const booted = await withNodeServer(project, async (origin) => {
            const statuses: number[] = [];
            // `/health` is requested too, so the log assertions below can prove the
            // scaffold's configured exclusion actually suppresses its line.
            for (const path of [...DOCS_PATHS, '/health']) {
              statuses.push((await fetch(`${origin}${path}`)).status);
            }
            return statuses;
          });
          expect(booted.result, booted.output).toEqual([200, 200, 200, 200, 200]);
          // M113h §3.9: Node used to boot silently. The kernel announces the bound
          // port, the opt-in request logger reports a normal request, and the
          // generated `excludePaths` keeps a probe's line out of the log.
          expect(booted.output).toContain('Listening on http://localhost:');
          expect(booted.output).toContain('"msg":"request completed"');
          expect(booted.output).toContain('"path":"/"');
          expect(booted.output).not.toContain('"/health"');
        } finally {
          await overlay.close();
        }
        // An npm install plus a Node boot: the 30 s default timed out on CI, so this
        // takes the budget the other npm-installing e2e cases use.
      }, 900_000);
      // Membership is asserted, not just iterated. Removing a template from
      // `BOOTABLE` makes its build-and-boot assertions VANISH rather than fail, so
      // the whole gate stays green while covering strictly less — a one-word edit
      // that hides exactly the defect X5-3 was. `full-stack` is named because it is
      // the template that was excluded for years precisely because it could not
      // boot; this is the M37c `ALLOW_SKIP` precedent, where the exemption for the
      // one app that mattered would likewise have left CI green.
      it('never quietly drops a template from the boot list', () => {
        expect([...BOOTABLE]).toEqual(['rest', 'microservice', 'class-based', 'full-stack']);
      });

      it('boots a REST scaffold selected through the programmatic prompt seam', async () => {
        const ask: Prompter = {
          select(_question, choices) {
            const selected = choices.find((choice) => choice.value === 'rest') ?? choices[0];
            return Promise.resolve({ kind: 'answer', value: selected.value });
          },
        };
        expect(
          await runCli(['new', '--runtime', 'deno', 'shop'], {
            fs,
            cwd: root,
            now: () => runtime.now(),
            log: () => {},
            error: () => {},
            ask,
          }),
        ).toBe(0);
        const project = `${root}/shop`;
        await useWorkspacePackages(project);

        const result = await bootWithGeneratedPermissions(project, ['/health', '/greetings']);
        expect(result.statuses['/health'], result.output).toBe(200);
        expect(result.statuses['/greetings'], result.output).toBe(200);
      });

      for (const template of BOOTABLE) {
        it(
          `holds for --template ${template}`,
          { timeout: template === 'full-stack' ? FULL_STACK_DENO_TIMEOUT_MS : 30_000 },
          async () => {
            expect(await run(['new', '--runtime', 'deno', 'shop', '--template', template])).toBe(0);
            const project = `${root}/shop`;
            await useWorkspacePackages(project);

            // No separate build first, even for `full-stack`: a fresh user runs
            // `deno task test` on a project that has never been built, and the
            // generated smoke test boots an app that loads the server build. The
            // task must build it itself (V8-39) — pre-building here hid exactly that.
            // The build it leaves behind is what the boot below serves. Retried like
            // any install, since for `full-stack` this task now runs `deno install`.
            const tested = await denoRunRetry(project, ['task', 'test']);
            expect(tested.code, tested.output).toBe(0);
            expect(tested.output).toMatch(/\b[1-9]\d* passed/);
            const e2e = await denoRunRetry(project, ['task', 'test:e2e']);
            expect(e2e.code, e2e.output).toBe(0);

            // Every path the README's "What it serves" section lists must answer,
            // so the section cannot advertise a route the project does not serve.
            const advertised = await advertisedPaths(project);
            // Vacuity guard: every bootable template lists at least `/` and the six
            // plugin endpoints, so fewer means the section or its parser broke.
            expect(advertised.length, advertised.join(' ')).toBeGreaterThanOrEqual(7);
            const paths = [
              ...new Set([
                ...DOCS_PATHS,
                '/health',
                '/ready',
                '/metrics',
                ...(template === 'rest' ? ['/greetings', '/greetings/Setu'] : []),
                ...advertised,
              ]),
            ];
            const result = await bootWithGeneratedPermissions(project, paths);
            for (const path of DOCS_PATHS) expect(result.statuses[path], result.output).toBe(200);
            for (const path of advertised) {
              // `fetch` follows redirects, so a page behind sign-in lands on the
              // sign-in form and answers 200 as well.
              expect({ path, status: result.statuses[path] }, result.output).toEqual({
                path,
                status: 200,
              });
            }

            // The assertion D2 failed: without `--allow-sys` the self indicator's
            // `runtime.hostname()` throws and the probe answers 500.
            expect(result.statuses['/health'], result.output).toBe(200);
            expect(result.statuses['/ready'], result.output).toBe(200);
            expect(result.statuses['/metrics'], result.output).toBe(200);

            // Not merely a 200: a health body reporting `down` would also be a 200
            // shaped failure on some configurations.
            expect(result.bodies['/health']).toContain('"status":"up"');

            if (template === 'full-stack') {
              // The generated nonce CSP is enforced (start runs in production) and
              // every inline script, style and stylesheet link carries the nonce of
              // its own response's header — on the SSR page and on Swagger UI.
              for (const path of ['/', '/docs']) {
                const csp = result.headers?.[path]?.get('content-security-policy') ?? '';
                const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
                expect(nonce, `${path}: ${csp}`).toBeDefined();
                const tags = (result.bodies[path] ?? '').match(
                  path === '/' ? /<script\b[^>]*>/g : /<(script|style|link)\b[^>]*>/g,
                );
                expect(tags?.length ?? 0, path).toBeGreaterThan(0);
                for (const tag of tags ?? []) expect(tag, path).toContain(`nonce="${nonce}"`);
              }
            }

            if (template === 'rest') {
              expect(result.statuses['/greetings'], result.output).toBe(200);
              expect(result.statuses['/greetings/Setu'], result.output).toBe(200);
              expect(result.bodies['/greetings']).toContain('Hello, world!');
              expect(result.bodies['/greetings/Setu']).toContain('Hello, Setu!');
            }
          },
        );
      }

      it('runs a smoke test on the template-less host', async () => {
        expect(await run(['new', '--runtime', 'deno', 'minimal'])).toBe(0);
        const project = `${root}/minimal`;
        await useWorkspacePackages(project);
        const configPath = `${project}/setu.config.ts`;
        const config = await nodeFs.readFile(configPath, 'utf8');
        // The old annotation hides inject/unregister/hasPlugin. This control must
        // fail at the actual testing-package boundary, not just a text assertion.
        await nodeFs.writeFile(
          configPath,
          config
            .replace('): IKernelApplication {', '): IApplication {')
            .replace(/type IKernelApplication,\s*/g, '')
            .replace(
              "import type { IPlugin } from '@setu-ts/common';",
              "import type { IApplication, IPlugin } from '@setu-ts/common';",
            ),
        );
        try {
          const refused = await denoRun(project, ['check', 'test/app.test.ts']);
          expect(refused.code, refused.output).not.toBe(0);
          expect(refused.output).toContain('TS2739');
          expect(refused.output).toContain('inject, unregister, hasPlugin');
        } finally {
          await nodeFs.writeFile(configPath, config);
        }
        const tested = await denoRun(project, ['task', 'test']);
        expect(tested.code, tested.output).toBe(0);
        expect(tested.output).toContain('1 passed');
        // V12-62/V12-65: installing validation on minimal must make a real route answer 400.
        expect(await run(['add', 'validation', '--dir', project])).toBe(0);
        expect(await run(['g', 'schema', 'request-body', '--dir', project])).toBe(0);
        await useWorkspacePackages(project);
        await nodeFs.writeFile(
          `${project}/validation-proof.ts`,
          `import { createApp } from './setu.config.ts';
import { createTestApp } from '@setu-ts/testing';
import { validateBody } from '@setu-ts/validation-plugin';
import { RequestBody } from './src/shared/schemas/request-body.schemas.ts';

const app = await createApp();
const body = validateBody(RequestBody);
app.router.post('/validated', {
  middleware: [body],
  handler: (ctx) => ctx.response.json(body.value(ctx)),
});
const test = await createTestApp({ app });
try {
  const response = await test.inject({
    method: 'POST', url: '/validated',
    headers: { 'content-type': 'application/json' }, body: { unexpected: true },
  });
  if (response.statusCode !== 400) throw new Error('Expected 400, got ' + response.statusCode);
  console.log('M140d validation refused the body with 400');
} finally {
  await test.stop();
}
`,
        );
        const validated = await denoRun(project, ['run', '-A', 'validation-proof.ts']);
        expect(validated.code, validated.output).toBe(0);
        expect(validated.output).toContain('M140d validation refused the body with 400');
      });

      // The styled host gets its OWN boot case rather than a `HOSTS` entry: `HOSTS`
      // drives only `fmt --check` and `lint`, and the loop above iterates `BOOTABLE`
      // — a `HOSTS` entry alone would never boot. `BOOTABLE` stays the four template
      // names, so dropping the styled arm must fail here, not vanish.
      const BOOTABLE_STYLED: readonly (readonly [label: string, args: readonly string[]])[] = [
        [
          'microservice --style class-based',
          ['--template', 'microservice', '--style', 'class-based'],
        ],
      ];

      it('never quietly drops the styled host from the boot list', () => {
        expect(BOOTABLE_STYLED.map(([label]) => label)).toEqual([
          'microservice --style class-based',
        ]);
      });

      for (const [label, args] of BOOTABLE_STYLED) {
        it(`boots with generated permissions for ${label}`, async () => {
          expect(await run(['new', '--runtime', 'deno', 'shop', ...args])).toBe(0);
          const project = `${root}/shop`;
          await useWorkspacePackages(project);

          const result = await bootWithGeneratedPermissions(project, [
            '/health',
            '/ready',
            '/metrics',
          ]);
          expect(result.statuses['/health'], result.output).toBe(200);
          expect(result.statuses['/ready'], result.output).toBe(200);
          expect(result.statuses['/metrics'], result.output).toBe(200);
          expect(result.bodies['/health']).toContain('"status":"up"');
        });
      }
    });
  }
  if (part === 3) {
    describe('a scaffolded Workers project retries a failed boot and never leaks the stack', () => {
      // X9-8: `booted ??= boot(env)` cached the raw promise, so ONE failed boot was
      // permanent for the isolate's life AND the raw error reached the client. The
      // generated entry must answer a generic 503 while reporting to the platform
      // logs, and a later request must re-attempt boot.
      it('answers 503 without the stack, and the next request re-attempts boot', async () => {
        expect(
          await run(['new', 'shop', '--template', 'rest', '--runtime', 'cloudflare-workers']),
        ).toBe(0);
        const project = `${root}/shop`;
        await expect(nodeFs.stat(`${project}/deno.json`)).rejects.toMatchObject({ code: 'ENOENT' });
        // This synthetic boot-logic probe runs on Deno with a stub platform sink,
        // independently of the workerd-backed bundle/install proofs. Its private
        // config belongs to the probe: Workers scaffolds no longer emit one. The
        // entry imports `cloudflare-plugin`, which must be this repository's copy.
        await nodeFs.writeFile(
          `${project}/deno.json`,
          `${JSON.stringify({ imports: { '@setu-ts/cloudflare-plugin': 'workspace' } })}\n`,
        );
        await useWorkspacePackages(project);

        // A config whose FIRST construction fails with an error carrying a path
        // marker — under the old memoisation both requests would replay this
        // failure and the message would leak into the response body.
        await nodeFs.writeFile(
          `${project}/setu.config.ts`,
          `import type { IApplication } from '@setu-ts/common';\n` +
            `let calls = 0;\n` +
            `export function createApp(_env?: Readonly<Record<string, unknown>>): IApplication {\n` +
            `  calls++;\n` +
            `  if (calls === 1) {\n` +
            `    throw new Error('transient cold-start failure at /srv/node_modules/@setu-ts');\n` +
            `  }\n` +
            `  return {\n` +
            `    start: () => Promise.resolve(),\n` +
            `    stop: () => Promise.resolve(),\n` +
            `    fetch: () => Promise.resolve(new Response('recovered')),\n` +
            `  } as unknown as IApplication;\n` +
            `}\n`,
        );

        const result = await bootAndProbe(
          project,
          `const entry = await import('./src/index.ts');\n` +
            `const first = await entry.default.fetch(\n` +
            `  new Request('http://localhost/health'), {},\n` +
            `);\n` +
            `const body1 = await first.text();\n` +
            `const second = await entry.default.fetch(\n` +
            `  new Request('http://localhost/health'), {},\n` +
            `);\n` +
            `const body2 = await second.text();\n` +
            `console.log('__PROBE_RESULT__' + JSON.stringify({\n` +
            `  status1: first.status,\n` +
            `  leakedStack: body1.includes('node_modules') || body1.includes('transient'),\n` +
            `  status2: second.status,\n` +
            `  body2,\n` +
            `}));\n`,
        );

        // First request after a failed boot: generic 503, no stack.
        expect(result['status1']).toBe(503);
        expect(result['leakedStack']).toBe(false);

        // The discriminating assertion: the SECOND request retried the boot and
        // succeeded. Under `??=` it would have replayed the cached rejection.
        expect(result['status2']).toBe(200);
        expect(result['body2']).toBe('recovered');
      });
    });

    describe('a scaffolded Workers microservice derives its queue names and runs a job', () => {
      const hasNpm = spawnSync('npm', ['--version']).status === 0;
      const noNpm = !hasNpm && process.env['CI'] !== 'true';

      // The rendered registration the job wiring is edited into, kept as the
      // exact generated fragments so a drifted template fails the assert, not
      // the replace.
      const GENERATED_PLUGINS_ANCHOR = '      ...GENERATED_PLUGINS,';
      const GENERATED_ROUTES_ANCHOR =
        "  app.router.get('/', (ctx) => ctx.response.json({ message: 'Hello, World!' }));";
      const COMMON_IMPORT_ANCHOR = "import type { IPlugin } from '@setu-ts/common';";
      const CLOUDFLARE_IMPORT_ANCHOR =
        "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';";

      /**
       * Wires the generated `report` job into the Workers application the way
       * the job module's own JSDoc describes: a processor registered at onInit,
       * after the queue capability exists (plugins register their services at
       * start(), not during createApplication), and two routes that enqueue a
       * job and read back which job ids the processor ran.
       *
       * @param project - The scaffolded project directory
       */
      async function wireJobProbe(project: string): Promise<void> {
        const configPath = `${project}/setu.config.ts`;
        const config = await nodeFs.readFile(configPath, 'utf8');
        for (const anchor of [
          COMMON_IMPORT_ANCHOR,
          CLOUDFLARE_IMPORT_ANCHOR,
          GENERATED_PLUGINS_ANCHOR,
          GENERATED_ROUTES_ANCHOR,
        ]) {
          expect(config, anchor).toContain(anchor);
        }
        const wired = config
          .replace(
            COMMON_IMPORT_ANCHOR,
            `${COMMON_IMPORT_ANCHOR}\nimport { CAPABILITIES, type IQueue } from '@setu-ts/common';`,
          )
          .replace(
            CLOUDFLARE_IMPORT_ANCHOR,
            `${CLOUDFLARE_IMPORT_ANCHOR}\nimport {\n  REPORT_JOB,\n  runReportJob,\n  type ReportJobData,\n} from './src/jobs/report.job.ts';`,
          )
          .replace(
            GENERATED_PLUGINS_ANCHOR,
            `      {
        name: 'report-job-probe',
        version: '0.0.0',
        register(ctx) {
          // The queue capability exists only from start(); onInit runs after it.
          ctx.lifecycle.onInit(() => {
            const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);
            queue.process<ReportJobData>(REPORT_JOB, async (job) => {
              await runReportJob(job);
              ran.push(String(job.id));
            });
          });
        },
      },
${GENERATED_PLUGINS_ANCHOR}`,
          )
          .replace(
            GENERATED_ROUTES_ANCHOR,
            `  const ran: string[] = [];\n${GENERATED_ROUTES_ANCHOR}
  app.router.get('/job-probe', async (ctx) => {
    const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);
    return ctx.response.json({ id: await queue.add(REPORT_JOB, { id: 'probe' }) });
  });
  app.router.get('/job-ran', (ctx) => ctx.response.json({ ran }));`,
          );
        expect(wired, 'the surgery must change the config').not.toBe(config);
        await nodeFs.writeFile(configPath, wired);
      }

      /** The probe test `npm test` runs: enqueue through the JOBS queue, poll the read-back route. */
      const JOB_PROBE_TEST = `import { describe, it } from 'node:test';
import assert from 'node:assert';
import { startTestServer } from './support/server.ts';

describe('the generated report job', () => {
  it('runs through the JOBS queue on workerd', async () => {
    const server = await startTestServer();
    try {
      const enqueued = await fetch(\`\${server.baseUrl}/job-probe\`);
      const { id } = (await enqueued.json()) as { id: string };
      assert.ok(id);
      let ran: string[] = [];
      for (let attempt = 0; attempt < 50 && ran.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const polled = await fetch(\`\${server.baseUrl}/job-ran\`);
        ran = ((await polled.json()) as { ran: string[] }).ran;
      }
      assert.deepStrictEqual(ran, [id]);
    } finally {
      await server.stop();
    }
  });
});
`;

      it(
        'g job then npm test boots workerd on the new compatibility date, two scaffolds name disjoint queues',
        { skip: noNpm, timeout: 900_000 },
        async () => {
          expect(
            await run([
              'new',
              'edge',
              '--template',
              'microservice',
              '--runtime',
              'cloudflare-workers',
            ]),
          ).toBe(0);
          const project = `${root}/edge`;
          expect(await run(['g', 'job', 'report', '--dir', project])).toBe(0);
          await nodeFs.stat(`${project}/src/jobs/report.job.ts`);

          // D7: the queues derive from the project name — producers, consumers
          // and the dead-letter target all carry it.
          const toml = await nodeFs.readFile(`${project}/wrangler.toml`, 'utf8');
          for (const suffix of ['messages', 'jobs', 'jobs-dlq']) {
            expect(toml, suffix).toContain(`queue = "edge-${suffix}"`);
          }
          // D8: the job consumer's exhausted jobs land in the dead-letter queue
          // (V13-197: the queue arm refuses a boot without one), and the
          // request/reply consumer takes a batch of 10.
          expect(toml).toContain('dead_letter_queue = "edge-jobs-dlq"');
          expect(toml).toContain('max_retries = 3');
          expect(toml).toContain('max_batch_size = 10');
          // The pinned workerd's own date, which turns the request signal on by
          // default: naming its flag beside that date makes `wrangler dev` warn.
          expect(toml).toContain('compatibility_date = "2026-12-07"');
          expect(toml).toContain('compatibility_flags = ["nodejs_compat"]');

          // A second scaffold must not collide: every queue name carries its own
          // project's name.
          expect(
            await run([
              'new',
              'edge-b',
              '--template',
              'microservice',
              '--runtime',
              'cloudflare-workers',
            ]),
          ).toBe(0);
          const other = await nodeFs.readFile(`${root}/edge-b/wrangler.toml`, 'utf8');
          for (const suffix of ['messages', 'jobs', 'jobs-dlq']) {
            expect(other, suffix).toContain(`queue = "edge-b-${suffix}"`);
            expect(other, suffix).not.toContain(`queue = "edge-${suffix}"`);
          }

          await wireJobProbe(project);
          await nodeFs.writeFile(`${project}/test/job-probe.test.ts`, JOB_PROBE_TEST);
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            // The tests boot the real Worker on workerd (the harness reads the
            // generated wrangler.toml, compatibility date included), the queue
            // delivers, and the generated job's processor runs.
            const tested = await npmRun(project, 'test');
            expect(tested.code, tested.output).toBe(0);
            expect(tested.output).toContain('runs through the JOBS queue on workerd');
          } finally {
            await overlay.close();
          }
        },
      );
    });

    describe('a class-based ws-route gateway joins and broadcasts like the functional route', () => {
      const hasNpm = spawnSync('npm', ['--version']).status === 0;
      const noNpm = !hasNpm && process.env['CI'] !== 'true';

      /** Resolves once the socket is open, or rejects on error. */
      function opened(socket: WebSocket): Promise<void> {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for open')), 5000);
          socket.onopen = () => {
            clearTimeout(timer);
            resolve();
          };
          socket.onerror = () => {
            clearTimeout(timer);
            reject(new Error('socket errored before opening'));
          };
        });
      }

      /** Resolves with the next inbound frame, past the plugin's `'ping'` heartbeat. */
      function nextMessage(socket: WebSocket): Promise<string> {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for message')), 5000);
          socket.onmessage = (event: MessageEvent) => {
            if (String(event.data) === 'ping') return;
            clearTimeout(timer);
            resolve(String(event.data));
          };
          socket.onerror = () => {
            clearTimeout(timer);
            reject(new Error('socket errored before the frame arrived'));
          };
        });
      }

      it(
        'g ws-route in a class-based scaffold injects the websocket service and relays one frame',
        { skip: noNpm, timeout: 900_000 },
        async () => {
          // V13-160 (D2): the class-based template must produce a working room —
          // proved here where a type-check cannot see the wiring, by two real
          // clients exchanging one frame through the generated gateway.
          expect(await run(['new', 'shop', '--template', 'class-based'])).toBe(0);
          const project = `${root}/shop`;
          expect(await run(['add', 'websocket', '--dir', project])).toBe(0);
          expect(await run(['g', 'ws-route', 'chat', '--dir', project])).toBe(0);
          const gateway = await nodeFs.readFile(
            `${project}/src/ingress/chat-ws-route.ingress.ts`,
            'utf8',
          );
          expect(gateway).toContain('@Inject(CAPABILITIES.WEBSOCKET)');
          expect(gateway).toContain('this.websocket.room(room).add(connection);');
          expect(gateway).toContain(
            'this.websocket.room(room).broadcast(data, { except: connection });',
          );
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            const checked = await npmRun(project, 'check');
            expect(checked.code, checked.output).toBe(0);
            const built = await npmRun(project, 'build');
            expect(built.code, built.output).toBe(0);
            const booted = await withNodeServer(project, async (origin) => {
              const port = new URL(origin).port;
              const alice = new WebSocket(`ws://127.0.0.1:${port}/ws/chat?room=r1`);
              const bob = new WebSocket(`ws://127.0.0.1:${port}/ws/chat?room=r1`);
              try {
                await Promise.all([opened(alice), opened(bob)]);
                const heardByBob = nextMessage(bob);
                const heardByAlice = nextMessage(alice);
                alice.send('hi room');
                // The other member of the room receives the frame...
                expect(await heardByBob).toBe('hi room');
                // ...and answers. An echo of Alice's own frame would be written to
                // her connection in the same broadcast, before the server reads
                // Bob's reply, and frames on one connection arrive in order: so
                // her first frame being Bob's reply proves the broadcast excluded
                // her, with no timer.
                bob.send('ack');
                expect(await heardByAlice).toBe('ack');
              } finally {
                alice.close();
                bob.close();
              }
              return true;
            });
            expect(booted.result, booted.output).toBe(true);
          } finally {
            await overlay.close();
          }
        },
      );
    });

    describe('a scaffolded project configures itself from a dotenv file', () => {
      it('emits an ignored dotenv file beside a tracked example', async () => {
        expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;

        expect((await nodeFs.stat(`${project}/.env`)).isFile()).toBe(true);
        expect((await nodeFs.stat(`${project}/.env.example`)).isFile()).toBe(true);
        // Local variants are ignored; the explicit negation keeps the tracked example.
        const gitignore = await nodeFs.readFile(`${project}/.gitignore`, 'utf8');
        expect(gitignore).toContain('.env\n');
        expect(gitignore).toContain('!.env.example');
      });

      it('boots with no dotenv file at all — the state of every fresh clone', async () => {
        // The regression this exists for: the CLI emits `.env`, gitignores it, and
        // wires `ConfigPlugin({ envFilePath: '.env' })`, which throws on a missing
        // file. So the project ran only on the machine that generated it and died
        // at `ConfigPlugin.register` on the first `git clone`, in CI, and inside a
        // container built from the repository. Deleting the file here reproduces
        // exactly that state; `envFileOptional` is what makes it boot.
        expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        await useWorkspacePackages(project);
        await nodeFs.rm(`${project}/.env`);

        const result = await bootWithGeneratedPermissions(project, ['/health']);

        expect(result.statuses['/health'], result.output).toBe(200);
      });

      it('reads values from the dotenv file it emitted', async () => {
        // The other half: tolerating absence must not mean ignoring the file. This
        // asserts the configured path is genuinely loaded, so a fix that silently
        // stopped reading dotenv files would fail here rather than pass both ways.
        expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        await useWorkspacePackages(project);
        await nodeFs.writeFile(`${project}/.env`, 'SCAFFOLD_PROBE_VALUE=from-dotenv\n');
        await nodeFs.writeFile(
          `${project}/src/controllers/index.ts`,
          `import { CAPABILITIES } from '@setu-ts/common';\n` +
            `import type { IConfig, IRouterApi } from '@setu-ts/common';\n\n` +
            `export function registerGeneratedRoutes(router: IRouterApi): void {\n` +
            `  router.get('/probe-config', (ctx) => {\n` +
            `    const config = ctx.services.get<IConfig>(CAPABILITIES.CONFIG);\n` +
            `    return ctx.response.json({ value: config.get<string>('SCAFFOLD_PROBE_VALUE') });\n` +
            `  });\n` +
            `}\n`,
        );

        const result = await bootWithGeneratedPermissions(project, ['/probe-config']);

        expect(result.statuses['/probe-config'], result.output).toBe(200);
        expect(result.bodies['/probe-config']).toContain('from-dotenv');
      });
    });

    describe('a scaffolded project answers errors as RFC 9457 Problem Details', () => {
      it('serves the documented body and media type from a thrown error', async () => {
        // S4's actual claim. Asserted through a booted app rather than by matching
        // `errorHandler({ format: 'rfc9457' })` in the emitted source: the format
        // argument reaching the middleware is the only thing that decides the wire
        // shape, and a string match cannot see whether it did.
        expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        await useWorkspacePackages(project);
        await nodeFs.writeFile(
          `${project}/src/controllers/index.ts`,
          `import { unauthorized } from '@setu-ts/exceptions';\n` +
            `import type { IRouterApi } from '@setu-ts/common';\n\n` +
            `export function registerGeneratedRoutes(router: IRouterApi): void {\n` +
            `  router.get('/boom', () => {\n` +
            `    throw unauthorized('Token expired');\n` +
            `  });\n` +
            `}\n`,
        );

        const result = await bootWithGeneratedPermissions(project, ['/boom']);

        expect(result.statuses['/boom'], result.output).toBe(401);
        expect(result.headers['/boom']?.get('content-type')).toMatch(
          /^application\/problem\+json(\s*;|$)/,
        );
        const body = JSON.parse(result.bodies['/boom']) as Record<string, unknown>;
        // Field by field, absences included: `message` is the pre-M56 default
        // format's field and must NOT appear beside Problem Details members.
        expect(body['type']).toBe('about:blank');
        expect(body['title']).toBe('Unauthorized');
        expect(body['status']).toBe(401);
        expect(body['detail']).toBe('Token expired');
        expect(body['message']).toBeUndefined();
      });

      it('a validation failure and a thrown error answer with the same Problem Details members (C3)', async () => {
        // C3's CLI half: the `rest` template pairs `ValidationPlugin({ errorFormat:
        // 'rfc9457' })` with `errorHandler({ format: 'rfc9457' })` so a validation
        // failure and a thrown error answer in the SAME shape. Asserted on the
        // booted app's bodies: both carry the Problem Details member set
        // (`type`/`title`/`status`/`detail`) and neither carries the pre-M56
        // default format's `message` field. If the template dropped the
        // `errorFormat` argument, the validation failure would answer in the
        // default shape (`message`/`errors`, no `type`/`title`/`status`/`detail`)
        // and this assertion fails.
        expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        await useWorkspacePackages(project);
        await nodeFs.writeFile(
          `${project}/src/controllers/index.ts`,
          `import { unauthorized } from '@setu-ts/exceptions';\n` +
            `import { validateQuery } from '@setu-ts/validation-plugin';\n` +
            `import type { IRouterApi } from '@setu-ts/common';\n\n` +
            `const nameRequired = {\n` +
            `  safeParse(_data: unknown) {\n` +
            `    return {\n` +
            `      success: false as const,\n` +
            `      error: { issues: [{ path: ['name'], message: 'name is required' }] },\n` +
            `    };\n` +
            `  },\n` +
            `};\n\n` +
            `export function registerGeneratedRoutes(router: IRouterApi): void {\n` +
            `  router.get('/validate', {\n` +
            `    middleware: [validateQuery(nameRequired)],\n` +
            `    handler: (ctx) => ctx.response.text('ok'),\n` +
            `  });\n` +
            `  router.get('/boom', () => {\n` +
            `    throw unauthorized('Token expired');\n` +
            `  });\n` +
            `}\n`,
        );

        const result = await bootWithGeneratedPermissions(project, ['/validate', '/boom']);

        expect(result.statuses['/validate'], result.output).toBe(400);
        expect(result.statuses['/boom'], result.output).toBe(401);

        const val = JSON.parse(result.bodies['/validate']) as Record<string, unknown>;
        const thr = JSON.parse(result.bodies['/boom']) as Record<string, unknown>;

        // Both are Problem Details: the same member set, and neither is the
        // default format (which carries `message` and `errors`).
        expect(val['type']).toBe('https://setu-ts.dev/errors/validation');
        expect(val['title']).toBe('Validation Error');
        expect(val['status']).toBe(400);
        expect(val['message']).toBeUndefined();
        expect(thr['type']).toBe('about:blank');
        expect(thr['title']).toBe('Unauthorized');
        expect(thr['status']).toBe(401);
        expect(thr['message']).toBeUndefined();
        // The two agree on the member set (C3): each carries type/title/status/
        // detail and no default-format `message`.
        for (const member of ['type', 'title', 'status', 'detail']) {
          expect(member in val, `validation body missing ${member}`).toBe(true);
          expect(member in thr, `thrown body missing ${member}`).toBe(true);
        }
      });
    });

    describe('a scaffolded project can install the versions it was pinned to', () => {
      /**
       * Rewrites the emitted manifest's dependency-age setting.
       *
       * @param project - The project directory
       * @param value - The value to set, or null to remove the key entirely
       */
      async function setDependencyAge(project: string, value: unknown): Promise<void> {
        const path = `${project}/deno.json`;
        const manifest = JSON.parse(await nodeFs.readFile(path, 'utf8')) as Record<string, unknown>;
        delete manifest['minimumDependencyAge'];
        delete manifest['//minimumDependencyAge'];
        if (value !== null) manifest['minimumDependencyAge'] = value;
        await nodeFs.writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
        await nodeFs.rm(`${project}/deno.lock`).catch(() => {});
      }

      it(
        'installs under a policy that would otherwise refuse every version',
        async () => {
          // D1 only bites while the pinned version is inside the age window, so the
          // obvious test is reproducible for one day per release and vacuous after.
          // The overlay stamps the tree's own packs as published NOW, and the policy is
          // raised to ten years, which makes every version "too new" — reproducing the
          // refusal deterministically and forever. The scaffold's own
          // scoped framework exclusion is then what lets the install through, while
          // the one-day third-party cooldown stays on. The pinned version is the tree's own, which the overlay always
          // serves, so a release bump can never deadlock this test against the
          // publish that would satisfy it.
          expect(await run(['new', 'shop', '--runtime', 'deno'])).toBe(0);
          const project = `${root}/shop`;

          // What the scaffold actually emitted, asserted here rather than only in the
          // unit test: the two legs below prove the VALUE has the effect, and this
          // line is what ties that to the value the CLI writes. Without it the test
          // would still pass if `setu new` emitted no key at all.
          const emitted = JSON.parse(await nodeFs.readFile(`${project}/deno.json`, 'utf8')) as {
            minimumDependencyAge?: unknown;
          };
          expect(emitted.minimumDependencyAge).toEqual({ age: 'P1D', exclude: ['npm:@setu-ts/*'] });
          expect(await nodeFs.readFile(`${project}/deno.json`, 'utf8')).toContain(
            'npm:@setu-ts/kernel@^',
          );

          const overlay = await startOverlay('now');
          try {
            const env = { NPM_CONFIG_REGISTRY: overlay.url };
            // 10 years in minutes. Without this leg the second one proves nothing: an
            // install that succeeds under a policy that was never going to refuse
            // anything is not evidence that the emitted key does the work.
            await setDependencyAge(project, 5_256_000);
            // The refusal is deterministic, but reaching it requires registry I/O to
            // resolve the versions first, so a transient blip under parallel load can
            // fail the install with a network error instead of the age message. The
            // retrying runner absorbs only that transient class.
            const refused = await denoRunRetry(project, ['install'], env);
            expect(refused.code, refused.output).toBe(1);
            expect(refused.output).toContain('minimum dependency age');

            // What the CLI actually emits. Expected to SUCCEED, through the retrying
            // runner, while a real refusal is still returned on its first attempt.
            await setDependencyAge(project, emitted.minimumDependencyAge);
            const allowed = await denoRunRetry(project, ['install'], env);
            expect(allowed.code, allowed.output).toBe(0);
            expect(allowed.output).not.toContain('minimum dependency age');
          } finally {
            await overlay.close();
          }
          // Both installs run through the retrying runner, so the budget covers
          // two full retry series, not the suite's 30-second default.
        },
        2 * DENO_INSTALL_ATTEMPTS * (DENO_RUN_TIMEOUT_MS + DENO_INSTALL_RETRY_DELAY_MS) + 120_000,
      );

      const hasNpm = spawnSync('npm', ['--version']).status === 0;
      const noNpm = !hasNpm && process.env['CI'] !== 'true';
      const hasBun = spawnSync('bun', ['--version']).status === 0;

      /**
       * Runs one npm or Bun install inside a project, retrying transient network
       * failures — the same discipline as {@linkcode denoRunRetry}: a real
       * refusal is returned on its first attempt.
       *
       * @param project - The project directory
       * @param tool - Which installer to run
       * @param overlay - The registry to install from
       * @returns The exit code and combined output
       */
      async function installRetry(
        project: string,
        tool: 'npm' | 'bun',
        overlay: RegistryOverlay,
      ): Promise<CommandResult> {
        const once = (): Promise<CommandResult> =>
          tool === 'npm'
            ? npmInstall(project, overlay)
            : runIn(project, 'bun', ['install'], overlay);
        let result = await once();
        for (let attempt = 1; attempt < DENO_INSTALL_ATTEMPTS; attempt++) {
          if (result.code === 0 || !isTransientInstallFailure(result.output)) return result;
          await new Promise((resolve) => setTimeout(resolve, DENO_INSTALL_RETRY_DELAY_MS));
          result = await once();
        }
        return result;
      }

      /**
       * Writes an `.npmrc` and clears `node_modules` and the lockfile, so the
       * next install resolves from scratch exactly as a fresh one would.
       *
       * @param project - The project directory
       * @param contents - The `.npmrc` to install under
       */
      async function setNpmrc(project: string, contents: string): Promise<void> {
        await nodeFs.writeFile(`${project}/.npmrc`, contents);
        await nodeFs.rm(`${project}/node_modules`, { recursive: true, force: true });
        await nodeFs.rm(`${project}/package-lock.json`, { force: true });
      }

      /**
       * Writes a `bunfig.toml` and clears `node_modules` and the lockfile.
       *
       * @param project - The project directory
       * @param contents - The `bunfig.toml` to install under
       */
      async function setBunfig(project: string, contents: string): Promise<void> {
        await nodeFs.writeFile(`${project}/bunfig.toml`, contents);
        await nodeFs.rm(`${project}/node_modules`, { recursive: true, force: true });
        await nodeFs.rm(`${project}/bun.lock`, { force: true });
      }

      /**
       * Fetches one packument's `time` map from the REAL npm registry — the
       * publish times the overlay forwards unchanged — because the assertion
       * must check the ages the cooldown itself reasoned about, not what the
       * overlay stamped.
       *
       * A network failure (a reset, a timeout, a 5xx) is retried the way
       * {@linkcode denoRunRetry} retries installs; a 404 is deterministic and
       * escapes on its first attempt.
       *
       * @param name - The package name
       * @returns The packument's `time` map, version → ISO publish date
       */
      async function fetchPublishTimes(name: string): Promise<Record<string, string>> {
        for (let attempt = 0; attempt < DENO_INSTALL_ATTEMPTS; attempt++) {
          if (attempt > 0)
            await new Promise((resolve) => setTimeout(resolve, DENO_INSTALL_RETRY_DELAY_MS));
          let response: Response;
          try {
            response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
              headers: { accept: 'application/json' },
              signal: AbortSignal.timeout(60_000),
            });
          } catch (error) {
            if (attempt === DENO_INSTALL_ATTEMPTS - 1) throw error;
            continue;
          }
          if (response.ok) {
            const packument = (await response.json()) as { time?: Record<string, string> };
            return packument.time ?? {};
          }
          // Drain the rejected body so the socket closes, then decide: a missing
          // packument is deterministic, a 5xx is the registry hiccuping under
          // parallel load.
          await response.body?.cancel();
          if (response.status < 500) {
            throw new Error(`${name}: the registry answered ${response.status}`);
          }
        }
        throw new Error(
          `${name}: the registry stayed unreachable after ${DENO_INSTALL_ATTEMPTS} attempts`,
        );
      }

      /**
       * Reads the versions a scaffolded install resolved for its THIRD-party
       * direct dependencies, from the tool's own lockfile.
       *
       * `package-lock.json` keys resolved packages `node_modules/<name>`.
       * `bun.lock` is JSONC — trailing commas are legal where JSON.parse is not
       * — and its `packages` entries carry the version as the first element of
       * a `name@version` string.
       *
       * @param project - The installed project directory
       * @param tool - Which installer's lockfile to read
       * @returns Resolved version per direct third-party dependency
       */
      async function resolvedVersionsOf(
        project: string,
        tool: 'npm' | 'bun',
      ): Promise<Map<string, string>> {
        const manifest = JSON.parse(await nodeFs.readFile(`${project}/package.json`, 'utf8')) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const direct = Object.keys({
          ...manifest.dependencies,
          ...manifest.devDependencies,
        }).filter((name) => !name.startsWith('@setu-ts/'));
        const resolved = new Map<string, string>();
        if (tool === 'npm') {
          const lock = JSON.parse(
            await nodeFs.readFile(`${project}/package-lock.json`, 'utf8'),
          ) as { packages?: Record<string, { version?: string }> };
          for (const name of direct) {
            const version = lock.packages?.[`node_modules/${name}`]?.version;
            if (version === undefined) {
              throw new Error(`package-lock.json has no node_modules/${name} entry`);
            }
            resolved.set(name, version);
          }
          return resolved;
        }
        const lock = JSON.parse(
          (await nodeFs.readFile(`${project}/bun.lock`, 'utf8')).replace(/,(\s*[}\]])/g, '$1'),
        ) as { packages?: Record<string, unknown> };
        for (const name of direct) {
          const entry = lock.packages?.[name] ?? lock.packages?.[`${name}@`];
          if (!Array.isArray(entry) || typeof entry[0] !== 'string') {
            throw new Error(`bun.lock has no packages entry for ${name}`);
          }
          resolved.set(name, entry[0].slice(entry[0].lastIndexOf('@') + 1));
        }
        return resolved;
      }

      /**
       * The acceptance this whole fix exists for: an e2e once installed a
       * package two minutes after it was published, before npm's CDN served the
       * tarball. Every third-party version the emitted cooldown resolved must
       * be at least a day old, checked against the real registry.
       *
       * @param project - The project the emitted file installed
       * @param tool - Which installer's lockfile to read
       */
      async function assertResolvedVersionsAreDayOld(
        project: string,
        tool: 'npm' | 'bun',
      ): Promise<void> {
        const resolved = await resolvedVersionsOf(project, tool);
        expect(resolved.size, 'no third-party direct dependency to check').toBeGreaterThan(0);
        for (const [name, version] of resolved) {
          const times = await fetchPublishTimes(name);
          const published = times[version];
          expect(
            published,
            `${name}@${version}: the packument records no publish time`,
          ).toBeDefined();
          const age = Date.now() - Date.parse(published!);
          expect(
            age,
            `${name}@${version} was published ${Math.round(age / 60_000)} minutes ago; ` +
              'the emitted cooldown must resolve only versions at least a day old',
          ).toBeGreaterThanOrEqual(86_400_000);
        }
      }

      it(
        'installs an npm project under a policy that would otherwise refuse every version',
        { skip: noNpm, timeout: 900_000 },
        async () => {
          // The same reproduction as the Deno case above: the overlay stamps the
          // tree's own packs as published NOW, and leg 1 raises the cooldown to
          // ten years with NO framework exclusion, so every version is "too new"
          // and the refusal is deterministic forever. The scaffold's own emitted
          // `.npmrc` — whose `@setu-ts/*` exclusion is what a fresh install leans
          // on — is then restored for leg 2.
          expect(await run(['new', 'shop', '--runtime', 'node'])).toBe(0);
          const project = `${root}/shop`;

          // What the scaffold actually emitted, asserted here rather than only in
          // the unit test: the two legs below prove the VALUE has the effect, and
          // this line is what ties that to the bytes the CLI writes.
          const emitted = await nodeFs.readFile(`${project}/.npmrc`, 'utf8');
          expect(emitted).toBe(renderReleaseAgeNpmrc());

          const overlay = await startOverlay('now');
          try {
            // Ten years in days, with no exclusion. Without this leg the second
            // one proves nothing: an install that succeeds under a policy that
            // was never going to refuse anything is not evidence that the
            // emitted file does the work.
            await setNpmrc(project, 'min-release-age=3650\n');
            const refused = await installRetry(project, 'npm', overlay);
            expect(refused.code, refused.output).not.toBe(0);
            expect(refused.output).toContain('No versions available');

            // What the CLI actually emits. Expected to SUCCEED, through the
            // retrying runner, while a real refusal is still returned on its
            // first attempt.
            await setNpmrc(project, emitted);
            const allowed = await installRetry(project, 'npm', overlay);
            expect(allowed.code, allowed.output).toBe(0);
            expect(allowed.output).not.toContain('No versions available');

            // The acceptance this fix exists for: a version published minutes
            // ago must not have been resolved. The lockfile names what npm chose;
            // the real registry's publish times say how old it is.
            await assertResolvedVersionsAreDayOld(project, 'npm');
          } finally {
            await overlay.close();
          }
        },
      );

      it(
        'installs a Bun project under a policy that would otherwise refuse every version',
        { skip: noNpm || !hasBun, timeout: 900_000 },
        async () => {
          // The Bun twin of the npm case above: leg 1 sets a ten-year cooldown
          // with NO exclusion list (Bun matches exclude names exactly, so a
          // removed list exempts nothing), leg 2 restores the emitted bunfig.toml
          // whose per-package list exempts the framework.
          expect(await run(['new', 'shop', '--runtime', 'bun'])).toBe(0);
          const project = `${root}/shop`;

          // What the scaffold actually emitted, asserted here rather than only in
          // the unit test: the two legs below prove the VALUE has the effect, and
          // this line is what ties that to the bytes the CLI writes.
          const emitted = await nodeFs.readFile(`${project}/bunfig.toml`, 'utf8');
          expect(emitted).toBe(`[install]\n${renderReleaseAgeBunInstall()}`);

          const overlay = await startOverlay('now');
          try {
            // Ten years in seconds, with no `minimumReleaseAgeExcludes`.
            await setBunfig(project, '[install]\nminimumReleaseAge = 315360000\n');
            const refused = await installRetry(project, 'bun', overlay);
            expect(refused.code, refused.output).not.toBe(0);
            expect(refused.output).toContain('blocked by minimum-release-age');

            // What the CLI actually emits. Expected to SUCCEED, through the
            // retrying runner, while a real refusal is still returned on its
            // first attempt.
            await setBunfig(project, emitted);
            const allowed = await installRetry(project, 'bun', overlay);
            expect(allowed.code, allowed.output).toBe(0);
            expect(allowed.output).not.toContain('blocked by minimum-release-age');

            // The acceptance this fix exists for: a version published minutes
            // ago must not have been resolved. The lockfile names what Bun chose;
            // the real registry's publish times say how old it is.
            await assertResolvedVersionsAreDayOld(project, 'bun');
          } finally {
            await overlay.close();
          }
        },
      );
    });

    describe('a scaffolded full-stack project type-checks its own routes', () => {
      // The first full-stack install of a run downloads every package, so its time
      // depends on the network and on which file ran first.
      it('runs the generated check:app task over the app tree', { timeout: 900_000 }, async () => {
        expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'full-stack'])).toBe(0);
        const project = `${root}/shop`;

        // Against THIS workspace, not the published packages the scaffold pins.
        // Without it the emitted `app/` tree — which imports `@setu-ts/common` and
        // `@setu-ts/react-router-plugin` — is checked against a JSR snapshot, so the
        // gate cannot see drift from HEAD, and during a version bump it resolves a
        // version that is not published yet and blocks the release that would
        // publish it. That is the deadlock D1 describes.
        await useWorkspacePackages(project);

        // `deno install` after the repoint and before the check, and that ordering
        // is load-bearing: the app tree imports `@react-router/fs-routes` from npm,
        // so a check before the install fails on module resolution rather than on
        // anything the template emitted. Retrying, because this install is expected
        // to succeed and a transient registry blip under parallel load must not fail
        // the step.
        const installed = await denoRunRetry(project, ['install', '--allow-scripts']);
        expect(installed.code, installed.output).toBe(0);

        // The assertion D3 failed, with 79 `TS2686 'React' refers to a UMD global`
        // errors. `deno check main.ts` would NOT have caught it: the route modules
        // are loaded through the compiled server build, so the entry never reaches
        // them and only this glob does.
        const checked = await denoRun(project, ['task', 'check:app']);
        expect(checked.code, checked.output).toBe(0);

        // React Router's generated route types name `root.tsx` as `root.js`, which
        // Deno resolves only when the task allows it. The wrong field proves the
        // page's types are read, not dropped.
        const page = (field: string): string =>
          `import type { Route } from './+types/typed.ts';\n\n` +
          `export function loader() {\n  return { title: 'Typed' };\n}\n\n` +
          `export default function Typed({ loaderData }: Route.ComponentProps) {\n` +
          `  return <p>{loaderData.${field}}</p>;\n}\n`;
        const file = `${project}/app/routes/_app/typed.tsx`;
        await nodeFs.writeFile(file, page('title'));
        const typed = await denoRun(project, ['task', 'check:app']);
        expect(typed.code, typed.output).toBe(0);
        await nodeFs.writeFile(file, page('missing'));
        const wrong = await denoRun(project, ['task', 'check:app']);
        expect(wrong.code, wrong.output).not.toBe(0);
        expect(wrong.output).toContain("Property 'missing' does not exist");
      });
    });

    describe('a scaffolded full-stack project runs both middleware layers', () => {
      // A full-stack project has two middleware layers, and before this nothing ran
      // either one in that template: the seam probe boots every other host with a
      // generated middleware, but a full-stack project needs a real React Router build
      // first, and the scaffold shipped no route middleware at all. This drives both
      // through the generated project's own entry, under its own permissions.
      //
      // Skipped in CI at the maintainer's direction: the install, React Router
      // build and boot overran the 30 s test limit on a CI runner (PR #462) while
      // passing on a re-run. It still runs locally, with the same install/build budget
      // as the other full-stack integration proofs now that Tailwind and Radix are installed.
      it.skipIf(process.env['CI'] === 'true')(
        'applies kernel middleware to every request and route middleware to its route',
        { timeout: 900_000 },
        async () => {
          expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'full-stack'])).toBe(
            0,
          );
          const project = `${root}/shop`;
          // The kernel layer, exactly as a developer adds it.
          expect(await run(['g', 'middleware', 'audit', '--dir', project])).toBe(0);
          const auditPath = `${project}/src/middleware/audit.middleware.ts`;
          const auditSource = await nodeFs.readFile(auditPath, 'utf8');
          const timingHeader =
            "ctx.response.header('Server-Timing', `audit;dur=${ms.toFixed(1)}`);";
          expect(auditSource).toContain(timingHeader);
          await nodeFs.writeFile(
            auditPath,
            "import { getSession } from '@setu-ts/session-plugin';\n" +
              auditSource.replace(
                timingHeader,
                `${timingHeader}\n    ctx.response.header('X-Session-Id', getSession(ctx).id);`,
              ),
          );
          await useWorkspacePackages(project);

          const built = await runProcess(denoBinary(), {
            args: ['task', 'build'],
            cwd: project,
            stdout: 'piped',
            stderr: 'piped',
          });
          expect(built.code, new TextDecoder().decode(built.stderr)).toBe(0);

          const { result, output } = await withGeneratedServer(project, async (origin) => {
            // `manual`, so the route middleware's redirect is observed rather than followed.
            const get = (path: string, cookie?: string) =>
              fetch(`${origin}${path}`, {
                redirect: 'manual',
                ...(cookie === undefined ? {} : { headers: { cookie } }),
              });

            const health = await get('/health');
            await health.body?.cancel();
            const landing = await get('/');
            await landing.body?.cancel();
            const anonymous = await get('/products');
            await anonymous.body?.cancel();

            const loginPage = await get('/login');
            // A RegExp from a string: a regex literal carrying quotes is one odd
            // quote pair more than the manifest scanner's string masker can pair
            // up (npm-specifier-audit does not model regex literals).
            const token =
              new RegExp('name="_csrf"\\s+value="([^"]+)"').exec(await loginPage.text())?.[1] ?? '';
            const submitted = await fetch(`${origin}/login`, {
              method: 'POST',
              redirect: 'manual',
              headers: {
                cookie: cookiesOf(loginPage),
                'content-type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({ _csrf: token, email: 'ada@example.com', password: 'x' }),
            });
            await submitted.body?.cancel();
            const signedIn = await get('/products', cookiesOf(submitted));
            const planted = await get('/products', cookiesOf(loginPage));
            await planted.body?.cancel();
            const signedInBody = await signedIn.text();

            // The products page writes through its action with the rotated token, a
            // duplicate comes back to the form, and Sign out ends the session.
            let cookie = cookiesOf(signedIn) || cookiesOf(submitted);
            // A RegExp from a string: a quote-bearing regex literal misleads the manifest scanner.
            const rotated =
              new RegExp('name="_csrf"\\s+value="([^"]+)"').exec(signedInBody)?.[1] ?? '';
            const post = async (path: string, fields: Record<string, string>) => {
              const response = await fetch(`${origin}${path}`, {
                method: 'POST',
                redirect: 'manual',
                headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ _csrf: rotated, ...fields }),
              });
              cookie = cookiesOf(response) || cookie;
              return response;
            };
            const created = await post('/products?index', { name: 'Gadget', price: '5' });
            await created.body?.cancel();
            const listed = await get('/products', cookie);
            const listedBody = await listed.text();
            const duplicate = await post('/products?index', { name: 'Standard plan', price: '1' });
            const duplicateBody = await duplicate.text();
            const signedOut = await post('/logout', {});
            await signedOut.body?.cancel();
            const afterSignOut = await get('/products', cookie);
            await afterSignOut.body?.cancel();

            return {
              created: { status: created.status, location: created.headers.get('location') },
              listed: listedBody.includes('Gadget') && listedBody.includes('$5.00'),
              duplicate: {
                status: duplicate.status,
                refused: duplicateBody.includes('A product named Standard plan already exists.'),
              },
              signedOut: { status: signedOut.status, location: signedOut.headers.get('location') },
              afterSignOut: {
                status: afterSignOut.status,
                location: afterSignOut.headers.get('location'),
              },
              audit: [health, landing, anonymous, signedIn].map((r) =>
                r.headers.get('server-timing'),
              ),
              landing: landing.status,
              anonymous: { status: anonymous.status, location: anonymous.headers.get('location') },
              submitted: submitted.status,
              beforeCookie: cookiesOf(loginPage),
              afterCookie: cookiesOf(submitted),
              beforeId: loginPage.headers.get('x-session-id'),
              afterId: submitted.headers.get('x-session-id'),
              plantedStatus: planted.status,
              signedIn: { status: signedIn.status, body: signedInBody },
            };
          });

          // Kernel layer: on a non-SSR route, an SSR page, a route-middleware redirect and
          // a rendered page alike — it wraps everything the application serves.
          for (const timing of result.audit) expect(timing, output).toMatch(/^audit;dur=\d+\.\d$/);
          // Route layer: `/` shares the layout but is not guarded…
          expect(result.landing).toBe(200);
          // …while `/products` sends an anonymous visitor to sign in, before its loader runs.
          expect(result.anonymous).toEqual({ status: 302, location: '/login' });
          expect(result.submitted).toBe(302);
          expect(result.beforeCookie).not.toBe('');
          expect(result.afterCookie).not.toBe(result.beforeCookie);
          expect(result.beforeId).not.toBeNull();
          expect(result.afterId).not.toBe(result.beforeId);
          expect(result.plantedStatus).toBe(302);
          // Signed in, the loader reads the user the route middleware put on the context.
          expect(result.signedIn.status).toBe(200);
          expect(result.signedIn.body).toContain('Signed in as');
          expect(result.signedIn.body).toContain('ada@example.com');
          // The page action creates, redirects, and refuses a duplicate in place.
          expect(result.created).toEqual({ status: 303, location: '/products' });
          expect(result.listed).toBe(true);
          expect(result.duplicate).toEqual({ status: 200, refused: true });
          // Sign-out is an action; afterwards the guarded page sends the visitor to sign in.
          expect(result.signedOut).toEqual({ status: 303, location: '/login' });
          expect(result.afterSignOut).toEqual({ status: 302, location: '/login' });
          // A refusal returned to the form is not a fault: nothing logs it.
          expect(output).not.toContain('SSR request failed');
        },
      );
    });

    describe('a scaffolded full-stack project serves route edits in development', () => {
      // `deno task dev` runs Vite in-process. Before it existed, a route importing a
      // `@setu-ts` package answered 500 under Vite's dev SSR runner, which cannot
      // resolve a JSR import; and a package Vite loaded itself would have been a
      // second copy whose context keys matched nothing. This boots the generated
      // entry and edits a route while it runs.
      it(
        'renders through Vite, shares context keys, and serves an edit without a restart',
        { timeout: 900_000 },
        async () => {
          expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'full-stack'])).toBe(
            0,
          );
          const project = `${root}/shop`;
          await useWorkspacePackages(project);
          const installed = await denoRunRetry(project, ['install', '--allow-scripts']);
          expect(installed.code, installed.output).toBe(0);

          const manifest = JSON.parse(await nodeFs.readFile(`${project}/deno.json`, 'utf8')) as {
            tasks: Record<string, string>;
          };
          expect(manifest.tasks['dev']).toBe('deno task install && deno run -A --watch dev.ts');
          // `deno run` does not type-check, and the project's `check:app` does not
          // reach the entry, so check it here.
          const checked = await denoRunRetry(project, ['check', 'dev.ts']);
          expect(checked.code, checked.output).toBe(0);

          const port = await unusedPort();
          const vitePort = await unusedPort();
          // The task's own command after its install step, so the process killed
          // below is the server itself rather than a task runner wrapping it.
          const child = spawnProcess(denoBinary(), {
            args: ['run', '-A', 'dev.ts'],
            cwd: project,
            env: { PORT: String(port), VITE_PORT: String(vitePort) },
            stdout: 'piped',
            stderr: 'piped',
          });
          const origin = `http://127.0.0.1:${port}`;
          try {
            let served = false;
            for (let attempt = 0; attempt < 300 && !served; attempt++) {
              try {
                const response = await fetch(`${origin}/health`);
                await response.body?.cancel();
                served = response.ok;
              } catch {
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
            }
            expect(served).toBe(true);

            // The login loader reads the CSRF token populateLoadContext set under a
            // contextKeyFor() key: a second module copy would leave it at its default.
            const login = await fetch(`${origin}/login`);
            const page = await login.text();
            expect(login.status, page).toBe(200);
            expect(page).toMatch(/name="_csrf"\s+value="[^"]+"/);

            // A client module, through the application's port.
            const module = /"(\/__vite\/app\/root\.tsx[^"]*)"/.exec(page)?.[1];
            expect(module).toBeDefined();
            const client = await fetch(`${origin}${module}`);
            await client.body?.cancel();
            expect(client.status).toBe(200);
            expect(client.headers.get('content-type')).toContain('javascript');

            // A file from public/, which production serves from the client build.
            const icon = await fetch(`${origin}/favicon.svg`);
            expect(await icon.text()).toContain('<svg');
            expect(icon.status).toBe(200);
            expect(icon.headers.get('content-type')).toContain('image/svg+xml');

            const route = `${project}/app/routes/_auth/login.tsx`;
            const source = await nodeFs.readFile(route, 'utf8');
            expect(source).toContain("'Signing in…' : 'Sign in'");
            await nodeFs.writeFile(
              route,
              source.replace("…' : 'Sign in'", "…' : 'Sign in, edited'"),
            );
            let edited = '';
            for (let attempt = 0; attempt < 50 && !edited.includes('Sign in, edited'); attempt++) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              edited = await (await fetch(`${origin}/login`)).text();
            }
            expect(edited).toContain('Sign in, edited');

            // SIGINT runs the entry's shutdown, which stops the app and Vite and exits 0.
            child.kill('SIGINT');
            const stopped = await child.status;
            expect(stopped.code).toBe(0);
          } finally {
            try {
              child.kill('SIGKILL');
            } catch {
              // Already exited; its output is still drained below.
            }
            await child.status;
            await child.stdout!.cancel();
            await child.stderr!.cancel();
          }
        },
      );
    });

    describe('a scaffolded full-stack project bounds its render and reports a failed one', () => {
      // The one string this fixture's response carries that the scaffold's
      // own routes never render: the Suspense fallback the stuck boundary
      // keeps showing while its promise hangs. The stuck-route probes read
      // it from the full body, so the response they measure is proved to be
      // this fixture's and not a stale home render.
      const STUCK_MARKER = 'Loading…';

      // The route variants the three cases below swap in over the scaffold's
      // home route. Each keeps the generated import set intact: a loader that
      // stops reading the session must also stop importing the session module,
      // or the client build refuses the server-only import (measured).
      const STUCK_DEFERRED_ROUTE = `import { Await, Link, useLoaderData } from 'react-router';
import { Suspense } from 'react';

import { Card, CardContent } from '~/components/ui/card.tsx';

/** The loader under test: a promise that never settles, deferred. */
export function loader() {
  return { lazy: new Promise<never>(() => {}) };
}

export default function IndexRoute() {
  const { lazy } = useLoaderData<typeof loader>();
  return (
    <Card>
      <CardContent className="grid gap-4">
        <h1 className="text-2xl font-semibold">Welcome</h1>
        <Suspense fallback={<p>Loading…</p>}>
          <Await resolve={lazy}>{() => <p>never</p>}</Await>
        </Suspense>
        <p>
          <Link to="/products" className="font-medium underline underline-offset-4">
            Products
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
`;

      // The three render-error routes, each a standalone route file in the
      // open `_app` group (only `products` and `logout` export the sign-in
      // guard; the layout exports none). The dev case writes them before the
      // server spawns and drives each at its own path; the production case
      // builds them one at a time in place of the home route.
      //
      // MESSAGE_OF keys the drive labels to the error each route throws, so a
      // record can be tied to the route that produced it.
      const SUSPENSE_THROW_ROUTE = `import { Suspense } from 'react';

import { Card, CardContent } from '~/components/ui/card.tsx';

/** Throws after the shell has rendered, inside a Suspense boundary. */
async function Boom(): Promise<never> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  throw new Error('suspense boom');
}

export default function RenderSuspenseRoute() {
  return (
    <Card>
      <CardContent className="grid gap-4">
        <Suspense fallback={<p>Loading…</p>}>
          <Boom />
        </Suspense>
      </CardContent>
    </Card>
  );
}
`;

      const SHELL_THROW_ROUTE = `import { Card, CardContent } from '~/components/ui/card.tsx';

/** Throws before any boundary has rendered: the shell itself fails. */
function Boom(): never {
  throw new Error('shell boom');
}

export default function RenderShellRoute() {
  return (
    <Card>
      <CardContent className="grid gap-4">
        <Boom />
      </CardContent>
    </Card>
  );
}
`;

      // The route the entry's kept-error list exists for: the throw happens
      // INSIDE a Suspense boundary before the shell is ready, so React renders
      // the fallback and the render RESOLVES — React Router reports nothing.
      // Measured: the pre-fix entry logged zero lines for this route and the
      // fixed entry logs exactly one.
      const SYNC_SUSPENSE_THROW_ROUTE = `import { Suspense } from 'react';

import { Card, CardContent } from '~/components/ui/card.tsx';

/** Throws synchronously, inside a Suspense boundary, before the shell. */
function Boom(): never {
  throw new Error('sync suspense boom');
}

export default function RenderSyncSuspenseRoute() {
  return (
    <Card>
      <CardContent className="grid gap-4">
        <Suspense fallback={<p>Loading…</p>}>
          <Boom />
        </Suspense>
      </CardContent>
    </Card>
  );
}
`;

      /** The error text each drive label's route throws. */
      const MESSAGE_OF = {
        shell: 'shell boom',
        'sync-suspense': 'sync suspense boom',
        suspense: 'suspense boom',
      } as const;

      it(
        'a loader promise that never settles completes the response (V13-109)',
        { timeout: 900_000 },
        async () => {
          await withFullStackDevServer('bounded', STUCK_DEFERRED_ROUTE, async (origin) => {
            // Three attempts absorb a stale first module: until Vite serves
            // the edited route, the request completes fast with the
            // scaffold's own 200, which proves nothing about the bound.
            for (let attempt = 0; attempt < 3; attempt++) {
              const started = Date.now();
              const response = await fetch(`${origin}/`, {
                signal: AbortSignal.timeout(30_000),
              });
              // The WHOLE body, not just its headers: the bound is a property
              // of the STREAM's end, so the elapsed time only means something
              // once the body has been read. The marker proves the response
              // measured is this fixture's — a slow response that is not the
              // fixture cannot satisfy the bound.
              const body = await response.text();
              const elapsed = Date.now() - started;
              if (elapsed >= 4_500) {
                expect(body, `answered in ${elapsed}ms without the fixture's marker`).toContain(
                  STUCK_MARKER,
                );
                // §3.1: the render is bounded — the data stream stops at
                // streamTimeout (5 000 ms) and the render one second later, so
                // a stuck promise cannot hold the response past 6 s. The
                // ceiling sits well above that bound so Vite's transform of
                // the route, routing and the loader — all before the entry's
                // own signal starts — cannot fail a live request on a loaded
                // shard, while an UNBOUNDED render still hangs to the 30 s
                // fetch timeout and fails. The floor proves the stuck route
                // was live, not a fast stale module.
                expect(elapsed, `completed in ${elapsed}ms`).toBeLessThan(15_000);
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
            throw new Error('the edited stuck route never reached the server');
          });
        },
      );

      /**
       * Requests a URL until it answers 500 — on these routes any 200 would be
       * a module that does not throw, which proves nothing — or gives up.
       *
       * @param url - The URL to request
       * @returns Whether a failing (500) response was ever seen
       */
      async function requestUntilFailing(url: string): Promise<boolean> {
        for (let attempt = 0; attempt < 10; attempt++) {
          const response = await fetch(url, {
            signal: AbortSignal.timeout(30_000),
          });
          const body = await response.text();
          if (response.status === 200) {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            continue;
          }
          expect(response.status, body.slice(0, 300)).toBe(500);
          return true;
        }
        return false;
      }

      it(
        'a shell throw and a Suspense throw each report exactly once on the dev server (V13-108)',
        { timeout: 900_000 },
        async () => {
          const { output } = await withFullStackDevServer(
            'render-errors',
            '',
            async (origin, output) => {
              // Each route is its own file written before the server spawned,
              // so nothing here rewrites a loaded module: no reload wait, and
              // no stale module can answer for another route.
              const routes: readonly (readonly [path: string, message: string])[] = [
                ['/render-shell', MESSAGE_OF.shell],
                ['/render-sync-suspense', MESSAGE_OF['sync-suspense']],
                ['/render-suspense', MESSAGE_OF.suspense],
              ];
              for (const [path, message] of routes) {
                const failing = await requestUntilFailing(`${origin}${path}`);
                expect(failing, `${path} never answered 500`).toBe(true);
                // Wait for the record under test — THIS route's failure, by
                // its exact message: 'sync suspense boom' contains
                // 'suspense boom', so a substring wait here would return
                // before this route's own record flushed.
                for (
                  let waited = 0;
                  waited < 10_000 && !ssrErrorMessages(output()).includes(`Error: ${message}`);
                  waited += 50
                ) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
              }
            },
            {
              'app/routes/_app/render-shell.tsx': SHELL_THROW_ROUTE,
              'app/routes/_app/render-sync-suspense.tsx': SYNC_SUSPENSE_THROW_ROUTE,
              'app/routes/_app/render-suspense.tsx': SUSPENSE_THROW_ROUTE,
            },
          );
          // D2's dedupe rule: three failing requests (shell, Suspense before
          // the shell is ready, Suspense after it), one report each — the
          // pre-shell keep-and-flush must not double-log a rejecting render
          // that React Router reports itself.
          const reports = ssrReportsPerRequest(output);
          expect(reports.size, output.slice(-2_000)).toBe(3);
          for (const [requestId, count] of reports) {
            expect(count, `request ${requestId} reported ${count} times`).toBe(1);
          }
          // And each record names the error its own route threw — exactly, not
          // by substring: 'sync suspense boom' contains 'suspense boom'. A 500
          // from an unrelated fault would otherwise satisfy the counts.
          const messages = ssrErrorMessages(output);
          for (const message of Object.values(MESSAGE_OF)) {
            expect(
              messages.filter((record) => record === `Error: ${message}`),
              `${message}: ${output.slice(-2_000)}`,
            ).toHaveLength(1);
          }
        },
      );

      it(
        'a shell throw and a Suspense throw each report exactly once in the production build (V13-108)',
        { timeout: 900_000 },
        async () => {
          expect(
            await run(['new', 'render-errors', '--template', 'full-stack', '--runtime', 'node']),
          ).toBe(0);
          const project = `${root}/render-errors`;
          await nodeFs.writeFile(`${project}/app/routes/_app/_index.tsx`, SHELL_THROW_ROUTE);
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            const cases: readonly (readonly [label: string, route: string, message: string])[] = [
              ['shell', SHELL_THROW_ROUTE, MESSAGE_OF.shell],
              ['sync-suspense', SYNC_SUSPENSE_THROW_ROUTE, MESSAGE_OF['sync-suspense']],
              ['suspense', SUSPENSE_THROW_ROUTE, MESSAGE_OF.suspense],
            ];
            for (const [label, route, message] of cases) {
              await nodeFs.writeFile(`${project}/app/routes/_app/_index.tsx`, route);
              const built = await npmRun(project, 'build');
              expect(built.code, built.output).toBe(0);
              // NODE_ENV=production, like the M123 case: Vitest runs the drive
              // with NODE_ENV=test, and the generated preload keeps whatever it
              // finds, so the case must pass the environment it claims to test.
              const booted = await withNodeServer(
                project,
                async (origin, output) => {
                  const response = await fetch(`${origin}/`);
                  const body = await response.text();
                  expect(response.status, body.slice(0, 300)).toBe(500);
                  // Pino's destination writes asynchronously, and the server is
                  // SIGKILLed when this returns. Exactly two failing requests
                  // exist per boot — the fixture's readiness poll and this
                  // drive — so wait for BOTH records, not for the first one.
                  for (
                    let waited = 0;
                    waited < 10_000 && ssrReportsPerRequest(output()).size < 2;
                    waited += 50
                  ) {
                    await new Promise((resolve) => setTimeout(resolve, 50));
                  }
                  return output();
                },
                { NODE_ENV: 'production' },
              );
              // Exactly two failing requests, each reported exactly once, and
              // each record naming THIS route's error: a 500 from an unrelated
              // fault (a route module that fails to import, reported once by
              // React Router) would otherwise satisfy the counts.
              const reports = ssrReportsPerRequest(booted.result);
              expect(reports.size, `${label}: ${booted.result.slice(-2_000)}`).toBe(2);
              for (const [requestId, count] of reports) {
                expect(count, `${label}: request ${requestId} reported ${count} times`).toBe(1);
              }
              const messages = ssrErrorMessages(booted.result);
              expect(messages, `${label}: ${booted.result.slice(-2_000)}`).toHaveLength(2);
              const expectedError = `Error: ${message}`;
              for (const record of messages) {
                expect(record, `${label} record names the wrong error`).toBe(expectedError);
              }
            }
          } finally {
            await overlay.close();
          }
        },
      );

      it(
        'a client that aborts mid-render is not a fault and the request log records 499 (V13-110)',
        { timeout: 900_000 },
        async () => {
          const { output } = await withFullStackDevServer(
            'client-abort',
            STUCK_DEFERRED_ROUTE,
            async (origin, output) => {
              // Prove the stuck route is live BEFORE the abort: one
              // non-aborted request whose elapsed time matches the bound.
              // Without this, a stale home render still pending at the abort
              // would reject the same way, and the case could pass without the
              // stuck route ever being served. The probe's own timeout abort IS
              // logged — it is not the client leaving — which is what makes the
              // aborted-request attribution below mean something.
              let live = false;
              for (let attempt = 0; attempt < 3 && !live; attempt++) {
                const started = Date.now();
                const response = await fetch(`${origin}/`, {
                  signal: AbortSignal.timeout(30_000),
                });
                // The whole body under the same deadline: the bound is a
                // property of the stream's end, elapsed is taken after the
                // body is read, and the marker proves the response is this
                // fixture's.
                const body = await response.text();
                const elapsed = Date.now() - started;
                if (elapsed >= 4_500 && body.includes(STUCK_MARKER)) live = true;
                else await new Promise((resolve) => setTimeout(resolve, 1_000));
              }
              expect(live, 'the stuck route never reached the dev server').toBe(true);
              // Abort while the render is still suspended on the loader.
              const abort = new AbortController();
              const pending = fetch(`${origin}/`, { signal: abort.signal });
              setTimeout(() => abort.abort(new Error('the client left')), 800);
              await expect(pending).rejects.toThrow('the client left');
              // Pino's destination writes asynchronously, and the server is
              // SIGKILLed when this returns: wait (bounded) for the COMPLETE
              // 499 record — a substring on output still arriving can settle
              // on a record whose newline has not been written yet, and the
              // record under test must parse with `aborted: true` before the
              // server stops.
              for (let waited = 0; waited < 10_000; waited += 50) {
                if (
                  completedRecords(output()).some(
                    (record) => record['status'] === 499 && record['aborted'] === true,
                  )
                ) {
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
            },
          );
          // The aborted request is logged 499 with `aborted: true` — the
          // kernel's rule — and its request id is NOT among the `SSR request
          // failed` records. With or without the entry's onError guard,
          // handleError skips an aborted request through its own signal check,
          // so this is an integration check of the two rules together: the
          // regression it catches is an abort reported as a fault or served
          // status, not the guard alone. Only newline-terminated lines are
          // parsed — the same complete-line rule `ssrRecords` applies — so a
          // record still arriving split across chunks cannot fail the parse.
          const completed = completedRecords(output);
          const abortedRecords = completed.filter(
            (record) => record['status'] === 499 && record['aborted'] === true,
          );
          expect(abortedRecords, output.slice(-2_000)).toHaveLength(1);
          const abortedId = abortedRecords[0]!['requestId'];
          for (const faultId of ssrReportsPerRequest(output).keys()) {
            expect(faultId, output.slice(-2_000)).not.toBe(abortedId);
          }
        },
      );
    });

    /** M123: these assertions require built and booted output, rather than template text. */
    describe('styled scaffolds (M123)', () => {
      for (const [target, template] of [
        ['node', 'rest'],
        ['bun', 'rest'],
        ['deno', 'rest'],
        ['node', 'class-based'],
      ] as const) {
        it(
          `builds and serves add view on ${target} ${template}`,
          { timeout: 900_000 },
          async () => {
            expect(await run(['new', 'shop', '--runtime', target, '--template', template])).toBe(0);
            const project = `${root}/shop`;
            expect(await run(['add', 'view', '--dir', project])).toBe(0);
            const formatted =
              target === 'deno'
                ? await denoRun(project, ['fmt', '--check'])
                : await prettierCheck(project);
            expect(formatted.code, formatted.output).toBe(0);
            const overlay = await startOverlay();
            const execute = (args: string[]) =>
              runIn(project, target === 'node' ? 'npm' : target, args, overlay);
            const boot = (drive: (origin: string) => Promise<void>) =>
              target === 'deno'
                ? withGeneratedServer(project, drive)
                : withNodeServer(project, drive);
            try {
              const install = await execute(['install']);
              expect(install.code, install.output).toBe(0);
              const built = await execute([target === 'deno' ? 'task' : 'run', 'build']);
              expect(built.code, built.output).toBe(0);
              const checked = await execute([target === 'deno' ? 'task' : 'run', 'check']);
              expect(checked.code, checked.output).toBe(0);
              // The normal check reaches routes through setu.config.ts; assert the JSX path explicitly too.
              if (target === 'deno') {
                const views = await execute([
                  'check',
                  'src/views/home.tsx',
                  'src/views/layout.tsx',
                  'src/controllers/views.controller.ts',
                ]);
                expect(views.code, views.output).toBe(0);
              }
              await boot(async (origin) => {
                const page = await fetch(`${origin}/ui`);
                expect(page.status).toBe(200);
                const html = await page.text();
                expect(html).toContain('data-shell="frame"');
                expect(html).toContain('/assets/app.css');
                const css = await fetch(`${origin}/assets/app.css`);
                expect(css.status).toBe(200);
                expect(css.headers.get('content-type')).toContain('text/css');
                expect(await css.text()).toContain('.h-dvh');
              });
            } finally {
              await overlay.close();
            }
          },
        );
      }
      for (const target of ['node', 'bun', 'deno', 'cloudflare-workers'] as const) {
        it(`builds full-stack token and shell CSS on ${target}`, { timeout: 900_000 }, async () => {
          expect(
            await run(['new', 'shop', '--runtime', target, '--template', 'full-stack', '--agents']),
          ).toBe(0);
          const project = `${root}/shop`;
          const formatted =
            target === 'deno'
              ? await denoRun(project, ['fmt', '--check'])
              : await prettierCheck(project);
          expect(formatted.code, formatted.output).toBe(0);
          const overlay = await startOverlay();
          const executable = target === 'node' || target === 'cloudflare-workers' ? 'npm' : target;
          try {
            const install = await runIn(
              project,
              executable,
              target === 'deno' ? ['task', 'install'] : ['install'],
              overlay,
            );
            expect(install.code, install.output).toBe(0);
            const built = await runIn(
              project,
              executable,
              [target === 'deno' ? 'task' : 'run', 'build'],
              overlay,
            );
            expect(built.code, built.output).toBe(0);
            if (target === 'node') {
              await nodeFs.mkdir(`${project}/.tmp`, { recursive: true });
              await nodeFs.writeFile(
                `${project}/.tmp/cn-probe.ts`,
                "import { cn } from 'cn';\nconsole.log(cn('p-2', false, 'p-6'));\n",
              );
              const merged = await runIn(project, 'node', ['--import', 'tsx', '.tmp/cn-probe.ts']);
              expect(merged.code, merged.output).toBe(0);
              expect(merged.output.trim()).toBe('p-6');
              const served = await withNodeServer(
                project,
                async (origin) => {
                  const response = await fetch(origin);
                  expect(response.status).toBe(200);
                  await response.text();
                },
                { NODE_ENV: 'production' },
              );
              expect(served.output).not.toMatch(/development build/i);
            }
            const assets = `${project}/build/client/assets`;
            const css = (
              await Promise.all(
                (await nodeFs.readdir(assets))
                  .filter((name) => name.endsWith('.css'))
                  .map((name) => nodeFs.readFile(`${assets}/${name}`, 'utf8')),
              )
            ).join('\n');
            expect(css).toContain('.h-dvh');
            expect(css).toContain('--primary:');
          } finally {
            await overlay.close();
          }
        });
      }
    });

    describe('a full-stack Node project on SQLite writes the database files and runs a row', () => {
      const hasNpm = spawnSync('npm', ['--version']).status === 0;
      const noNpm = !hasNpm && process.env['CI'] !== 'true';

      /** The empty-schema boot: /health answers with the registration wired. */
      const BOOT_PROBE = [
        "import { createTestApp } from '@setu-ts/testing';",
        "import { createApp } from '../setu.config.ts';",
        '',
        'const app = await createApp();',
        'const test = await createTestApp({ app });',
        'try {',
        "  const response = await test.inject({ method: 'GET', url: '/health' });",
        '  if (response.statusCode !== 200) {',
        "    throw new Error('expected /health 200, got ' + String(response.statusCode));",
        '  }',
        "  console.log('empty-schema boot answers /health');",
        '} finally {',
        '  await test.stop();',
        '}',
        '',
      ].join('\n');

      /** The row round trip: getRepository writes through and reads back. */
      const ROW_PROBE = [
        "import { CAPABILITIES } from '@setu-ts/common';",
        "import type { IDatabaseService } from '@setu-ts/database-plugin';",
        "import { createTestApp } from '@setu-ts/testing';",
        "import { createApp } from '../setu.config.ts';",
        '',
        'const app = await createApp();',
        'const test = await createTestApp({ app });',
        'try {',
        '  const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);',
        "  const notes = database.getRepository<Record<string, unknown>, string>('Note');",
        "  const saved = await notes.create({ id: 'n1', title: 'first' });",
        "  const found = await notes.findById('n1');",
        "  if (found === null || (found as { title: string }).title !== 'first') {",
        "    throw new Error('the row did not read back');",
        '  }',
        "  console.log('drizzle row round-trips: ' + String((saved as { id: string }).id));",
        '} finally {',
        '  await test.stop();',
        '}',
        '',
      ].join('\n');

      it(
        'add database --type drizzle passes the gates, migrates, and getRepository writes and reads back',
        { skip: noNpm, timeout: 900_000 },
        async () => {
          expect(await run(['new', 'shop', '--template', 'full-stack', '--runtime', 'node'])).toBe(
            0,
          );
          const project = `${root}/shop`;
          expect(
            await run([
              'add',
              'database',
              '--type',
              'drizzle',
              '--dialect',
              'sqlite',
              '--dir',
              project,
            ]),
          ).toBe(0);
          // The files the command wrote, and the registration beside them.
          const config = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');
          expect(config).toContain("database: { type: 'drizzle', options: databaseOptions() }");
          expect(config).toContain("import { databaseOptions } from './src/database/client.ts';");
          const client = await nodeFs.readFile(`${project}/src/database/client.ts`, 'utf8');
          expect(client).toContain('@libsql/client');
          await nodeFs.mkdir(`${project}/.tmp`, { recursive: true });
          await nodeFs.writeFile(`${project}/.tmp/boot-empty.ts`, BOOT_PROBE);
          await nodeFs.writeFile(`${project}/.tmp/row-roundtrip.ts`, ROW_PROBE);

          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            const formatted = await prettierCheck(project);
            expect(formatted.code, formatted.output).toBe(0);
            const linted = await npmRun(project, 'lint');
            expect(linted.code, linted.output).toBe(0);
            const checked = await npmRun(project, 'check');
            expect(checked.code, checked.output).toBe(0);
            expect(await run(['check', '--strict', '--dir', project])).toBe(0);

            // The empty schema boots: /health answers through the wired
            // registration, and stop() ends the process the probe runs in.
            const booted = await runIn(
              project,
              'node',
              ['--import', 'tsx', '.tmp/boot-empty.ts'],
              overlay,
              {
                DATABASE_URL: 'file:./local.db',
              },
            );
            expect(booted.code, booted.output).toBe(0);
            expect(booted.output).toContain('empty-schema boot answers /health');

            // A table joins the schema under its export name; drizzle-kit
            // generates and applies its migration; the repository writes and
            // reads the row back; stop() ends the process.
            await nodeFs.writeFile(
              `${project}/src/database/schema.ts`,
              [
                "import { sqliteTable, text } from 'drizzle-orm/sqlite-core';",
                '',
                "export const Note = sqliteTable('notes', {",
                "  id: text('id').primaryKey(),",
                "  title: text('title').notNull(),",
                '});',
                '',
              ].join('\n'),
            );
            const generated = await npmRun(project, 'db:generate');
            expect(generated.code, generated.output).toBe(0);
            const migrated = await npmRun(project, 'db:migrate');
            expect(migrated.code, migrated.output).toBe(0);
            const proved = await runIn(
              project,
              'node',
              ['--import', 'tsx', '.tmp/row-roundtrip.ts'],
              overlay,
              { DATABASE_URL: 'file:./local.db' },
            );
            expect(proved.code, proved.output).toBe(0);
            expect(proved.output).toContain('drizzle row round-trips: n1');
          } finally {
            await overlay.close();
          }
        },
      );
    });
  }
  if (part === 4) {
    describe('an adopted member starts, lints and formats clean', () => {
      const hasNpm = spawnSync('npm', ['--version']).status === 0;
      const noNpm = !hasNpm && process.env['CI'] !== 'true';
      /** Every template `setu adopt` accepts: the four templates and the template-less host. */
      const TEMPLATES: readonly (readonly [label: string, args: readonly string[]])[] = [
        ['rest', ['--template', 'rest']],
        ['microservice', ['--template', 'microservice']],
        ['full-stack', ['--template', 'full-stack']],
        ['class-based', ['--template', 'class-based']],
        ['template-less', []],
      ];

      for (const [label, args] of TEMPLATES) {
        it(
          `adopts a ${label} project and runs the member's start, health, lint and format:check`,
          { skip: noNpm, timeout: 900_000 },
          async () => {
            expect(await run(['new', 'svc', '--runtime', 'node', ...args])).toBe(0);
            const project = `${root}/svc`;
            const port = await unusedPort();
            // The adopted member binds the manifest port (SERVICE_PORT), not PORT.
            expect(await run(['adopt', '--dir', project, '--port', String(port)])).toBe(0);
            const member = `${project}/apps/svc`;

            const overlay = await startOverlay();
            try {
              const installed = await npmInstall(project, overlay);
              expect(installed.code, installed.output).toBe(0);
              const built = await npmRun(member, 'build');
              expect(built.code, built.output).toBe(0);

              const pollPath = label === 'template-less' ? '/' : '/health';
              await withAdoptedMember(
                member,
                port,
                async (origin) => {
                  // The template-less host registers only the runtime plugin, so it
                  // serves no /health — its advertised path is `/`. Every other host
                  // wires HealthPlugin and answers /health with the per-check map.
                  const path = label === 'template-less' ? '/' : '/health';
                  const response = await fetch(`${origin}${path}`);
                  const body = await response.text();
                  expect(response.status, body).toBe(200);
                  if (label === 'template-less') {
                    expect(body).toContain('Hello, World!');
                  } else {
                    expect(body).toContain('"status":"up"');
                  }
                  if (label === 'full-stack') {
                    // Served from `public/`, which moved with the member.
                    const icon = await fetch(`${origin}/favicon.svg`);
                    const svg = await icon.text();
                    expect(icon.status, svg).toBe(200);
                    expect(svg).toContain('<svg');
                  }
                },
                pollPath,
              );

              const linted = await npmRun(member, 'lint');
              expect(linted.code, linted.output).toBe(0);
              const formatted = await npmRun(member, 'format:check');
              expect(formatted.code, formatted.output).toBe(0);
            } finally {
              await overlay.close();
            }
          },
        );
      }
    });

    describe('an adopted member wires its config through the printed lines', () => {
      const hasNpm = spawnSync('npm', ['--version']).status === 0;
      const noNpm = !hasNpm && process.env['CI'] !== 'true';

      it(
        'adopts a microservice, applies the printed lines, then broker redis and add messaging wire',
        { skip: noNpm, timeout: 900_000 },
        async () => {
          expect(await run(['new', 'svc', '--runtime', 'node', '--template', 'microservice'])).toBe(
            0,
          );
          const project = `${root}/svc`;
          const port = await unusedPort();
          const adoptOutput: string[] = [];
          const adopted = await runCli(['adopt', '--dir', project, '--port', String(port)], {
            fs,
            cwd: root,
            now: () => runtime.now(),
            log: (line) => adoptOutput.push(line),
            error: (line) => adoptOutput.push(line),
          });
          expect(adopted, adoptOutput.join('\n')).toBe(0);

          // The printed lines under "Add to …; a broker or RPC switch refuses until …": two-space
          // indent, the import first, then the per-call shapes. A dry-run or success log
          // must carry the import and at least three of them; a member rendered without
          // them fails the refusal, never the CLI.
          const printed = adoptOutput
            .filter((line) => line.startsWith('  ') && !line.startsWith('    '))
            .map((line) => line.slice(2));
          const importLines = printed.filter((line) => line.startsWith('import '));
          expect(importLines).toHaveLength(2);
          // Every call-site edit applied below must be one adopt printed: a user
          // follows the output, so an edit it stops printing must fail here.
          expect(printed, adoptOutput.join('\n')).toEqual(
            expect.arrayContaining([
              'RuntimePlugin({ ...runtimeOptions(), <its existing options> }),',
              'MessagingPlugin(messagingOptions()),',
              'QueuePlugin({ processors: [...QUEUE_PROCESSORS], ...queueOptions() }),',
              '...transportPlugins(),  // in the plugins array',
              'ServiceDiscoveryPlugin(discoveryOptions()),',
            ]),
          );

          const member = `${project}/apps/svc`;
          const configPath = `${member}/setu.config.ts`;
          let config = await nodeFs.readFile(configPath, 'utf8');
          const anchor = config.lastIndexOf('import { errorHandler }');
          expect(anchor).toBeGreaterThan(-1);
          config = config.slice(0, anchor) + `${importLines.join('\n')}\n` + config.slice(anchor);
          config = config.replace(
            '      RuntimePlugin({ maxBodyBytes: 1_048_576 }),',
            '      RuntimePlugin({ ...runtimeOptions(), maxBodyBytes: 1_048_576 }),',
          );
          config = config.replace(
            '      MessagingPlugin(),',
            '      MessagingPlugin(messagingOptions()),',
          );
          config = config.replace(
            '      QueuePlugin({ processors: [...QUEUE_PROCESSORS] }),',
            '      QueuePlugin({ processors: [...QUEUE_PROCESSORS], ...queueOptions() }),',
          );
          config = config.replace(
            '      ...GENERATED_PLUGINS,',
            '      ...transportPlugins(),  // in the plugins array\n      ...GENERATED_PLUGINS,',
          );
          config = config.replace(
            "ServiceDiscoveryPlugin({ provider: 'static', services: {} })",
            'ServiceDiscoveryPlugin(discoveryOptions())',
          );
          expect(
            config,
            'the surgery must change the config, or it is not the printed edit',
          ).not.toBe(await nodeFs.readFile(configPath, 'utf8'));
          await nodeFs.writeFile(configPath, config);

          expect(
            await run(['workspace', 'broker', 'redis', '--dir', project]),
            'workspace broker redis must exit 0 on the edited config',
          ).toBe(0);

          const addOutput: string[] = [];
          const added = await runCli(['add', 'messaging', '--dir', member], {
            fs,
            cwd: root,
            now: () => runtime.now(),
            log: (line) => addOutput.push(line),
            error: (line) => addOutput.push(line),
          });
          expect(added, addOutput.join('\n')).toBe(0);
          expect(addOutput.join('\n')).not.toContain('W006');

          const checkOutput: string[] = [];
          const checked = await runCli(['check', '--dir', member], {
            fs,
            cwd: root,
            now: () => runtime.now(),
            log: (line) => checkOutput.push(line),
            error: (line) => checkOutput.push(line),
          });
          expect(checked, checkOutput.join('\n')).toBe(0);
          expect(checkOutput.join('\n')).not.toContain('W006');
          expect(checkOutput.join('\n')).not.toContain('W009');

          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            const built = await npmRun(member, 'build');
            expect(built.code, built.output).toBe(0);
            await withAdoptedMember(member, port, async (origin) => {
              const response = await fetch(`${origin}/health`);
              const body = await response.text();
              expect(response.status, body).toBe(200);
              expect(body).toContain('"status":"up"');
            });
          } finally {
            await overlay.close();
          }
        },
      );
    });

    describe('a full-stack gRPC member answers a Connect call at the root', () => {
      const hasNpm = spawnSync('npm', ['--version']).status === 0;
      const noNpm = !hasNpm && process.env['CI'] !== 'true';

      it(
        'serves the health Connect route without a CSRF token while a form POST without one is still 403',
        { skip: noNpm, timeout: 900_000 },
        async () => {
          const port = await unusedPort();
          expect(
            await run(['new', 'shop', '--workspace', '--runtime', 'node', '--port', String(port)]),
          ).toBe(0);
          expect(
            await run([
              'g',
              'app',
              'billing',
              '--template',
              'full-stack',
              '--rpc',
              'grpc',
              '--logger',
              'console',
              '--dir',
              `${root}/shop`,
            ]),
          ).toBe(0);
          const workspace = `${root}/shop`;
          const member = `${workspace}/apps/billing`;

          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(workspace, overlay);
            expect(installed.code, installed.output).toBe(0);
            const built = await npmRun(member, 'build');
            expect(built.code, built.output).toBe(0);

            await withAdoptedMember(member, port, async (origin) => {
              const connect = await fetch(`${origin}/grpc.health.v1.Health/Check`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
              });
              const connectBody = await connect.text();
              expect(connect.status, connectBody).toBe(200);

              // A form POST without a CSRF token is still verified — at `/` and at
              // a page route shaped like the member's own proto package but not the
              // member's. Only the health path and the member's own
              // proto package are excluded.
              for (const path of ['/', '/a.b/c']) {
                const form = await fetch(`${origin}${path}`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/x-www-form-urlencoded' },
                  body: 'x=1',
                });
                const body = await form.text();
                expect(form.status, `${path} returned ${form.status}: ${body.slice(0, 200)}`).toBe(
                  403,
                );
              }
            });
          } finally {
            await overlay.close();
          }
        },
      );
    });

    describe('a full-stack production build carries bounded source maps', () => {
      /** The route under test: its loader throws before anything renders. */
      const THROWING_LOADER_ROUTE = `import { Card, CardContent } from '~/components/ui/card.tsx';

/** The loader under test. */
export function loader() {
  throw new Error('loader boom');
}

export default function IndexRoute() {
  return (
    <Card>
      <CardContent className="grid gap-4">
        <h1 className="text-2xl font-semibold">Welcome</h1>
      </CardContent>
    </Card>
  );
}
`;

      it(
        'the stack names the route file, the map carries no source text, and one switch turns maps off (V13-55)',
        { timeout: 900_000 },
        async () => {
          expect(
            await run(['new', 'portal', '--template', 'full-stack', '--runtime', 'node']),
          ).toBe(0);
          const project = `${root}/portal`;
          await nodeFs.writeFile(`${project}/app/routes/_app/_index.tsx`, THROWING_LOADER_ROUTE);
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            // The "on" leg: SETU_SOURCE_MAPS is cleared from the environment,
            // so a developer or CI shell exporting the documented switch
            // cannot turn this build into the off leg.
            const built = await runIn(project, 'npm', ['run', '--silent', 'build'], undefined, {
              SETU_SOURCE_MAPS: undefined,
            });
            expect(built.code, built.output).toBe(0);
            // D3: the map names files and lines, never source text.
            const map = JSON.parse(
              await nodeFs.readFile(`${project}/dist/main.js.map`, 'utf8'),
            ) as { sources?: readonly string[]; sourcesContent?: unknown };
            expect(map.sourcesContent, 'the map must carry no source text').toBeUndefined();
            expect(
              map.sources?.some((source) => source.includes('app/routes/_app/_index.tsx')),
              JSON.stringify(map.sources?.slice(0, 5)),
            ).toBe(true);

            // Production start is `node dist/main.js` with --enable-source-maps:
            // the logged stack must name the route file, not the bundle. The
            // fixture's readiness poll also fails a request before the drive's
            // own, so the dedupe rule is asserted per failing request: each
            // request id the logger carries must appear exactly once. The
            // server runs with NODE_ENV=production, like every built-output
            // case here (Vitest drives its children with NODE_ENV=test).
            const booted = await withNodeServer(
              project,
              async (origin, output) => {
                const response = await fetch(`${origin}/`);
                await response.body?.cancel();
                expect(response.status).toBe(500);
                // Pino's destination writes asynchronously, and the server is
                // SIGKILLed when this returns. Exactly two failing requests
                // exist per boot — the fixture's readiness poll and this
                // drive — so wait for BOTH records, not for the first one.
                for (
                  let waited = 0;
                  waited < 10_000 && ssrReportsPerRequest(output()).size < 2;
                  waited += 50
                ) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
                return output();
              },
              { NODE_ENV: 'production' },
            );
            expectEachReportedOnce(booted.result, 'the throwing loader');
            // Both records — the poll's and the drive's — carry the throwing
            // route's file; ssrRecords reads only complete JSON records.
            const records = ssrRecords(booted.result);
            expect(records, booted.result.slice(-2_000)).toHaveLength(2);
            for (const record of records) {
              expect(record.stack, booted.result.slice(-2_000)).toContain(
                'app/routes/_app/_index.tsx',
              );
            }

            // The one switch, off: both builds leave no map, and the stale ones
            // from the build above are removed rather than left naming old code.
            const stripped = await runIn(project, 'npm', ['run', '--silent', 'build'], undefined, {
              SETU_SOURCE_MAPS: 'off',
            });
            expect(stripped.code, stripped.output).toBe(0);
            for (const dir of ['dist', 'build/server']) {
              const maps = (await nodeFs.readdir(`${project}/${dir}`)).filter((name) =>
                name.endsWith('.map'),
              );
              expect(maps, dir).toEqual([]);
            }
          } finally {
            await overlay.close();
          }
        },
      );

      it(
        'a cookie is set only where one is needed, and signed-in pages answer private, no-store (V13-111, V13-20)',
        { timeout: 900_000 },
        async () => {
          expect(
            await run(['new', 'portal', '--template', 'full-stack', '--runtime', 'node']),
          ).toBe(0);
          const project = `${root}/portal`;
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            const built = await npmRun(project, 'build');
            expect(built.code, built.output).toBe(0);
            // NODE_ENV=production, like the M123 case: Vitest drives its
            // children with NODE_ENV=test and the generated preload keeps
            // whatever it finds.
            const booted = await withNodeServer(
              project,
              async (origin) => {
                const get = (path: string, cookie?: string) =>
                  fetch(`${origin}${path}`, {
                    redirect: 'manual',
                    ...(cookie === undefined ? {} : { headers: { cookie } }),
                  });
                const landing = await get('/');
                await landing.body?.cancel();
                const loginPage = await get('/login');
                // A RegExp from a string: a regex literal carrying quotes is one
                // odd quote pair more than the manifest scanner's string masker
                // can pair up (npm-specifier-audit does not model regex literals).
                const token =
                  new RegExp('name="_csrf"\\s+value="([^"]+)"').exec(await loginPage.text())?.[1] ??
                  '';
                const submitted = await fetch(`${origin}/login`, {
                  method: 'POST',
                  redirect: 'manual',
                  headers: {
                    cookie: cookiesOf(loginPage),
                    'content-type': 'application/x-www-form-urlencoded',
                  },
                  body: new URLSearchParams({
                    _csrf: token,
                    email: 'ada@example.com',
                    password: 'x',
                  }),
                });
                await submitted.body?.cancel();
                const cookie = cookiesOf(submitted) || cookiesOf(loginPage);
                const page = await get('/products', cookie);
                const pageBody = await page.text();
                const data = await get('/products.data', cookie);
                await data.body?.cancel();
                const favicon = await get('/favicon.svg');
                await favicon.body?.cancel();
                const missing = await get('/missing.png');
                await missing.body?.cancel();
                return {
                  landing: { status: landing.status, cookies: cookiesOf(landing) },
                  submitted: submitted.status,
                  page: { status: page.status, cacheControl: page.headers.get('cache-control') },
                  data: { status: data.status, cacheControl: data.headers.get('cache-control') },
                  favicon: { status: favicon.status, cookies: cookiesOf(favicon) },
                  missing: { status: missing.status, cookies: cookiesOf(missing) },
                  signedIn: pageBody.includes('Signed in as'),
                };
              },
              { NODE_ENV: 'production' },
            );
            // V13-20's half: the CSRF token is read on demand, so an anonymous
            // request that renders no form marks no cookie.
            expect(booted.result.landing, booted.output).toEqual({ status: 200, cookies: '' });
            expect(booted.result.submitted, booted.output).toBe(302);
            // Signed in, the products loader reads the session the middleware
            // resolved — the same proof the existing route-middleware case makes.
            expect(booted.result.page.status, booted.output).toBe(200);
            expect(booted.result.signedIn, booted.output).toBe(true);
            // M143a X2: a signed-in page and its single-fetch data answer are
            // per-visitor — `private, no-store` on both.
            expect(booted.result.page.cacheControl, booted.output).toBe('private, no-store');
            expect(booted.result.data.status, booted.output).toBe(200);
            expect(booted.result.data.cacheControl, booted.output).toBe('private, no-store');
            // The icon is a static asset: served, and nobody gets a cookie for it.
            expect(booted.result.favicon, booted.output).toEqual({ status: 200, cookies: '' });
            // A miss is a 404, and sets no cookie either.
            expect(booted.result.missing, booted.output).toEqual({ status: 404, cookies: '' });
          } finally {
            await overlay.close();
          }
        },
      );
    });

    describe('the generated socket entry handles SIGHUP and cancels a held start', () => {
      it(
        'exits 0 through the shutdown path on SIGHUP after start (V13-12)',
        { timeout: 900_000 },
        async () => {
          expect(await run(['new', 'signalled', '--template', 'rest', '--runtime', 'node'])).toBe(
            0,
          );
          const project = `${root}/signalled`;
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            const built = await npmRun(project, 'build');
            expect(built.code, built.output).toBe(0);
            // `node dist/main.js` is the container's command: the application is
            // the direct child, so SIGHUP reaches its own listener (npm would
            // describe npm, and tsx relays only SIGINT and SIGTERM).
            const origin = `http://127.0.0.1:${await unusedPort()}`;
            const entry = spawnGrouped('node', ['dist/main.js'], project, {
              PORT: new URL(origin).port,
            });
            // waitForUrl resolves only once the entry answered; every other exit
            // is a throw, and the throw's path kills the detached group first —
            // a deadline that fires must not leave `node dist/main.js` bound to
            // its port. (A bare try/finally would kill the live entry on the
            // success path too, before SIGHUP could reach it, so the kill sits
            // in the catch and the error propagates.)
            try {
              await waitForUrl(`${origin}/`, 600, entry);
            } catch (error) {
              entry.signal('SIGKILL');
              throw error;
            }
            entry.signal('SIGHUP');
            const watchdog = setTimeout(() => entry.signal('SIGKILL'), 20_000);
            const ended = await entry.status;
            clearTimeout(watchdog);
            entry.signal('SIGKILL');
            // Death by signal is what an unhandled SIGHUP looks like; a clean
            // exit through app.stop() is what the generated loop must do.
            expect(ended.signal, entry.output()).toBeNull();
            expect(ended.code, entry.output()).toBe(0);
            expect(entry.output()).toContain('Server stopping');
            expect(entry.output()).not.toContain('Startup cancelled');
          } finally {
            await overlay.close();
          }
        },
      );

      it(
        'SIGTERM during a start a plugin holds open cancels the start and exits 0 (V13-26)',
        { timeout: 900_000 },
        async () => {
          expect(await run(['new', 'held', '--template', 'rest', '--runtime', 'node'])).toBe(0);
          const project = `${root}/held`;
          const configPath = `${project}/setu.config.ts`;
          const config = await nodeFs.readFile(configPath, 'utf8');
          const anchor = '    plugins: [';
          expect(config).toContain(anchor);
          // Hold app.start() open the way a plugin connecting to a slow
          // service would: the registration never resolves, over an interval
          // that keeps the event loop alive. The generated loop is installed
          // BEFORE app.start() (that is the point of the fix), so a stop
          // signal can cancel the start instead of draining a finished one.
          const wired = config.replace(
            anchor,
            `${anchor}
      {
        name: 'never-ready-probe',
        version: '0.0.0',
        async register() {
          console.log('PROBE never-ready registering');
          await new Promise<void>(() => {
            const hold = setInterval(() => {}, 1_000);
            void hold;
          });
        },
      },`,
          );
          expect(wired, 'the surgery must change the config').not.toBe(config);
          await nodeFs.writeFile(configPath, wired);
          const overlay = await startOverlay();
          try {
            const installed = await npmInstall(project, overlay);
            expect(installed.code, installed.output).toBe(0);
            const origin = `http://127.0.0.1:${await unusedPort()}`;
            const entry = spawnGrouped('node', ['--import', 'tsx', 'main.ts'], project, {
              PORT: new URL(origin).port,
            });
            // Wait until the plugin is mid-registration, then stop the start.
            const probeSeen = await (async (): Promise<boolean> => {
              for (let attempt = 0; attempt < 600; attempt++) {
                if (entry.output().includes('PROBE never-ready registering')) return true;
                const settled = await Promise.race([
                  entry.status.then(() => true),
                  new Promise((resolve) => setTimeout(() => resolve(false), 100)),
                ]);
                if (settled) return false;
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
              return false;
            })();
            if (!probeSeen) {
              entry.signal('SIGKILL');
              await entry.status;
              throw new Error(`the held plugin never began registering:\n${entry.output()}`);
            }
            entry.signal('SIGTERM');
            const watchdog = setTimeout(() => entry.signal('SIGKILL'), 20_000);
            const ended = await entry.status;
            clearTimeout(watchdog);
            entry.signal('SIGKILL');
            // The stop-signal catch treats the cancelled start as a clean stop.
            expect(ended.code, entry.output()).toBe(0);
            expect(entry.output()).toContain('Startup cancelled by a stop signal.');
            expect(entry.output()).not.toContain('Startup failed');
          } finally {
            await overlay.close();
          }
        },
      );
    });

    /**
     * `setu check` on scaffolded projects: the gate fails the mis-wirings it used to
     * pass and passes the correct applications it used to fail. Each row edits a
     * stock scaffold, runs the check, and where the defect is a runtime failure,
     * proves it at runtime too, so a check that cries wolf would show here.
     */
    describe('setu check on scaffolded projects', () => {
      /** Runs `setu check` (and sync) in-process, keeping what it printed. */
      async function cli(args: readonly string[]): Promise<{ code: number; text: string }> {
        const lines: string[] = [];
        const code = await runCli(args, {
          fs,
          cwd: root,
          now: () => runtime.now(),
          log: (line) => lines.push(line),
          error: (line) => lines.push(line),
        });
        return { code, text: lines.join('\n') };
      }
      const edit = async (path: string, change: (text: string) => string): Promise<void> =>
        nodeFs.writeFile(path, change(await nodeFs.readFile(path, 'utf8')));

      it('refuses a non-ASCII project name and suggests the accent-free one', async () => {
        const refused = await cli(['new', 'café', '--runtime', 'node', '--template', 'rest']);
        expect(refused.code).toBe(2);
        expect(refused.text).toContain(' `é` is not ASCII; try `cafe`.');
      });

      it('V13-14 a module update applies a field added to its schema', async () => {
        expect(await run(['new', '--runtime', 'node', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        expect(await run(['g', 'module', 'orders', '--dir', project])).toBe(0);
        await edit(`${project}/src/modules/orders/orders.schemas.ts`, (text) => {
          const field = '.object({ name: z.string().min(1).max(200) })';
          expect(text).toContain(field);
          return text.replace(
            field,
            '.object({ name: z.string().min(1).max(200), price: z.number() })',
          );
        });
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const built = await npmRun(project, 'build');
          expect(built.code, built.output).toBe(0);
          const booted = await withNodeServer(project, async (origin) => {
            const created = await fetch(`${origin}/orders`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: 'a', price: 1 }),
            });
            const record: { id: string } = await created.json();
            const patched = await fetch(`${origin}/orders/${record.id}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ price: 2 }),
            });
            const updated: { price: number; name: string } = await patched.json();
            const read = await fetch(`${origin}/orders/${record.id}`);
            const reread: { price: number; name: string } = await read.json();
            return { created: created.status, patched: patched.status, updated, reread };
          });
          expect(booted.result.created, booted.output).toBe(201);
          expect(booted.result.patched, booted.output).toBe(200);
          expect(booted.result.updated.price).toBe(2);
          expect(booted.result.updated.name).toBe('a');
          expect(booted.result.reread.price).toBe(2);
        } finally {
          await overlay.close();
        }
      }, 900_000);

      it('a rest module generated with --fields serves and reads back those fields', async () => {
        expect(await run(['new', '--runtime', 'node', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        expect(
          await run([
            'g',
            'module',
            'products',
            '--fields',
            'title:string,price:number,note:string?',
            '--dir',
            project,
          ]),
        ).toBe(0);
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          for (const task of ['check', 'test', 'build']) {
            const result = await npmRun(project, task);
            expect(result.code, result.output).toBe(0);
          }
          const booted = await withNodeServer(project, async (origin) => {
            const created = await fetch(`${origin}/products`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ title: 'Widget', price: 9 }),
            });
            const record: { id: string } = await created.json();
            const read = await fetch(`${origin}/products/${record.id}`);
            const reread: { title: string; price: number } = await read.json();
            const patch = async (body: unknown) => {
              const response = await fetch(`${origin}/products/${record.id}`, {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              });
              return { status: response.status, note: (await response.json()).note };
            };
            const notes = [await patch({ note: 'Fragile' }), await patch({ price: 8 })];
            notes.push(await patch({ note: null }));
            return { created: created.status, read: read.status, reread, notes };
          });
          expect(booted.result.created, booted.output).toBe(201);
          expect(booted.result.read, booted.output).toBe(200);
          expect(booted.result.reread.title).toBe('Widget');
          expect(booted.result.reread.price).toBe(9);
          expect(booted.result.notes, booted.output).toEqual([
            { status: 200, note: 'Fragile' },
            { status: 200, note: 'Fragile' },
            { status: 200, note: null },
          ]);
        } finally {
          await overlay.close();
        }
      }, 900_000);

      it('a full-stack module generated with --fields serves and reads back those fields', async () => {
        expect(await run(['new', '--runtime', 'node', 'shop', '--template', 'full-stack'])).toBe(0);
        const project = `${root}/shop`;
        expect(
          await run([
            'g',
            'module',
            'books',
            '--fields',
            'title:string,price:number,note:string?',
            '--page',
            '--api',
            '--dir',
            project,
          ]),
        ).toBe(0);
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          for (const task of ['check', 'test', 'build']) {
            const result = await npmRun(project, task);
            expect(result.code, result.output).toBe(0);
          }
          const cookiesOf = (response: Response): string =>
            response.headers
              .getSetCookie()
              .map((line) => line.split(';', 1)[0])
              .join('; ');
          const booted = await withNodeServer(project, async (origin) => {
            // Sign in through /login, then read the rotated CSRF token.
            const loginPage = await fetch(`${origin}/login`);
            const token = /name="_csrf"\s+value="([^"]+)"/.exec(await loginPage.text())?.[1] ?? '';
            const submitted = await fetch(`${origin}/login`, {
              method: 'POST',
              redirect: 'manual',
              headers: {
                cookie: cookiesOf(loginPage),
                'content-type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({ _csrf: token, email: 'ada@example.com', password: 'x' }),
            });
            await submitted.body?.cancel();
            const freshForm = await fetch(`${origin}/login`, {
              headers: { cookie: cookiesOf(submitted) },
            });
            const freshToken =
              /name="_csrf"\s+value="([^"]+)"/.exec(await freshForm.text())?.[1] ?? '';
            const cookie = cookiesOf(freshForm) || cookiesOf(submitted);
            const created = await fetch(`${origin}/api/books`, {
              method: 'POST',
              headers: { cookie, 'x-csrf-token': freshToken, 'content-type': 'application/json' },
              body: JSON.stringify({ title: 'Widget', price: 9 }),
            });
            const record: { id: string } = await created.json();
            const read = await fetch(`${origin}/api/books/${record.id}`, { headers: { cookie } });
            const reread: { title: string; price: number } = await read.json();
            const patch = async (body: unknown) => {
              const response = await fetch(`${origin}/api/books/${record.id}`, {
                method: 'PATCH',
                headers: { cookie, 'x-csrf-token': freshToken, 'content-type': 'application/json' },
                body: JSON.stringify(body),
              });
              return { status: response.status, note: (await response.json()).note };
            };
            const notes = [await patch({ note: 'Fragile' }), await patch({ price: 8 })];
            notes.push(await patch({ note: null }));
            // The page still renders a record whose optional field was cleared.
            const page = await fetch(`${origin}/books`, { headers: { cookie } });
            const html = await page.text();
            return { created: created.status, read: read.status, reread, notes, html };
          });
          expect(booted.result.created, booted.output).toBe(201);
          expect(booted.result.read, booted.output).toBe(200);
          expect(booted.result.reread.title).toBe('Widget');
          expect(booted.result.reread.price).toBe(9);
          expect(booted.result.notes, booted.output).toEqual([
            { status: 200, note: 'Fragile' },
            { status: 200, note: 'Fragile' },
            { status: 200, note: null },
          ]);
          expect(booted.result.html).toContain('Widget');
        } finally {
          await overlay.close();
        }
      }, 900_000);

      it('a full-stack project sends mail with a sender and registers idempotency after its factory', async () => {
        expect(await run(['new', '--runtime', 'node', 'shop', '--template', 'full-stack'])).toBe(0);
        const project = `${root}/shop`;
        expect(await run(['add', 'mail', '--provider', 'smtp', '--dir', project])).toBe(0);
        expect(await run(['add', 'idempotency', '--dir', project])).toBe(0);
        const overlay = await startOverlay();
        const sink = await smtpSink();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          // The page host loads the server build when the application starts.
          const built = await npmRun(project, 'build');
          expect(built.code, built.output).toBe(0);
          await nodeFs.writeFile(
            `${project}/probe.ts`,
            `import { CAPABILITIES, type IMailer } from '@setu-ts/common';
import { createApp } from './setu.config.ts';
const app = await createApp();
await app.start();
try {
  if (!app.services.has(CAPABILITIES.IDEMPOTENCY)) throw new Error('idempotency is not registered');
  // No \`from\`, as account and notification mail send it.
  await app.services.get<IMailer>(CAPABILITIES.MAIL).send({ to: 'ada@example.com', subject: 'Hello', text: 'Hi' });
} finally { await app.stop(); }
`,
          );
          const sent = await runIn(project, 'npx', ['--no-install', 'tsx', 'probe.ts'], undefined, {
            SMTP_PORT: String(sink.port),
            MAIL_FROM: 'shop@example.com',
            SESSION_SECRET: 's'.repeat(64),
          });
          expect(sent.code, sent.output).toBe(0);
          expect(sink.received()).toContain('MAIL FROM:<shop@example.com>');
          expect(sink.received()).toContain('RCPT TO:<ada@example.com>');
          await nodeFs.rm(`${project}/probe.ts`);

          expect(await run(['add', 'idempotency', '--store', 'redis', '--dir', project])).toBe(0);
          const again = await npmInstall(project, overlay);
          expect(again.code, again.output).toBe(0);
          for (const script of ['check', 'format:check']) {
            const checked = await npmRun(project, script);
            expect(checked.code, checked.output).toBe(0);
          }
        } finally {
          await sink.close();
          await overlay.close();
        }
      }, 900_000);

      it('a minimal project serves what the packages added to it register', async () => {
        const IMPORTS = `import { CAPABILITIES, type IConfig } from '@setu-ts/common';
import { notFound } from '@setu-ts/exceptions';
`;
        const ROUTES = `  app.router.get('/probe', (ctx) =>
    ctx.response.json({
      value: ctx.services.get<IConfig>(CAPABILITIES.CONFIG).get<string>('PROBE_VALUE'),
      session: ctx.services.has(CAPABILITIES.SESSION),
      flags: ctx.services.has(CAPABILITIES.FEATURE_FLAGS),
      vectors: ctx.services.has(CAPABILITIES.VECTOR_STORE),
    }),
  );
  app.router.get('/missing', () => {
    throw notFound('no such thing');
  });

`;
        /** Adds the probe routes to the project's own configuration. */
        const probe = async (project: string): Promise<void> => {
          const path = `${project}/setu.config.ts`;
          const config = await nodeFs.readFile(path, 'utf8');
          expect(config.split('  return app;\n')).toHaveLength(2);
          await nodeFs.writeFile(
            path,
            IMPORTS + config.replace('  return app;\n', `${ROUTES}  return app;\n`),
          );
        };
        const added = ['http-security', 'config', 'exceptions', 'session', 'di', 'feature-flags'];
        const served = { value: 'from-dotenv', session: true, flags: true, vectors: true };
        /** Scaffolds a minimal project and adds each package to it. */
        const extended = async (runtime: string): Promise<string> => {
          expect(await run(['new', runtime, '--runtime', runtime])).toBe(0);
          const project = `${root}/${runtime}`;
          for (const pkg of added) expect(await run(['add', pkg, '--dir', project])).toBe(0);
          expect(await run(['add', 'vector-store', '--dimensions', '3', '--dir', project])).toBe(0);
          await nodeFs.appendFile(`${project}/.env`, 'PROBE_VALUE=from-dotenv\n');
          return project;
        };

        const node = await extended('node');
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(node, overlay);
          expect(installed.code, installed.output).toBe(0);
          for (const script of ['check', 'format:check']) {
            const checked = await npmRun(node, script);
            expect(checked.code, checked.output).toBe(0);
            expect(checked.output).not.toContain('W006');
          }
          await probe(node);
          const built = await npmRun(node, 'build');
          expect(built.code, built.output).toBe(0);
          const booted = await withNodeServer(node, async (origin) => {
            const probe = await fetch(`${origin}/probe`);
            const missing = await fetch(`${origin}/missing`);
            return {
              body: await probe.json(),
              sniffing: probe.headers.get('x-content-type-options'),
              missing: [missing.status, missing.headers.get('content-type')],
              problem: await missing.json(),
            };
          });
          expect(booted.result.body, booted.output).toEqual(served);
          expect(booted.result.sniffing).toBe('nosniff');
          expect(booted.result.missing).toEqual([404, 'application/problem+json']);
          expect(booted.result.problem).toMatchObject({ status: 404, detail: 'no such thing' });
        } finally {
          await overlay.close();
        }

        // Under Deno the generated start task must be allowed to read `.env`.
        const deno = await extended('deno');
        await useWorkspacePackages(deno);
        await probe(deno);
        const booted = await bootWithGeneratedPermissions(deno, ['/probe']);
        expect(booted.statuses['/probe'], booted.output).toBe(200);
        expect(JSON.parse(booted.bodies['/probe'] ?? 'null')).toEqual(served);
      }, 900_000);

      it('V12-85 g job then add queue leaves a clean check', async () => {
        expect(await run(['new', '--runtime', 'node', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        expect(await run(['g', 'job', 'report', '--dir', project])).toBe(0);
        expect(await run(['add', 'queue', '--dir', project])).toBe(0);
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const checked = await npmRun(project, 'check');
          expect(checked.code, checked.output).toBe(0);
        } finally {
          await overlay.close();
        }
      }, 900_000);

      // V12-70: `add cache --store redis` names test/support/app.ts as the one
      // place to keep generated tests offline; editing it as the guidance says,
      // then generating a module, must leave `npm test` green with no Redis.
      // V12-70 + review M2: the offline edit is load-bearing. REDIS_URL points
      // at a closed port (a local Redis on the default port would pass with or
      // without the edit), each replacement must have matched, and the same run
      // WITHOUT the edit must fail.
      const offlineCacheCase = async (name: string, edit: boolean): Promise<void> => {
        expect(await run(['new', '--runtime', 'node', name, '--template', 'rest'])).toBe(0);
        const project = `${root}/${name}`;
        expect(await run(['add', 'cache', '--store', 'redis', '--dir', project])).toBe(0);
        const helper = `${project}/test/support/app.ts`;
        const source = await nodeFs.readFile(helper, 'utf8');
        expect(source).toContain('createTestApplication');
        const withImport = source.replace(
          "import { createTestApp } from '@setu-ts/testing';",
          "import { createTestApp } from '@setu-ts/testing';\nimport { CachePlugin } from '@setu-ts/cache-plugin';",
        );
        const edited = withImport.replace(
          'return createTestApp({ app: await createApp() });',
          "return createTestApp({\n  app: await createApp(),\n  without: ['cache-plugin'],\n  overrides: [CachePlugin()],\n});",
        );
        if (edit) {
          // Each replacement matched: a changed helper text would turn the edit
          // into a silent no-op and this case into a tautology.
          expect(withImport, 'the import replacement matched').not.toBe(source);
          expect(edited, 'the call replacement matched').not.toBe(withImport);
          await nodeFs.writeFile(helper, edited);
        }
        expect(await run(['g', 'module', 'books', '--dir', project])).toBe(0);
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          // The child env cannot be overridden by the project's .env, which add
          // wrote with the default URL.
          const tested = await runIn(project, 'npm', ['run', '--silent', 'test'], undefined, {
            REDIS_URL: 'redis://127.0.0.1:1',
          });
          if (edit) {
            expect(tested.code, tested.output).toBe(0);
            expect(tested.output).not.toContain('ECONNREFUSED');
          } else {
            expect(tested.code, tested.output).not.toBe(0);
            // A compile error or a missing dependency would also fail: the
            // failure must name the refused connection, so the case shows the
            // generated tests actually reached Redis.
            expect(tested.output).toContain('ECONNREFUSED');
            expect(tested.output).toContain('127.0.0.1:1');
          }
        } finally {
          await overlay.close();
        }
      };

      it('add cache keeps generated tests offline through test/support/app.ts', async () => {
        await offlineCacheCase('shop', true);
      }, 900_000);

      it('the offline edit is load-bearing: without it generated tests reach for Redis', async () => {
        await offlineCacheCase('shop-negative', false);
      }, 900_000);

      it('checks a REST scaffold: re-export, discarded factory, deleted and edited module index', async () => {
        expect(await run(['new', '--runtime', 'node', 'shop', '--template', 'rest'])).toBe(0);
        const project = `${root}/shop`;
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const config = `${project}/setu.config.ts`;
          const original = await nodeFs.readFile(config, 'utf8');

          // The brief carries the corrections and names the site index.
          expect(await run(['agents', '--dir', project])).toBe(0);
          const brief = await nodeFs.readFile(`${project}/AGENTS.md`, 'utf8');
          expect(brief).toContain('## Corrections');
          expect(brief).toContain('https://setu-ts.dev/llms.txt');
          await nodeFs.rm(`${project}/AGENTS.md`);

          // The Repair: path the check script prints resolves in the installed
          // CLI package and opens the finding's section; removing the planted
          // controller makes the script pass again.
          const planted = `${project}/src/controllers/extra.controller.ts`;
          await nodeFs.writeFile(planted, 'export function registerExtraRoutes() {}\n');
          const drift = await npmRun(project, 'check');
          expect(drift.code, drift.output).toBe(1);
          expect(await expectRepairResolves(drift.output, project, 'setu.E003')).toBe(
            'node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue003',
          );
          expect(
            (await nodeFs.lstat(`${project}/node_modules/@setu-ts/cli`)).isSymbolicLink(),
          ).toBe(false);
          await nodeFs.rm(planted);
          const clean = await npmRun(project, 'check');
          expect(clean.code, clean.output).toBe(0);

          // V13-162: a re-exported createApp is one W001, not E006, and no W006.
          await nodeFs.writeFile(
            `${project}/src/app.ts`,
            original.replaceAll("from './src/", "from './"),
          );
          await nodeFs.writeFile(config, "export { createApp } from './src/app.ts';\n");
          const reexported = await npmRun(project, 'check');
          expect(reexported.code, reexported.output).toBe(0);
          expect(reexported.output).toContain('setu.W001');
          expect(reexported.output).toContain('re-exported createApp from ./src/app.ts');
          expect(reexported.output).not.toContain('setu.E006');
          expect(reexported.output).not.toContain('setu.W006');
          expect((await cli(['check', '--strict', '--dir', project])).code).toBe(1);
          await nodeFs.rm(`${project}/src/app.ts`);
          await nodeFs.writeFile(config, original);

          // V13-49: a plugin factory whose result is discarded warns with its line.
          await edit(`${project}/package.json`, (text) =>
            text.replace(
              '"dependencies": {',
              '"dependencies": {\n    "@setu-ts/view-plugin": "*",',
            ),
          );
          await nodeFs.writeFile(
            config,
            `import { ViewPlugin } from '@setu-ts/view-plugin';\n${original.replace(
              '  return app;\n}',
              '  const view = ViewPlugin();\n  return app;\n}',
            )}`,
          );
          const discarded = await cli(['check', '--dir', project]);
          expect(discarded.text).toMatch(
            /setu\.W006: ViewPlugin is called but its result is never used \(line \d+\)/,
          );
          await nodeFs.writeFile(config, original);
          await edit(`${project}/package.json`, (text) =>
            text.replace('\n    "@setu-ts/view-plugin": "*",', ''),
          );

          // V13-146: a deleted module index is E007 with the restore hint; sync restores it.
          expect(await run(['g', 'module', 'orders', '--dir', project])).toBe(0);
          const index = `${project}/src/modules/orders/index.ts`;
          const written = await nodeFs.readFile(index, 'utf8');
          await nodeFs.rm(index);
          const missing = await cli(['check', '--dir', project]);
          expect(missing.code).toBe(1);
          expect(missing.text).toContain(
            'src/modules/orders is missing its CLI-owned index.ts; run setu sync to restore it.',
          );
          expect((await cli(['sync', '--dir', project])).code).toBe(0);
          expect(await nodeFs.readFile(index, 'utf8')).toBe(written);

          // V13-158: a hand edit fails the check and sync names what it removes.
          await nodeFs.writeFile(index, `${written}\nexport const handAdded = 1;\n`);
          const edited = await cli(['check', '--dir', project]);
          expect(edited.code).toBe(1);
          expect(edited.text).toContain(
            'src/modules/orders/index.ts differs from what setu sync writes:',
          );
          const synced = await cli(['sync', '--dir', project]);
          expect(synced.code).toBe(0);
          expect(synced.text).toContain(
            'warning: src/modules/orders/index.ts differs from what setu sync writes; rewriting it removes:',
          );

          // The restored project builds and serves the module's route.
          const built = await npmRun(project, 'build');
          expect(built.code, built.output).toBe(0);
          const booted = await withNodeServer(
            project,
            async (origin) => (await fetch(`${origin}/orders`)).status,
          );
          expect(booted.result, booted.output).toBe(200);
        } finally {
          await overlay.close();
        }
      }, 900_000);

      it('checks a full-stack scaffold: computed policy key, shared module, duplicate plugin, removed service', async () => {
        expect(await run(['new', '--runtime', 'node', 'portal', '--template', 'full-stack'])).toBe(
          0,
        );
        const project = `${root}/portal`;
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const config = `${project}/setu.config.ts`;

          // V13-194 + V13-7: a generated policy attached through a computed route-id key.
          expect(await run(['g', 'policy', 'rate', '--dir', project])).toBe(0);
          await edit(`${project}/src/policies/rate.policy.ts`, (text) =>
            text.replace(
              '  return async (_ctx, next) => {\n    await next();\n  };',
              "  return async (ctx, next) => {\n    void next;\n    ctx.response.status(429).json({ error: 'slow down' });\n  };",
            ),
          );
          await edit(config, (text) =>
            text
              .replace(
                'import { registerModules }',
                "import { ratePolicy } from './src/policies/rate.policy.ts';\nconst PRODUCTS_PAGE = 'routes/_app/products._index';\nimport { registerModules }",
              )
              .replace(
                '        reactRouter: {\n',
                "        reactRouter: {\n          pagePolicies: { [PRODUCTS_PAGE]: { on: 'all', middleware: [ratePolicy()] } },\n",
              ),
          );

          // V12-130: a page imports a data-only module from src/shared/ by value.
          await nodeFs.mkdir(`${project}/src/shared`, { recursive: true });
          await nodeFs.writeFile(
            `${project}/src/shared/catalogue.ts`,
            "export const catalogue = { en: { welcome: 'Welcome' } } as const;\n",
          );
          await edit(
            `${project}/app/routes/_auth/login.tsx`,
            (text) =>
              `import { catalogue } from '~kernel/shared/catalogue.ts';\n${text.replace(
                'export default function',
                "if (typeof document !== 'undefined') document.title ||= catalogue.en.welcome;\n\nexport default function",
              )}`,
          );

          const checked = await npmRun(project, 'check');
          expect(checked.code, checked.output).toBe(0);
          expect(checked.output).not.toContain('setu.W001');
          expect(checked.output).not.toContain('setu.E017');
          const built = await npmRun(project, 'build');
          expect(built.code, built.output).toBe(0);
          // The shared module reaches the browser bundle, and nothing under src/modules does.
          const clientAssets = `${project}/build/client/assets`;
          const clientJs = (
            await Promise.all(
              (await nodeFs.readdir(clientAssets))
                .filter((name) => name.endsWith('.js'))
                .map((name) => nodeFs.readFile(`${clientAssets}/${name}`, 'utf8')),
            )
          ).join('\n');
          expect(clientJs).toContain('Welcome');
          expect(clientJs).not.toContain('src/modules');
          const policed = await withNodeServer(project, async (origin) => [
            (await fetch(`${origin}/products`, { redirect: 'manual' })).status,
            (await fetch(`${origin}/login`, { redirect: 'manual' })).status,
          ]);
          expect(policed.result, policed.output).toEqual([429, 200]);

          // V13-47: the starter already registers the cache; a hand one is E019 and fails at boot.
          const wired = await nodeFs.readFile(config, 'utf8');
          await nodeFs.writeFile(
            config,
            `import { CachePlugin } from '@setu-ts/cache-plugin';\n${wired.replace(
              '  return app;\n}',
              '  app.register(CachePlugin());\n  return app;\n}',
            )}`,
          );
          const duplicate = await cli(['check', '--dir', project]);
          expect(duplicate.code).toBe(1);
          expect(duplicate.text).toContain('setu.E019: CachePlugin is registered by hand');
          await nodeFs.writeFile(
            `${project}/boot-probe.ts`,
            "import { createApp } from './setu.config.ts';\nconst app = await createApp();\nawait app.start({ port: 0, hostname: '127.0.0.1' });\nawait app.stop();\n",
          );
          const bootDuplicate = await runIn(project, `${project}/node_modules/.bin/tsx`, [
            'boot-probe.ts',
          ]);
          expect(bootDuplicate.code).not.toBe(0);
          expect(bootDuplicate.output).toContain('Duplicate plugin name');
          await nodeFs.writeFile(config, wired);

          // V13-48: removing the module's service registration is E003, and its API answers 500.
          const productsIndex = `${project}/src/modules/products/index.ts`;
          await edit(productsIndex, (text) =>
            text.replace(
              /\n\s*services\.register\(PRODUCTS, requestService\(productsService\)\);/,
              '',
            ),
          );
          const removed = await cli(['check', '--dir', project]);
          expect(removed.code).toBe(1);
          expect(removed.text).toContain(
            'src/modules/products/index.ts differs from what setu sync writes:',
          );
          expect(removed.text).toContain(
            '- services.register(PRODUCTS, requestService(productsService));',
          );
          await nodeFs.writeFile(
            `${project}/boot-probe.ts`,
            "import { createApp } from './setu.config.ts';\nconst app = await createApp();\nawait app.start({ port: 0, hostname: '127.0.0.1' });\nconst response = await app.inject({ method: 'GET', url: 'http://localhost/api/products' });\nconsole.log('STATUS', response.statusCode);\nawait app.stop();\n",
          );
          const bootRemoved = await runIn(project, `${project}/node_modules/.bin/tsx`, [
            'boot-probe.ts',
          ]);
          expect(bootRemoved.output).toContain('STATUS 500');
        } finally {
          await overlay.close();
        }
      }, 1_200_000);
    });
  }
}
