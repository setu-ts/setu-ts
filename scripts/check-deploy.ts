/* eslint-disable no-console -- this CI script reports progress, drift and skips. */

/**
 * @module
 *
 * Deployment gate (M39): proves the container images build, the committed Kubernetes manifests
 * still match the chart they are rendered from, the Compose model resolves, and — with a real
 * cluster — that the manifests actually deploy and serve.
 *
 * Since M95a it also proves the deployment a USER gets: a workspace the CLI scaffolds is built
 * with its own generated Dockerfile and must serve `/health` under the security posture the
 * generated manifest sets — a read-only root filesystem and no external network.
 *
 * Modes are separable so the fast structural checks stay usable on every run while the slow
 * cluster proof is opt-in locally and mandatory in CI:
 *
 * ```
 * pnpm run check:deploy                 # render + build + compose + generated
 * pnpm run check:deploy --render        # rendered manifests match the chart
 * pnpm run check:deploy --cluster       # real kind apply + serve + RBAC
 * pnpm run check:deploy --generated     # scaffold → build its image → serve it air-gapped
 * pnpm run check:deploy --workspace     # scaffold a workspace → root test → setu workspace deploy
 * ```
 *
 * A mode whose tooling is absent exits with {@linkcode SKIP_EXIT_CODE} (77) — the same code
 * `scripts/check-apps.ts` reserves — so a missing prerequisite can never read as a pass.
 */

import { randomBytes } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runProcess } from './lib/run.ts';
import { registryCacheDirectory } from './lib/registry-cache.ts';
import { startRegistryOverlay } from './registry-overlay.ts';
import {
  appendFile,
  stat,
  readdir,
  readFile,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
  rename,
} from 'node:fs/promises';

/** Exit code reserved for "this check reported a skip", matching `scripts/check-apps.ts`. */
export const SKIP_EXIT_CODE = 77;

/** Examples the image build matrix covers, each chosen for a distinct build property. */
export const BUILD_MATRIX: readonly BuildTarget[] = [
  { app: 'minimal', dockerfile: 'docker/Dockerfile', tag: 'setu/minimal:m39' },
  { app: 'rest-api', dockerfile: 'docker/Dockerfile', tag: 'setu/rest-api:m39' },
  { app: 'realtime', dockerfile: 'docker/Dockerfile', tag: 'setu/realtime:m39' },
  {
    app: 'compiled-binary',
    dockerfile: 'docker/Dockerfile.compiled',
    tag: 'setu/compiled:m39',
  },
];

/**
 * Examples the build matrix does NOT cover, each with the reason and WHY it is not covered.
 *
 * Named rather than silently omitted: a reader must be able to tell "cannot be containerized"
 * from "would add no coverage" from "nobody got round to it". `test/deploy-gate.test.ts` asserts
 * every `apps/` directory appears either here or in {@linkcode BUILD_MATRIX}, so a new example
 * has to be classified deliberately.
 */
export const EXCLUDED_EXAMPLES: readonly ExcludedExample[] = [
  {
    app: 'cloudflare',
    kind: 'unsupported',
    reason:
      'Deploys with `wrangler deploy`, not a container — a Worker has no listen(), so an image of it would be a fiction that builds green.',
  },
  {
    app: 'full-stack',
    kind: 'unsupported',
    reason:
      'Needs the React Router / Vite frontend build first, which is a genuinely different image shape than the server-only examples.',
  },
  {
    app: 'graphql-demo',
    kind: 'unsupported',
    reason:
      'Carries npm client dependencies used only by its manual interop suite; it is not a deployable service.',
  },
  {
    app: 'microservices',
    kind: 'unsupported',
    reason:
      'Its main.ts starts both services, makes its calls and stops in a finally — a self-terminating script, not a server, so an image would exit immediately.',
  },
  {
    app: 'grpc-workspace',
    kind: 'unsupported',
    reason:
      'A multi-member workspace deployed with `setu workspace build/deploy` — one image per member from its generated docker/, not a single-APP build.',
  },
  // The rest ARE containerizable — `docker build --build-arg APP=<name>` works for each — but
  // they differ from the matrix only in which plugins they import, and the build path does not
  // branch on that. Building all of them would multiply gate runtime for no new coverage.
  {
    app: 'ai-chat',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; it proves AI SDK recipes through a mock-model smoke, not an image.',
  },
  {
    app: 'mcp-tools',
    kind: 'redundant',
    reason: 'Same build shape as rest-api; proves MCP tools through an official-client smoke.',
  },
  {
    app: 'semantic-search',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; proves tenant-scoped retrieval through a mock-model smoke.',
  },
  {
    app: 'data-retention',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; proves the retention purge through a fixed-clock test and an HTTP smoke.',
  },
  {
    app: 'webhooks',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; proves guarded delivery and Standard Webhooks signing through an HTTP smoke.',
  },
  {
    app: 'teams',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; proves the team-management rules through rule tests and an HTTP smoke.',
  },
  {
    app: 'teams-class-based',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; the decorator twin of teams, proven by the same copied test suite and smoke.',
  },
  {
    app: 'durable-agent',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; proves durable runs through a scripted-model smoke and a PostgreSQL restart case.',
  },
  {
    app: 'accounts',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; proves the account flows through an HTTP smoke over memory backends.',
  },
  {
    app: 'background-jobs',
    kind: 'redundant',
    reason:
      'Same build shape as rest-api; proves the queue pipeline through an in-process HTTP smoke.',
  },
  {
    app: 'rest-api-decorators',
    kind: 'redundant',
    reason: 'Same build shape as rest-api; the class-based twin of rest-api, proved by its smoke.',
  },
  {
    app: 'accounts-decorators',
    kind: 'redundant',
    reason: 'Class-based twin of accounts; the same build shape as rest-api, proved by its smoke.',
  },
  {
    app: 'background-jobs-decorators',
    kind: 'redundant',
    reason:
      'Class-based twin of background-jobs; the same build shape as rest-api, proved by its smoke.',
  },
  {
    app: 'mcp-tools-decorators',
    kind: 'redundant',
    reason: 'Class-based twin of mcp-tools; the same build shape as rest-api, proved by its smoke.',
  },
  {
    app: 'webhooks-decorators',
    kind: 'redundant',
    reason: 'Class-based twin of webhooks; the same build shape as rest-api, proved by its smoke.',
  },
  {
    app: 'microservices-decorators',
    kind: 'unsupported',
    reason:
      'Class-based twin of microservices: its main.ts is the same self-terminating script, not a server, so an image would exit immediately.',
  },
  {
    app: 'cqrs',
    kind: 'redundant',
    reason: 'Same build shape as rest-api; differs only in the plugins it imports.',
  },
  {
    app: 'cqrs-decorators',
    kind: 'redundant',
    reason: 'Class-based twin of cqrs; the same build shape as rest-api.',
  },
  {
    app: 'database',
    kind: 'redundant',
    reason: 'Same build shape as rest-api; differs only in the plugins it imports.',
  },
  {
    app: 'di-decorators',
    kind: 'redundant',
    reason: 'Same build shape as rest-api; differs only in the plugins it imports.',
  },
  {
    app: 'grpc',
    kind: 'redundant',
    reason: 'Same build shape as rest-api; differs only in the plugins it imports.',
  },
  {
    app: 'multi-tenant',
    kind: 'redundant',
    reason: 'Same build shape as rest-api; differs only in the plugins it imports.',
  },
  {
    app: 'plugin-development',
    kind: 'redundant',
    reason: 'Same build shape as minimal; differs only in the plugins it imports.',
  },
  {
    app: 'realtime-clients',
    kind: 'redundant',
    reason:
      'Its smoke harness starts an ephemeral server; it has no long-lived production image to build.',
  },
  {
    app: 'realtime-clients-decorators',
    kind: 'redundant',
    reason:
      'Class-based twin of realtime-clients; its smoke harness starts an ephemeral server, so it has no long-lived production image to build.',
  },
  {
    app: 'static-site',
    kind: 'redundant',
    reason: 'Same build shape as minimal; differs only in the plugins it imports.',
  },
  {
    app: 'worker-pool',
    kind: 'redundant',
    reason:
      'Same server image shape as minimal; worker behavior is exercised by its real-thread smoke.',
  },
];

/** One entry in the image build matrix. */
export interface BuildTarget {
  /** Directory name under `apps/`. */
  readonly app: string;
  /** Dockerfile path, repo-root relative. */
  readonly dockerfile: string;
  /** Image tag to build. */
  readonly tag: string;
}

/** An example excluded from the build matrix, with the reason it is excluded. */
export interface ExcludedExample {
  /** Directory name under `apps/`. */
  readonly app: string;
  /**
   * `unsupported` — it cannot meaningfully be containerized at all.
   * `redundant` — an image builds fine, but covers no build behaviour the matrix lacks.
   */
  readonly kind: 'unsupported' | 'redundant';
  /** Why no image is built for it. Never empty. */
  readonly reason: string;
}

/** Which checks a run should perform. */
export interface ModeSet {
  readonly render: boolean;
  readonly build: boolean;
  readonly compose: boolean;
  readonly cluster: boolean;
  /**
   * Scaffold a workspace with the CLI, build its GENERATED Dockerfile, and run the image under
   * `--read-only` with no external network until it serves `/health` (M95a). Every other mode
   * proves this repository's own deployment objects; this is the only one that proves what a
   * user deploys.
   */
  readonly generated: boolean;
  /**
   * Scaffold a Node workspace with a `rest` and a `full-stack` member, run its root `test`, and
   * deploy it into kind with `setu workspace deploy` (M122): rollouts, a request through each
   * Service, the Secret reaching the pod, and the refusal without one. Without a cluster tool it
   * reports a skip, like `--cluster`.
   */
  readonly workspace: boolean;
  /**
   * Render mode rewrites `k8s/manifests/` instead of failing on drift.
   *
   * One implementation serves both directions — the `scripts/generate-api-docs.ts` precedent —
   * so the checker and the generator can never disagree about how a manifest is produced.
   */
  readonly write: boolean;
}

/** Result of one check: passed, failed, or skipped for want of tooling. */
export type CheckOutcome = 'passed' | 'failed' | 'skipped';

/** Difference between the freshly rendered manifests and the committed ones. */
export interface DriftReport {
  /** Rendered but not committed. */
  readonly added: readonly string[];
  /** Committed but no longer rendered. */
  readonly removed: readonly string[];
  /** Present in both with differing content. */
  readonly changed: readonly string[];
}

const DEFAULT_MODES: ModeSet = {
  render: true,
  build: true,
  compose: true,
  cluster: false,
  generated: true,
  workspace: false,
  write: false,
};

const ALL_MODE_FLAGS = [
  '--render',
  '--build',
  '--compose',
  '--cluster',
  '--generated',
  '--workspace',
  '--write',
] as const;

/**
 * Turns argv into the set of checks to run.
 *
 * With no mode flag the default set runs (render + build + compose); naming any flag runs exactly
 * the named ones. An unrecognized flag is REFUSED rather than ignored, so a typo cannot silently
 * reduce the gate to nothing.
 *
 * @param args - Raw arguments, typically `process.argv.slice(2)`
 * @returns The modes to run
 * @throws {Error} If an argument is not one of the known mode flags
 */
