import {
  denoBinary,
  run as runProcess,
  spawnProcess,
  unusedPort as nodeUnusedPort,
  unusedPortRange as nodeUnusedPortRange,
} from '../../../../test/node-helpers.ts';
import * as nodeFs from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceMembers } from '../../../../scripts/lib/workspace.ts';
/**
 * Helpers for type-checking a project the CLI just scaffolded.
 *
 * Every e2e in this package does the same two things to a generated project:
 * repoints its `@setu-ts/*` specifiers and its `npm:@setu-ts/cli` executable pin
 * at THIS workspace, and runs `deno check` over it. They live here so the three
 * gates cannot disagree about what "checked against HEAD" means — a mapping that
 * resolves a starter to the wrong directory, or a compiler option one gate
 * applies and another does not, would make one of them pass vacuously. Tests
 * that exercise installed packages use the registry overlay instead.
 *
 * @module
 */

/** This repository's root, three levels up from `packages/cli/test/`. */
export const REPO_ROOT: string = fileURLToPath(new URL('../../../../', import.meta.url)).replace(
  /\/$/,
  '',
);

/** Source entry corresponding to the published `setu` bin. */
export const WORKSPACE_CLI_BIN: string = `${REPO_ROOT}/packages/cli/src/bin.ts`;

/** The start of a task that runs the published CLI through an inline npm specifier. */
const CLI_TASK_PREFIX = 'deno run -A --no-lock npm:@setu-ts/cli@';

/**
 * Repoints a task's inline `npm:@setu-ts/cli` executable pin at this workspace,
 * keeping the rest of the command. The source entry lives outside the project, so
 * Deno would not find the project's `deno.json` from it: the rewritten task names
 * it with `--config`, which is what lets the task run. The path is single-quoted,
 * which Deno's task shell keeps literal (no `$` expansion, no split on spaces); it
 * has no escape for a single quote, so a checkout path containing one is refused.
 *
 * @param command - The task command from a generated `deno.json`
 * @returns The command with the pin replaced, or the command unchanged
 */
function rewriteCliTask(command: string): string {
  if (!command.startsWith(CLI_TASK_PREFIX)) return command;
  const remainder = command.slice(CLI_TASK_PREFIX.length);
  const argument = remainder.search(/\s/);
  const rest = argument === -1 ? '' : remainder.slice(argument);
  return `deno run --config deno.json -A --no-lock ${quoteTaskPath(WORKSPACE_CLI_BIN)}${rest}`;
}

/**
 * Single-quotes a path for Deno's task shell.
 *
 * @param path - The path to quote
 * @returns The quoted path
 * @throws {Error} When the path contains a single quote, which the task shell
 *   cannot escape
 */
export function quoteTaskPath(path: string): string {
  if (path.includes("'"))
    throw new Error(`The task shell cannot quote a path containing a single quote: ${path}`);
  return `'${path}'`;
}

/** Starter packages live one directory deeper than every other package. */
const STARTER_PACKAGES: ReadonlySet<string> = new Set([
  'rest-starter',
  'microservice-starter',
  'full-stack-starter',
]);

/**
 * The workspace's own compiler options, applied to a scaffolded project before
 * it is checked.
 *
 * Repointing at workspace SOURCE means the framework is type-checked too, and
 * it only compiles under the settings it was written against —
 * `exactOptionalPropertyTypes` above all. Without this, checking a project
 * whose import graph reaches far enough into the workspace fails inside
 * framework source rather than in anything the template emitted.
 */
export const WORKSPACE_COMPILER_OPTIONS: Readonly<Record<string, boolean>> = {
  strict: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  noImplicitOverride: true,
  exactOptionalPropertyTypes: true,
  useUnknownInCatchVariables: true,
};

/**
 * Maps a bare package name to its entrypoint in this workspace.
 *
 * @param pkg - The package name without the scope
 * @returns The absolute path to its `src/index.ts`
 */
