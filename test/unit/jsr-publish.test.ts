import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type StagedMember,
  jsrDependencies,
  loadStagedMembers,
  main,
  metaHasVersion,
  needsSlowTypes,
  publishArgs,
  publishOrder,
  runCommand,
  runJsrPublish,
} from '../../scripts/jsr-publish.ts';

const temps: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function member(
  name: string,
  deps: readonly string[] = [],
  sources: readonly string[] = [],
): StagedMember {
  return {
    dir: `/stage/packages/${name}`,
    manifest: {
      name: `@setu-ts/${name}`,
      version: '1.0.0',
      imports: Object.fromEntries([
        ...deps.map((dep) => [`@setu-ts/${dep}`, `jsr:@setu-ts/${dep}@^1.0.0`]),
        ['hono', 'npm:hono@^4.0.0'],
      ]),
    },
    sources,
  };
}

/** A fetch double answering `meta.json` per package name. */
function registry(answers: Record<string, Response>): typeof fetch {
  return vi.fn((input: string | URL | Request) => {
    const url = String(input);
    const name = /jsr\.io\/@setu-ts\/([a-z0-9-]+)\/meta\.json$/.exec(url)?.[1] ?? '';
    return Promise.resolve(answers[name] ?? new Response('not found', { status: 404 }));
  }) as unknown as typeof fetch;
}

const AUGMENTS =
  "export {};\ndeclare module '@setu-ts/common' {\n  interface CapabilityServices {}\n}\n";

describe('needsSlowTypes', () => {
  it.each([
    [AUGMENTS, true],
    ['  declare module "@setu-ts/kernel" {}', true],
    ["declare module 'hono' {}", false],
    ["// mentions declare module '@setu-ts/common' only inline: x = 1; declare module", false],
    ['export const a = 1;', false],
  ])('%j → %s', (text, expected) => {
    expect(needsSlowTypes([text])).toBe(expected);
  });

  it('is true when any one source augments', () => {
    expect(needsSlowTypes(['export {};', AUGMENTS])).toBe(true);
    expect(needsSlowTypes([])).toBe(false);
  });
});

describe('jsrDependencies and publishOrder', () => {
  it('reads only @setu-ts jsr: imports', () => {
    expect(jsrDependencies(member('kernel', ['common']).manifest)).toEqual(['@setu-ts/common']);
    expect(jsrDependencies({ name: '@setu-ts/x', version: '1.0.0' })).toEqual([]);
  });

  it('puts every member after the members it imports, keeping ties in input order', () => {
    const order = publishOrder([
      member('starter', ['kernel', 'cache']),
      member('cache', ['common']),
      member('common'),
      member('kernel', ['common']),
    ]).map((m) => m.manifest.name);
    expect(order).toEqual([
      '@setu-ts/common',
      '@setu-ts/kernel',
      '@setu-ts/cache',
      '@setu-ts/starter',
    ]);
  });

  it('refuses a cycle and an import of an unpublished package', () => {
    expect(() => publishOrder([member('a', ['b']), member('b', ['a'])])).toThrow(
      'Dependency cycle: @setu-ts/a → @setu-ts/b → @setu-ts/a',
    );
    expect(() => publishOrder([member('a', ['missing'])])).toThrow(
      '@setu-ts/a imports @setu-ts/missing, which is not being published',
    );
  });
});

describe('metaHasVersion and publishArgs', () => {
  it('finds a listed version, yanked or not', () => {
    expect(metaHasVersion({ versions: { '1.0.0': {}, '0.9.0': { yanked: true } } }, '0.9.0')).toBe(
      true,
    );
    expect(metaHasVersion({ versions: { '1.0.0': {} } }, '2.0.0')).toBe(false);
    expect(metaHasVersion({ versions: null }, '1.0.0')).toBe(false);
    expect(metaHasVersion({}, '1.0.0')).toBe(false);
    expect(metaHasVersion(null, '1.0.0')).toBe(false);
  });

  it('adds --allow-slow-types only for an augmenting member, and forwards the flags', () => {
    expect(publishArgs(member('k'), { dryRun: false, noCheck: false })).toEqual([
      'publish',
      '--allow-dirty',
    ]);
    expect(publishArgs(member('d', [], [AUGMENTS]), { dryRun: true, noCheck: true })).toEqual([
      'publish',
      '--allow-dirty',
      '--allow-slow-types',
      '--no-check',
      '--dry-run',
    ]);
  });
});

