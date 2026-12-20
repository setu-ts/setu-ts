/** Bounded, link-refusing traversal of artifact directories. @module */
import type { IFileSystem } from '@setu-ts/common';
import { assertInsideProject, assertRealPathInside, joinPath } from './file-writer.ts';
import { isMissingPath } from './filesystem-errors.ts';

/** A directory deliberately left out of a scan, relative to the project root. */
export interface IUnreadableDirectory {
  readonly path: string;
  /**
   * Why it was left out. `link-refused` marks an entry the walk refused
   * because of a link — a file, a directory or a dangling name, so its wording
   * may not say which and may not depend on what the link points at.
   * `unsafe-name` marks a name the writer refuses on every platform (one
   * containing a backslash below the root), which is the path itself, not a
   * link. The other reasons report a directory (or the project shape), so
   * their wording speaks of a directory.
   */
  readonly reason:
    'unsafe-directory' | 'depth-limit' | 'unreadable-directory' | 'link-refused' | 'unsafe-name';
}

/** At most eight subdirectories below an artifact family's root. */
const MAX_ARTIFACT_DEPTH = 8;

/**
 * Lists files relative to a family root. Every directory is verified before
 * reading it; links inside the project (including cycles) are never traversed.
 * Missing roots are ordinary, while an incomplete walk is reported to callers.
 */
export async function walkArtifactFiles(
  fs: IFileSystem,
  dir: string,
  family: string,
): Promise<{
  readonly files: readonly string[];
  readonly unreadable: readonly IUnreadableDirectory[];
}> {
  const files: string[] = [];
  const unreadable: IUnreadableDirectory[] = [];
  const visit = async (relative: string, depth: number): Promise<void> => {
    const projectPath = relative === '' ? family : joinPath(family, relative);
    const absolute = joinPath(dir, projectPath);
    // `assertInsideProject` reports every failure, an unresolvable link
    // included, as a `PathEscapesProjectError`: each means the directory cannot
    // be verified, so it is reported rather than walked. The link is decided
    // BEFORE the depth limit, so a link at the limit answers like every other
    // refused link and never with the depth wording — which target kind it is
    // must stay invisible. The family root keeps the directory wording — it is
    // a directory place whatever sits at it — while an entry refused here is a
    // link (a directory link inside the project, or one leaving it) and answers
    // like every other refused link, so the output never says whether the
    // outside target exists.
    try {
      await assertInsideProject(fs, dir, absolute);
    } catch {
      // A backslash below the root is refused by name rule, not by link rule:
      // the path itself names a different file on each platform, so it gets
      // its own reason and never the link wording.
      unreadable.push({
        path: projectPath,
        reason: projectPath.includes('\\')
          ? 'unsafe-name'
          : relative === ''
            ? 'unsafe-directory'
            : 'link-refused',
      });
      return;
    }
    if (depth > MAX_ARTIFACT_DEPTH) {
      unreadable.push({ path: projectPath, reason: 'depth-limit' });
      return;
    }
    let entries: readonly string[];
    try {
      entries = await fs.readdir(absolute);
    } catch (cause) {
      if (!isMissingPath(cause))
        unreadable.push({ path: projectPath, reason: 'unreadable-directory' });
      return;
    }
    for (const entry of entries) {
      const path = relative === '' ? entry : joinPath(relative, entry);
      const entryPath = joinPath(family, path);
      // A backslash below the root is refused by name rule — the path itself
      // names a different file on each platform — before anything about the
      // entry is probed, in every branch: before the stat that would follow a
      // link and before any resolution, so what it points at cannot matter.
      if (path.includes('\\')) {
        unreadable.push({ path: entryPath, reason: 'unsafe-name' });
        continue;
      }
      let directory = false;
      try {
        directory = (await fs.stat(joinPath(dir, family, path))).isDirectory;
      } catch {
        // A dangling link or a self-link can fail stat before it identifies a
        // directory. Resolve that case too; ordinary file-read failures still
        // belong to the artifact reader. The name rule ran above, so what is
        // left to refuse here is only a link.
        try {
          await assertInsideProject(fs, dir, joinPath(dir, family, path));
        } catch {
          unreadable.push({ path: entryPath, reason: 'link-refused' });
          continue;
        }
      }
      if (directory) {
        await visit(path, depth + 1);
        continue;
      }
      // A file whose real path leaves the project is never handed to the
      // readers, which would open it: `check` never reads a file outside the
      // project, a committed link included. A link to another file INSIDE the
      // project is fine — the content read stays inside — so this verifies
      // containment only, not the writer's name identity.
      try {
        await assertRealPathInside(fs, dir, joinPath(dir, family, path));
      } catch {
        // One reason for every link the walk refuses — an existing file, an
        // existing directory or a dangling name — so the finding never says
        // which: that would tell a pull request what its outside target is.
        unreadable.push({ path: joinPath(family, path), reason: 'link-refused' });
        continue;
      }
      files.push(path);
    }
  };
  await visit('', 0);
  return { files, unreadable };
}