export function workspaceEntrypoint(pkg: string): string {
  const dir = STARTER_PACKAGES.has(pkg) ? `packages/starters/${pkg}` : `packages/${pkg}`;
  return `${REPO_ROOT}/${dir}/src/index.ts`;
}

/**
 * The mappings the framework's own sources resolve through.
 *
 * A repointed `@setu-ts/*` source imports more than the project declares: other
 * framework packages it depends on (a starter imports `@setu-ts/static-plugin`)
 * and the bare npm names its members map (`hono`, `zod`, …). A check run with
 * `--config <project>/deno.json` applies only the project's map, so those would
 * fall back to `package.json` resolution. The root `deno.json` workspace
 * supplied them until M111e3 removed it; now every framework entry point comes
 * from the Deno lane's generated config (one source for both) and every npm
 * mapping from the members' own `deno.json`.
 */
async function frameworkImports(): Promise<Record<string, string>> {
  const imports: Record<string, string> = {};
  const lane = JSON.parse(
    await nodeFs.readFile(`${REPO_ROOT}/test/deno-lane/lane.config.json`, 'utf8'),
  ) as { imports: Record<string, string> };
  for (const [specifier, target] of Object.entries(lane.imports)) {
    if (specifier.startsWith('@setu-ts/')) {
      imports[specifier] = resolve(`${REPO_ROOT}/test/deno-lane`, target);
    }
  }
  for (const member of await workspaceMembers(REPO_ROOT)) {
    const manifest = JSON.parse(
      await nodeFs.readFile(`${REPO_ROOT}/${member}/deno.json`, 'utf8'),
    ) as { imports?: Record<string, string> };
    for (const [specifier, target] of Object.entries(manifest.imports ?? {})) {
      if (!specifier.startsWith('@setu-ts/') && !(specifier in imports)) {
        imports[specifier] = target;
      }
    }
  }
  return imports;
}

/**
 * Repoints a scaffolded Deno project's `@setu-ts/*` imports and the task runner's
 * exact `npm:@setu-ts/cli` pin at this workspace. The package import
 * `@setu-ts/cli` uses the library entry and the task's executable uses the bin;
 * workspace-root `build` and `deploy` tasks invoke that executable through an
 * inline specifier the import map never reaches, so those tasks are repointed
 * too.
 *
 * That is both more correct and necessary: drift means "the template disagrees
 * with the framework as it is now", and `setu new` pins generated projects to
 * the CLI's OWN version, which during a version bump is not published yet —
 * resolving those pins from npm would block the release that publishes them.
 * Call this only for source-based fixtures. Installed-package tests use the
 * unmodified pins with the registry overlay.
 *
 * @param root - The project directory holding the `deno.json` to rewrite
 */
export async function useWorkspacePackages(root: string): Promise<void> {
  const manifestPath = `${root}/deno.json`;
  const manifest = JSON.parse(await nodeFs.readFile(manifestPath, 'utf8')) as {
    imports?: Record<string, string>;
    scopes?: Record<string, Record<string, string>>;
    compilerOptions?: Record<string, unknown>;
    tasks?: Record<string, string>;
  };
  // The project's own entries win: they are what the CLI emitted.
  const framework = await frameworkImports();
  // Extra framework mappings belong to source resolution, not the project's
  // installed plugin inventory. In particular, exposing decorator-plugin at
  // the top level would switch a functional fixture to class-based generation.
  const imports: Record<string, string> = Object.fromEntries(
    Object.entries(framework).filter(([specifier]) => !specifier.startsWith('@setu-ts/')),
  );
  for (const [specifier, target] of Object.entries(manifest.imports ?? {})) {
    // Only framework specifiers are repointed. A template may also declare a
    // project-local alias (`~/` → `./app/`), and rewriting that to a package
    // path would break every module that imports through it.
    if (specifier === 'npm:@setu-ts/cli') {
      imports[specifier] = WORKSPACE_CLI_BIN;
    } else if (specifier.startsWith('@setu-ts/')) {
      imports[specifier] = workspaceEntrypoint(specifier.slice('@setu-ts/'.length));
    } else {
      imports[specifier] = target;
    }
  }
  manifest.imports = imports;
  if (manifest.tasks !== undefined) {
    manifest.tasks = Object.fromEntries(
      Object.entries(manifest.tasks).map(([name, command]) => [name, rewriteCliTask(command)]),
    );
  }
  manifest.scopes = {
    ...manifest.scopes,
    [new URL('../../../../', import.meta.url).href]: framework,
  };
  manifest.compilerOptions = { ...manifest.compilerOptions, ...WORKSPACE_COMPILER_OPTIONS };
  // Trailing newline, or a later `deno fmt --check` on the repointed project
  // would flag the fixture's own rewrite rather than anything the CLI emitted.
  await nodeFs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await dropFrameworkDependencies(root);
}

