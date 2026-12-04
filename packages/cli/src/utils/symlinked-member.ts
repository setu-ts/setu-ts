/**
 * The shared symlinked-member refusal.
 *
 * `add`, `generate`, `sync`, `client`, `build` and `devtool enable` call this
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
import { canonicalPath, dirName, joinPath, readExistingText, resolveDir } from './file-writer.ts';
import { memberPath } from './member-path.ts';
import {
  MEMBERS_DIR,
  readWorkspaceManifest,
  type WorkspaceManifest,
} from '../workspace/manifest.ts';

/**
 * Reads a workspace manifest through the same bounded, regular-file-only reader
 * every command uses, and yields the manifest or undefined.
 *
 * @param fs - The filesystem to read through
 * @param dir - The directory that holds the manifest
 * @returns The manifest, or undefined when there is no readable one
 */
export async function readBoundedManifest(
  fs: IFileSystem,
  dir: string,
): Promise<WorkspaceManifest | undefined> {
  const read = await readWorkspaceManifest(
    {
      ...fs,
      readFile: async (path) => new TextEncoder().encode(await readExistingText(fs, path)),
    },
    dir,
  );
  return read.ok ? read.manifest : undefined;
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
 * No manifest that lists the target refuses — an unrelated directory is left
 * alone, as are members of another workspace. The first listing match wins.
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
 * @returns The refusal message, or undefined when the target is not a linked member
 */
export async function refuseSymlinkedMember(
  fs: IFileSystem,
  logicalCwd: string | undefined,
  dir: string | undefined,
  cwd: string,
  command: string,
): Promise<string | undefined> {
  const logicalDir = resolveDir(logicalCwd ?? cwd, dir);
  const physicalDir = resolveDir(cwd, dir);
  const check = async (start: string): Promise<string | undefined> => {
    for (let current = start; ; current = dirName(current)) {
      const candidate = await readBoundedManifest(fs, current);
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
  const logicalRefusal = await check(logicalDir);
  if (logicalRefusal !== undefined || physicalDir === logicalDir) return logicalRefusal;
  return await check(physicalDir);
}
