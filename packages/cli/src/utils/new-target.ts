/** Shared target inspection and claim for generated projects and downloaded examples. @module */
import type { IFileSystem } from '@setu-ts/common';
import { isMissingPath } from './filesystem-errors.ts';
import { interruptedRunRetryHint, joinPath, readExistingText } from './file-writer.ts';
import { escapeName } from './names.ts';
import {
  heldLockMessage,
  type IProjectLockDependencies,
  ProjectLockError,
  withProjectLock,
} from './project-lock.ts';
import { EXIT_ERROR, EXIT_OK } from '../constants.ts';

/** One file the run plans to write, as the target check compares it. */
export interface PlannedFile {
  /** Project-relative path. */
  readonly path: string;
  /** The text the run writes there. */
  readonly contents: string;
}

/** What the target check reads beyond the folder itself. */
export interface NewTargetOptions {
  /**
   * Resolves the files this run plans to write, exactly as written (formatted),
   * when known; called only for a non-empty target.
   */
  readonly planned?: () => Promise<readonly PlannedFile[]>;
  /** Host probe that chooses the text for a lock another command holds. */
  readonly isProcessAlive?: (pid: number) => boolean;
  /** This run holds the target's lock, so the lock is not somebody's content. */
  readonly claimed?: boolean;
}

/**
 * Checks every directory component before a scaffold is written.
 *
 * The interrupted-run hint (which tells the user to delete the directory) is
 * added only when every existing file holds exactly what this run would write
 * there, so a directory holding the user's own files or a git repository is
 * never called debris. A folder another `setu` command is still writing is
 * named as that, before it is called not empty.
 *
 * @param fs - The target filesystem
 * @param root - The resolved project directory
 * @param options - The planned files, the owner probe, and whether this run holds the lock
 * @returns A refusal and optional interrupted-run hint, or no refusal
 */
export async function newTargetRefusal(
  fs: IFileSystem,
  root: string,
  options: NewTargetOptions = {},
): Promise<readonly string[]> {
  const { planned } = options;
  let path = '';
  for (const segment of root.split('/').filter(Boolean)) {
    path = `${path}/${segment}`;
    try {
      if (!(await fs.stat(path)).isDirectory) {
        return [
          `Cannot create ${escapeName(root)}: ${escapeName(path)} is a file, not a directory.`,
        ];
      }
    } catch (cause) {
      if (isMissingPath(cause)) return [];
      throw cause;
    }
  }
  const contents = await fs.readdir(root);
  const locked = contents.includes('.setu-ts')
    ? await fs.readdir(joinPath(root, '.setu-ts'))
    : undefined;
  if (locked?.includes('write.lock') === true && options.claimed !== true)
    return (await heldLockMessage(fs, root, options.isProcessAlive)).split('\n');
  const claim = options.claimed === true && locked?.length === 1 ? '.setu-ts' : undefined;
  const entries = contents.filter((entry) => entry !== '.git' && entry !== claim);
  if (entries.length === 0) return [];
  const refusal = `${escapeName(root)} already exists and is not empty (${entries.length} entries); choose another name or empty it.`;
  const hint =
    !contents.includes('.git') &&
    planned !== undefined &&
    (await onlyPlannedFiles(fs, root, entries, planned))
      ? interruptedRunRetryHint(
          entries.map((entry) => joinPath(root, entry)),
          root,
        )
      : undefined;
  return hint === undefined ? [refusal] : [refusal, hint];
}

/**
 * Whether everything under `root` is this run's own output: every file holds
 * exactly the bytes the run would write at that path, and every directory is one
 * a planned path needs. A path match alone is not ownership (a user's `main.ts`
 * sits at a planned path too), and neither is a prefix (a one-line `.gitignore`)
 * or a file with a per-run secret, so any of those withholds the hint.
 *
 * @param fs - The target filesystem
 * @param root - The resolved project directory
 * @param entries - The top-level entries of `root`, `.git` excluded
 * @param resolve - Resolves the files this run plans to write, as written
 * @returns True when there is at least one file and all of it is the plan's
 */