/**
 * Removes the framework packages from a project's `package.json`, when it has
 * one (a Workers project, or a template with a frontend build).
 *
 * Deno resolves every `package.json` dependency before it type-checks, and the
 * framework's ranges name a version npm does not carry until the release is
 * cut. The import map rewritten above already supplies each one, so the entry
 * here is redundant for the check and only able to fail it.
 *
 * @param root - The project directory
 */
async function dropFrameworkDependencies(root: string): Promise<void> {
  const path = `${root}/package.json`;
  let text: string;
  try {
    text = await nodeFs.readFile(path, 'utf8');
  } catch {
    return;
  }
  const manifest = JSON.parse(text) as Record<string, unknown>;
  for (const section of ['dependencies', 'devDependencies']) {
    const entries = manifest[section] as Record<string, string> | undefined;
    if (entries === undefined) continue;
    for (const name of Object.keys(entries)) {
      if (name.startsWith('@setu-ts/')) delete entries[name];
    }
  }
  await nodeFs.writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** What a `deno check` subprocess reported. */
export interface CheckResult {
  /** The process exit code. */
  readonly code: number;
  /** Everything it wrote to stderr, decoded. */
  readonly stderr: string;
}

/**
 * Runs `deno check` over a scaffolded project.
 *
 * @param root - The project directory, whose `deno.json` configures the check
 * @param files - Files to check
 * @returns The process result
 */
export async function denoCheck(root: string, files: readonly string[]): Promise<CheckResult> {
  const manifest = JSON.parse(await nodeFs.readFile(`${root}/deno.json`, 'utf8')) as {
    tasks?: Record<string, string>;
  };
  if (
    manifest.tasks?.['build'] !== undefined &&
    files.some((file) => /(?:^|\/)main\.ts$/.test(file))
  ) {
    const ready = await nodeFs.stat(`${root}/build/server/index.js`).then(
      () => true,
      () => false,
    );
    if (!ready) {
      const built = await runProcess(denoBinary(), {
        args: ['task', 'build'],
        cwd: root,
        stdout: 'piped',
        stderr: 'piped',
      });
      if (built.code !== 0)
        return {
          code: built.code,
          stderr: new TextDecoder().decode(built.stdout) + new TextDecoder().decode(built.stderr),
        };
    }
  }
  const command = () =>
    runProcess(denoBinary(), {
      // `--node-modules-dir=none` because a template that also emits a
      // package.json (a frontend build) would otherwise switch Deno into
      // node_modules resolution, and the gate must not run an npm install to
      // type-check generated TypeScript.
      args: ['check', '--node-modules-dir=none', '--config', `${root}/deno.json`, ...files],
      stdout: 'piped',
      stderr: 'piped',
    });
  const { code, stderr } = await command();
  return { code, stderr: new TextDecoder().decode(stderr) };
}

/**
 * Collects every `.ts` source under a directory, recursively.
 *
 * Recursive because `src/modules/` holds the aggregate barrel BESIDE the module
 * directories, so a fixed two-level walk would try to read a file as a
 * directory.
 *
 * Every `.ts` file is collected, test files included — a generated test whose
 * own imports do not resolve is a defect in what the CLI emitted, so the gate
 * has to see it.
 *
 * @param dir - Directory to walk
 * @returns Absolute paths of the `.ts` files found
 */
export async function collectSources(dir: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of await nodeFs.opendir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      found.push(...(await collectSources(path)));
    } else if (entry.name.endsWith('.ts')) {
      found.push(path);
    }
  }
  return found;
}

