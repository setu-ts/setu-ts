/**
 * A disk cache for what the local npm registry overlay fetches from the public registry.
 *
 * Installers cannot keep these downloads themselves: Bun and Deno file their caches under the
 * registry's address, and every overlay listens on a new port.
 *
 * @module
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** How long a package's version list is used before npm is asked whether it changed. */
export const REVALIDATE_AFTER_MS = 4 * 60 * 60 * 1000;

/** How long an entry nobody reads is kept. */
export const UNUSED_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** An upstream answer, from the cache or the network. */
export interface CachedAnswer {
  readonly status: number;
  readonly contentType: string;
  readonly body: Buffer;
}

/** The first line of an entry; the body follows it. */
interface EntryHeader {
  readonly url: string;
  readonly accept: string;
  readonly contentType: string;
  readonly etag: string | null;
  readonly checkedAt: number;
  readonly length: number;
}

/**
 * The cache directory this process should use. `SETU_REGISTRY_CACHE` names one, and an empty value
 * turns the cache off. CI starts from nothing unless it names one.
 *
 * @param env - The process environment
 * @returns The directory, or `undefined` for no cache
 */
export function registryCacheDirectory(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const named = env['SETU_REGISTRY_CACHE'];
  if (named !== undefined) return named === '' ? undefined : resolve(named);
  return env['CI'] === undefined ? join(homedir(), '.cache/setu-ts/registry') : undefined;
}

/**
 * The `docker run` arguments that give a container the same cache.
 *
 * @param directory - The cache directory on the host, or `undefined` for no cache
 * @returns The mount and the variable naming it
 */
export function registryCacheArgs(directory: string | undefined): string[] {
  if (directory === undefined) return [];
  // Its own path: under the container's `/tmp` mount, Docker would create it as root.
  const mounted = '/setu-registry-cache';
  return ['-v', `${directory}:${mounted}`, '-e', `SETU_REGISTRY_CACHE=${mounted}`];
}

/** For clean-up and bookkeeping whose failure costs at most another download. */
function ignore(): undefined {
  return undefined;
}

/** Whether this process already said that the cache cannot be written. */
let warned = false;

/** One entry per tarball whatever the client accepts; a version list depends on `Accept`. */
function entryPath(directory: string, url: string, accept: string): string {
  const variant = url.endsWith('.tgz') ? '' : accept;
  return join(directory, createHash('sha256').update(`${url}\n${variant}`).digest('hex'));
}

/** Reads an entry; a missing, cut-off or unreadable one is a miss. */
async function readEntry(file: string): Promise<{ header: EntryHeader; body: Buffer } | undefined> {
  try {
    const bytes = await fs.readFile(file);
    const end = bytes.indexOf(10);
    const header = JSON.parse(bytes.subarray(0, end).toString('utf8')) as EntryHeader;
    const body = bytes.subarray(end + 1);
    return body.length === header.length ? { header, body } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Writes beside the target and renames, so a concurrent reader never sees half an entry. The answer
 * is good whether or not it can be kept, so a failure only warns, once.
 */
async function keepEntry(
  directory: string,
  file: string,
  header: EntryHeader,
  body: Buffer,
): Promise<void> {
  const partial = `${file}.${randomUUID()}`;
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(partial, Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), body]));
    await fs.rename(partial, file);
  } catch (cause) {
    await fs.rm(partial, { force: true }).catch(ignore);
    if (warned) return;
    warned = true;
    process.emitWarning(
      `Downloaded packages are not being kept in ${directory}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
}

/**
 * Answers a GET from the cache, or from upstream and then keeps the answer. A published tarball
 * never changes, so a kept one is used without asking again. Anything else is checked again after
 * {@link REVALIDATE_AFTER_MS}, with its `ETag`, so an unchanged version list is not sent again.
 *
 * @param directory - The cache directory, created when absent
 * @param url - The upstream URL
 * @param accept - The client's `Accept`, which selects npm's full or short version list
 * @param doFetch - The fetch to go upstream with
 * @param now - The current time in milliseconds
 * @returns The answer; only a 200 is ever kept
 */
export async function fetchCached(
  directory: string,
  url: string,
  accept: string,
  doFetch: typeof fetch,
  now: number = Date.now(),
): Promise<CachedAnswer> {
  const file = entryPath(directory, url, accept);
  const entry = await readEntry(file);
  const kept = entry && { status: 200, contentType: entry.header.contentType, body: entry.body };
  if (
    kept !== undefined &&
    (url.endsWith('.tgz') || now - entry!.header.checkedAt < REVALIDATE_AFTER_MS)
  ) {
    // The modification time records the last use, which is what pruning goes by.
    await fs.utimes(file, now / 1000, now / 1000).catch(ignore);
    return kept;
  }
  const etag = entry?.header.etag;
  const response = await doFetch(url, {
    headers: { accept, ...(etag == null ? {} : { 'if-none-match': etag }) },
  });
  if (response.status === 304 && kept !== undefined) {
    await keepEntry(directory, file, { ...entry!.header, checkedAt: now }, kept.body);
    return kept;
  }
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  const body = Buffer.from(await response.arrayBuffer());
  if (response.status === 200) {
    await keepEntry(
      directory,
      file,
      {
        url,
        accept,
        contentType,
        etag: response.headers.get('etag'),
        checkedAt: now,
        length: body.length,
      },
      body,
    );
  }
  return { status: response.status, contentType, body };
}

/**
 * Deletes entries nobody has read for {@link UNUSED_AFTER_MS}, so the cache does not grow forever.
 *
 * @param directory - The cache directory; a missing one has nothing to delete
 * @param now - The current time in milliseconds
 */
export async function pruneRegistryCache(
  directory: string,
  now: number = Date.now(),
): Promise<void> {
  for (const name of await fs.readdir(directory).catch(() => [])) {
    // Only names this module writes: the directory may be one the user named.
    if (!/^[0-9a-f]{64}(\.[0-9a-f-]{36})?$/.test(name)) continue;
    const file = join(directory, name);
    const stat = await fs.stat(file).catch(ignore);
    if (stat !== undefined && now - stat.mtimeMs > UNUSED_AFTER_MS)
      await fs.rm(file, { force: true });
  }
}

/**
 * Makes the cache directory ready for a run: creates it and deletes unused entries.
 *
 * @param directory - The cache directory, or `undefined` for no cache
 * @param report - Told why the run goes on without the cache
 * @returns The directory, or `undefined` when there is none or it cannot be used
 */
export async function prepareRegistryCache(
  directory: string | undefined,
  report: (message: string) => void,
): Promise<string | undefined> {
  if (directory === undefined) return undefined;
  try {
    await fs.mkdir(directory, { recursive: true });
    await pruneRegistryCache(directory);
    return directory;
  } catch (error) {
    report(`Running without the package cache: ${String(error)}`);
    return undefined;
  }
}
