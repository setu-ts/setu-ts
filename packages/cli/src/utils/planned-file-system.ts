/**
 * A read-only view of a project as it would be after a planned write, so a dry
 * run can diagnose the tree the real run would leave without writing it.
 *
 * @module
 */
import { readSnapshot } from '../diagnostics/diagnose.ts';
import type { GeneratedFile, ICliFileSystem } from './file-writer.ts';
import { isMissingPath } from './filesystem-errors.ts';
import { memberPath } from './member-path.ts';

/** Refuses a mutation: the view exists only to be read. */
function refuseWrite(path: string): Promise<never> {
  return Promise.reject(new Error(`${path}: a planned view of the project is read-only`));
}

/**
 * Lays planned files over a filesystem. A planned file reads as its planned
 * bytes whether or not it is on disk, and a directory only the plan would
 * create is listed, resolved and reported like a real one. Every other path
 * answers from `fs`, and every mutation is refused.
 *
 * The caller has already refused a plan the writer would refuse (a target
 * behind a link), so each planned path names the file the write would create.
 *
 * @param fs - The filesystem holding the project
 * @param files - The files the write would create or replace, with absolute paths
 * @returns The project as it would read after the write
 */
export async function plannedFileSystem(
  fs: ICliFileSystem,
  files: readonly GeneratedFile[],
): Promise<ICliFileSystem> {
  const encoder = new TextEncoder();
  const planned = new Map<string, Uint8Array>();
  // Every directory above a planned file, with the names the plan puts in it.
  const directories = new Map<string, Set<string>>();
  const place = (path: string, bytes: Uint8Array): void => {
    planned.set(path, bytes);
    let child = path;
    for (let cut = child.lastIndexOf('/'); cut > 0; cut = child.lastIndexOf('/')) {
      const parent = child.slice(0, cut);
      const names = directories.get(parent) ?? new Set<string>();
      names.add(child.slice(cut + 1));
      directories.set(parent, names);
      child = parent;
    }
  };

  const base = fs.realPath?.bind(fs);
  const resolve = async (
    realPath: NonNullable<ICliFileSystem['realPath']>,
    path: string,
  ): Promise<string> => {
    try {
      return await realPath(path);
    } catch (cause) {
      const key = memberPath(path);
      if (!isMissingPath(cause) || !(planned.has(key) || directories.has(key))) throw cause;
      const cut = key.lastIndexOf('/');
      return `${await resolve(realPath, key.slice(0, cut))}/${key.slice(cut + 1)}`;
    }
  };

  const contents = files.map(
    (file) => [memberPath(file.path), file.bytes ?? encoder.encode(file.contents)] as const,
  );
  for (const [path, bytes] of contents) place(path, bytes);
  // A project reached through a link is also read by its real path, so each
  // planned file answers there too.
  if (base !== undefined)
    for (const [path, bytes] of contents) place(memberPath(await resolve(base, path)), bytes);

  const readRegularFile = fs.readRegularFile?.bind(fs);
  return {
    readFile: (path) => {
      const bytes = planned.get(memberPath(path));
      return bytes === undefined ? fs.readFile(path) : Promise.resolve(bytes);
    },
    ...(readRegularFile === undefined
      ? {}
      : {
          readRegularFile: (path: string, maxBytes: number) => {
            const bytes = planned.get(memberPath(path));
            return bytes === undefined
              ? readRegularFile(path, maxBytes)
              : readSnapshot(bytes, path, maxBytes);
          },
        }),
    stat: async (path) => {
      const bytes = planned.get(memberPath(path));
      if (bytes !== undefined) return { isFile: true, isDirectory: false, size: bytes.length };
      try {
        return await fs.stat(path);
      } catch (cause) {
        if (!isMissingPath(cause) || !directories.has(memberPath(path))) throw cause;
        return { isFile: false, isDirectory: true, size: 0 };
      }
    },
    readdir: async (path) => {
      const added = directories.get(memberPath(path));
      if (added === undefined) return await fs.readdir(path);
      let listed: readonly string[] = [];
      try {
        listed = await fs.readdir(path);
      } catch (cause) {
        if (!isMissingPath(cause)) throw cause;
      }
      return [...new Set([...listed, ...added])];
    },
    ...(base === undefined ? {} : { realPath: (path: string) => resolve(base, path) }),
    writeFile: refuseWrite,
    mkdir: refuseWrite,
    rm: refuseWrite,
  };
}