export function parseModes(args: readonly string[]): ModeSet {
  if (args.length === 0) return DEFAULT_MODES;
  // `--write` is a modifier, not a mode: on its own it would select no checks at all.
  if (args.every((arg) => arg === '--write')) {
    throw new Error('--write modifies --render; it selects no check on its own');
  }

  const unknown = args.filter((arg) => !(ALL_MODE_FLAGS as readonly string[]).includes(arg));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown flag(s): ${unknown.join(', ')}. Known flags: ${ALL_MODE_FLAGS.join(', ')}`,
    );
  }

  return {
    render: args.includes('--render'),
    build: args.includes('--build'),
    compose: args.includes('--compose'),
    cluster: args.includes('--cluster'),
    generated: args.includes('--generated'),
    workspace: args.includes('--workspace'),
    write: args.includes('--write'),
  };
}

/**
 * Compares freshly rendered manifests against the committed ones.
 *
 * Both maps are keyed by file name. An empty render against a non-empty committed set reports
 * every committed file as `removed`, so a render that silently produced nothing fails loudly
 * rather than passing vacuously.
 *
 * @param rendered - Freshly rendered manifests, by file name
 * @param committed - Committed manifests, by file name
 * @returns The added, removed and changed file names, each sorted
 */
export function renderDrift(
  rendered: ReadonlyMap<string, string>,
  committed: ReadonlyMap<string, string>,
): DriftReport {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  for (const [name, content] of rendered) {
    const existing = committed.get(name);
    if (existing === undefined) {
      added.push(name);
    } else if (existing !== content) {
      changed.push(name);
    }
  }
  for (const name of committed.keys()) {
    if (!rendered.has(name)) removed.push(name);
  }

  return {
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
  };
}

/** True when the report records no difference at all. */
export function isClean(report: DriftReport): boolean {
  return report.added.length === 0 && report.removed.length === 0 && report.changed.length === 0;
}

/**
 * Returns the required tools that are absent, in the order given.
 *
 * @param required - Tool names the mode needs
 * @param present - Tool names found on PATH
 * @returns The missing names, so a skip message can say which
 */
/**
 * The last lines of a failed step's captured output, indented for the report.
 *
 * A quiet step's output is otherwise discarded, so a failed image build printed only a cross
 * mark: a CI failure then gave no reason to read (M111e3).
 *
 * @param output - The step's combined stdout and stderr
 * @param lines - How many trailing non-blank lines to keep
 * @returns The indented tail, or an empty string when there was no output
 */
export function failureTail(output: string, lines = 30): string {
  return output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(-lines)
    .map((line) => `      ${line}`)
    .join('\n');
}

export function missingTools(required: readonly string[], present: readonly string[]): string[] {
  return required.filter((tool) => !present.includes(tool));
}

/**
 * Absolute paths at which `tool` would be found, given a `PATH` value.
 *
 * Presence is resolved by LOOKING for the executable rather than by running it with a guessed
 * version flag. Version flags are not uniform — `helm --version` exits 1 (it wants a bare
 * `version`), and `kubectl --version` exits 1 (it wants `version --client`) — and probing with
 * the wrong one reports an INSTALLED tool as missing, which becomes a false SKIP: a gate that
 * checked nothing while exiting like it had. A path lookup cannot rot as those CLIs change.
 *
 * @param tool - Executable name
 * @param pathValue - The `PATH` environment value; empty yields no candidates
 * @returns Candidate absolute paths, in `PATH` order
 */
export function pathCandidates(tool: string, pathValue: string): string[] {
  return pathValue
    .split(':')
    .filter((entry) => entry.length > 0)
    .map((entry) => `${entry.replace(/\/$/, '')}/${tool}`);
}

async function onPath(tool: string): Promise<boolean> {
  for (const candidate of pathCandidates(tool, process.env['PATH'] ?? '')) {
    try {
      const info = await stat(candidate);
      if (info.isFile() || info.isSymbolicLink()) return true;
    } catch {
      // Not at this PATH entry; try the next.
      continue;
    }
  }
  return false;
}

async function run(
  command: readonly string[],
  options: {
    readonly quiet?: boolean;
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const quiet = options.quiet === true;
  const output = await runProcess(command[0]!, command.slice(1), {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }),
    inherit: !quiet,
  });
  return {
    success: output.code === 0,
    // `output.stdout` throws when the stream was inherited rather than piped, so both are only
    // read in the quiet case. Callers that need either always pass quiet.
    stdout: quiet ? output.stdout : '',
    // Where kubectl puts the reason a wait timed out, which is the one thing worth printing when
    // the probe pod never reaches a terminal phase.
    stderr: quiet ? output.stderr : '',
  };
}

async function readManifestDir(directory: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for await (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.yaml')) {
      files.set(entry.name, await readFile(`${directory}/${entry.name}`, 'utf8'));
    }
  }
  return files;
}

async function checkRender(write: boolean): Promise<CheckOutcome> {
  console.log('\n▸ render: committed manifests match the chart');

  if (!(await onPath('helm'))) {
    console.log('  SKIP — missing tool(s): helm');
    return 'skipped';
  }

  const temporary = await await mkdir('.tmp', { recursive: true }).then(() =>
    mkdtemp('.tmp/test-'),
  );
  try {
    const rendered = await run(
      [
        'helm',
        'template',
        'setu',
        'k8s/chart',
        '-f',
        'k8s/render-values.yaml',
        // Pinned, and it must match NAMESPACE below. `helm template` defaults Release.Namespace to
        // "default", which silently produced a RoleBinding whose ServiceAccount subject named the
        // wrong namespace — the objects applied fine and the app simply had no permission.
        '--namespace',
        NAMESPACE,
        '--output-dir',
        temporary,
      ],
      { quiet: true },
    );
    if (!rendered.success) {
      console.error('  helm template failed');
      return 'failed';
    }

    const fresh = await readManifestDir(`${temporary}/setu-ts/templates`);
    const committed = await readManifestDir(MANIFEST_DIR);
    if (write) {
      for (const name of committed.keys()) {
        if (!fresh.has(name)) await rm(`${MANIFEST_DIR}/${name}`);
      }
      for (const [name, content] of fresh) {
        await writeFile(`${MANIFEST_DIR}/${name}`, content);
      }
      console.log(`  ✓ wrote ${fresh.size} manifest(s) to ${MANIFEST_DIR}/`);
      return 'passed';
    }

    const report = renderDrift(fresh, committed);

    if (isClean(report)) {
      console.log(`  ✓ ${committed.size} manifest(s) up to date`);
      return 'passed';
    }

    console.error('  ✗ k8s/manifests/ is out of date with k8s/chart/');
    for (const name of report.added) console.error(`      + ${name} (rendered, not committed)`);
    for (const name of report.removed) console.error(`      - ${name} (committed, not rendered)`);
    for (const name of report.changed) console.error(`      ~ ${name} (content differs)`);
    console.error('    Re-render with: pnpm run deploy:render');
    return 'failed';
  } finally {
    await rm(temporary, { recursive: true });
  }
}

async function checkBuild(): Promise<CheckOutcome> {
  console.log('\n▸ build: container images');

  if (!(await onPath('docker'))) {
    console.log('  SKIP — missing tool(s): docker');
    return 'skipped';
  }

  // Report what is deliberately NOT built, so "excluded on purpose" is visible to whoever runs
  // the gate rather than living only in a test assertion.
  for (const excluded of EXCLUDED_EXAMPLES) {
    if (excluded.kind === 'unsupported') {
      console.log(`  – ${excluded.app} (not containerizable): ${excluded.reason}`);
    }
  }
  const redundant = EXCLUDED_EXAMPLES.filter((e) => e.kind === 'redundant').map((e) => e.app);
  console.log(
    `  – ${redundant.length} example(s) buildable but not gated: ${redundant.join(', ')}`,
  );

  let ok = true;
  for (const target of BUILD_MATRIX) {
    const built = await run(
      [
        'docker',
        'build',
        '--quiet',
        '-f',
        target.dockerfile,
        '--build-arg',
        `APP=${target.app}`,
        '-t',
        target.tag,
        '.',
      ],
      { quiet: true },
    );
    console.log(`  ${built.success ? '✓' : '✗'} ${target.app} → ${target.tag}`);
    if (!built.success) {
      ok = false;
      const tail = failureTail(`${built.stdout}\n${built.stderr}`);
      if (tail !== '') console.error(tail);
    }
  }
  return ok ? 'passed' : 'failed';
}

async function checkCompose(): Promise<CheckOutcome> {
  console.log('\n▸ compose: local development stack');

  if (!(await onPath('docker'))) {
    console.log('  SKIP — missing tool(s): docker');
    return 'skipped';
  }

  let ok = true;
  for (const args of [
    ['docker', 'compose', '-f', 'docker/compose.yaml', 'config'],
    ['docker', 'compose', '-f', 'docker/compose.yaml', '--profile', 'telemetry', 'config'],
  ]) {
    const result = await run(args, { quiet: true });
    const label = args.includes('telemetry') ? 'telemetry profile' : 'default profile';
    console.log(`  ${result.success ? '✓' : '✗'} ${label} resolves`);
    if (!result.success) ok = false;
  }
  return ok ? 'passed' : 'failed';
}

/**
 * Parameters of the generated-deployment proof, fixed rather than derived.
 *
 * Every value is a CONSTANT so two runs produce byte-identical scaffolds: Docker layers key on
 * file content, so an identical `deno.json` turns the second run's build into cache hits instead
 * of a second full jsr.io resolution. A different port or workspace name per run would be
 * uncacheable by construction.
 */
const GENERATED_WORKSPACE = 'acme';
const GENERATED_MEMBER = 'orders';
const GENERATED_PORT = 3000;
const GENERATED_IMAGE_PREFIX = 'setu/generated-gate:m95a';
const GENERATED_CONTAINER_PREFIX = 'setu-generated-gate';
/** Extra generated image case proving the CSS build is copied into production. */
export const GENERATED_VIEW_CASE = 'node-rest-view';
const GENERATED_PROBE_ATTEMPTS = 120;
const GENERATED_PROBE_INTERVAL_MS = 1_000;

/**
 * The `setu` arguments that add the generated gate's member: a microservice WITH the devtool, so
 * every built image is proved to exclude what `--devtool` adds (M101f V8-21) — a member without it
 * would make the exclusion check below pass vacuously.
 */
export const GENERATED_MEMBER_ARGS: readonly string[] = [
  'g',
  'app',
  GENERATED_MEMBER,
  '--devtool',
  '--template',
  'microservice',
];

/**
 * The manifest layouts each built: a commented `deno.json`, a `deno.jsonc`, and a member whose
 * imports are inherited from the workspace root — the import pruning must hold in all three.
 */
export const GENERATED_LAYOUTS: readonly string[] = [
  'commented-json',
  'jsonc',
  'inherited-imports',
];

/**
 * The shell check run inside the built image: no development entry, and no connector PACKAGE in
 * the module cache or the project's `node_modules`.
 *
 * It matches package PATHS, never file contents: the framework now installs from npm, whose
 * tarballs carry each package's README, and the events and queue READMEs name the connector in
 * prose — a content grep reported both as cached connector source. The first clause is a positive
 * control: a cache that moved, or holds no framework package at all, would otherwise let the
 * absence check pass without having looked anywhere.
 */
export const PRODUCTION_DEVTOOL_PROBE: string = [
  `test -n "$(find /deno-dir -path '*@setu-ts/kernel*' -print -quit)"`,
  `test ! -e /srv/apps/${GENERATED_MEMBER}/main.dev.ts`,
  // `|| true`: a member with no `node_modules` makes find exit non-zero, which must not end the
  // chain before the absence is checked.
  `found="$(find /deno-dir /srv/node_modules -path '*diagnostics-plugin*' 2>/dev/null || true)"`,
  `echo "$found"`,
  `test -z "$found"`,
].join(' && ');

/**
 * Converts a file URL into the native path `Deno.Command` expects.
 *
 * `URL.pathname` deliberately retains percent encoding, which makes a checkout path containing a
 * space become a nonexistent `%20` path when it is passed to `deno run`.
 *
 * @param fileUrl - The source file URL
 * @returns The decoded native filesystem path
 */
export function nativeFilePath(fileUrl: URL): string {
  return fileURLToPath(fileUrl);
}

/**
 * How the gate runs the CLI: as the published `setu` binary runs — `src/bin.ts` on Node, its
 * TypeScript loaded through `tsx` and `@setu-ts/*` mapped to this tree's sources. Absolute, because
 * scaffold steps run with the WORKSPACE as their cwd.
 */
export const CLI_COMMAND: readonly string[] = [
  'node',
  '--import',
  new URL('../scripts/lib/source-register.ts', import.meta.url).href,
  '--import',
  new URL('../packages/cli/node_modules/tsx/dist/esm/index.mjs', import.meta.url).href,
  nativeFilePath(new URL('../packages/cli/src/bin.ts', import.meta.url)),
];

/** Resources owned by one generated-deployment gate invocation. */
export interface GeneratedResources {
  /** Unique Docker image tag for this invocation. */
  readonly image: string;
  /** Unique Docker container name for this invocation. */
  readonly container: string;
  /** Broker sharing an isolated loopback namespace with the application. */
  readonly broker: string;
}

/**
 * Gives a generated-deployment check Docker resources it alone owns.
 *
 * Parallel checks share a Docker daemon in CI and locally, so a fixed name lets one run delete
 * another's container. Docker layer caching remains content-addressed even though the final tag
 * is unique.
 *
 * @returns The image tag and container name for this invocation
 */
export function generatedResources(): GeneratedResources {
  const suffix = crypto.randomUUID();
  return {
    image: `${GENERATED_IMAGE_PREFIX}-${suffix}`,
    container: `${GENERATED_CONTAINER_PREFIX}-${suffix}`,
    broker: `${GENERATED_CONTAINER_PREFIX}-broker-${suffix}`,
  };
}

/**
 * Installs the scaffold exactly as its printed next step requests, resolves the
 * selected application's entry point into that root lockfile, then builds its
 * Dockerfile.
 *
 * The framework resolves from npm (through the overlay), and the npm section of
 * the lockfile is deterministic — measured in M111d across three cold installs
 * with fresh caches, which wrote byte-identical sections. That is why no edge is
 * stripped here any more: the strip existed because Deno recorded a JSR
 * package's npm edges nondeterministically, which the npm path does not.
 *
 * @param root - Generated workspace root
 * @param image - Image tag owned by this invocation
 * @param registry - The overlay URL every install resolves the framework from
 * @param execute - Subprocess seam for the ordered-command regression test
 * @returns The install/cache failure, or the image build result
 */
export async function buildGeneratedImage(
  root: string,
  image: string,
  registry: string,
  execute: typeof run = run,
): ReturnType<typeof run> {
  const env = { NPM_CONFIG_REGISTRY: registry };
  const installed = await execute(['deno', 'install'], { quiet: true, cwd: root, env });
  if (!installed.success) return installed;

  const cached = await execute(
    ['deno', 'cache', '--lock=deno.lock', `apps/${GENERATED_MEMBER}/main.ts`],
    { quiet: true, cwd: root, env },
  );
  if (!cached.success) return cached;

  // The image's own install step resolves the framework from the same registry, reached on the
  // host's loopback — hence the host network for the BUILD only; the container runs with none.
  return await execute(
    [
      'docker',
      'build',
      '--quiet',
      '--network',
      'host',
      '-f',
      `${root}/docker/Dockerfile`,
      '--build-arg',
      `MEMBER=${GENERATED_MEMBER}`,
      '--build-arg',
      `NPM_CONFIG_REGISTRY=${registry}`,
      '-t',
      image,
      root,
    ],
    { quiet: true },
  );
}

/** Installs a generated Node or Bun project's lockfile, then builds its own Dockerfile. */
export async function buildGeneratedNodeImage(
  root: string,
  image: string,
  registry: string,
  workspace: boolean,
  execute: typeof run = run,
  runtime: 'node' | 'bun' = 'node',
): ReturnType<typeof run> {
  const install =
    runtime === 'bun' ? ['bun', 'install'] : ['npm', 'install', '--no-audit', '--no-fund'];
  const installed = await execute(install, {
    quiet: true,
    cwd: root,
    env: { NPM_CONFIG_REGISTRY: registry },
  });
  if (!installed.success) return installed;
  return execute(
    [
      'docker',
      'build',
      '--quiet',
      '--network',
      'host',
      '-f',
      `${root}/${workspace ? 'docker/' : ''}Dockerfile`,
      ...(workspace ? ['--build-arg', `MEMBER=${GENERATED_MEMBER}`] : []),
      '--build-arg',
      `NPM_CONFIG_REGISTRY=${registry}`,
      '-t',
      image,
      root,
    ],
    { quiet: true },
  );
}

/** Proves runtime NODE_ENV using the image's own executable, without starting the app. */
async function checkImageEnvironment(
  image: string,
  runtime: 'node' | 'bun' | 'deno',
): Promise<void> {
  const expression =
    runtime === 'deno'
      ? "console.log(Deno.env.get('NODE_ENV'))"
      : 'console.log(process.env.NODE_ENV)';
  const result = await run(
    [
      'docker',
      'run',
      '--rm',
      '--network',
      'none',
      '--entrypoint',
      runtime,
      image,
      runtime === 'deno' ? 'eval' : '-e',
      expression,
    ],
    { quiet: true },
  );
  if (!result.success || result.stdout.trim() !== 'production')
    throw new Error(`${runtime} image NODE_ENV is not production`);
}

/** Negative builds must reach the project's check, and Bun must require its committed lock. */
async function checkGeneratedBuildRefusals(
  root: string,
  image: string,
  registry: string,
  runtime: 'bun' | 'deno',
  workspace: boolean,
): Promise<void> {
  const build = () =>
    run(
      [
        'docker',
        'build',
        '--network',
        'host',
        '-f',
        `${root}/${workspace ? 'docker/' : ''}Dockerfile`,
        ...(workspace ? ['--build-arg', `MEMBER=${GENERATED_MEMBER}`] : []),
        '--build-arg',
        `NPM_CONFIG_REGISTRY=${registry}`,
        '-t',
        image,
        root,
      ],
      { quiet: true },
    );
  const main = `${root}/${workspace ? `apps/${GENERATED_MEMBER}/` : ''}main.ts`;
  const original = await readFile(main, 'utf8');
  try {
    await writeFile(
      main,
      original + '\nconst setuDeployTypeError: string = 123;\nconsole.log(setuDeployTypeError);\n',
    );
    const broken = await build();
    if (broken.success || !/TS2322|not assignable/.test(broken.stdout + broken.stderr))
      throw new Error(
        `${runtime} image did not reject a type error through its check task: ${broken.stdout}${broken.stderr}`,
      );
  } finally {
    await writeFile(main, original);
  }
  if (runtime === 'bun') {
    const lock = `${root}/bun.lock`;
    await rename(lock, `${lock}.saved`);
    try {
      const missing = await build();
      if (
        missing.success ||
        !(missing.stdout + missing.stderr).includes(
          'bun.lock is missing: run bun install and commit bun.lock',
        )
      )
        throw new Error('Bun image did not refuse its missing lockfile');
    } finally {
      await rename(`${lock}.saved`, lock);
    }
  }
  const clean = await build();
  if (!clean.success) throw new Error(clean.stdout + clean.stderr);
  console.log(
    `  ✓ ${runtime} rejects a type error${runtime === 'bun' ? ' and a missing bun.lock' : ''}; clean image builds`,
  );
}

/**
 * Rewrites the generated workspace's billing and orders images to the gate image.
 *
 * @param yaml - Generated Compose YAML
 * @param workspaceName - The workspace name recorded in its manifest
 * @param image - The gate image tag built for this run
 * @returns Compose YAML whose generated member images name that built tag
 */
export function rewriteGeneratedComposeImages(
  yaml: string,
  workspaceName: string,
  image: string,
): string {
  const escapedName = workspaceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`image: ${escapedName}-(billing|orders):dev(?=\\s|$)`, 'g');
  return yaml.replace(pattern, (_match, member: string) => `image: ${image}-${member}`);
}