/**
 * A port for the project this test is about to boot.
 *
 * Never a fixed number: a scaffolded project binds `3000`, and so does anything
 * else a developer happens to be running, so a literal makes the gate report on
 * whichever process won the race. The shared helper claims the port for this test
 * process, from a range the operating system never assigns from.
 *
 * @returns A free TCP port
 */
export function unusedPort(): Promise<number> {
  return nodeUnusedPort();
}

/**
 * A run of `count` consecutive free TCP ports, for a workspace whose members bind
 * `base`, `base + 1`, ….
 *
 * Every port of the run is claimed, so a member cannot lose its port to another
 * test before it binds (the `workspace-mesh-e2e` "never bound" failure).
 *
 * @param count - How many consecutive ports the workspace binds
 * @returns The first port of the run
 */
export function unusedPortRange(count: number): Promise<number> {
  return nodeUnusedPortRange(count);
}

/** How a booted project ended after it was signalled. */
export interface SignalOutcome {
  /** The process exit code. `0` means it shut itself down. */
  readonly code: number;
  /**
   * The signal that killed it, or `null` when it exited under its own control.
   *
   * This is the field that distinguishes a graceful stop from death by signal:
   * a process with no handler for `SIGTERM` is terminated by the kernel and
   * reports `143` here, having run none of its shutdown path.
   */
  readonly killedBySignal: string | null;
  /** Everything it wrote to stdout and stderr, concatenated. */
  readonly output: string;
}

/**
 * Boots a scaffolded project, waits for it to serve, signals it, and reports how
 * it ended.
 *
 * The readiness fetch is not politeness: signalling before the socket is bound
 * measures startup rather than shutdown, and would pass whether or not a handler
 * is installed.
 *
 * The port is supplied through the environment rather than by rewriting the
 * generated source. Before M70h the entry carried a literal `3000` and this
 * fixture patched it, which meant the boot gate exercised a file the CLI had
 * not actually emitted. `PORT` is now the documented way in (X4-10), so the
 * fixture uses it and the booted entry is byte-for-byte what a developer gets.
 *
 * @param project - The project directory, already repointed at the workspace
 * @param signal - The signal to send once it is serving
 * @returns How the process ended
 * @throws {Error} If the project never serves
 */
export async function bootAndSignal(
  project: string,
  signal: NodeJS.Signals,
): Promise<SignalOutcome> {
  const port = await unusedPort();
  const entry = `${project}/main.ts`;

  const child = spawnProcess(denoBinary(), {
    args: ['run', '-A', '--node-modules-dir=none', '--config', `${project}/deno.json`, entry],
    cwd: project,
    env: { PORT: String(port) },
    stdout: 'piped',
    stderr: 'piped',
  });
  const stdout = drainText(child.stdout);
  const stderr = drainText(child.stderr);

  let served = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      await response.body?.cancel();
      served = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  if (!served) {
    try {
      child.kill('SIGKILL');
    } catch {
      // The child may already have exited; preserve its useful stderr below.
    }
    await child.status;
    throw new Error(`The project never served a request:\n${await stderr}`);
  }

  // Guarded for the same reason the `!served` branch above is: a project that
  // served a request and then exited on its own leaves nothing to kill, and the
  // throw would replace a usable result with `TypeError: Child process has
  // already terminated` — discarding the output this function exists to return.
  try {
    child.kill(signal);
  } catch {
    // Already gone; its status and output are still collected below.
  }
  const status = await child.status;
  const output = `${await stdout}${await stderr}`;

  return { code: status.code, killedBySignal: status.signal ?? null, output };
}

