/**
 * The package manager a project is built with, read from the files it carries,
 * and the install command that follows from it.
 *
 * `setu add` used to name an install command from the target runtime alone:
 * `deno` for Deno, `bun add` for Bun, `npm install` for everything else. A
 * project that had already chosen pnpm or yarn was told to run a command its
 * own lockfile says it does not use, and a Bun project installed with npm was
 * told so too.
 *
 * The project answers its own question, the same way the runtime is detected:
 * the `packageManager` field of its `package.json` first — the choice the
 * project itself recorded — then the lockfiles, then the workspace markers,
 * the first one present answering. The walk starts at the project's folder and
 * climbs to its parents, stopping after the first folder that holds a `.git`
 * entry or at the filesystem root: a lockfile above a repository belongs to
 * another project. The nearest folder that answers wins, so a monorepo
 * member's own choice outranks the root's. A manifest that cannot be read or
 * parsed answers nothing: detection never throws over a project's own file.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';
import type { TargetRuntime } from '../constants.ts';
import { dirName, joinPath } from './file-writer.ts';
import { readJsonManifest } from './manifest-reader.ts';

/** The package managers {@linkcode detectPackageManager} can name. */
export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** Every manager {@linkcode PackageManager} names, for the membership check. */
const MANAGERS: readonly PackageManager[] = ['npm', 'pnpm', 'yarn', 'bun'];

/**
 * The lockfiles a folder is asked for, in order: the first one present
 * answers. The order is Angular CLI's `PACKAGE_MANAGER_PRECEDENCE`
 * (`packages/angular/cli/src/package-managers/package-manager-descriptor.ts`):
 * pnpm, then yarn, then bun, then npm's shrinkwrap and lock files. npm gives
 * `npm-shrinkwrap.json` precedence over `package-lock.json` within the family.
 */
const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['npm-shrinkwrap.json', 'npm'],
  ['package-lock.json', 'npm'],
];

/**
 * The workspace markers asked after the lockfiles: a pnpm workspace declares
 * itself with `pnpm-workspace.yaml` and a Yarn Berry one with `.yarnrc.yml`,
 * naming the manager a folder uses even before its first install has written a
 * lockfile.
 */
const MARKERS: readonly (readonly [string, PackageManager])[] = [
  ['pnpm-workspace.yaml', 'pnpm'],
  ['.yarnrc.yml', 'yarn'],
];

/**
 * Reads the `packageManager` field a directory's `package.json` declares.
 *
 * The field names the tool and its version (`pnpm@9.1.0`); only the name
 * before the `@` counts, and a name this CLI does not manage — a Deno project
 * recording `deno@2`, say — is no answer. A manifest that cannot be read or
 * parsed declares nothing.
 *
 * @param fs - The filesystem to read through
 * @param dir - The directory whose `package.json` to read
 * @returns The manager the field names, or undefined
 */
async function declaredManager(fs: IFileSystem, dir: string): Promise<PackageManager | undefined> {
  const read = await readJsonManifest(fs, joinPath(dir, 'package.json'));
  if (read.kind !== 'ok') return undefined;
  const manifest: unknown = read.value;
  if (typeof manifest !== 'object' || manifest === null) return undefined;
  const declared: unknown = (manifest as { packageManager?: unknown }).packageManager;
  if (typeof declared !== 'string') return undefined;
  const at = declared.indexOf('@');
  const name = at === -1 ? declared : declared.slice(0, at);
  return MANAGERS.find((manager) => manager === name);
}

/**
 * Reports whether a path sits in the folder, without opening its content — a
 * lockfile, a workspace marker or a `.git` entry, file or directory alike.
 * Any failure to stat — absent, unreadable — is no answer: detection answers
 * from what is plainly there.
 *
 * @param fs - The filesystem to read through
 * @param path - The path's absolute location
 * @returns Whether the path is present
 */
async function present(fs: IFileSystem, path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detects the package manager a project is installed with.
 *
 * The project's folder is asked first, then each parent in turn, and the first
 * folder that answers wins: its `packageManager` field if it names a manager
 * this CLI knows, otherwise the first of its lockfiles that is present, then
 * the first of its workspace markers. The walk stops after the first folder
 * holding a `.git` entry — the repository root, whose files are this project's
 * own — or at the filesystem root. A folder that answers nothing (no manifest,
 * a malformed one, no known lockfile or marker) is climbed past.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory, absolute
 * @returns The manager the first answering folder names, or undefined when no
 *   folder up to the repository root names one
 */
export async function detectPackageManager(
  fs: IFileSystem,
  dir: string,
): Promise<PackageManager | undefined> {
  for (let current = dir; ; current = dirName(current)) {
    const declared = await declaredManager(fs, current);
    if (declared !== undefined) return declared;
    for (const [lockfile, manager] of LOCKFILES) {
      if (await present(fs, joinPath(current, lockfile))) return manager;
    }
    for (const [marker, manager] of MARKERS) {
      if (await present(fs, joinPath(current, marker))) return manager;
    }
    // The repository root ends the climb: a lockfile above a `.git` belongs to
    // another project. `.git` is a directory in a normal clone and a file in a
    // linked worktree; either one ends it.
    if (await present(fs, joinPath(current, '.git'))) return undefined;
    const parent = dirName(current);
    if (parent === current || parent === '') return undefined;
  }
}

/**
 * The install command for a project's toolchain.
 *
 * It used to be `deno install` unconditionally, so a Node or Bun project was
 * told to run a command its toolchain does not use, and the commands matched
 * what `setu new` prints for each target rather than what the project had
 * chosen since. A Deno project keeps the commands it has always been given;
 * every other project is told the manager its own files name — the
 * `packageManager` field, a lockfile or a workspace marker, read by
 * {@linkcode detectPackageManager} — falling back to Bun on a Bun runtime and
 * npm otherwise, which is what `setu new` prints for each target.
 *
 * @param runtime - The detected target runtime
 * @param detected - The manager the project's files name, when they name one
 * @param appPackages - The application packages the command installs
 * @returns The command to print
 */
export function installCommand(
  runtime: TargetRuntime,
  detected: PackageManager | undefined,
  appPackages: readonly string[] = [],
): string {
  if (runtime === 'deno') {
    // No `--min-dep-age 0`: the generated `deno.json` exempts only `npm:@setu-ts/*`
    // (the CLI's own release-day pin) from its one-day cooldown, and turning the
    // cooldown off here would exempt every third-party package too.
    if (appPackages.length > 0)
      return `deno add ${appPackages.map((name) => `npm:${name}`).join(' ')}`;
    return 'deno install';
  }
  const manager = detected ?? (runtime === 'bun' ? 'bun' : 'npm');
  if (appPackages.length > 0)
    return manager === 'npm'
      ? `npm install ${appPackages.join(' ')}`
      : `${manager} add ${appPackages.join(' ')}`;
  return `${manager} install`;
}
