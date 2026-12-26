/**
 * Tests for the disk cache behind the local npm registry overlay.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  fetchCached,
  pruneRegistryCache,
  registryCacheArgs,
  registryCacheDirectory,
  REVALIDATE_AFTER_MS,
  UNUSED_AFTER_MS,
} from '../../scripts/lib/registry-cache.ts';
import { startRegistryOverlay } from '../../scripts/registry-overlay.ts';
import { tempDir } from '../node-helpers.ts';

const LIST = 'https://registry.test/react';
const TARBALL = 'https://registry.test/react/-/react-19.0.0.tgz';
const NOW = 1_800_000_000_000;

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
async function directory(): Promise<string> {
  const dir = await tempDir();
  dirs.push(dir);
  return dir;
}

/** An upstream that honours `If-None-Match`, as npm does, and counts what it sent. */
function registry(state: { body: string; etag?: string; status?: number }) {
  const calls: { url: string; accept: string | null; match: string | null; status: number }[] = [];
  const doFetch = ((url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const match = headers.get('if-none-match');
    const unchanged = match !== null && match === state.etag;
    const status = unchanged ? 304 : (state.status ?? 200);
    calls.push({ url, accept: headers.get('accept'), match, status });
    return Promise.resolve(
      new Response(unchanged ? null : new TextEncoder().encode(state.body), {
        status,
        headers: {
          'content-type': 'application/json',
          ...(state.etag === undefined ? {} : { etag: state.etag }),
        },
      }),
    );
  }) as typeof fetch;
  return { calls, doFetch };
}

describe('fetchCached', () => {
  it('fetches a tarball once, however old it is and whatever the client accepts', async () => {
    const dir = join(await directory(), 'not/there/yet');
    const remote = registry({ body: 'bytes' });
    for (const [accept, now] of [
      ['*/*', NOW],
      ['application/json', NOW + 1],
      ['*/*', NOW + 100 * REVALIDATE_AFTER_MS],
    ] as const) {
      const answer = await fetchCached(dir, TARBALL, accept, remote.doFetch, now);
      expect(answer).toEqual({
        status: 200,
        contentType: 'application/json',
        body: Buffer.from('bytes'),
      });
    }
    expect(remote.calls).toHaveLength(1);
  });

  it('asks again about a version list only when it is due, and keeps an unchanged one', async () => {
    const dir = await directory();
    const state = { body: 'one', etag: '"1"' };
    const remote = registry(state);
    const read = async (now: number) =>
      (await fetchCached(dir, LIST, 'a', remote.doFetch, now)).body.toString();

    expect(await read(NOW)).toBe('one');
    expect(await read(NOW + REVALIDATE_AFTER_MS - 1)).toBe('one');
    expect(remote.calls.map((call) => call.status)).toEqual([200]);

    const due = NOW + REVALIDATE_AFTER_MS;
    expect(await read(due)).toBe('one');
    expect(remote.calls.map((call) => call.status)).toEqual([200, 304]);
    // The 304 counts as a check, so the next read does not ask again.
    expect(await read(due + REVALIDATE_AFTER_MS - 1)).toBe('one');
    expect(remote.calls).toHaveLength(2);

    state.body = 'two';
    state.etag = '"2"';
    expect(await read(due + REVALIDATE_AFTER_MS)).toBe('two');
    expect(remote.calls.at(-1)).toEqual({ url: LIST, accept: 'a', match: '"1"', status: 200 });
  });

  it('keeps the full and the short version list apart', async () => {
    const dir = await directory();
    const remote = registry({ body: 'list' });
    await fetchCached(dir, LIST, 'full', remote.doFetch, NOW);
    await fetchCached(dir, LIST, 'short', remote.doFetch, NOW);
    expect(remote.calls.map((call) => call.accept)).toEqual(['full', 'short']);
  });

  it('fetches a due list in full when upstream gave no ETag', async () => {
    const dir = await directory();
    const remote = registry({ body: 'list' });
    await fetchCached(dir, LIST, 'a', remote.doFetch, NOW);
    await fetchCached(dir, LIST, 'a', remote.doFetch, NOW + REVALIDATE_AFTER_MS);
    expect(remote.calls.map((call) => call.match)).toEqual([null, null]);
  });

  it('passes a refusal on without keeping it', async () => {
    const dir = await directory();
    const state = { body: 'gone', status: 404 };
    const remote = registry(state);
    expect((await fetchCached(dir, LIST, 'a', remote.doFetch, NOW)).status).toBe(404);
    state.status = 200;
    expect((await fetchCached(dir, LIST, 'a', remote.doFetch, NOW)).status).toBe(200);
  });

  it('names a type when upstream does not', async () => {
    const answer = await fetchCached(await directory(), LIST, 'a', (() =>
      Promise.resolve(new Response(new Uint8Array(1)))) as typeof fetch);
    expect(answer.contentType).toBe('application/octet-stream');
  });

  it('fetches again when an entry was cut off or is not one', async () => {
    const dir = await directory();
    const remote = registry({ body: 'bytes' });
    await fetchCached(dir, TARBALL, 'a', remote.doFetch, NOW);
    const [name] = await fs.readdir(dir);
    const whole = await fs.readFile(join(dir, name!));
    for (const damaged of [whole.subarray(0, -1), Buffer.from('not json\n'), Buffer.alloc(0)]) {
      await fs.writeFile(join(dir, name!), damaged);
      const answer = await fetchCached(dir, TARBALL, 'a', remote.doFetch, NOW);
      expect(answer.body.toString()).toBe('bytes');
    }
    expect(remote.calls).toHaveLength(4);
    expect(await fs.readdir(dir)).toEqual([name]);
  });
});

