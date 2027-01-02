/** React Router's resolved page tree, read only by generation (never by setu check). @module */
import type { CommandRunner } from './run-command.ts';
import type { IFileSystem } from '@setu-ts/common';
import { dirName, joinPath } from './file-writer.ts';
import { findWorkspaceMarker } from './project-detector.ts';

/** The first non-empty stderr line, bounded: a notice names the failure, not its trace. */
function firstLine(text: string): string {
  const line = text.split('\n').find((entry) => entry.trim() !== '') ?? '(no output)';
  return line.trim().slice(0, 200);
}

function normalized(path: string): string {
  return `/${path.split('/').filter(Boolean).join('/')}`;
}

/** One parser owns both path calculation and the page filenames used in refusals. */
function pages(tree: unknown): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (nodes: unknown, parent: string): void => {
    if (!Array.isArray(nodes)) throw new Error('expected an array of React Router routes');
    for (const node of nodes) {
      if (
        typeof node !== 'object' ||
        node === null ||
        typeof node.id !== 'string' ||
        (node.path !== undefined && typeof node.path !== 'string') ||
        (node.file !== undefined && typeof node.file !== 'string') ||
        (node.index !== undefined && typeof node.index !== 'boolean')
      ) {
        throw new Error('expected React Router route objects with string ids');
      }
      const path = normalized(`${parent}/${node.path ?? ''}`);
      if (node.path !== undefined || node.index === true || node.children === undefined) {
        found.set(
          path,
          typeof node.file === 'string' ? `app/${node.file.replace(/^\.\//, '')}` : node.id,
        );
      }
      if (node.children !== undefined) walk(node.children, path);
    }
  };
  walk(tree, '');
  return found;
}

/** Joins route segments, including index routes' own paths, across pathless layouts. */
export function pagePaths(tree: unknown): string[] {
  return [...pages(tree).keys()];
}

/** Whether either generated GET route takes this page away; splats retain other matches. */
export function kernelShadows(kernelBase: string, page: string): boolean {
  if (page.includes('*')) return false;
  const base = normalized(kernelBase);
  const path = normalized(page);
  return (
    path === base || (path.startsWith(`${base}/`) && !path.slice(base.length + 1).includes('/'))
  );
}

/**
 * The three page addresses `g module <name> --page` writes, as address shapes:
 * `/<name>`, `/<name>/:id` and `/<name>/:id/edit`.
 *
 * @param kebab - The module's kebab-case name
 * @returns The three shapes, in file order
 */
export function modulePageAddresses(kebab: string): readonly string[] {
  return [`/${kebab}`, `/${kebab}/:id`, `/${kebab}/:id/edit`];
}

/**
 * Whether one rendered page path occupies an address shape. Only the segment
 * shapes compare: any parameter name takes a parameter slot (`/orders/:orderId`
 * occupies `/orders/:id`), and a fixed page such as `/orders/new` occupies
 * nothing — a static segment outranks a dynamic one, so both keep their own
 * matches. A splat (`*`) is neither: it retains other matches.
 *
 * @param path - A page path as React Router resolved it, for example `/orders/:orderId`
 * @param shape - The address shape to compare against, for example `/orders/:id`
 * @returns True when the path occupies the shape
 */
export function pageOccupies(path: string, shape: string): boolean {
  const segments = normalized(path).split('/').filter(Boolean);
  const wanted = shape.split('/').filter(Boolean);
  if (segments.length !== wanted.length) return false;
  return wanted.every((segment, index) =>
    // Equal lengths, so the segment at the same position always exists.
    segment.startsWith(':') ? segments[index]!.startsWith(':') : segments[index] === segment,
  );
}

/** A failed read is advisory: projects may generate before installing frontend dependencies. */
export type PagePathsResult =
  | {
      readonly ok: true;
      readonly paths: readonly string[];
      readonly files: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly reason: string };

/** Runs the installed CLI directly, without a package manager or any network fetch. Never throws. */
export async function readPagePaths(
  dir: string,
  runCommand: CommandRunner,
  fs: IFileSystem,
): Promise<PagePathsResult> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ancestors = [dir];
    let current = dir;
    let workspace = false;
    for (;;) {
      if ((await findWorkspaceMarker(fs, current)) !== undefined) {
        workspace = true;
        break;
      }
      const parent = dirName(current);
      if (parent === current || parent === '') break;
      ancestors.push(parent);
      current = parent;
    }
    let binary: string | undefined;
    for (const ancestor of workspace ? ancestors : [dir]) {
      const candidate = joinPath(ancestor, 'node_modules/.bin/react-router');
      try {
        if ((await fs.stat(candidate)).isFile) {
          binary = candidate;
          break;
        }
      } catch {
        /* No local binary: try the next workspace ancestor. */
      }
    }
    if (binary === undefined) return { ok: false, reason: 'React Router binary is not installed' };
    const result = await Promise.race([
      runCommand(binary, ['routes', '--json'], {
        cwd: dir,
        signal: abort.signal,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('React Router route read timed out after 15 s'));
          abort.abort();
        }, 15_000);
      }),
    ]);
    if (result.code !== 0)
      return {
        ok: false,
        reason: `React Router exited ${result.code}: ${firstLine(result.stderr)}`,
      };
    const tree: unknown = JSON.parse(result.stdout);
    const files = pages(tree);
    return { ok: true, paths: pagePaths(tree), files };
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) };
  } finally {
    clearTimeout(timer);
  }
}
