/* eslint-disable no-console -- release orchestration prints what it publishes. */
/**
 * Publishes the JSR staging tree written by `scripts/jsr-manifests.ts`, one
 * package at a time in dependency order.
 *
 * ```
 * node scripts/jsr-publish.ts <version> [--dry-run] [--no-check] [--out <dir>]
 * ```
 *
 * - **Order.** JSR refuses a package whose `jsr:` dependency version does not
 *   exist yet, so a member is published only after every `@setu-ts/*` package
 *   it imports.
 * - **Resume.** Before each publish the package's
 *   `https://jsr.io/@setu-ts/<name>/meta.json` is read; a version already
 *   listed (yanked included) is skipped, so a re-run after a failure continues
 *   where the last one stopped. A 404 means the package has no versions yet;
 *   any other failure stops the run.
 * - **Slow types.** A member whose source declares an ambient module (such as
 *   `declare module '@setu-ts/…'`) or a global cannot pass JSR's slow-type check, so the
 *   members in {@link SLOW_TYPE_PACKAGES} alone are published with
 *   `--allow-slow-types`; every other member keeps the check. JSR then may
 *   generate no type declarations for those on `npm.jsr.io`, or replace the
 *   affected types with `any`. The list is committed rather than scanned, so
 *   the release job needs no parser; `test/unit/jsr-slow-types.test.ts`
 *   rebuilds it from each package's syntax tree and fails when they differ.
 * - **Dry run.** `--dry-run` runs the same per-member command with
 *   `--dry-run` and reads no registry: members resolve each other inside the
 *   staging workspace, so it needs nothing on JSR.
 * - **`--no-check`** is forwarded to `deno publish`; only the backfill of a
 *   tag that predates a Deno-only type fix passes it.
 *
 * Every publish passes `--allow-dirty`: the staging tree lives under the
 * git-ignored `.tmp/`, and the files it publishes are generated, not the
 * repository's own.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { run as runProcess } from './lib/run.ts';

/** The fields of a staged `deno.json` the publisher reads. */
export interface StagedManifest {
  readonly name: string;
  readonly version: string;
  readonly imports?: Readonly<Record<string, string>>;
}

/** One staged member. */
export interface StagedMember {
  readonly dir: string;
  readonly manifest: StagedManifest;
}

/** Process and network seams; tests observe the exact command and lookup order. */
export interface JsrPublishOptions {
  readonly out: string;
  readonly version: string;
  readonly dryRun: boolean;
  readonly noCheck: boolean;
  readonly command?: (cmd: string, args: readonly string[], cwd: string) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly load?: (out: string) => Promise<readonly StagedMember[]>;
}

/** The summary a run prints and returns. */
export interface JsrPublishResult {
  readonly performed: readonly string[];
  readonly skipped: readonly string[];
}

/**
 * The JSR names published with `--allow-slow-types`: each declares an ambient
 * module (today, an augmentation of a `@setu-ts/*` module) or a global, which
 * JSR's slow-type check refuses (`unsupported-ambient-module`,
 * `unsupported-global-module`). Kept equal to the source by
 * `test/unit/jsr-slow-types.test.ts`. The backfill reads this list from
 * `main`, not from the tag it publishes.
 */
export const SLOW_TYPE_PACKAGES: ReadonlySet<string> = new Set([
  '@setu-ts/cloudflare-plugin',
  '@setu-ts/database-plugin',
  '@setu-ts/messaging-plugin',
  '@setu-ts/static-plugin',
]);

/**
 * The `@setu-ts/*` package names a staged manifest imports through `jsr:`.
 *
 * @param manifest - The staged manifest
 * @returns The imported package names
 */
export function jsrDependencies(manifest: StagedManifest): readonly string[] {
  return Object.values(manifest.imports ?? {})
    .map((specifier) => /^jsr:(@setu-ts\/[a-z0-9-]+)@/.exec(specifier)?.[1])
    .filter((name): name is string => name !== undefined);
}

/**
 * The members in an order where each follows every member it imports. Ties
 * keep the input order. A cycle, or an import of a package not being
 * published, is refused.
 *
 * @param members - The staged members, in workspace order
 * @returns The publish order
 */
export function publishOrder(members: readonly StagedMember[]): readonly StagedMember[] {
  const byName = new Map(members.map((member) => [member.manifest.name, member]));
  const ordered: StagedMember[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (member: StagedMember, path: readonly string[]): void => {
    const name = member.manifest.name;
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') {
      throw new Error(`Dependency cycle: ${[...path, name].join(' → ')}`);
    }
    state.set(name, 'visiting');
    for (const dependency of jsrDependencies(member.manifest)) {
      const target = byName.get(dependency);
      if (!target) throw new Error(`${name} imports ${dependency}, which is not being published`);
      visit(target, [...path, name]);
    }
    state.set(name, 'done');
    ordered.push(member);
  };
  for (const member of members) visit(member, []);
  return ordered;
}

/**
 * Whether a JSR `meta.json` body lists `version`.
 *
 * @param meta - The parsed body
 * @param version - The release version
 * @returns `true` when that version exists (yanked or not)
 */