/**
 * Reads a piped stream to its end, starting at once.
 *
 * `spawnProcess` settles `status` on Node's 'close', which waits for EOF on
 * every pipe, and an unread stream stops pulling at its high-water mark. A
 * boot helper that awaited `status` before reading would never settle once the
 * child wrote more than that — a cold Deno cache's download lines are enough.
 *
 * @param stream - A child's piped stdout or stderr
 * @returns Everything the stream carried
 */
export async function drainText(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  return stream ? await new Response(stream).text() : '';
}

/** Prefix a probe puts its one-line JSON result behind. */
export const PROBE_MARKER = '__PROBE_RESULT__';

/**
 * Boots a scaffolded project in a subprocess and returns the probe's JSON.
 *
 * A subprocess rather than an in-process import: the project resolves
 * `@setu-ts/*` through its own manifest, and running it here would load a
 * second copy of the framework into this test process.
 *
 * @param project - The project directory, already repointed at the workspace
 * @param probe - The probe module source, written into the project
 * @returns The parsed JSON the probe printed
 * @throws {Error} If the probe exits non-zero or prints no marked line
 */
export async function bootAndProbe(
  project: string,
  probe: string,
): Promise<Record<string, unknown>> {
  await nodeFs.writeFile(`${project}/run-probe.ts`, probe);
  // M113d §3.8: the generated Workers entry imports `cloudflare:workers` on
  // EVERY Workers project, and Deno cannot resolve that scheme. The probe maps
  // it to a local no-op stub — what the probe exercises is the boot semantics,
  // not the sink, and the import line itself is pinned by the template tests.
  const manifestPath = `${project}/deno.json`;
  const manifest = JSON.parse(await nodeFs.readFile(manifestPath, 'utf8')) as {
    imports?: Record<string, string>;
  };
  await nodeFs.writeFile(
    `${project}/cloudflare-workers-stub.mjs`,
    'export function waitUntil() {}\n',
  );
  manifest.imports = {
    ...(manifest.imports ?? {}),
    'cloudflare:workers': './cloudflare-workers-stub.mjs',
  };
  await nodeFs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const command = () =>
    runProcess(denoBinary(), {
      args: [
        'run',
        '-A',
        '--node-modules-dir=none',
        '--config',
        `${project}/deno.json`,
        `${project}/run-probe.ts`,
      ],
      cwd: project,
      stdout: 'piped',
      stderr: 'piped',
    });
  const { code, stdout, stderr } = await command();
  const out = new TextDecoder().decode(stdout);
  if (code !== 0) {
    throw new Error(`probe exited ${code}\n${new TextDecoder().decode(stderr)}`);
  }
  // The booted app logs its own JSON lines to stdout, so the result is carried
  // on ONE line behind a marker rather than located by shape.
  const line = out.split('\n').find((l) => l.startsWith(PROBE_MARKER));
  if (line === undefined) throw new Error(`probe printed no result:\n${out}`);
  return JSON.parse(line.slice(PROBE_MARKER.length)) as Record<string, unknown>;
}

/** What a project booted under its own permissions answered. */
export interface ProbeOutcome {
  /** The status each requested path answered with. */
  readonly statuses: Readonly<Record<string, number>>;
  /** The body of each requested path. */
  readonly bodies: Readonly<Record<string, string>>;
  /** The response headers of each requested path. */
  readonly headers: Readonly<Record<string, Headers>>;
  /** Everything the process wrote, for a failure message. */
  readonly output: string;
}