/** Compose waits for the declared sibling to become healthy before starting its caller. */
async function checkGeneratedCompose(directory: string, registry: string): Promise<boolean> {
  const resources = generatedResources();
  const name = 'compose-order';
  const root = `${directory}/${name}`;
  const cli = (args: readonly string[]) =>
    run([...CLI_COMMAND, ...args], { quiet: true, cwd: directory });
  const compose = (...args: string[]) =>
    run(
      [
        'docker',
        'compose',
        '-p',
        resources.container,
        '-f',
        `${root}/docker/compose.yaml`,
        ...args,
      ],
      { quiet: true, cwd: directory },
    );
  try {
    const created = await cli([
      'new',
      name,
      '--workspace',
      '--runtime',
      'node',
      '--port',
      String(GENERATED_PORT + 100),
    ]);
    if (!created.success) throw new Error(created.stderr);
    for (const member of ['billing', 'orders']) {
      const added = await cli([
        'generate',
        'app',
        member,
        '--template',
        'rest',
        ...(member === 'orders' ? ['--depends-on', 'billing'] : []),
        '--dir',
        root,
      ]);
      if (!added.success) throw new Error(added.stderr);
    }
    const installed = await run(['npm', 'install', '--no-audit', '--no-fund'], {
      quiet: true,
      cwd: root,
      env: { NPM_CONFIG_REGISTRY: registry },
    });
    if (!installed.success) throw new Error(installed.stderr);
    const path = `${root}/docker/compose.yaml`;
    const yaml = rewriteGeneratedComposeImages(await readFile(path, 'utf8'), name, resources.image);
    await writeFile(path, yaml);
    // The generated dependency is what this step proves: orders waits for billing to be HEALTHY,
    // and billing has the healthcheck that condition needs (Compose refuses it otherwise).
    const config = await compose('config', '--format', 'json');
    if (!config.success) throw new Error(config.stdout + config.stderr);
    const services = (
      JSON.parse(config.stdout) as {
        services: Record<
          string,
          {
            depends_on?: Record<string, { condition?: string }>;
            healthcheck?: unknown;
            build?: { context?: string; dockerfile?: string; args?: Record<string, string> };
          }
        >;
      }
    ).services;
    if (services['orders']?.depends_on?.['billing']?.condition !== 'service_healthy')
      throw new Error('orders does not depend on billing with condition service_healthy');
    if (services['billing']?.healthcheck === undefined)
      throw new Error('billing has no healthcheck');
    // Built with `docker build --network host` like the gate's other images, not `compose build`:
    // Compose's bake builder refuses a host-network build without an explicit entitlement. The
    // context, Dockerfile and MEMBER come from the generated `build:` block, so it is the one
    // built.
    for (const member of ['billing', 'orders']) {
      const build = services[member]?.build;
      if (build?.context === undefined || build.dockerfile === undefined)
        throw new Error(`${member} has no generated build context and Dockerfile`);
      if (build.args?.['MEMBER'] !== member)
        throw new Error(`${member}'s generated build does not pass MEMBER=${member}`);
      const built = await run(
        [
          'docker',
          'build',
          '--network',
          'host',
          '-f',
          resolve(build.context, build.dockerfile),
          ...Object.entries(build.args).flatMap(([name, value]) => [
            '--build-arg',
            `${name}=${value}`,
          ]),
          '--build-arg',
          `NPM_CONFIG_REGISTRY=${registry}`,
          '-t',
          `${resources.image}-${member}`,
          build.context,
        ],
        { quiet: true },
      );
      if (!built.success) throw new Error(built.stdout + built.stderr);
    }
    const up = await compose('up', '--wait', '--wait-timeout', '180', '--no-build');
    if (!up.success) throw new Error(up.stdout + up.stderr);
    const starts: string[] = [];
    for (const member of ['billing', 'orders']) {
      const id = await compose('ps', '-q', member);
      const state = await run(
        [
          'docker',
          'inspect',
          '-f',
          '{{.State.Health.Status}} {{.State.StartedAt}}',
          id.stdout.trim(),
        ],
        { quiet: true },
      );
      if (!state.success || !state.stdout.startsWith('healthy '))
        throw new Error(`${member} is not healthy`);
      starts.push(state.stdout.trim().slice('healthy '.length));
    }
    if (starts[0]! >= starts[1]!) throw new Error('orders did not start after billing');
    console.log(
      '  ✓ Compose config gives orders service_healthy on billing; billing started first; both healthy',
    );
    return true;
  } catch (cause) {
    console.error(`  ✗ Compose order: ${cause instanceof Error ? cause.message : String(cause)}`);
    return false;
  } finally {
    await compose('down', '--volumes');
    for (const member of ['billing', 'orders'])
      await run(['docker', 'image', 'rm', '-f', `${resources.image}-${member}`], { quiet: true });
  }
}