export function metaHasVersion(meta: unknown, version: string): boolean {
  if (meta === null || typeof meta !== 'object') return false;
  const versions = (meta as { versions?: unknown }).versions;
  return versions !== null && typeof versions === 'object' && version in versions;
}

/**
 * The `deno publish` arguments for one member.
 *
 * @param member - The staged member
 * @param options - Whether this is a dry run and whether type checking is skipped
 * @returns The arguments after `deno`
 */
export function publishArgs(
  member: StagedMember,
  options: { readonly dryRun: boolean; readonly noCheck: boolean },
): string[] {
  const args = ['publish', '--allow-dirty'];
  if (SLOW_TYPE_PACKAGES.has(member.manifest.name)) args.push('--allow-slow-types');
  if (options.noCheck) args.push('--no-check');
  if (options.dryRun) args.push('--dry-run');
  return args;
}

/**
 * Reads the staging tree: the root `deno.json` workspace list and each
 * member's `deno.json`.
 *
 * @param out - The staging directory
 * @returns The members, in workspace order
 */
export async function loadStagedMembers(out: string): Promise<readonly StagedMember[]> {
  const root = JSON.parse(await readFile(join(out, 'deno.json'), 'utf8')) as {
    workspace?: readonly string[];
  };
  const members: StagedMember[] = [];
  for (const entry of root.workspace ?? []) {
    const dir = join(out, entry);
    const manifest = JSON.parse(await readFile(join(dir, 'deno.json'), 'utf8')) as StagedManifest;
    members.push({ dir, manifest });
  }
  return members;
}

/**
 * The real process runner: output goes straight to the job log; a non-zero
 * exit stops the run before any dependent is published.
 *
 * @param cmd - The executable
 * @param args - Its arguments
 * @param cwd - The member directory it runs in
 */
export async function runCommand(cmd: string, args: readonly string[], cwd: string): Promise<void> {
  const result = await runProcess(cmd, args, { cwd, inherit: true });
  if (result.code !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed in ${cwd} (exit ${result.code})`);
  }
}

/**
 * Publishes (or dry-runs) every staged member in dependency order.
 *
 * @param options - The run's version, flags and seams
 * @returns The packages published and those skipped as already present
 */
export async function runJsrPublish(options: JsrPublishOptions): Promise<JsrPublishResult> {
  const execute = options.command ?? runCommand;
  const fetchImpl = options.fetchImpl ?? fetch;
  const members = await (options.load ?? loadStagedMembers)(options.out);
  if (members.length === 0) throw new Error(`No staged packages in ${options.out}`);
  for (const member of members) {
    if (member.manifest.version !== options.version) {
      throw new Error(
        `${member.manifest.name} is staged at ${member.manifest.version}, not ${options.version}; ` +
          'run scripts/jsr-manifests.ts first',
      );
    }
  }
  const performed: string[] = [];
  const skipped: string[] = [];
  const order = publishOrder(members);
  for (const [index, member] of order.entries()) {
    const label = `[${index + 1}/${order.length}] ${member.manifest.name}@${options.version}`;
    if (!options.dryRun) {
      const url = `https://jsr.io/${member.manifest.name}/meta.json`;
      const response = await fetchImpl(url);
      if (response.status !== 404 && !response.ok) {
        throw new Error(`${url}: HTTP ${response.status}`);
      }
      if (response.ok && metaHasVersion(await response.json(), options.version)) {
        skipped.push(member.manifest.name);
        console.log(`${label} already on JSR; skipping`);
        continue;
      }
    }
    const args = publishArgs(member, options);
    console.log(`${label}: deno ${args.join(' ')}`);
    await execute('deno', args, member.dir);
    performed.push(member.manifest.name);
  }
  console.log(
    `Done: ${performed.length} ${options.dryRun ? 'dry-run' : 'published'}, ` +
      `${skipped.length} already at ${options.version}.`,
  );
  return { performed, skipped };
}

/**
 * The command: `node scripts/jsr-publish.ts <version> [--dry-run] [--no-check] [--out <dir>]`.
 *
 * @param argv - The arguments after the script path
 * @param cwd - The directory `--out` resolves against
 * @param options - Seams forwarded to {@link runJsrPublish}
 * @returns The exit code
 */
export async function main(
  argv: readonly string[],
  cwd: string,
  options: Pick<JsrPublishOptions, 'command' | 'fetchImpl' | 'load'> = {},
): Promise<number> {
  const usage = (): number => {
    console.error(
      'Usage: node scripts/jsr-publish.ts <version> [--dry-run] [--no-check] [--out <dir>]',
    );
    return 2;
  };
  let version: string | undefined;
  let out = '.tmp/jsr';
  let dryRun = false;
  let noCheck = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--no-check') noCheck = true;
    else if (arg === '--out') {
      const value = argv[(index += 1)];
      if (value === undefined) return usage();
      out = value;
    } else if (arg.startsWith('-') || version !== undefined) {
      // An unknown flag (`--dry_run`) must never fall through to a real publish.
      return usage();
    } else version = arg;
  }
  if (version === undefined) return usage();
  try {
    await runJsrPublish({
      ...options,
      out: resolve(cwd, out),
      version,
      dryRun,
      noCheck,
    });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.cwd());
}
