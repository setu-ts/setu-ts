/**
 * The workspace walk `setu agents` and `setu check` share, so the brief a
 * command checks is rendered with the same membership answer as the brief
 * `setu agents` writes.
 *
 * @module
 */
import type { IFileSystem } from '@setu-ts/common';
import { parentDir } from '../app-loader.ts';
import { joinPath } from '../utils/file-writer.ts';
import { readBoundedManifest, type AncestorManifestWarning } from '../utils/symlinked-member.ts';
import { memberPath } from '../utils/member-path.ts';
import { MEMBERS_DIR, type WorkspaceManifest } from '../workspace/manifest.ts';

/**
 * The workspace a directory belongs to, found the way `setu agents` finds it:
 * walking up from the directory with the bounded, regular-file-only reader
 * (`readBoundedManifest`, the same one the shared symlink refusal uses), and
 * accepting only a manifest that either sits at the directory itself or lists
 * it as a member: like installSearchDirs, only a manifest listing this exact
 * project can authorize adopting an ancestor. Ancestor errno failures warn and
 * the walk continues. Linked, oversized, non-regular and non-UTF-8 ancestor
 * manifests are skipped quietly. An unreadable starting manifest is reported.
 * The command's warning sink deduplicates paths across its walks.
 * The walk climbs with `parentDir`, which handles native Windows paths too.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The directory to find the workspace for (absolute)
 * @param warn - Receives ancestor errno warnings for the command
 * @returns The workspace root and its manifest, or `undefined` when no
 *   manifest up the chain accepts this directory
 * @throws {WorkspaceManifestReadError} An unreadable starting manifest
 * @since 0.14.0
 */
export async function findBriefWorkspace(
  fs: IFileSystem,
  dir: string,
  warn: AncestorManifestWarning,
): Promise<{ readonly root: string; readonly manifest: WorkspaceManifest } | undefined> {
  for (let current: string | undefined = dir; current !== undefined; current = parentDir(current)) {
    const candidate = await readBoundedManifest(
      fs,
      current,
      current === dir ? { refuseUnreadable: true } : { ancestor: true, warn },
    );
    if (
      candidate !== undefined &&
      (current === dir ||
        candidate.members.some(
          (member) => memberPath(joinPath(current, MEMBERS_DIR, member.name)) === memberPath(dir),
        ))
    )
      return { root: current, manifest: candidate };
  }
  return undefined;
}