/** Generated Node images must serve with no writable root and no external network. */
async function checkGeneratedNode(
  directory: string,
  registry: string,
  workspace: boolean,
  runtime: 'node' | 'bun' = 'node',
  view = false,
): Promise<boolean> {
  const name = view ? GENERATED_VIEW_CASE : `${runtime}-${workspace ? 'workspace' : 'standalone'}`;
  const root = `${directory}/${name}`;
  const resources = generatedResources();
  const cli = (args: readonly string[]) =>
    run([...CLI_COMMAND, ...args], { quiet: true, cwd: directory });
  try {
    const created = await cli([
      'new',
      name,
      '--runtime',
      runtime,
      ...(workspace ? ['--workspace'] : ['--template', 'rest']),
    ]);
    if (!created.success) throw new Error(created.stderr);
    if (workspace) {
      const member = await cli([
        'generate',
        'app',
        GENERATED_MEMBER,
        '--template',
        'rest',
        '--dir',
        root,
      ]);
      const library = await cli([
        'generate',
        'library',
        'shared',
        '--scope',
        'm120',
        '--dir',
        root,
      ]);
      if (!member.success || !library.success) throw new Error(member.stderr + library.stderr);
      const mainPath = `${root}/apps/${GENERATED_MEMBER}/main.ts`;
      const source = await readFile(mainPath, 'utf8');
      await writeFile(
        mainPath,
        "import { shared } from '@m120/shared';\n" +
          source.replace(
            'await app.start(',
            "app.router.get('/library', (ctx) => ctx.response.json({ value: shared('image') }));\nawait app.start(",
          ),
      );
    }
    if (view) {
      const added = await cli(['add', 'view', '--dir', root]);
      if (!added.success) throw new Error(added.stderr);
    }
    const built = await buildGeneratedNodeImage(
      root,
      resources.image,
      registry,
      workspace,
      run,
      runtime,
    );
    if (!built.success) throw new Error(built.stdout + built.stderr);
    await checkImageEnvironment(resources.image, runtime);
    if (runtime === 'bun')
      await checkGeneratedBuildRefusals(root, resources.image, registry, runtime, workspace);
    const started = await run(
      [
        'docker',
        'run',
        '-d',
        '--name',
        resources.container,
        '--read-only',
        '--network',
        'none',
        resources.image,
      ],
      { quiet: true },
    );
    if (!started.success) throw new Error(started.stderr);
    for (let attempt = 0; attempt < GENERATED_PROBE_ATTEMPTS; attempt++) {
      const probe = await run(
        [
          'docker',
          'exec',
          resources.container,
          'wget',
          '-q',
          '-O',
          '-',
          'http://127.0.0.1:3000/health',
        ],
        { quiet: true },
      );
      if (probe.success) {
        if (workspace) {
          const library = await run(
            [
              'docker',
              'exec',
              resources.container,
              'wget',
              '-q',
              '-O',
              '-',
              'http://127.0.0.1:3000/library',
            ],
            { quiet: true },
          );
          if (!library.success || !library.stdout.includes('shared: image'))
            throw new Error(`Library value missing: ${library.stdout}${library.stderr}`);
        }
        if (view) {
          const page = await run(
            [
              'docker',
              'exec',
              resources.container,
              'wget',
              '-q',
              '-O',
              '-',
              'http://127.0.0.1:3000/ui',
            ],
            { quiet: true },
          );
          const css = await run(
            [
              'docker',
              'exec',
              resources.container,
              'wget',
              '-S',
              '-O',
              '-',
              'http://127.0.0.1:3000/assets/app.css',
            ],
            { quiet: true },
          );
          if (
            !page.success ||
            !page.stdout.includes('data-shell="frame"') ||
            !css.success ||
            !css.stdout.includes('.h-dvh') ||
            !/content-type: text\/css/i.test(css.stderr)
          ) {
            throw new Error(
              `View or CSS missing from read-only image: ${page.stderr}${css.stderr}`,
            );
          }
          console.log('  ✓ /ui 200 and /assets/app.css 200 text/css with .h-dvh');
        }
        console.log(
          `  ✓ ${name} served /health${workspace ? ' and bundled library value' : ''} read-only, network none`,
        );
        return true;
      }
      const state = await run(
        ['docker', 'inspect', '-f', '{{.State.Running}}', resources.container],
        { quiet: true },
      );
      if (state.stdout.trim() !== 'true') break;
      await new Promise((resolve) => setTimeout(resolve, GENERATED_PROBE_INTERVAL_MS));
    }
    throw new Error(`The generated ${runtime} image did not serve /health`);
  } catch (cause) {
    const logs = await run(['docker', 'logs', resources.container], { quiet: true });
    console.error(
      `  ✗ ${name}: ${cause instanceof Error ? cause.message : String(cause)}\n${logs.stdout}${logs.stderr}`,
    );
    return false;
  } finally {
    await run(['docker', 'rm', '-f', resources.container], { quiet: true });
    await run(['docker', 'image', 'rm', '-f', resources.image], { quiet: true });
  }
}

/**
 * Proves the deployment a user actually gets, which until M95a nothing did.
 *
 * Every other mode exercises this repository's own `docker/` and `k8s/`; the files a scaffolded
 * workspace deploys with were generated, managed, and never once built by a gate. This mode
 * scaffolds a real workspace with the real CLI, builds its generated Dockerfile, and runs the
 * image under the posture the generated Kubernetes manifest sets — `readOnlyRootFilesystem: true`
 * with exactly one writable path (`/tmp`, mirrored here as a tmpfs) — and no external network,
 * which is an air-gapped cluster's reachability. Its Redis broker owns a `--network none`
 * namespace; the application shares it, so only loopback Redis remains reachable. Success is a
 * SERVED `/health` response, not a live
 * process: the failure this closes kills the process at import, but a warm-list regression
 * could equally leave it running and unable to serve, and a gate that watched only for an exit
 * would call that a pass.
 *
 * The probe runs INSIDE the container because its network namespace leaves no interface a host
 * poll could reach; the container that dies at import is caught by its state check, and its logs
 * are printed before the failure is reported.
 *
 * @returns The outcome of the generated-deployment check
 */
async function checkGenerated(): Promise<CheckOutcome> {
  console.log('\n▸ generated: a scaffolded workspace serves under its own security posture');

  if (!(await onPath('docker'))) {
    console.log('  SKIP — missing tool(s): docker');
    return 'skipped';
  }

  await mkdir('.tmp', { recursive: true });
  // Absolute: the CLI runs with this directory as its cwd, so a relative `--dir` below would be
  // resolved against it a second time (`.tmp/test-x/.tmp/test-x/acme`).
  const workspace = resolve(await mkdtemp('.tmp/test-'));
  const root = `${workspace}/${GENERATED_WORKSPACE}`;
  const resources = generatedResources();
  // Nothing is on npm until the cut, and the scaffold pins the CLI's own version, so the
  // framework installs from the tree's own packs; everything else through it from npm.
  let overlay: Awaited<ReturnType<typeof startRegistryOverlay>> | undefined;
  try {
    // Inside the `try`: packing the tree can fail (no `pnpm install`, a build error), and that
    // must report as this mode failing — with the temp workspace removed — not escape the run.
    try {
      overlay = await startRegistryOverlay({
        root: process.cwd(),
        cacheDirectory: registryCacheDirectory(),
      });
    } catch (cause) {
      console.error(
        `  ✗ the local registry overlay did not start (run \`pnpm install\` first): ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
      return 'failed';
    }
    // Scaffold exactly what a user gets, with the real CLI as a subprocess. Scaffolding writes
    // files, then the printed install step resolves the workspace before the image build.
    const cli = (args: readonly string[]) =>
      run([...CLI_COMMAND, ...args], { quiet: true, cwd: workspace });
    const created = await cli([
      'new',
      GENERATED_WORKSPACE,
      '--workspace',
      '--runtime',
      'deno',
      '--broker',
      'redis',
      '--port',
      String(GENERATED_PORT),
    ]);
    const member = await cli([...GENERATED_MEMBER_ARGS, '--dir', root]);
    if (!created.success || !member.success) {
      console.error('  ✗ scaffolding the workspace failed');
      if (!created.success) console.error(created.stderr);
      if (!member.success) console.error(member.stderr);
      return 'failed';
    }
    // M120 §3.15: a library adds a workspace symlink under node_modules, and a root
    // `nodeModulesDir: "auto"` — which a full-stack member sets (M36c), though a redis
    // workspace cannot take one — is the pair under which every member's image once
    // died read-only re-creating that symlink. The key is set as that member would.
    const library = await cli(['generate', 'library', 'shared', '--scope', 'm120', '--dir', root]);
    if (!library.success) {
      console.error('  ✗ adding the library failed');
      console.error(library.stderr);
      return 'failed';
    }
    const rootManifestPath = `${root}/deno.json`;
    const rootManifest = JSON.parse(await readFile(rootManifestPath, 'utf8')) as Record<
      string,
      unknown
    >;
    await writeFile(
      rootManifestPath,
      `${JSON.stringify({ ...rootManifest, nodeModulesDir: 'auto' }, null, 2)}\n`,
    );

    // Build the user Dockerfile against all supported manifest layouts. The last
    // layout also proves a member can inherit imports from the workspace root.
    const memberManifest = `${root}/apps/${GENERATED_MEMBER}/deno.json`;
    const memberJsonc = `${memberManifest}c`;
    const memberSource = await readFile(memberManifest, 'utf8');
    for (const layout of GENERATED_LAYOUTS) {
      if (layout === 'commented-json') {
        await writeFile(memberManifest, `// Member configuration\n${memberSource}`);
      } else if (layout === 'jsonc') {
        await rename(memberManifest, memberJsonc);
      } else {
        const member = JSON.parse(memberSource) as { imports?: Record<string, string> };
        const rootPath = `${root}/deno.json`;
        const rootManifest = JSON.parse(await readFile(rootPath, 'utf8')) as {
          imports?: Record<string, string>;
        };
        rootManifest.imports = { ...rootManifest.imports, ...member.imports };
        delete member.imports;
        await writeFile(rootPath, `${JSON.stringify(rootManifest, null, 2)}\n`);
        await writeFile(
          memberJsonc,
          `// Imports inherited from the root\n${JSON.stringify(member, null, 2)}\n`,
        );
      }
      console.log(`  installing and building the generated image (${layout}) …`);
      const built = await buildGeneratedImage(root, resources.image, overlay.url);
      if (!built.success) {
        console.error(`  ✗ the generated workspace failed to install or build (${layout})`);
        console.error(built.stderr);
        return 'failed';
      }
      await checkImageEnvironment(resources.image, 'deno');
      if (layout === GENERATED_LAYOUTS[0])
        await checkGeneratedBuildRefusals(root, resources.image, overlay.url, 'deno', true);
      const connectorCache = await run(
        [
          'docker',
          'run',
          '--rm',
          '--read-only',
          '--network',
          'none',
          '--entrypoint',
          'sh',
          resources.image,
          '-c',
          PRODUCTION_DEVTOOL_PROBE,
        ],
        { quiet: true },
      );
      if (!connectorCache.success) {
        console.error(`  ✗ production carries a devtool entry or cached connector (${layout})`);
        // The probe's grep prints every matching path, which is what says WHERE.
        console.error(connectorCache.stdout + connectorCache.stderr);
        return 'failed';
      }
      console.log(`  ✓ production excludes the devtool (${layout})`);
    }

    // Lazy driver imports must actually run. The old memory-only scaffold passed
    // even with --no-lock after install. Redis loads the ioredis driver and its
    // transitive npm modules. Redis and the app share a network-none namespace:
    // loopback reaches the broker, while npm/jsr remain unreachable.
    const broker = await run(
      ['docker', 'run', '-d', '--name', resources.broker, '--network', 'none', 'redis:7'],
      { quiet: true },
    );
    if (!broker.success) {
      console.error(broker.stderr);
      return 'failed';
    }
    let brokerReady = false;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const ready = await run(['docker', 'exec', resources.broker, 'redis-cli', 'ping'], {
        quiet: true,
      });
      if (ready.success) {
        brokerReady = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, GENERATED_PROBE_INTERVAL_MS));
    }
    if (!brokerReady) {
      const logs = await run(['docker', 'logs', resources.broker], { quiet: true });
      console.error(`  ✗ isolated Redis did not become ready: ${logs.stdout}${logs.stderr}`);
      return 'failed';
    }

    // Deliberately WITHOUT --rm: a container that crash-loops at import is the failure this
    // gate exists to catch, and its logs — the only record of which specifier Deno tried to
    // record — must survive until they are read below. `resources.container` is unique to this
    // invocation, so cleanup can never remove a concurrent check's container.
    const started = await run(
      [
        'docker',
        'run',
        '-d',
        '--name',
        resources.container,
        '--read-only',
        '--network',
        `container:${resources.broker}`,
        '--tmpfs',
        '/tmp',
        resources.image,
      ],
      { quiet: true },
    );
    if (!started.success) {
      console.error('  ✗ the image did not start');
      console.error(started.stderr);
      return 'failed';
    }

    let served = false;
    for (let attempt = 0; attempt < GENERATED_PROBE_ATTEMPTS; attempt += 1) {
      const probe = await run(
        [
          'docker',
          'exec',
          resources.container,
          'wget',
          '-q',
          '-O',
          '/dev/null',
          `http://127.0.0.1:${GENERATED_PORT}/health`,
        ],
        { quiet: true },
      );
      if (probe.success) {
        served = true;
        break;
      }
      // A container that exited is the defect, caught early: read its logs instead of polling
      // a corpse for the remaining attempts.
      const state = await run(
        ['docker', 'inspect', '-f', '{{.State.Running}}', resources.container],
        { quiet: true },
      );
      if (state.stdout.trim() !== 'true') break;
      await new Promise((resolve) => setTimeout(resolve, GENERATED_PROBE_INTERVAL_MS));
    }

    const logs = await run(['docker', 'logs', resources.container], { quiet: true });
    if (!served) {
      console.error(
        '  ✗ the member never served /health under --read-only with no external network',
      );
      console.error(logs.stdout + logs.stderr);
      return 'failed';
    }
    console.log('  ✓ served /health under --read-only with no external network');
    for (const workspaceCase of [true, false]) {
      if (!(await checkGeneratedNode(workspace, overlay.url, workspaceCase))) return 'failed';
    }
    if (!(await checkGeneratedNode(workspace, overlay.url, false, 'node', true))) return 'failed';
    if (!(await checkGeneratedCompose(workspace, overlay.url))) return 'failed';
    // M120 §3.11/§3.14: a Bun member importing a library, so the image proves the
    // root bunfig.toml's hoisted linker reaches the production install. The host
    // install needs Bun; without it the case is skipped by name, like a missing
    // docker, never silently (CI installs it).
    if (!(await onPath('bun'))) {
      console.log('  SKIP — bun-workspace: missing tool(s): bun');
    } else if (!(await checkGeneratedNode(workspace, overlay.url, true, 'bun'))) {
      return 'failed';
    }
    return 'passed';
  } finally {
    await run(['docker', 'rm', '-f', resources.container], { quiet: true });
    await run(['docker', 'rm', '-f', '-v', resources.broker], { quiet: true });
    await run(['docker', 'image', 'rm', '-f', resources.image], { quiet: true });
    await overlay?.close();
    await rm(workspace, { recursive: true });
  }
}

