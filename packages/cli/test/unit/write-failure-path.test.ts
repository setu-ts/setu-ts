import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { VERSION } from '../../src/version.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

const repository = new URL('../../../../', import.meta.url);

/** Every command that writes project files, and where it runs. */
const COMMANDS: readonly (readonly [where: string, argv: readonly string[]])[] = [
  ['/work', ['new', 'other']],
  ['/work', ['new', 'other', '--example', 'minimal']],
  ['/work', ['new', 'other', '--workspace']],
  ['/work/app', ['add', 'cache']],
  ['/work/app', ['adopt']],
  ['/work/app', ['agents']],
  ['/work/app', ['credentials', 'init']],
  ['/work/app', ['devtool', 'enable']],
  ['/work/app', ['generate', 'service', 'orders']],
  ['/work/ws', ['devtool', 'enable', 'api']],
  ['/work/ws', ['generate', 'app', 'two']],
  ['/work/ws', ['generate', 'library', 'shared']],
  ['/work/ws', ['workspace', 'broker', 'nats']],
  ['/work/ws', ['workspace', 'rpc', 'api', 'grpc']],
  ['/work/ws', ['workspace', 'ports', '--reallocate']],
];

async function seeded() {
  const fs = createFakeFs();
  const err = createRecorder();
  const deps = {
    fs,
    now: () => 0,
    log: () => {},
    error: err.sink,
    fetch: async (input: string | URL | Request) =>
      new Response(await readFile(new URL(String(input).split(`/v${VERSION}/`)[1]!, repository))),
  };
  for (const [cwd, argv] of [
    ['/work', ['new', 'app', '--template', 'rest']],
    ['/work', ['new', 'ws', '--workspace', '--broker', 'redis']],
    ['/work/ws', ['g', 'app', 'api', '--template', 'microservice']],
  ] as const)
    expect(await runCli(argv, { ...deps, cwd }), err.text()).toBe(0);
  return { fs, err, deps };
}

describe('a write that fails on a full disk', () => {
  it.each(COMMANDS)('in %s names the file for setu %j', async (cwd, argv) => {
    const h = await seeded();
    const snapshot = () =>
      new Map(h.fs.writes.filter(h.fs.has).map((path) => [path, h.fs.read(path)]));
    const before = snapshot();
    const denied: string[] = [];
    let full = true;
    const write = <T>(path: string, attempt: () => Promise<T>): Promise<T> => {
      if (!full || path.includes('/write.lock/')) return attempt();
      // The disk fills once; putting back what was moved then succeeds.
      full = false;
      denied.push(path);
      // What Node reports for a full disk: a code, and no path.
      return Promise.reject(
        Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }),
      );
    };
    const fs = {
      ...h.fs,
      writeFile: (path: string, data: Uint8Array) => write(path, () => h.fs.writeFile(path, data)),
      createNewFile: (path: string, data: Uint8Array) =>
        write(path, () => h.fs.createNewFile(path, data)),
    };
    expect(await runCli(argv, { ...h.deps, fs, cwd })).toBe(1);
    expect(denied).toHaveLength(1);
    // `adopt` names a move by its two paths inside the project.
    const named = argv[0] === 'adopt' ? denied[0].slice(cwd.length + 1) : denied[0];
    expect(h.err.text()).toContain(`${named}: ENOSPC: no space left on device, write`);
    expect(snapshot()).toEqual(before);
  });
});
