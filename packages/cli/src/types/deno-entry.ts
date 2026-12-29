/** Tells whether a Deno project's configuration lists the generated file. @module */
import { pathToFileURL } from 'node:url';

import type { IFileSystem } from '@setu-ts/common';

import { joinPath } from '../utils/file-writer.ts';
import { readJsonManifest } from '../utils/manifest-reader.ts';
import { escapeName } from '../utils/names.ts';

/** Whether Deno reads the generated file, and what to tell the developer when it may not. */
export type DenoEntry =
  { readonly kind: 'listed' } | { readonly kind: 'missing' | 'unknown'; readonly message: string };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The path a dotted or `file:///` entry names; the spellings this command does not know count as missing. */
function entryPath(entry: unknown, base: URL): string | undefined {
  // Deno ignores a relative entry that does not start with a dot.
  if (typeof entry !== 'string' || !/^(\.\.?\/|file:\/\/\/)/.test(entry)) return undefined;
  try {
    const url = new URL(entry, base);
    return url.search === '' && url.hash === '' ? decodeURIComponent(url.pathname) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Looks for the generated file in `compilerOptions.types`, and never edits the
 * configuration: Deno checks only the files an entry imports or that list names.
 *
 * @param fs - The project filesystem
 * @param dir - Absolute project root
 * @param path - Absolute path of the generated file
 * @returns Whether the file is listed; otherwise the message to print
 */
export async function readDenoEntry(
  fs: IFileSystem,
  dir: string,
  path: string,
): Promise<DenoEntry> {
  const file = path.slice(dir.length).replaceAll('\\', '/').replace(/^\/+/, '');
  // Deno reads an entry as a URL, where these three have a meaning of their own.
  const wanted = `./${file.replace(/[%#?]/g, encodeURIComponent)}`;
  // The first of the two is the only one Deno reads.
  let name = 'deno.json';
  let read = await readJsonManifest(fs, joinPath(dir, name));
  if (read.kind === 'missing') {
    const second = await readJsonManifest(fs, joinPath(dir, 'deno.jsonc'));
    if (second.kind !== 'missing') [name, read] = ['deno.jsonc', second];
  }
  const unknown = (reason: string): DenoEntry => ({
    kind: 'unknown',
    message: `Cannot tell whether Deno reads ${escapeName(file)}: ${name} ${reason}.`,
  });
  if (read.kind === 'unreadable') return unknown(`cannot be read (${escapeName(read.reason)})`);
  const manifest = read.kind === 'ok' ? read.value : {};
  if (!isRecord(manifest)) return unknown('is not an object');
  const options = manifest['compilerOptions'] ?? {};
  if (!isRecord(options)) return unknown('has a compilerOptions that is not an object');
  // Deno reads nothing from a `types` that is not a list.
  const types: readonly unknown[] = Array.isArray(options['types']) ? options['types'] : [];
  const base = pathToFileURL(`${dir}/`);
  if (types.some((entry) => entryPath(entry, base) === entryPath(wanted, base)))
    return { kind: 'listed' };
  return {
    kind: 'missing',
    message:
      `${name} does not list ${escapeName(file)}, so \`deno check\` misses a wrong route name ` +
      `unless it reads that file another way. Set this line under "compilerOptions" in ${name}:\n` +
      `  "types": [${[...types, wanted].map((entry) => escapeName(JSON.stringify(entry))).join(', ')}]`,
  };
}