const MANIFEST_DIR = 'k8s/manifests';

const CLUSTER_NAME = 'setu-deploy-gate';
const NAMESPACE = 'setu';
const RELEASE = 'setu';

/** The workspace the M122 gate scaffolds, its namespace, and its members' first port. */
const WORKSPACE_GATE = { name: 'shop', namespace: 'setu-m122', port: 3700 } as const;

/**
 * A route the workspace gate adds to its `orders` member before building it: never generated.
 *
 * It makes 20 gRPC calls through the member's OWN client and discovery (the SRV arm in the
 * cluster), recording the instance discovery picked for each call: the client asks discovery
 * for an instance on every call (`grpc-client.ts`), so a successful call went to the instance
 * recorded for it. It then makes one discovered HTTP call to an HTTP sibling. Plain string
 * concatenation, so the source holds no backtick and no `${`.
 */
const DEPLOY_PROBE_ROUTE = [
  "import { create, createFileRegistry } from '@bufbuild/protobuf';",
  "import { FileDescriptorProtoSchema } from '@bufbuild/protobuf/wkt';",
  "import { grpcClient } from '@setu-ts/grpc-plugin';",
  "import { CAPABILITIES } from '@setu-ts/common';",
  "import type { IApplication, IServiceDiscovery } from '@setu-ts/common';",
  '',
  'const file = create(FileDescriptorProtoSchema, {',
  "  name: 'health-client.proto',",
  "  package: 'grpc.health.v1',",
  "  syntax: 'proto3',",
  '  messageType: [',
  "    { name: 'HealthCheckRequest', field: [{ name: 'service', number: 1, type: 9 }] },",
  "    { name: 'HealthCheckResponse', field: [{ name: 'status', number: 1, type: 14, typeName: '.grpc.health.v1.ServingStatus' }] },",
  '  ],',
  "  enumType: [{ name: 'ServingStatus', value: [{ name: 'UNKNOWN', number: 0 }, { name: 'SERVING', number: 1 }] }],",
  "  service: [{ name: 'Health', method: [{ name: 'Check', inputType: '.grpc.health.v1.HealthCheckRequest', outputType: '.grpc.health.v1.HealthCheckResponse' }] }],",
  '});',
  '',
  'interface HealthClient {',
  '  check(request: { service: string }): Promise<{ status: number }>;',
  '}',
  '',
  'export function registerDeployProbe(app: IApplication, target: string, sibling: string): void {',
  "  const definition = createFileRegistry(file, () => undefined).getService('grpc.health.v1.Health');",
  "  if (definition === undefined) throw new Error('missing health descriptor');",
  "  app.router.get('/__deploy-probe', async (ctx) => {",
  '    const discovery = app.services.get<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY);',
  '    const picked: string[] = [];',
  '    const pick = discovery.pick.bind(discovery);',
  '    discovery.pick = async (name, options) => {',
  '      const instance = await pick(name, options);',
  '      if (name === target && instance !== null) picked.push(instance.host);',
  '      return instance;',
  '    };',
  '    try {',
  '      const client = grpcClient(app.services, definition, target) as unknown as HealthClient;',
  '      for (let call = 0; call < 20; call++) {',
  "        const response = await client.check({ service: '' });",
  "        if (response.status !== 1) throw new Error('call ' + call + ' did not report SERVING');",
  '      }',
  '      const instance = await pick(sibling);',
  "      if (instance === null) throw new Error('discovery found no ' + sibling);",
  "      const health = await fetch('http://' + instance.host + ':' + instance.port + '/health');",
  '      return ctx.response.json({ ok: true, picked, sibling: health.status });',
  '    } catch (cause) {',
  '      return ctx.response.json({ ok: false, picked, error: String(cause) });',
  '    } finally {',
  '      discovery.pick = pick;',
  '    }',
  '  });',
  '}',
  '',
].join('\n');

/**
 * A namespace owned by one gate run: the base name and the run's suffix. Kubernetes names are
 * DNS labels, so the result is checked against that grammar rather than trusted.
 *
 * @param base - The row's namespace stem
 * @param suffix - This run's suffix, lower-case hex
 * @returns The namespace this run creates and deletes
 */
export function runNamespace(base: string, suffix: string): string {
  const name = `${base}-${suffix}`;
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(name)) {
    throw new RangeError(`${name} is not a Kubernetes namespace name`);
  }
  return name;
}

/**
 * Whether a `setu workspace deploy` result is either a success or the one failure a member that
 * cannot become ready produces: everything is applied before the rollout wait, so the applied
 * objects can still be inspected.
 *
 * @param result - The deploy run
 * @returns Whether the objects were applied
 */
export function appliedDespiteRollout(result: { success: boolean; stderr: string }): boolean {
  return result.success || result.stderr.includes('did not finish rolling out within');
}

/**
 * The environment a member's pod is given, composed from its Deployment: each container `env`
 * value, then every ConfigMap and Secret its `envFrom` names. A pod that never becomes ready (a
 * member whose broker does not exist) is given exactly this, so it is read without the pod.
 *
 * @param deployment - `kubectl get deployment -o json`
 * @param configMaps - Each named ConfigMap's `data`
 * @param secrets - Each named Secret's `data`, base64-encoded as Kubernetes returns it
 * @returns The composed variables
 */
export function composedEnvironment(
  deployment: {
    spec?: {
      template?: {
        spec?: {
          containers?: ReadonlyArray<{
            env?: ReadonlyArray<{ name: string; value?: string }>;
            envFrom?: ReadonlyArray<{
              configMapRef?: { name: string };
              secretRef?: { name: string };
            }>;
          }>;
        };
      };
    };
  },
  configMaps: ReadonlyMap<string, Readonly<Record<string, string>>>,
  secrets: ReadonlyMap<string, Readonly<Record<string, string>>>,
): Map<string, string> {
  const composed = new Map<string, string>();
  for (const container of deployment.spec?.template?.spec?.containers ?? []) {
    for (const source of container.envFrom ?? []) {
      const data =
        source.configMapRef !== undefined
          ? configMaps.get(source.configMapRef.name)
          : source.secretRef !== undefined
            ? secrets.get(source.secretRef.name)
            : undefined;
      for (const [key, value] of Object.entries(data ?? {})) {
        composed.set(
          key,
          source.secretRef !== undefined ? Buffer.from(value, 'base64').toString('utf8') : value,
        );
      }
    }
    for (const entry of container.env ?? []) composed.set(entry.name, entry.value ?? '');
  }
  return composed;
}

/**
 * Whether one SRV target names the pod at `ip`: Kubernetes names a headless Service's pod
 * `<ip with dots as dashes>.<service>.<namespace>.svc.<domain>`, and a resolver may return the
 * address itself.
 *
 * @param host - A host discovery picked
 * @param ip - A pod's IP
 * @returns Whether they are the same pod
 */
export function hostIsPod(host: string, ip: string): boolean {
  return host === ip || host.startsWith(`${ip.replaceAll('.', '-')}.`);
}

/**
 * Requests `url` from inside the cluster through a one-shot curl pod and returns the status code.
 *
 * The code is read from the pod's logs, not an attached stream, for the race `checkCluster`
 * documents.
 */
async function serviceStatus(context: string, namespace: string, url: string): Promise<string> {
  const kubectl = (...args: string[]) => [
    'kubectl',
    '--context',
    context,
    '-n',
    namespace,
    ...args,
  ];
  const pod = 'm122-probe';
  await run(kubectl('delete', 'pod', pod, '--ignore-not-found'), { quiet: true });
  const started = await run(
    kubectl(
      'run',
      pod,
      '--restart=Never',
      '--image=curlimages/curl:8.11.1',
      '--command',
      '--',
      'curl',
      '-sS',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      url,
    ),
    { quiet: true },
  );
  if (!started.success) return `probe pod did not start: ${started.stderr.trim()}`;
  await run(
    kubectl('wait', '--for=jsonpath={.status.phase}=Succeeded', `pod/${pod}`, '--timeout=90s'),
    { quiet: true },
  );
  const logs = await run(kubectl('logs', `pod/${pod}`), { quiet: true });
  await run(kubectl('delete', 'pod', pod, '--ignore-not-found'), { quiet: true });
  return logs.stdout.trim();
}

/**
 * The M122 gate: a workspace's root `test`, then `setu workspace deploy` into a real kind
 * cluster, then the same checks a developer would make by hand.
 *
 * @param clusterModeFollows - Whether `--cluster` runs after this and owns deleting the cluster
 */
