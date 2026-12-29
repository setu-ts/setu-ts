/**
 * The shared symlinked-member refusal.
 *
 * `add`, `generate`, `sync`, `client`, `types`, `build` and `devtool enable` call this
 * ahead of their own work; from the workspace root, `check` and `sync` call it
 * for each member they visit and `devtool enable` for the member it is given.
 * `agents` calls it from inside its physical walk's refusal gate. The message
 * is the same one `agents` has always printed, reworded per command.
 *
 * The walk starts from the LOGICAL path — `logicalCwd`, or `--dir` resolved
 * against it — because a physical walk cannot see a workspace from inside a
 * symlinked member: the manifest lives at the child's logical ancestor, while
 * every filesystem call resolves to the link target. It then checks the
 * PHYSICAL path the command will write through when that differs, so `..`
 * cannot escape the logical workspace and reach a linked member elsewhere.
 * One listing match is enough: the first workspace up either chain whose
 * manifest lists the target refuses, exactly as `agents` did.
 *
 * The limit, stated here and carried by the JSDoc: when `logicalCwd` is absent
 * (the shell did not export `PWD`), and the command was run from inside the
 * link's target, there is nothing to walk up from. That case is not detected.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';
import { canonicalPath, dirName, joinPath, resolveDir } from './file-writer.ts';
import { memberPath } from './member-path.ts';
import { escapeName } from './names.ts';
import {
  MEMBERS_DIR,
  WORKSPACE_MANIFEST,
  readWorkspaceManifest,
  WorkspaceManifestReadError,
  type WorkspaceManifest,
} from '../workspace/manifest.ts';

/**
 * Receives the pathname and stderr diagnostic for a skipped ancestor manifest.
 *
 * @since 0.14.1
 */
export type AncestorManifestWarning = (path: string, message: string) => void;

/**
 * Delegates to {@linkcode readWorkspaceManifest}, which uses the shared bounded
 * text reader. Ancestor errno failures warn and are skipped. Linked, oversized,
 * non-regular and non-UTF-8 ancestor manifests are skipped quietly.
 *
 * @param fs - The filesystem to read through
 * @param dir - The directory that holds the manifest
 * @param options - Supply the command's warning sink for an ancestor probe or request
 *   a refusal for unreadable target text
 * @returns The manifest, or undefined when it is missing, refused or invalid
 * @throws {WorkspaceManifestReadError} A target errno failure or a requested unreadable-target refusal
 * @since 0.14.1
 */
export async function readBoundedManifest(
  fs: IFileSystem,
  dir: string,
  options:
    | { readonly ancestor: true; readonly warn: AncestorManifestWarning }
    | { readonly ancestor?: false; readonly refuseUnreadable?: boolean } = {},
): Promise<WorkspaceManifest | undefined> {
  const read = await readWorkspaceManifest(fs, dir, options);
  if (read.ok) return read.manifest;
  if (read.problem.kind === 'unreadable') {
    const failure = read.problem.filesystemError;
    if (options.ancestor === true) {
      if (failure !== undefined) {
        const path = joinPath(dir, WORKSPACE_MANIFEST);
        options.warn(
          path,
          `warning: passed over ${escapeName(path)} (${escapeName(failure.code)}): it cannot be read, so Setu cannot tell whether it lists this project.`,
        );
      }
      return undefined;
    }
    if (failure !== undefined) throw failure.error;
    if (options.refuseUnreadable === true)
      throw new WorkspaceManifestReadError(read.problem.message);
  }
  return undefined;
}

/**
 * Refuses a member reached through a link inside a workspace, or a member
 * whose real path lies outside the workspace that lists it.
 *
 * Two cases refuse, checked by walking up from both the logical and physical paths:
 * - the shell's logical working directory (`logicalCwd`), or `--dir`, reaches
 *   the member through a link inside a workspace, or
 * - the physical directory the command will write is listed in a workspace's
 *   `setu.workspace.json` while its real path lies outside that workspace.
 *
 * The first listing match wins. If the walk finishes without a listing, the
 * target is left alone. An errno on the starting manifest is a refusal.
 * Ancestor errno failures warn and the walk continues. Linked, oversized,
 * non-regular and non-UTF-8 ancestor manifests are skipped quietly. The
 * command's warning sink deduplicates paths across its walks.
 *
 * When `logicalCwd` is absent (the shell did not export `PWD`), and the command
 * was run from inside the link's target, there is nothing to walk up from. That
 * case is not detected.
 *
 * @param fs - The filesystem to resolve through
 * @param logicalCwd - The shell's logical working directory, or undefined when
 *   the shell did not export a trustworthy one
 * @param dir - The raw `--dir` value (or the absolute member directory, when
 *   the caller's target is a member), or undefined
 * @param cwd - The CLI's physical working directory
 * @param command - The invocation the refusal tells the reader to run from the
 *   workspace root (e.g. `setu add`)
 * @param warn - Receives ancestor errno warnings for the command
 * @returns A link or filesystem refusal, or undefined when neither was found
 * @since 0.14.1
 */
export async function refuseSymlinkedMember(
  fs: IFileSystem,
  logicalCwd: string | undefined,
  dir: string | undefined,
  cwd: string,
  command: string,
  warn: AncestorManifestWarning,
): Promise<string | undefined> {
  const logicalDir = resolveDir(logicalCwd ?? cwd, dir);
  const physicalDir = resolveDir(cwd, dir);
  const check = async (start: string): Promise<string | undefined> => {
    for (let current = start; ; current = dirName(current)) {
      const candidate = await readBoundedManifest(
        fs,
        current,
        current === start ? {} : { ancestor: true, warn },
      );
      const listed = candidate?.members.find(
        (member) => memberPath(joinPath(current, MEMBERS_DIR, member.name)) === memberPath(start),
      );
      if (listed !== undefined) {
        const message =
          `${start} is a symlinked member of the workspace at ${current}; Setu will not ` +
          `write through links inside a workspace. Replace the link with the directory it points ` +
          `at, then run ${command} from ${current}.`;
        try {
          // The member's real path must be its own entry under the workspace's real
          // root. A link ABOVE the workspace (macOS /tmp, a /home -> /var/home
          // mount) moves both paths alike and is not refused; only a link at or
          // below the member's entry breaks this equality.
          const realDir = await canonicalPath(fs, start);
          const realRoot = await canonicalPath(fs, current);
          if (memberPath(realDir) !== memberPath(joinPath(realRoot, MEMBERS_DIR, listed.name)))
            return message;
        } catch {
          // No filesystem to resolve against, or a path that cannot be verified:
          // refuse rather than write into an unknown place.
          return message;
        }
        return undefined;
      }
      if (dirName(current) === current || dirName(current) === '') return undefined;
    }
  };
  try {
    const logicalRefusal = await check(logicalDir);
    if (logicalRefusal !== undefined || physicalDir === logicalDir) return logicalRefusal;
    return await check(physicalDir);
  } catch (cause) {
    if (cause instanceof WorkspaceManifestReadError) return cause.message;
    throw cause;
  }
}