/**
 * Boots a scaffolded project with the permissions ITS OWN generated `start` task
 * declares, then hands its origin to a caller that drives it.
 *
 * The permission set is the point. Every other fixture here boots with `-A`,
 * which grants what the generated task may have forgotten to ask for and so
 * cannot observe a permission defect at all: a `rest` project shipped for five
 * releases answering 500 on `/health` because its task never requested
 * `--allow-sys`, and an `-A` boot passes that every time.
 *
 * Source-only fixtures resolve repointed packages from the npm cache (`none`),
 * as they did before the styling foundation. Projects with a build task prepare
 * installed modules first and keep their configured nodeModulesDir: forcing
 * `none` there breaks Radix's transitive CommonJS subpaths. Neither changes the
 * permission flags the generated task declares.
 *
 * @param project - The project directory, already repointed at the workspace
 * @param drive - Called once the project is serving, with its origin
 * @returns What `drive` returned, and everything the process wrote
 * @throws {Error} If the project has no start task, or never serves
 */
export async function withGeneratedServer<T>(
  project: string,
  drive: (origin: string) => Promise<T>,
  workspacePort?: number,
): Promise<{ readonly result: T; readonly output: string }> {
  const manifest = JSON.parse(await nodeFs.readFile(`${project}/deno.json`, 'utf8')) as {
    tasks?: Record<string, string>;
  };
  const start = manifest.tasks?.['start'];
  if (start === undefined) throw new Error(`No start task in ${project}/deno.json.`);

  // Everything between `deno run` and the entry module is the permission set.
  const flags = start
    .replace(/^deno run\s+/, '')
    .replace(/\s+\S+\.ts$/, '')
    .split(/\s+/)
    .filter((flag) => flag.startsWith('--'));

  // The port arrives through the environment, exactly as the generated project
  // documents (X4-10) — NOT by rewriting the entry, which would mean this gate
  // boots a file the CLI never emitted. It also proves `--allow-env` is in the
  // generated permission set: without it this boot fails with NotCapable
  // rather than silently binding a default.
  const port = workspacePort ?? (await unusedPort());
  const entry = `${project}/main.ts`;

  const moduleFlags = manifest.tasks?.['build'] === undefined ? ['--node-modules-dir=none'] : [];
  const child = spawnProcess(denoBinary(), {
    args: ['run', ...flags, ...moduleFlags, '--config', `${project}/deno.json`, entry],
    cwd: project,
    env: { PORT: String(port) },
    stdout: 'piped',
    stderr: 'piped',
  });
  const stdout = drainText(child.stdout);
  const stderr = drainText(child.stderr);

  const origin = `http://127.0.0.1:${port}`;
  let served = false;
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const response = await fetch(`${origin}/`);
      await response.body?.cancel();
      served = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  let result: T | undefined;
  let failure: unknown;
  try {
    if (served) result = await drive(origin);
  } catch (error) {
    failure = error;
  } finally {
    // In a `finally`, because a probe that rejects — a connection reset, or the
    // server dying after it answered readiness — would otherwise leave a bound
    // subprocess alive for the rest of the suite.
    try {
      child.kill('SIGKILL');
    } catch {
      // The child may already have exited; preserve its useful stderr below.
    }
  }

  const status = await child.status;
  const output = `${await stdout}${await stderr}`;
  if (!served) {
    throw new Error(`The project never served a request (exit ${status.code}):\n${output}`);
  }
  if (failure !== undefined) {
    throw new Error(`Driving the project failed:\n${output}`, { cause: failure });
  }
  return { result: result as T, output };
}

/**
 * Boots a scaffolded project under its own permissions, then requests each path.
 *
 * @param project - The project directory, already repointed at the workspace
 * @param paths - The paths to request once it is serving
 * @returns The status and body of each path
 * @throws {Error} If the project has no start task, or never serves
 */
export async function bootWithGeneratedPermissions(
  project: string,
  paths: readonly string[],
): Promise<ProbeOutcome> {
  const statuses: Record<string, number> = {};
  const bodies: Record<string, string> = {};
  const headers: Record<string, Headers> = {};
  const { output } = await withGeneratedServer(project, async (origin) => {
    for (const path of paths) {
      const response = await fetch(`${origin}${path}`);
      statuses[path] = response.status;
      headers[path] = response.headers;
      bodies[path] = await response.text();
    }
  });
  return { statuses, bodies, headers, output };
}