async function checkWorkspace(clusterModeFollows: boolean): Promise<CheckOutcome> {
  console.log('\n▸ workspace: root test, build and deploy into kind (M122)');
  const required = ['kind', 'kubectl', 'docker', 'npm'];
  const present: string[] = [];
  for (const tool of required) if (await onPath(tool)) present.push(tool);
  const missing = missingTools(required, present);
  if (missing.length > 0) {
    console.log(`  SKIP — missing tool(s): ${missing.join(', ')}`);
    return 'skipped';
  }

  const context = `kind-${CLUSTER_NAME}`;
  const kubectl = (...args: string[]) => ['kubectl', '--context', context, ...args];
  const existing = await run(['kind', 'get', 'clusters'], { quiet: true });
  const created = !existing.stdout.split('\n').includes(CLUSTER_NAME);
  if (created) {
    console.log(`  creating cluster ${CLUSTER_NAME} …`);
    if (!(await run(['kind', 'create', 'cluster', '--name', CLUSTER_NAME])).success) {
      console.error('  ✗ could not create the kind cluster');
      return 'failed';
    }
  }

  await mkdir('.tmp', { recursive: true });
  const directory = resolve(await mkdtemp('.tmp/test-'));
  const root = `${directory}/${WORKSPACE_GATE.name}`;
  const tag = 'm122';
  // The broker-value rows: the pubsub and service-bus workspaces, named for the member so
  // each image is its own (a shared member name would collide on one tag). Their two
  // namespaces carry this run's suffix, so the cleanup below never deletes another run's
  // broker namespaces; the shared `setu-m122` namespace and the `:m122` images are still one
  // per cluster. A run stopped before its cleanup leaves its two namespaces behind; they go
  // with the cluster, or by hand with `kubectl delete namespace <name>`.
  const runSuffix = randomBytes(4).toString('hex');
  const pubsubWorkspace = {
    name: 'pubsub-ws',
    member: 'pubsub-api',
    port: 3800,
    namespace: runNamespace('setu-m122-pubsub', runSuffix),
  } as const;
  const serviceBusWorkspace = {
    name: 'service-bus-ws',
    member: 'service-bus-api',
    port: 3801,
    namespace: runNamespace('setu-m122-service-bus', runSuffix),
  } as const;
  let overlay: Awaited<ReturnType<typeof startRegistryOverlay>> | undefined;
  try {
    try {
      overlay = await startRegistryOverlay({
        root: process.cwd(),
        cacheDirectory: registryCacheDirectory(),
      });
    } catch (cause) {
      console.error(
        `  ✗ the local registry overlay did not start (run \`pnpm install\` first): ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
      return 'failed';
    }
    const cli = (args: readonly string[], quiet = true) =>
      run([...CLI_COMMAND, ...args], { quiet, cwd: directory });
    for (const args of [
      // The first member is ADOPTED: a standalone rest project converted in place, so the
      // gate builds and deploys an adopted member beside the generated ones.
      ['new', WORKSPACE_GATE.name, '--template', 'rest', '--runtime', 'node'],
      ['adopt', '--dir', root, '--name', 'inventory', '--port', String(WORKSPACE_GATE.port)],
      ['generate', 'app', 'catalog', '--template', 'microservice', '--rpc', 'grpc', '--dir', root],
      ['generate', 'app', 'orders', '--template', 'rest', '--depends-on', 'catalog', '--dir', root],
      ['generate', 'app', 'portal', '--template', 'full-stack', '--dir', root],
    ]) {
      const step = await cli(args);
      if (!step.success) {
        console.error(`  ✗ setu ${args.join(' ')} failed\n${step.stdout}${step.stderr}`);
        return 'failed';
      }
    }

    // M143d: catalog runs two pods — the one member carrying a `deploy` block, hand-edited
    // into the manifest (no CLI flag renders one) and synced so the managed Kubernetes
    // objects carry `replicas: 2` and `resources.memoryLimit: "768Mi"` for catalog alone.
    const manifestPath = `${root}/setu.workspace.json`;
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      members: Array<{ name: string; deploy?: unknown }>;
    };
    const catalogIndex = manifest.members.findIndex((member) => member.name === 'catalog');
    if (catalogIndex < 0) {
      console.error('  ✗ setu.workspace.json has no catalog member');
      return 'failed';
    }
    const catalog = manifest.members[catalogIndex];
    manifest.members[catalogIndex] = {
      ...catalog,
      deploy: { replicas: 2, resources: { memoryLimit: '768Mi' } },
    };
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    // The probe route (never generated) the 20-call row drives, registered from orders' main.ts.
    await writeFile(`${root}/apps/orders/src/deploy-probe.ts`, DEPLOY_PROBE_ROUTE);
    const ordersMain = `${root}/apps/orders/main.ts`;
    const mainText = await readFile(ordersMain, 'utf8');
    const probed = mainText
      .replace(
        "import { createApp } from './setu.config.ts';",
        "import { createApp } from './setu.config.ts';\nimport { registerDeployProbe } from './src/deploy-probe.ts';",
      )
      .replace(
        '  const app = await createApp();\n',
        "  const app = await createApp();\n  registerDeployProbe(app, 'catalog', 'inventory');\n",
      );
    if (!probed.includes("registerDeployProbe(app, 'catalog', 'inventory')")) {
      console.error("  ✗ orders' main.ts no longer has the shape the probe edit expects");
      return 'failed';
    }
    await writeFile(ordersMain, probed);
    const synced = await cli(['sync', '--dir', root]);
    if (!synced.success) {
      console.error(`  ✗ setu sync failed\n${synced.stdout}${synced.stderr}`);
      return 'failed';
    }
    const installed = await run(['npm', 'install', '--no-audit', '--no-fund'], {
      quiet: true,
      cwd: root,
      env: { NPM_CONFIG_REGISTRY: overlay.url },
    });
    if (!installed.success) {
      console.error(`  ✗ npm install failed\n${installed.stderr}`);
      return 'failed';
    }

    // The root test script: every member's tests through npm's own recursion.
    const tested = await run(['npm', 'test'], { quiet: true, cwd: root });
    // The adopted member keeps the standalone project's package.json, so npm prints its run
    // under the project's name.
    for (const member of [WORKSPACE_GATE.name, 'catalog', 'orders', 'portal']) {
      if (!tested.stdout.includes(`> ${member}@`)) {
        console.error(`  ✗ the root test script did not run ${member}'s tests\n${tested.stdout}`);
        return 'failed';
      }
    }
    if (!tested.success) {
      console.error(`  ✗ the root test script failed\n${tested.stdout}${tested.stderr}`);
      return 'failed';
    }
    console.log("  ✓ the root test script ran every member's tests");

    const deployArgs = [
      'workspace',
      'deploy',
      '--dir',
      root,
      '--context',
      context,
      '--namespace',
      WORKSPACE_GATE.namespace,
      '--tag',
      tag,
      '--timeout',
      '300s',
      '--build-arg',
      `NPM_CONFIG_REGISTRY=${overlay.url}`,
      '--network',
      'host',
    ];

    // The refusal row's premise — "k8s/secrets/portal/.env is absent" — is not the file a
    // fresh `generate app` wrote (the operator keys it declared are in it). The file is moved
    // aside for the attempt, then moved back, so the refusal is genuine and names every key the
    // deploy declares.
    const envPath = `${root}/k8s/secrets/portal/.env`;
    await rename(envPath, `${envPath}.hidden`);
    let refused: { success: boolean; stdout: string; stderr: string };
    try {
      refused = await cli(deployArgs);
    } finally {
      await rename(`${envPath}.hidden`, envPath);
    }
    const absent = await run(kubectl('get', 'namespace', WORKSPACE_GATE.namespace), {
      quiet: true,
    });
    if (
      refused.success ||
      !refused.stderr.includes('portal needs') ||
      !refused.stderr.includes('TRUSTED_PROXIES') ||
      !refused.stderr.includes('TRUST_FORWARDED_HOST') ||
      !refused.stderr.includes('SESSION_SECRET') ||
      absent.success
    ) {
      console.error(
        `  ✗ deploy without k8s/secrets/portal/.env did not refuse cleanly\n${refused.stdout}${refused.stderr}`,
      );
      return 'failed';
    }
    console.log('  ✓ deploy refuses a missing secret and changes nothing');

    // The full-stack member deploys with the operator file `generate app` wrote: the two
    // operator keys (empty, commented) and its generated SESSION_SECRET. The gate hand-seeds
    // none of it — it only reads the generated SESSION_SECRET back for the pod check below.
    const envText = await readFile(envPath, 'utf8');
    const secret = /^SESSION_SECRET=(.*)$/m.exec(envText)?.[1]?.trim();
    if (secret === undefined || secret.length === 0) {
      console.error('  ✗ generate app did not write SESSION_SECRET to k8s/secrets/portal/.env');
      return 'failed';
    }

    // A Secret an earlier client-side apply created carries every value in plaintext in its
    // last-applied-configuration annotation; deploy's server-side apply must take it over and drop
    // it (M122 audit support limit).
    const stale = `client-side-${randomBytes(24).toString('base64url')}`;
    await run(kubectl('create', 'namespace', WORKSPACE_GATE.namespace), { quiet: true });
    const preexisting = await run(
      [
        'sh',
        '-c',
        `kubectl --context ${context} -n ${WORKSPACE_GATE.namespace} create secret generic portal-env ` +
          `--from-literal=SESSION_SECRET=${stale} --dry-run=client -o yaml | ` +
          `kubectl --context ${context} apply -f -`,
      ],
      { quiet: true },
    );
    if (!preexisting.success) {
      console.error(`  ✗ could not create the client-side Secret\n${preexisting.stderr}`);
      return 'failed';
    }

    console.log('  deploying with setu workspace deploy …');
    const deployed = await cli(deployArgs, false);
    if (!deployed.success) {
      console.error('  ✗ setu workspace deploy failed');
      await run(kubectl('-n', WORKSPACE_GATE.namespace, 'get', 'pods'));
      await run(kubectl('-n', WORKSPACE_GATE.namespace, 'describe', 'pods'));
      // A crash-looping container's reason is in its previous run's output, not in describe.
      for (const member of ['inventory', 'catalog', 'orders', 'portal']) {
        console.error(`  --- ${member} logs (previous run, then current) ---`);
        await run(
          kubectl(
            '-n',
            WORKSPACE_GATE.namespace,
            'logs',
            `deploy/${member}`,
            '--previous',
            '--tail=80',
          ),
        );
        await run(kubectl('-n', WORKSPACE_GATE.namespace, 'logs', `deploy/${member}`, '--tail=80'));
      }
      return 'failed';
    }

    for (const [member, port] of [
      ['inventory', WORKSPACE_GATE.port],
      ['orders', WORKSPACE_GATE.port + 2],
      ['portal', WORKSPACE_GATE.port + 3],
    ] as const) {
      const status = await serviceStatus(
        context,
        WORKSPACE_GATE.namespace,
        `http://${member}:${port}/health`,
      );
      if (status !== '200') {
        console.error(`  ✗ ${member} /health through its Service returned "${status}"`);
        return 'failed';
      }
    }
    console.log('  ✓ the adopted and generated members serve /health through their Services');

    // Two catalog pods: a caller's 20 gRPC calls, through its own client and discovery, reach
    // both, and its discovered HTTP call to the adopted HTTP sibling succeeds.
    const catalogPods = await run(
      kubectl(
        '-n',
        WORKSPACE_GATE.namespace,
        'get',
        'pods',
        '-l',
        'app.kubernetes.io/name=catalog',
        '--field-selector=status.phase=Running',
        '-o',
        'jsonpath={range .items[*]}{.status.podIP}{"\\n"}{end}',
      ),
      { quiet: true },
    );
    const podIps = catalogPods.stdout.split('\n').filter((ip) => ip.trim() !== '');
    if (!catalogPods.success || podIps.length !== 2) {
      console.error(
        `  ✗ expected 2 running catalog pods, got ${podIps.length}\n${catalogPods.stderr}`,
      );
      return 'failed';
    }
    const probe = await run(
      kubectl(
        '-n',
        WORKSPACE_GATE.namespace,
        'exec',
        'deploy/orders',
        '--',
        'node',
        '-e',
        `fetch('http://127.0.0.1:${WORKSPACE_GATE.port + 2}/__deploy-probe').then((r) => r.text()).then((t) => console.log(t))`,
      ),
      { quiet: true },
    );
    let report: { ok?: boolean; picked?: string[]; sibling?: number; error?: string } = {};
    try {
      report = JSON.parse(probe.stdout) as typeof report;
    } catch {
      console.error(`  ✗ the probe route did not answer JSON\n${probe.stdout}${probe.stderr}`);
      return 'failed';
    }
    const picked = report.picked ?? [];
    const reached = podIps.filter((ip) => picked.some((host) => hostIsPod(host, ip)));
    if (report.ok !== true || picked.length !== 20 || reached.length !== 2) {
      console.error(
        `  ✗ 20 gRPC calls did not reach both catalog pods (${podIps.join(', ')}): ${probe.stdout}`,
      );
      return 'failed';
    }
    console.log("  ✓ a caller's 20 gRPC calls, through its own client, reached both catalog pods");
    if (report.sibling !== 200) {
      console.error(`  ✗ the discovered HTTP call to inventory returned ${String(report.sibling)}`);
      return 'failed';
    }
    console.log("  ✓ the caller's discovered HTTP call to its HTTP sibling succeeded");

    // M143d: catalog carries `deploy: { replicas: 2, resources: { memoryLimit: '768Mi' } }` —
    // the synced Deployment the deploy managed must carry both values, read back live.
    const liveDeployment = await run(
      kubectl('-n', WORKSPACE_GATE.namespace, 'get', 'deployment', 'catalog', '-o', 'json'),
      { quiet: true },
    );
    if (!liveDeployment.success) {
      console.error(`  ✗ could not read the catalog Deployment\n${liveDeployment.stderr}`);
      return 'failed';
    }
    const liveSpec = JSON.parse(liveDeployment.stdout) as {
      spec?: {
        replicas?: number;
        template?: {
          spec?: {
            containers?: ReadonlyArray<{ resources?: { limits?: { memory?: string } } }>;
          };
        };
      };
    };
    const replicas = liveSpec.spec?.replicas;
    const memoryLimit = liveSpec.spec?.template?.spec?.containers?.[0]?.resources?.limits?.memory;
    if (replicas !== 2 || memoryLimit !== '768Mi') {
      console.error(
        `  ✗ the catalog Deployment carries ${replicas ?? 'no replicas'} replicas and ${memoryLimit ?? 'no memory limit'}, expected 2 replicas and 768Mi`,
      );
      return 'failed';
    }
    console.log('  ✓ the catalog Deployment carries 2 replicas and a 768Mi memory limit');

    const seen = await run(
      kubectl(
        '-n',
        WORKSPACE_GATE.namespace,
        'exec',
        'deploy/portal',
        '--',
        'printenv',
        'SESSION_SECRET',
      ),
      { quiet: true },
    );
    if (seen.stdout.trim() !== secret) {
      console.error('  ✗ the portal pod does not carry SESSION_SECRET from its Secret');
      return 'failed';
    }
    const annotations = await run(
      kubectl(
        '-n',
        WORKSPACE_GATE.namespace,
        'get',
        'secret',
        'portal-env',
        '-o',
        'jsonpath={.metadata.annotations}',
      ),
      { quiet: true },
    );
    if (
      annotations.stdout.includes('last-applied-configuration') ||
      // Plaintext and base64: an annotation could hold either form (re-audit I2).
      [secret, stale].some(
        (value) =>
          annotations.stdout.includes(value) ||
          annotations.stdout.includes(Buffer.from(value).toString('base64')),
      )
    ) {
      console.error('  ✗ the Secret carries a last-applied-configuration annotation');
      return 'failed';
    }
    console.log(
      '  ✓ the Secret reaches the pod and carries no plaintext annotation, even taken over from a client-side apply',
    );

    // Rotation on a clean tree: same tag, same manifest. The Secret's new resourceVersion in
    // portal's pod template is what rolls it out (F1, re-audit N2); orders, whose Secret did not
    // change, must not roll.
    const generation = async (member: string) =>
      (
        await run(
          kubectl(
            '-n',
            WORKSPACE_GATE.namespace,
            'get',
            `deployment/${member}`,
            '-o',
            'jsonpath={.metadata.generation}',
          ),
          { quiet: true },
        )
      ).stdout.trim();
    const ordersBefore = await generation('orders');
    const portalBefore = await generation('portal');
    const rotated = randomBytes(32).toString('base64url');
    const envBefore = await readFile(envPath, 'utf8');
    await writeFile(
      envPath,
      envBefore.replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET=${rotated}`),
    );
    const redeployed = await cli(deployArgs);
    if (!redeployed.success) {
      console.error(
        `  ✗ redeploying a rotated Secret failed\n${redeployed.stdout}${redeployed.stderr}`,
      );
      return 'failed';
    }
    // The stamp alone rolls portal out: kubectl's read-back of the pod template must show it, so
    // the patch path never runs here (audit 4, A4-1 — a misread read-back would patch on every
    // deploy).
    if (redeployed.stdout.includes('rolled out deployment/')) {
      console.error(
        `  ✗ deploy fell back to a restart although the stamp applied\n${redeployed.stdout}`,
      );
      return 'failed';
    }
    if (
      (await generation('orders')) !== ordersBefore ||
      (await generation('portal')) === portalBefore
    ) {
      console.error(
        '  ✗ the rotation rolled the wrong Deployments (orders must stay, portal must roll)',
      );
      return 'failed';
    }
    let live = '';
    for (let attempt = 0; attempt < 30 && live !== rotated; attempt += 1) {
      const current = await run(
        kubectl(
          '-n',
          WORKSPACE_GATE.namespace,
          'exec',
          'deploy/portal',
          '--',
          'printenv',
          'SESSION_SECRET',
        ),
        { quiet: true },
      );
      live = current.stdout.trim();
      if (live !== rotated) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (live !== rotated) {
      console.error('  ✗ after rotation the portal pod still carries the old SESSION_SECRET');
      return 'failed';
    }
    console.log('  ✓ a rotated Secret rolls out only its member, which then carries the new value');

    // M143d: a member that deleted the telemetry preload gets it back when a third member is
    // generated — the regeneration is what restores it (`workspace build` alone writes nothing),
    // and the workspace still builds. The managed Dockerfile's `CMD` imports the file, so its
    // absence is what a build would fail on.
    await rm(`${root}/apps/portal/instrumentation.mjs`, { force: true });
    const regenerated = await cli([
      'generate',
      'app',
      'billing',
      '--template',
      'full-stack',
      '--dir',
      root,
    ]);
    if (!regenerated.success) {
      console.error(
        `  ✗ setu generate app billing failed\n${regenerated.stdout}${regenerated.stderr}`,
      );
      return 'failed';
    }
    // `generate app` asks for an install next; the lockfile must list the new member before the
    // image's `npm ci` can run.
    const reinstalled = await run(['npm', 'install', '--no-audit', '--no-fund'], {
      quiet: true,
      cwd: root,
      env: { NPM_CONFIG_REGISTRY: overlay.url },
    });
    if (!reinstalled.success) {
      console.error(`  ✗ npm install after adding billing failed\n${reinstalled.stderr}`);
      return 'failed';
    }
    if (
      !(await stat(`${root}/apps/portal/instrumentation.mjs`).then(
        () => true,
        () => false,
      ))
    ) {
      console.error("  ✗ regenerating the workspace did not restore portal's instrumentation.mjs");
      return 'failed';
    }
    const build = await cli([
      'workspace',
      'build',
      '--dir',
      root,
      '--tag',
      tag,
      '--build-arg',
      `NPM_CONFIG_REGISTRY=${overlay.url}`,
      '--network',
      'host',
    ]);
    if (!build.success) {
      console.error(`  ✗ setu workspace build failed\n${build.stdout}${build.stderr}`);
      return 'failed';
    }
    console.log(
      '  ✓ a deleted telemetry preload is restored by regeneration and the workspace builds',
    );

    // The environment a member's pod is given, read from the objects deploy applied: these
    // members' brokers do not exist, so their pods may never run, and the plan's check is on
    // what the pod is GIVEN, not on whether it became ready.
    const givenEnvironment = async (
      namespace: string,
      member: string,
    ): Promise<
      | {
          environment: Map<string, string>;
          configMaps: Map<string, Readonly<Record<string, string>>>;
        }
      | undefined
    > => {
      const read = async (...args: string[]) => {
        const got = await run(kubectl('-n', namespace, 'get', ...args, '-o', 'json'), {
          quiet: true,
        });
        return got.success ? (JSON.parse(got.stdout) as Record<string, unknown>) : undefined;
      };
      const deployment = await read('deployment', member);
      if (deployment === undefined) return undefined;
      const configMaps = new Map<string, Readonly<Record<string, string>>>();
      const secrets = new Map<string, Readonly<Record<string, string>>>();
      const spec = deployment as Parameters<typeof composedEnvironment>[0];
      for (const container of spec.spec?.template?.spec?.containers ?? []) {
        for (const source of container.envFrom ?? []) {
          if (source.configMapRef !== undefined) {
            const map = await read('configmap', source.configMapRef.name);
            if (map === undefined) return undefined;
            configMaps.set(source.configMapRef.name, (map['data'] ?? {}) as Record<string, string>);
          }
          if (source.secretRef !== undefined) {
            const secretObject = await read('secret', source.secretRef.name);
            if (secretObject === undefined) return undefined;
            secrets.set(
              source.secretRef.name,
              (secretObject['data'] ?? {}) as Record<string, string>,
            );
          }
        }
      }
      // The ConfigMaps go back too: a later Secret key replaces a ConfigMap key in the
      // composed environment, so a value check on the composition alone cannot see one.
      return { environment: composedEnvironment(spec, configMaps, secrets), configMaps };
    };

    // M143d §3.16 gate rows: a pubsub member carries no emulator value — nothing in its
    // `<m>-transport` ConfigMap and nothing in its pod — and a service-bus member is
    // refused by name without SERVICE_BUS_CONNECTION_STRING before anything is applied,
    // then carries the Secret's value when the operator supplies a placeholder.
    const pubsubRoot = `${directory}/${pubsubWorkspace.name}`;
    const serviceBusRoot = `${directory}/${serviceBusWorkspace.name}`;
    for (const args of [
      [
        'new',
        pubsubWorkspace.name,
        '--workspace',
        '--runtime',
        'node',
        '--port',
        String(pubsubWorkspace.port),
        '--broker',
        'pubsub',
      ],
      [
        'generate',
        'app',
        pubsubWorkspace.member,
        '--template',
        'microservice',
        '--dir',
        pubsubRoot,
      ],
      [
        'new',
        serviceBusWorkspace.name,
        '--workspace',
        '--runtime',
        'node',
        '--port',
        String(serviceBusWorkspace.port),
        '--broker',
        'service-bus',
      ],
      [
        'generate',
        'app',
        serviceBusWorkspace.member,
        '--template',
        'microservice',
        '--dir',
        serviceBusRoot,
      ],
    ]) {
      const step = await cli(args);
      if (!step.success) {
        console.error(`  ✗ setu ${args.join(' ')} failed\n${step.stdout}${step.stderr}`);
        return 'failed';
      }
    }
    for (const workspaceRoot of [pubsubRoot, serviceBusRoot]) {
      const installed = await run(['npm', 'install', '--no-audit', '--no-fund'], {
        quiet: true,
        cwd: workspaceRoot,
        env: { NPM_CONFIG_REGISTRY: overlay.url },
      });
      if (!installed.success) {
        console.error(`  ✗ npm install failed\n${installed.stderr}`);
        return 'failed';
      }
    }

    const pubsubDeployArgs = [
      'workspace',
      'deploy',
      '--dir',
      pubsubRoot,
      '--context',
      context,
      '--namespace',
      pubsubWorkspace.namespace,
      '--tag',
      tag,
      '--timeout',
      '60s',
      '--build-arg',
      `NPM_CONFIG_REGISTRY=${overlay.url}`,
      '--network',
      'host',
    ];

    // The pubsub half: the pod need not be ready — the assertions are on its ConfigMap
    // and its environment, which hold however the pod reports.
    // PUBSUB_PROJECT_ID is a data name a cluster must be given (only the emulator host is
    // local), so the operator file carries it, as an operator's would.
    const pubsubEnvDirectory = `${pubsubRoot}/k8s/secrets/${pubsubWorkspace.member}`;
    await mkdir(pubsubEnvDirectory, { recursive: true });
    await appendFile(`${pubsubEnvDirectory}/.env`, 'PUBSUB_PROJECT_ID=setu-deploy-gate\n');
    console.log('  deploying the pubsub member with setu workspace deploy …');
    // Captured, not streamed: the rollout-wait failure is recognised by its stderr line.
    const pubsubDeployed = await cli(pubsubDeployArgs);
    if (!appliedDespiteRollout(pubsubDeployed)) {
      console.error(
        `  ✗ setu workspace deploy failed for the pubsub member\n${pubsubDeployed.stdout}${pubsubDeployed.stderr}`,
      );
      await run(kubectl('-n', pubsubWorkspace.namespace, 'get', 'pods'));
      await run(kubectl('-n', pubsubWorkspace.namespace, 'describe', 'pods'));
      return 'failed';
    }
    const pubsubEnvironment = (
      await givenEnvironment(pubsubWorkspace.namespace, pubsubWorkspace.member)
    )?.environment;
    if (pubsubEnvironment === undefined) {
      console.error("  ✗ could not read the pubsub member's Deployment, ConfigMap or Secret");
      return 'failed';
    }
    if (pubsubEnvironment.get('PUBSUB_PROJECT_ID') !== 'setu-deploy-gate') {
      // A positive control: an empty read would pass the absence check below.
      console.error("  ✗ the pubsub member's composed environment is empty");
      return 'failed';
    }
    if (pubsubEnvironment.has('PUBSUB_EMULATOR_HOST')) {
      console.error('  ✗ the pubsub pod is given PUBSUB_EMULATOR_HOST');
      return 'failed';
    }
    console.log('  ✓ the pubsub pod is given no PUBSUB_EMULATOR_HOST');

    // The service-bus half: a member whose operator file carries only the emulator's
    // administration string is refused by name — nothing is built or applied — then,
    // with a placeholder data connection set, the pod takes the Secret's value.
    const serviceBusDeployArgs = [
      'workspace',
      'deploy',
      '--dir',
      serviceBusRoot,
      '--context',
      context,
      '--namespace',
      serviceBusWorkspace.namespace,
      '--tag',
      tag,
      '--timeout',
      '60s',
      '--build-arg',
      `NPM_CONFIG_REGISTRY=${overlay.url}`,
      '--network',
      'host',
    ];
    const serviceBusEnvDirectory = `${serviceBusRoot}/k8s/secrets/${serviceBusWorkspace.member}`;
    const serviceBusEnvPath = `${serviceBusEnvDirectory}/.env`;
    await mkdir(serviceBusEnvDirectory, { recursive: true });
    await writeFile(
      serviceBusEnvPath,
      'SERVICE_BUS_ADMIN_CONNECTION_STRING=Endpoint=sb://127.0.0.1:5300;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;\n',
    );
    const serviceBusRefused = await cli(serviceBusDeployArgs);
    const serviceBusNamespaceExisted = (
      await run(kubectl('get', 'namespace', serviceBusWorkspace.namespace), { quiet: true })
    ).success;
    if (
      serviceBusRefused.success ||
      !serviceBusRefused.stderr.includes(`${serviceBusWorkspace.member} needs`) ||
      !serviceBusRefused.stderr.includes('SERVICE_BUS_CONNECTION_STRING') ||
      serviceBusNamespaceExisted
    ) {
      console.error(
        `  ✗ deploy without SERVICE_BUS_CONNECTION_STRING did not refuse cleanly\n${serviceBusRefused.stdout}${serviceBusRefused.stderr}`,
      );
      return 'failed';
    }
    console.log(
      '  ✓ deploy without SERVICE_BUS_CONNECTION_STRING refuses by name and changes nothing',
    );

    const placeholder =
      'Endpoint=sb://placeholder;SharedAccessKeyName=Root;SharedAccessKey=redacted;';
    await writeFile(serviceBusEnvPath, `SERVICE_BUS_CONNECTION_STRING=${placeholder}\n`);
    console.log('  deploying the service-bus member with a placeholder connection …');
    // Captured, not streamed: the rollout-wait failure is recognised by its stderr line.
    const serviceBusDeployed = await cli(serviceBusDeployArgs);
    if (!appliedDespiteRollout(serviceBusDeployed)) {
      console.error(
        `  ✗ setu workspace deploy failed for the service-bus member\n${serviceBusDeployed.stdout}${serviceBusDeployed.stderr}`,
      );
      await run(kubectl('-n', serviceBusWorkspace.namespace, 'get', 'pods'));
      await run(kubectl('-n', serviceBusWorkspace.namespace, 'describe', 'pods'));
      return 'failed';
    }
    const serviceBusGiven = await givenEnvironment(
      serviceBusWorkspace.namespace,
      serviceBusWorkspace.member,
    );
    if (serviceBusGiven === undefined) {
      console.error("  ✗ could not read the service-bus member's Deployment, ConfigMap or Secret");
      return 'failed';
    }
    const serviceBusEnvironment = serviceBusGiven.environment;
    const isEmulatorValue = (value: string) =>
      ['UseDevelopmentEmulator', 'SAS_KEY_VALUE', 'sb://servicebus'].some((forbidden) =>
        value.includes(forbidden),
      );
    // Each ConfigMap on its own first: the Secret's key would hide one in the composition.
    for (const [name, data] of serviceBusGiven.configMaps) {
      const configMapValue = Object.entries(data).find(([, value]) => isEmulatorValue(value));
      if (configMapValue !== undefined) {
        console.error(
          `  ✗ the service-bus member's ConfigMap ${name} carries an emulator value in ${configMapValue[0]}`,
        );
        return 'failed';
      }
    }
    const emulatorValue = [...serviceBusEnvironment.entries()].find(([, value]) =>
      isEmulatorValue(value),
    );
    if (emulatorValue !== undefined) {
      console.error(`  ✗ the service-bus pod is given an emulator value in ${emulatorValue[0]}`);
      return 'failed';
    }
    if (serviceBusEnvironment.get('SERVICE_BUS_CONNECTION_STRING') !== placeholder) {
      console.error('  ✗ the service-bus pod is not given the Secret value');
      return 'failed';
    }
    console.log('  ✓ the service-bus pod is given the Secret value and no emulator value');

    return (await checkDenoWorkspaceTest(directory, overlay.url)) ? 'passed' : 'failed';
  } finally {
    for (const namespace of [
      WORKSPACE_GATE.namespace,
      pubsubWorkspace.namespace,
      serviceBusWorkspace.namespace,
    ]) {
      await run(kubectl('delete', 'namespace', namespace, '--wait=false'), { quiet: true });
    }
    for (const member of [
      'inventory',
      'catalog',
      'orders',
      'portal',
      'billing',
      pubsubWorkspace.member,
      serviceBusWorkspace.member,
    ]) {
      await run(['docker', 'image', 'rm', '-f', `${member}:${tag}`], { quiet: true });
    }
    await overlay?.close();
    await rm(directory, { recursive: true, force: true });
    if (created && !clusterModeFollows && process.env['KEEP_CLUSTER'] === undefined) {
      console.log(`  deleting cluster ${CLUSTER_NAME} …`);
      await run(['kind', 'delete', 'cluster', '--name', CLUSTER_NAME], { quiet: true });
    }
  }
}

