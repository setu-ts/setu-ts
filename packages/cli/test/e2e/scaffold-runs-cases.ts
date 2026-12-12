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
  npmInstall,
  npmRun,
  runIn,
  startOverlay,
  withNodeServer,
} from '../fixtures/node-project.ts';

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
        'generated Bun test scripts layer %s, .env.test and .env.test.local, the last winning',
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
            "test('dotenv layers', () => { expect([process.env.APP_VALUE, process.env.TEST_VALUE, process.env.SHARED, process.env.LOCAL]).toEqual(['app', 'test', 'test', 'test-local']); });\n";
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
          expect(config).toContain('TelemetryPlugin(),');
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
              expect(manifest.dependencies?.['@opentelemetry/resources']).toBe('^2.9.0');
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
          const overlay = await startOverlay();
          try {
            if (target === 'deno') {
              const formatted = await denoRun(project, ['fmt', '--check']);
              expect(formatted.code, formatted.output).toBe(0);
            }
            const install = await runIn(
              project,
              target,
              target === 'deno' ? ['task', 'install'] : ['install'],
              overlay,
            );
            expect(install.code, install.output).toBe(0);
            // g module's own hint: a new src/shared/ changes the brief's directory list.
            expect(await run(['agents', '--dir', project])).toBe(0);
            expect(await run(['agents', '--check', '--strict', '--dir', project])).toBe(0);
            const task = (name: string): string[] =>
              target === 'deno' ? ['task', name] : ['run', name];
            const checked = await runIn(project, target, task('check'), overlay);
            expect(checked.code, checked.output).toBe(0);
            const tested = await runIn(project, target, task('test'), overlay);
            expect(tested.code, tested.output).toBe(0);
          } finally {
            await overlay.close();
          }
        },
      );
    }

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
        expect(config.split('TelemetryPlugin()').length - 1).toBe(1);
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
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const formatting = await npmRun(project, 'format:check');
          expect(formatting.code, formatting.output).toBe(0);
          expect(await run(['agents', '--check', '--strict', '--dir', project])).toBe(0);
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
        // config belongs to the probe: Workers scaffolds no longer emit one.
        await nodeFs.writeFile(`${project}/deno.json`, '{}\n');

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
    });

    describe('a scaffolded full-stack project type-checks its own routes', () => {
      it('runs the generated check:app task over the app tree', async () => {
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
          expect(manifest.tasks['dev']).toBe('deno task install && deno run -A dev.ts');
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

            const route = `${project}/app/routes/_auth/login.tsx`;
            const source = await nodeFs.readFile(route, 'utf8');
            expect(source).toContain('>Sign in<');
            await nodeFs.writeFile(route, source.replace('>Sign in<', '>Sign in, edited<'));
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

          // The printed lines under "Before a broker or RPC switch, add to …": two-space
          // indent, the import first, then the per-call shapes. A dry-run or success log
          // must carry the import and at least three of them; a member rendered without
          // them fails the refusal, never the CLI.
          const printed = adoptOutput
            .filter((line) => line.startsWith('  ') && !line.startsWith('    '))
            .map((line) => line.slice(2));
          const importLine = printed.find((line) => line.startsWith('import '));
          expect(importLine).toBeDefined();
          // Every call-site edit applied below must be one adopt printed: a user
          // follows the output, so an edit it stops printing must fail here.
          expect(printed, adoptOutput.join('\n')).toEqual(
            expect.arrayContaining([
              'RuntimePlugin({ ...runtimeOptions(), <its existing options> }),',
              'MessagingPlugin(messagingOptions()),',
              'QueuePlugin({ processors: [...QUEUE_PROCESSORS], ...queueOptions() }),',
              '...transportPlugins(),  // in the plugins array',
            ]),
          );

          const member = `${project}/apps/svc`;
          const configPath = `${member}/setu.config.ts`;
          let config = await nodeFs.readFile(configPath, 'utf8');
          const anchor = config.lastIndexOf('import { errorHandler }');
          expect(anchor).toBeGreaterThan(-1);
          config = config.slice(0, anchor) + `${importLine}\n` + config.slice(anchor);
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
              // member's. Only the health/reflection paths and the member's own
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
        await edit(`${project}/src/modules/orders/orders.schemas.ts`, (text) =>
          text.replace(
            'z.object({ name: z.string().min(1).max(200) })',
            'z.object({ name: z.string().min(1).max(200), price: z.number() })',
          ),
        );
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
            'title:string,price:number',
            '--dir',
            project,
          ]),
        ).toBe(0);
        const overlay = await startOverlay();
        try {
          const installed = await npmInstall(project, overlay);
          expect(installed.code, installed.output).toBe(0);
          const built = await npmRun(project, 'build');
          expect(built.code, built.output).toBe(0);
          const booted = await withNodeServer(project, async (origin) => {
            const created = await fetch(`${origin}/products`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ title: 'Widget', price: 9 }),
            });
            const record: { id: string } = await created.json();
            const read = await fetch(`${origin}/products/${record.id}`);
            const reread: { title: string; price: number } = await read.json();
            return { created: created.status, read: read.status, reread };
          });
          expect(booted.result.created, booted.output).toBe(201);
          expect(booted.result.read, booted.output).toBe(200);
          expect(booted.result.reread.title).toBe('Widget');
          expect(booted.result.reread.price).toBe(9);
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
            'title:string,price:number',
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
          const built = await npmRun(project, 'build');
          expect(built.code, built.output).toBe(0);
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
            return { created: created.status, read: read.status, reread };
          });
          expect(booted.result.created, booted.output).toBe(201);
          expect(booted.result.read, booted.output).toBe(200);
          expect(booted.result.reread.title).toBe('Widget');
          expect(booted.result.reread.price).toBe(9);
        } finally {
          await overlay.close();
        }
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