async function onlyPlannedFiles(
  fs: IFileSystem,
  root: string,
  entries: readonly string[],
  resolve: () => Promise<readonly PlannedFile[]>,
): Promise<boolean> {
  let planned: readonly PlannedFile[];
  try {
    planned = await resolve();
  } catch {
    // Without the bytes the run would write, nothing is shown to be its own output.
    return false;
  }
  const files = new Map(planned.map((file) => [file.path, file]));
  const dirs = new Set(
    planned.flatMap((file) =>
      file.path
        .split('/')
        .slice(0, -1)
        .map((_, index, parts) => parts.slice(0, index + 1).join('/')),
    ),
  );
  const pending = [...entries];
  let matched = 0;
  try {
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      const full = joinPath(root, path);
      if ((await fs.stat(full)).isDirectory) {
        if (!dirs.has(path)) return false;
        for (const entry of await fs.readdir(full)) pending.push(`${path}/${entry}`);
        continue;
      }
      const file = files.get(path);
      if (file === undefined || (await readExistingText(fs, full)) !== file.contents) return false;
      matched++;
    }
  } catch {
    // An entry that cannot be inspected is not shown to be this run's own output.
    return false;
  }
  return matched > 0;
}

/**
 * Writes a new project while holding its folder's lock, so two runs that both
 * found the folder free cannot interleave their files in it.
 *
 * The folder is created and locked, then checked again: a run that finished in
 * between is refused rather than overwritten. The lock and an empty `.setu-ts/`
 * never stay in the project. A run that fails also removes the folders it
 * created, when nothing else was put in them.
 *
 * @param deps - Filesystem, owner probe and error sink
 * @param root - The resolved project directory
 * @param write - Writes the project and reports its own failures
 * @returns The status of `write`, or `1` when the folder cannot be claimed
 */
export async function withNewTarget(
  deps: IProjectLockDependencies,
  root: string,
  write: () => Promise<number>,
): Promise<number> {
  const { fs, error } = deps;
  const created: string[] = [];
  let status: number = EXIT_ERROR;
  try {
    await createMissing(fs, root, created);
  } catch (cause) {
    error(`Cannot create ${escapeName(root)}: ${failureText(cause)}`);
    await removeEmpty(fs, created);
    return status;
  }
  try {
    status = await withProjectLock(
      fs,
      root,
      deps.isProcessAlive,
      'new',
      async () => {
        let refusal: readonly string[];
        try {
          refusal = await newTargetRefusal(fs, root, { claimed: true });
        } catch (cause) {
          refusal = [`Cannot inspect ${escapeName(root)}: ${failureText(cause)}`];
        }
        for (const line of refusal) error(line);
        return refusal.length > 0 ? EXIT_ERROR : await write();
      },
      error,
      (result) => result === EXIT_OK,
    );
    return status;
  } catch (cause) {
    if (!(cause instanceof ProjectLockError)) throw cause;
    error(cause.message);
    return EXIT_ERROR;
  } finally {
    await removeEmpty(fs, [...(status === EXIT_OK ? [] : created), joinPath(root, '.setu-ts')]);
  }
}

/** A failure's own text, escaped for the terminal. */
function failureText(cause: unknown): string {
  return escapeName(cause instanceof Error ? cause.message : String(cause));
}

/** Creates a folder and its missing parents, recording each one it creates, outermost first. */
async function createMissing(fs: IFileSystem, path: string, created: string[]): Promise<void> {
  try {
    await fs.stat(path);
    return;
  } catch (cause) {
    if (!isMissingPath(cause)) throw cause;
  }
  const parent = path.slice(0, path.lastIndexOf('/'));
  if (parent !== '') await createMissing(fs, parent, created);
  try {
    await fs.mkdir(path);
  } catch (cause) {
    // Another run created it first: it is that run's to remove.
    if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') return;
    throw cause;
  }
  created.push(path);
}

/** Removes folders innermost first, each only while it is empty. */
async function removeEmpty(fs: IFileSystem, folders: readonly string[]): Promise<void> {
  for (const folder of [...folders].reverse()) {
    try {
      // Without `recursive`, a folder that holds anything is refused.
      await fs.rm(folder);
    } catch {
      // Already gone, or in use: either way not this run's to remove.
    }
  }
}