describe('pruneRegistryCache', () => {
  it('deletes only entries nobody has read for a month', async () => {
    const dir = await directory();
    const remote = registry({ body: 'bytes' });
    await fetchCached(dir, TARBALL, 'a', remote.doFetch, NOW);
    await fetchCached(dir, `${TARBALL}?other`, 'a', remote.doFetch, NOW);
    const names = await fs.readdir(dir);
    for (const name of names) await fs.utimes(join(dir, name), NOW / 1000, NOW / 1000);
    await fs.writeFile(join(dir, 'notes.txt'), 'mine');
    await fs.utimes(join(dir, 'notes.txt'), 0, 0);

    await pruneRegistryCache(dir, NOW + UNUSED_AFTER_MS);
    expect(await fs.readdir(dir)).toHaveLength(3);

    // Reading one is a use, so it outlives the other.
    await fetchCached(dir, TARBALL, 'a', remote.doFetch, NOW + UNUSED_AFTER_MS);
    await pruneRegistryCache(dir, NOW + UNUSED_AFTER_MS + 1000);
    expect(await fs.readdir(dir)).toHaveLength(2);
    await fetchCached(dir, TARBALL, 'a', remote.doFetch, NOW);
    expect(remote.calls).toHaveLength(2);
    expect(await fs.readFile(join(dir, 'notes.txt'), 'utf8')).toBe('mine');
  });

  it('has nothing to do for a directory that does not exist', async () => {
    await expect(pruneRegistryCache(join(await directory(), 'none'))).resolves.toBeUndefined();
  });
});

describe('registryCacheDirectory', () => {
  it('uses the home cache, a named one, or none', () => {
    const home = join(homedir(), '.cache/setu-ts/registry');
    for (const [env, expected] of [
      [{}, home],
      [{ CI: 'true' }, undefined],
      [{ SETU_REGISTRY_CACHE: '' }, undefined],
      [{ SETU_REGISTRY_CACHE: '/srv/cache' }, '/srv/cache'],
      [{ CI: 'true', SETU_REGISTRY_CACHE: '/srv/cache' }, '/srv/cache'],
      [{ SETU_REGISTRY_CACHE: 'near' }, resolve('near')],
    ] as const) {
      expect(registryCacheDirectory(env)).toBe(expected);
    }
  });

  it('gives a container the same directory, or nothing', () => {
    expect(registryCacheArgs(undefined)).toEqual([]);
    expect(registryCacheArgs('/srv/cache')).toEqual([
      '-v',
      '/srv/cache:/srv/cache',
      '-e',
      'SETU_REGISTRY_CACHE=/srv/cache',
    ]);
  });
});

describe('the overlay with a cache', () => {
  it('serves a second overlay without going upstream, tarball links included', async () => {
    const cacheDirectory = await directory();
    const upstream = 'https://registry.test';
    const list = JSON.stringify({
      versions: { '19.0.0': { homepage: upstream, dist: { tarball: TARBALL } } },
    });
    const remote = registry({ body: list });
    for (let round = 0; round < 2; round++) {
      const overlay = await startRegistryOverlay({
        packs: new Map(),
        fetch: remote.doFetch,
        upstream,
        cacheDirectory,
      });
      try {
        const served = await (await fetch(`${overlay.url}react`)).json();
        const { homepage, dist } = served.versions['19.0.0'];
        expect(homepage).toBe(upstream);
        expect(dist.tarball).toBe(`${overlay.url}react/-/react-19.0.0.tgz`);
        // A tarball's own bytes are never edited.
        expect(await (await fetch(dist.tarball)).text()).toBe(list);
      } finally {
        await overlay.close();
      }
    }
    expect(remote.calls.map((call) => call.url)).toEqual([LIST, TARBALL]);
  });

  it('forwards anything but a GET', async () => {
    const remote = registry({ body: 'x' });
    const cacheDirectory = await directory();
    const overlay = await startRegistryOverlay({
      packs: new Map(),
      fetch: remote.doFetch,
      cacheDirectory,
    });
    await fetch(`${overlay.url}react`, { method: 'HEAD' });
    await overlay.close();
    expect(await fs.readdir(cacheDirectory)).toEqual([]);
  });
});