/**
 * A Deno workspace tested from its root. Deno's recursion includes the root, so a root `test`
 * task running it would call itself without end (measured, M122): the generated root has none,
 * and `deno task --recursive test` must run the member's tests exactly once.
 *
 * @returns Whether it passed; a missing Deno is reported as a skip of this case, by name
 */
async function checkDenoWorkspaceTest(directory: string, registry: string): Promise<boolean> {
  if (!(await onPath('deno'))) {
    console.log('  SKIP — deno-workspace test: missing tool(s): deno');
    return true;
  }
  const root = `${directory}/denows`;
  const cli = (args: readonly string[]) =>
    run([...CLI_COMMAND, ...args], { quiet: true, cwd: directory });
  for (const args of [
    ['new', 'denows', '--workspace', '--runtime', 'deno'],
    ['generate', 'app', 'api', '--template', 'rest', '--dir', root],
  ]) {
    const step = await cli(args);
    if (!step.success) {
      console.error(`  ✗ setu ${args.join(' ')} failed\n${step.stderr}`);
      return false;
    }
  }
  const env = { NPM_CONFIG_REGISTRY: registry };
  const installed = await run(['deno', 'install'], { quiet: true, cwd: root, env });
  if (!installed.success) {
    console.error(`  ✗ deno install failed\n${installed.stderr}`);
    return false;
  }
  const manifest = JSON.parse(await readFile(`${root}/deno.json`, 'utf8')) as {
    tasks?: Record<string, string>;
  };
  if (manifest.tasks?.['test'] !== undefined) {
    console.error('  ✗ the Deno root declares a test task, which recurses into itself');
    return false;
  }
  const tested = await run(['deno', 'task', '--recursive', 'test'], {
    quiet: true,
    cwd: root,
    env,
  });
  // Stripped: Deno colours its test summary, which would hide it from the match below.
  const output = stripVTControlCharacters(`${tested.stdout}${tested.stderr}`);
  // `deno test` prints one `ok | N passed | …` summary per run, prefixed `[member#task]` under
  // `--recursive`; two would mean the member ran twice.
  const runs = (output.match(/\bok \| \d+ passed/g) ?? []).length;
  if (!tested.success || runs !== 1) {
    console.error(
      `  ✗ deno task --recursive test ran the member ${runs} time(s)\n${output.slice(-4000)}`,
    );
    return false;
  }
  console.log('  ✓ deno task --recursive test ran the member exactly once');
  return true;
}

