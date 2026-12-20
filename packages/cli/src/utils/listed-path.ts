/**
 * Resolution of relative paths through names a verified directory lists, shared
 * by the checks that must not tell a project whether a path outside it exists
 * (`setu.E015` barrels and config registrations, `setu.E017` shared modules).
 *
 * @module
 */
import type { IFileSystem } from '@setu-ts/common';
import { joinPath } from './file-writer.ts';
import { memberPath } from './member-path.ts';

/** The outcome of walking a path's directory segments below a verified root. */
export type ListedWalk =
  | {
      /** The walk reached a verified directory. */
      readonly kind: 'ok';
      /** The verified final directory, project-relative, at or under `rootRel`. */
      readonly dir: string;
      /** The names that directory lists. */
      readonly listed: readonly string[];
    }
  | { readonly kind: 'missing' | 'outside' | 'unreadable' };

/**
 * Directory levels below the root one walk descends; a deeper path answers
 * `unreadable` without any probe (E015 reports the specifier, the shared scan
 * reports E018), the same bound the page walk applies under `app/`.
 */
export const MAX_LISTED_DEPTH = 32;

/**
 * The listings of the directories one check has already verified inside the
 * root, keyed by their project-relative path. The caller creates one per check
 * (one `unresolvedImports` run, one shared scan) and passes it to every walk of
 * that check, so a directory is listed and `realPath`-verified at most once
 * however many imports reach it — a key one path uses is never held; the map
 * lives only as long as the check.
 */
export type ListedCache = Map<string, readonly string[]>;

/**
 * Walks the directory segments of `normalized` below `rootRel`, entering each
 * through a name the verified directory above it lists and keeping it only when
 * its real path is `rootReal` or under `${rootReal}/`. The filesystem is only
 * ever asked about names listed inside a directory already verified inside the
 * root, so whether a path outside the root exists never changes the answer.
 * Returns the final verified directory with its listing, `missing` when a
 * segment is not listed, `outside` when containment cannot be established (a
 * real path that leaves the root, or one that cannot be resolved), and
 * `unreadable` when a directory on the way cannot be read or the path descends
 * past {@linkcode MAX_LISTED_DEPTH} directories.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project root
 * @param rootRel - The project-relative root the path stays under (`src`, `src/shared`)
 * @param rootReal - The root's real path, already verified by the caller
 * @param realPath - The same `realPath` the caller verified `rootReal` through
 * @param normalized - A project-relative path already known to start with `${rootRel}/`
 * @param cache - Directories already listed and verified during this check;
 *   a fresh map when omitted, so a lone walk behaves as its own check
 * @returns The verified final directory and its listing, or why the walk stopped
 * @internal - exported for its unit test, not from the package index
 */
export async function resolveListedDirectory(
  fs: IFileSystem,
  dir: string,
  rootRel: string,
  rootReal: string,
  realPath: NonNullable<IFileSystem['realPath']>,
  normalized: string,
  cache: ListedCache = new Map(),
): Promise<ListedWalk> {
  // Normalization has already collapsed any `..` (a path that kept one would
  // not start with `${rootRel}/`), so the segments are plain names to enter;
  // the last one is the final name, which the caller resolves against the
  // returned listing, and only the directories below it are entered here.
  const segments = normalized.slice(rootRel.length + 1).split('/');
  const directories = segments.slice(0, -1);
  // Checked before any probe: a deeper path is answered without asking the
  // filesystem anything.
  if (directories.length > MAX_LISTED_DEPTH) return { kind: 'unreadable' };
  // `realPath` answers in native form (`C:\proj\src` on Windows), so both
  // sides of every comparison are normalized to `/` separators first.
  const realRoot = memberPath(rootReal);
  let current = rootRel;
  for (const segment of directories) {
    let listed = cache.get(current);
    if (listed === undefined) {
      try {
        listed = await fs.readdir(joinPath(dir, current));
      } catch {
        return { kind: 'unreadable' };
      }
      // `current` was reached through listed, verified names (or is the root),
      // so its listing can serve every later walk of this check.
      cache.set(current, listed);
    }
    if (!listed.includes(segment)) return { kind: 'missing' };
    const child = `${current}/${segment}`;
    // A directory verified earlier in this check keeps its answer: entering it
    // again lists and resolves nothing.
    if (!cache.has(child)) {
      let real: string;
      try {
        real = memberPath(await realPath(joinPath(dir, current, segment)));
      } catch {
        return { kind: 'outside' };
      }
      if (real !== realRoot && !real.startsWith(`${realRoot}/`)) return { kind: 'outside' };
    }
    current = child;
  }
  let listed = cache.get(current);
  if (listed === undefined) {
    try {
      listed = await fs.readdir(joinPath(dir, current));
    } catch {
      return { kind: 'unreadable' };
    }
    cache.set(current, listed);
  }
  return { kind: 'ok', dir: current, listed };
}