describe('runJsrPublish', () => {
  const members = [
    member('kernel', ['common']),
    member('common'),
    member('db', ['common'], [AUGMENTS]),
  ];
  const load = (): Promise<readonly StagedMember[]> => Promise.resolve(members);

  it('publishes in order, skipping versions already on JSR', async () => {
    const calls: string[] = [];
    const fetchImpl = registry({
      common: Response.json({ versions: { '1.0.0': {} } }),
      kernel: Response.json({ versions: { '0.9.0': {} } }),
    });
    const result = await runJsrPublish({
      out: '/stage',
      version: '1.0.0',
      dryRun: false,
      noCheck: false,
      load,
      fetchImpl,
      command: (cmd, args, cwd) => {
        calls.push(`${cwd}: ${cmd} ${args.join(' ')}`);
        return Promise.resolve();
      },
    });
    expect(result).toEqual({
      performed: ['@setu-ts/kernel', '@setu-ts/db'],
      skipped: ['@setu-ts/common'],
    });
    expect(calls).toEqual([
      '/stage/packages/kernel: deno publish --allow-dirty',
      '/stage/packages/db: deno publish --allow-dirty --allow-slow-types',
    ]);
    expect(vi.mocked(fetchImpl).mock.calls.map((call) => String(call[0]))).toEqual([
      'https://jsr.io/@setu-ts/common/meta.json',
      'https://jsr.io/@setu-ts/kernel/meta.json',
      'https://jsr.io/@setu-ts/db/meta.json',
    ]);
  });

  it('dry-runs every member without reading the registry', async () => {
    const fetchImpl = registry({});
    const calls: string[] = [];
    const result = await runJsrPublish({
      out: '/stage',
      version: '1.0.0',
      dryRun: true,
      noCheck: true,
      load,
      fetchImpl,
      command: (_cmd, args) => {
        calls.push(args.join(' '));
        return Promise.resolve();
      },
    });
    expect(result.performed).toHaveLength(3);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(calls[0]).toBe('publish --allow-dirty --no-check --dry-run');
  });

  it('stops on a registry error and on the first failed publish, naming it', async () => {
    const base = { out: '/stage', version: '1.0.0', dryRun: false, noCheck: false, load };
    await expect(
      runJsrPublish({
        ...base,
        fetchImpl: registry({ common: new Response('boom', { status: 503 }) }),
        command: async () => {},
      }),
    ).rejects.toThrow('https://jsr.io/@setu-ts/common/meta.json: HTTP 503');
    const command = vi.fn((_cmd: string, _args: readonly string[], cwd: string) =>
      cwd.endsWith('/kernel')
        ? Promise.reject(new Error(`deno publish failed in ${cwd}`))
        : Promise.resolve(),
    );
    await expect(runJsrPublish({ ...base, fetchImpl: registry({}), command })).rejects.toThrow(
      'deno publish failed in /stage/packages/kernel',
    );
    expect(command).toHaveBeenCalledTimes(2);
  });

  it('refuses an empty tree and a tree staged at another version', async () => {
    const base = { out: '/stage', version: '2.0.0', dryRun: true, noCheck: false };
    await expect(runJsrPublish({ ...base, load: () => Promise.resolve([]) })).rejects.toThrow(
      'No staged packages in /stage',
    );
    await expect(runJsrPublish({ ...base, load })).rejects.toThrow(
      '@setu-ts/kernel is staged at 1.0.0, not 2.0.0; run scripts/jsr-manifests.ts first',
    );
  });

  it('runs a real command through the default runner, failing on a non-zero exit', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'jsr-run-'));
    temps.push(cwd);
    await expect(
      runCommand(process.execPath, ['-e', 'process.exit(0)'], cwd),
    ).resolves.toBeUndefined();
    await expect(runCommand(process.execPath, ['-e', 'process.exit(3)'], cwd)).rejects.toThrow(
      `${process.execPath} -e process.exit(3) failed in ${cwd} (exit 3)`,
    );
  });
});

describe('loadStagedMembers', () => {
  it('reads the workspace list, each manifest and its sources', async () => {
    const out = await mkdtemp(join(tmpdir(), 'jsr-stage-'));
    temps.push(out);
    await writeFile(join(out, 'deno.json'), JSON.stringify({ workspace: ['./packages/a'] }));
    await mkdir(join(out, 'packages/a/src/sub'), { recursive: true });
    await writeFile(
      join(out, 'packages/a/deno.json'),
      JSON.stringify({ name: '@setu-ts/a', version: '1.0.0' }),
    );
    await writeFile(join(out, 'packages/a/src/index.ts'), 'export {};\n');
    await writeFile(join(out, 'packages/a/src/sub/aug.ts'), AUGMENTS);
    await writeFile(join(out, 'packages/a/src/notes.md'), 'not source');
    const [loaded, ...rest] = await loadStagedMembers(out);
    expect(rest).toEqual([]);
    expect(loaded!.dir).toBe(join(out, 'packages/a'));
    expect(loaded!.manifest.name).toBe('@setu-ts/a');
    expect(loaded!.sources).toEqual(['export {};\n', AUGMENTS]);
    await writeFile(join(out, 'deno.json'), '{}');
    expect(await loadStagedMembers(out)).toEqual([]);
  });
});

describe('main', () => {
  it('prints usage without a version or with a dangling --out', async () => {
    expect(await main([], '/')).toBe(2);
    expect(await main(['1.0.0', '--out'], '/')).toBe(2);
  });

  it('resolves --out against cwd, forwards flags and reports failure as exit 1', async () => {
    const seen: string[] = [];
    const ok = await main(['--out', 'stage', '1.0.0', '--dry-run', '--no-check'], '/repo', {
      load: (out) => {
        seen.push(out);
        return Promise.resolve([member('common')]);
      },
      command: (_cmd, args) => {
        seen.push(args.join(' '));
        return Promise.resolve();
      },
    });
    expect(ok).toBe(0);
    expect(seen).toEqual(['/repo/stage', 'publish --allow-dirty --no-check --dry-run']);
    const defaults: string[] = [];
    expect(
      await main(['1.0.0'], '/repo', {
        load: (out) => {
          defaults.push(out);
          return Promise.resolve([]);
        },
      }),
    ).toBe(1);
    expect(defaults).toEqual(['/repo/.tmp/jsr']);
    expect(
      await main(['1.0.0'], '/repo', {
        load: () => Promise.reject('not an error'),
      }),
    ).toBe(1);
  });
});