async function checkCluster(): Promise<CheckOutcome> {
  console.log('\n▸ cluster: real apply + serve on kind');

  const required = ['kind', 'kubectl', 'helm', 'docker'];
  const present: string[] = [];
  for (const tool of required) {
    if (await onPath(tool)) present.push(tool);
  }
  const missing = missingTools(required, present);
  if (missing.length > 0) {
    console.log(`  SKIP — missing tool(s): ${missing.join(', ')}`);
    return 'skipped';
  }

  const context = `kind-${CLUSTER_NAME}`;
  const kubectl = (...args: string[]) => ['kubectl', '--context', context, ...args];

  const existing = await run(['kind', 'get', 'clusters'], { quiet: true });
  const reuse = existing.stdout.split('\n').includes(CLUSTER_NAME);
  if (!reuse) {
    console.log(`  creating cluster ${CLUSTER_NAME} …`);
    if (!(await run(['kind', 'create', 'cluster', '--name', CLUSTER_NAME])).success) {
      console.error('  ✗ could not create the kind cluster');
      return 'failed';
    }
  } else {
    console.log(`  reusing cluster ${CLUSTER_NAME}`);
  }

  try {
    // The image the committed manifests reference. It must exist locally; the build mode makes
    // it, and `kind load` copies it into the node so imagePullPolicy: IfNotPresent finds it.
    const image = 'setu/rest-api:m39';
    if (!(await run(['docker', 'image', 'inspect', image], { quiet: true })).success) {
      console.log(`  building ${image} first …`);
      const built = await run(
        [
          'docker',
          'build',
          '--quiet',
          '-f',
          'docker/Dockerfile',
          '--build-arg',
          'APP=rest-api',
          '-t',
          image,
          '.',
        ],
        { quiet: true },
      );
      if (!built.success) {
        console.error(`  ✗ could not build ${image}`);
        return 'failed';
      }
    }

    console.log(`  loading ${image} into the cluster …`);
    if (!(await run(['kind', 'load', 'docker-image', image, '--name', CLUSTER_NAME])).success) {
      console.error('  ✗ kind load failed');
      return 'failed';
    }

    await run(kubectl('create', 'namespace', NAMESPACE), { quiet: true });

    console.log('  applying the COMMITTED manifests …');
    const applied = await run(kubectl('apply', '-n', NAMESPACE, '-f', 'k8s/manifests/'), {
      quiet: true,
    });
    if (!applied.success) {
      console.error('  ✗ kubectl apply failed');
      await run(kubectl('apply', '-n', NAMESPACE, '-f', 'k8s/manifests/'));
      return 'failed';
    }

    const deployment = `deployment/${RELEASE}-setu-ts`;
    console.log('  waiting for rollout (readiness probe must pass) …');
    const rolled = await run(
      kubectl('rollout', 'status', '-n', NAMESPACE, deployment, '--timeout=180s'),
    );
    if (!rolled.success) {
      console.error('  ✗ rollout did not complete — probes or image are wrong');
      await run(kubectl('get', 'pods', '-n', NAMESPACE));
      await run(kubectl('describe', 'pods', '-n', NAMESPACE));
      return 'failed';
    }
    console.log('  ✓ rollout complete');

    // Serve a request THROUGH the Service, so a selector matching no pod fails here — the defect
    // schema validation cannot see.
    //
    // The status code is read from the probe pod's LOGS, not from `kubectl run -i`'s attached
    // stream. That stream is a race: kubectl has to attach before a container whose whole job is one
    // curl has already exited, and on a loaded runner it loses. When it does, the command still
    // succeeds and still prints — just kubectl's own deletion notice and nothing from the pod — so
    // the gate failed with `returned "pod "gate-probe" deleted from setu namespace", expected 200`
    // on a branch that had touched neither the manifests nor the chart. Logs come from the API
    // server after the fact and cannot be missed.
    console.log('  serving a request through the Service …');
    await run(kubectl('delete', 'pod', 'gate-probe', '-n', NAMESPACE, '--ignore-not-found'), {
      quiet: true,
    });
    const started = await run(
      kubectl(
        'run',
        'gate-probe',
        '-n',
        NAMESPACE,
        '--restart=Never',
        '--image=curlimages/curl:8.11.1',
        '--command',
        '--',
        'curl',
        '-sS',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        `http://${RELEASE}-setu-ts:3000/live`,
      ),
      { quiet: true },
    );
    if (!started.success) {
      console.error(`  ✗ could not start the probe pod: ${started.stderr.trim()}`);
      return 'failed';
    }

    // Either terminal phase ends the wait. Waiting only for `Succeeded` would spend the whole
    // timeout on the failure this check exists to catch — a Service selector matching no pod, where
    // curl exits non-zero and the pod goes `Failed`.
    const settled = await run(
      kubectl(
        'wait',
        // One argument: passing the value separately makes kubectl read it as a second resource.
        '--for=jsonpath={.status.phase}=Succeeded',
        'pod/gate-probe',
        '-n',
        NAMESPACE,
        '--timeout=90s',
      ),
      { quiet: true },
    );
    const logs = await run(kubectl('logs', 'pod/gate-probe', '-n', NAMESPACE), { quiet: true });
    const status = logs.stdout.trim();
    await run(kubectl('delete', 'pod', 'gate-probe', '-n', NAMESPACE, '--ignore-not-found'), {
      quiet: true,
    });

    if (!settled.success || status !== '200') {
      console.error(`  ✗ request through the Service returned "${status}", expected 200`);
      if (!settled.success) {
        console.error(`    probe pod never succeeded: ${settled.stderr.trim()}`);
      }
      return 'failed';
    }
    console.log('  ✓ Service → pod → /live returned 200');

    // RBAC: assert the ServiceAccount can actually read EndpointSlices. A wrong apiGroup or verb
    // renders and applies cleanly, so only an authorization check catches it.
    const subject = `system:serviceaccount:${NAMESPACE}:${RELEASE}-setu-ts`;
    const canList = await run(
      kubectl(
        'auth',
        'can-i',
        'list',
        'endpointslices.discovery.k8s.io',
        '-n',
        NAMESPACE,
        `--as=${subject}`,
      ),
      { quiet: true },
    );
    const canWatch = await run(
      kubectl(
        'auth',
        'can-i',
        'watch',
        'endpointslices.discovery.k8s.io',
        '-n',
        NAMESPACE,
        `--as=${subject}`,
      ),
      { quiet: true },
    );
    const listOk = canList.stdout.trim() === 'yes';
    const watchOk = canWatch.stdout.trim() === 'yes';
    if (!listOk || !watchOk) {
      console.error(
        `  ✗ discovery RBAC insufficient (list=${canList.stdout.trim()}, watch=${canWatch.stdout.trim()})`,
      );
      return 'failed';
    }
    console.log('  ✓ ServiceAccount can list and watch endpointslices');

    return 'passed';
  } finally {
    await run(kubectl('delete', 'namespace', NAMESPACE, '--wait=false'), { quiet: true });
    if (process.env['KEEP_CLUSTER'] === undefined) {
      console.log(`  deleting cluster ${CLUSTER_NAME} …`);
      await run(['kind', 'delete', 'cluster', '--name', CLUSTER_NAME], { quiet: true });
    }
  }
}

async function main(): Promise<void> {
  let modes: ModeSet;
  try {
    modes = parseModes(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }

  const results: CheckOutcome[] = [];
  if (modes.render) results.push(await checkRender(modes.write));
  if (modes.build) results.push(await checkBuild());
  if (modes.compose) results.push(await checkCompose());
  if (modes.generated) results.push(await checkGenerated());
  // Before --cluster, which deletes the cluster when it finishes (unless KEEP_CLUSTER).
  if (modes.workspace) results.push(await checkWorkspace(modes.cluster));
  if (modes.cluster) results.push(await checkCluster());

  if (results.includes('failed')) {
    console.error('\ncheck:deploy FAILED');
    process.exitCode = 1;
    return;
  }
  // A skip is reported with its own exit code rather than folded into success, so an absent
  // prerequisite can never be mistaken for a passing gate. CI must not permit it.
  if (results.includes('skipped')) {
    console.warn('\ncheck:deploy SKIPPED (tooling absent)');
    process.exitCode = SKIP_EXIT_CODE;
    return;
  }
  console.log('\ncheck:deploy OK');
}

if (import.meta.main) {
  await (async () => {
    await main();
  })();
}
