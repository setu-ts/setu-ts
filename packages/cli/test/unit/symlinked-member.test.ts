/**
 * The shared symlinked-member refusal: both cases and the stated limit, plus
 * one table driving the project commands that write into a member through a
 * member link and through `--dir`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { refuseSymlinkedMember } from '../../src/utils/symlinked-member.ts';

const MANIFEST = JSON.stringify({
  version: 1,
  basePort: 3000,
  runtime: 'node',
  transport: 'http',
  members: [{ name: 'a', port: 3000 }],
});

const X_MANIFEST = JSON.stringify({
  version: 1,
  basePort: 3000,
  runtime: 'node',
  transport: 'http',
  members: [{ name: 'x', port: 3000 }],
});

/**
 * The fake filesystem with real links: each `from` prefix resolves to `to`, the
 * way `realpath` resolves a symlinked directory; every other path resolves as
 * the fake does.
 */
function withLinks<T extends ReturnType<typeof createFakeFs>>(
  fs: T,
  links: Readonly<Record<string, string>>,
): T {
  return {
    ...fs,
    realPath: (path: string) => {
      for (const [from, to] of Object.entries(links))
        if (path === from || path.startsWith(`${from}/`))
          return Promise.resolve(to + path.slice(from.length));
      return fs.realPath?.(path) ?? Promise.resolve(path);
    },
  };
}

function harness(
  seed: Readonly<Record<string, string>>,
  cwd: string,
  logicalCwd: string,
  links: Readonly<Record<string, string>> = {},
) {
  const fs = withLinks(createFakeFs(seed), links);
  const out = createRecorder();
  const err = createRecorder();
  const run = (args: readonly string[]) =>
    runCli(args, {
      fs,
      cwd,
      logicalCwd,
      now: () => 0,
      log: out.sink,
      error: err.sink,
    });
  return { fs, out, err, run };
}

describe('refuseSymlinkedMember', () => {
  it('refuses a logical target that a workspace lists as a member (the agents case)', async () => {
    const fs = withLinks(
      createFakeFs({
        '/logical/setu.workspace.json': MANIFEST,
        '/real/package.json': '{}',
      }),
      { '/logical/apps/a': '/real' },
    );
    const refusal = await refuseSymlinkedMember(
      fs,
      '/logical/apps/a',
      undefined,
      '/real',
      'setu agents',
      () => {},
    );
    expect(refusal).toBe(
      '/logical/apps/a is a symlinked member of the workspace at /logical; Setu will not ' +
        'write through links inside a workspace. Replace the link with the directory it points ' +
        'at, then run setu agents from /logical.',
    );
  });

  it('refuses a member whose real path lies outside its workspace (the root sync case)', async () => {
    const fs = createFakeFs({
      '/work/setu.workspace.json': MANIFEST,
      '/work/apps/a/package.json': '{}',
    });
    const linked = { ...fs, realPath: () => Promise.resolve('/outside/a') };
    const refusal = await refuseSymlinkedMember(
      linked,
      undefined,
      '/work/apps/a',
      '/work',
      'setu sync',
      () => {},
    );
    expect(refusal).toBe(
      '/work/apps/a is a symlinked member of the workspace at /work; Setu will not ' +
        'write through links inside a workspace. Replace the link with the directory it points ' +
        'at, then run setu sync from /work.',
    );
  });

  it('does not refuse an in-workspace member, or a member of another workspace', async () => {
    const fs = createFakeFs({
      '/work/setu.workspace.json': MANIFEST,
      '/work/apps/a/package.json': '{}',
      '/other/setu.workspace.json': MANIFEST,
      '/other/apps/a/package.json': '{}',
    });
    // The fake filesystem resolves every path to itself, so both members are
    // physically inside the workspaces that list them.
    expect(
      await refuseSymlinkedMember(fs, undefined, '/work/apps/a', '/work', 'setu sync', () => {}),
    ).toBeUndefined();
    expect(
      await refuseSymlinkedMember(fs, undefined, '/other/apps/a', '/other', 'setu sync', () => {}),
    ).toBeUndefined();
  });

  it('does not refuse a member whose workspace is reached through a link above it', async () => {
    // macOS /tmp -> /private/tmp, or a /home -> /var/home mount: the logical and
    // physical working directories differ, but the link is above the workspace,
    // so the member is its own entry under the workspace's real root.
    const fs = withLinks(
      createFakeFs({
        '/var/home/u/ws/setu.workspace.json': MANIFEST,
        '/var/home/u/ws/apps/a/package.json': '{}',
        '/home/u/ws/setu.workspace.json': MANIFEST,
      }),
      { '/home': '/var/home' },
    );
    expect(
      await refuseSymlinkedMember(
        fs,
        '/home/u/ws/apps/a',
        undefined,
        '/var/home/u/ws/apps/a',
        'setu add',
        () => {},
      ),
    ).toBeUndefined();
  });

  it('does not refuse a directory no workspace lists as a member', async () => {
    const fs = createFakeFs({
      '/work/setu.workspace.json': MANIFEST,
      '/work/apps/a/package.json': '{}',
      '/work/apps/b/package.json': '{}',
    });
    expect(
      await refuseSymlinkedMember(fs, undefined, '/work/apps/b', '/work', 'setu sync', () => {}),
    ).toBeUndefined();
  });

  it('checks the physical --dir ../x target when the logical cwd is reached through a link', async () => {
    const fs = withLinks(
      createFakeFs({
        '/real/ws/setu.workspace.json': X_MANIFEST,
        '/real/ws/apps/a/package.json': '{}',
        '/outside/x/package.json': '{}',
      }),
      { '/logical/ws': '/real/ws', '/real/ws/apps/x': '/outside/x' },
    );
    const refusal = await refuseSymlinkedMember(
      fs,
      '/logical/ws/apps/a',
      '../x',
      '/real/ws/apps/a',
      'setu sync',
      () => {},
    );
    expect(refusal).toBe(
      '/real/ws/apps/x is a symlinked member of the workspace at /real/ws; Setu will not ' +
        'write through links inside a workspace. Replace the link with the directory it points ' +
        'at, then run setu sync from /real/ws.',
    );
  });

  it('does not refuse the physical --dir ../x target when only an ancestor above the workspace is linked', async () => {
    const fs = withLinks(
      createFakeFs({
        '/real/ws/setu.workspace.json': X_MANIFEST,
        '/real/ws/apps/a/package.json': '{}',
        '/real/ws/apps/x/package.json': '{}',
      }),
      { '/logical/ws': '/real/ws' },
    );
    expect(
      await refuseSymlinkedMember(
        fs,
        '/logical/ws/apps/a',
        '../x',
        '/real/ws/apps/a',
        'setu sync',
        () => {},
      ),
    ).toBeUndefined();
  });

  it('does not detect a link target when no logical cwd exists to walk up from', async () => {
    // The shell exported no PWD (or a stale one): the command was run from
    // inside the link's target and the logical path names nothing. This case
    // is not detected, and the helper says so in its JSDoc.
    const fs = createFakeFs({
      '/logical/setu.workspace.json': MANIFEST,
      '/real/package.json': '{}',
    });
    expect(
      await refuseSymlinkedMember(fs, undefined, undefined, '/real', 'setu agents', () => {}),
    ).toBeUndefined();
  });
});

describe('a symlinked member (shared helper, the project commands)', () => {
  const commands: readonly (readonly [string, string, readonly string[]])[] = [
    ['add', 'setu add', ['add', 'logger']],
    ['generate', 'setu generate', ['generate', 'service', 'home']],
    ['sync', 'setu sync', ['sync']],
    ['client', 'setu client', ['client']],
    ['types', 'setu types', ['types']],
    ['build', 'setu build', ['build']],
    ['credentials init', 'setu credentials init', ['credentials', 'init']],
    ['credentials set', 'setu credentials set', ['credentials', 'set', 'NAME']],
    ['devtool enable', 'setu devtool enable <member>', ['devtool', 'enable']],
  ];

  it.each(commands)(
    '%s refuses a symlinked member reached through the link target',
    async (_command, invocation, argv) => {
      const h = harness(
        {
          '/logical/setu.workspace.json': MANIFEST,
          '/real/a/package.json': '{}',
        },
        '/real/a',
        '/logical/apps/a',
        { '/logical/apps/a': '/real/a' },
      );
      expect(await h.run(argv)).toBe(1);
      expect(h.err.text()).toContain(
        '/logical/apps/a is a symlinked member of the workspace at /logical;',
      );
      expect(h.err.text()).toContain(`then run ${invocation} from /logical.`);
      expect(h.fs.projectWrites).toEqual([]);
      // Not even the write lock: it is a directory, refused before it is taken.
      expect(h.fs.mkdirs.filter((path) => path.includes('.setu-ts'))).toEqual([]);
      expect(h.fs.writes.filter((path) => path.includes('.setu-ts'))).toEqual([]);
    },
  );

  it.each(commands)(
    '%s refuses a symlinked member reached through --dir',
    async (_command, invocation, argv) => {
      const h = harness(
        {
          '/logical/setu.workspace.json': MANIFEST,
          '/real/package.json': '{}',
        },
        // Both at the workspace root: --dir apps/a reaches the linked member from there.
        '/logical',
        '/logical',
        { '/logical/apps/a': '/real' },
      );
      expect(await h.run([...argv, '--dir', 'apps/a'])).toBe(1);
      expect(h.err.text()).toContain(
        '/logical/apps/a is a symlinked member of the workspace at /logical;',
      );
      expect(h.err.text()).toContain(`then run ${invocation} from /logical.`);
      expect(h.fs.projectWrites).toEqual([]);
      // Not even the write lock: it is a directory, refused before it is taken.
      expect(h.fs.mkdirs.filter((path) => path.includes('.setu-ts'))).toEqual([]);
      expect(h.fs.writes.filter((path) => path.includes('.setu-ts'))).toEqual([]);
    },
  );

  it.each(commands)(
    '%s refuses the physical --dir ../x target when the logical cwd is linked',
    async (_command, invocation, argv) => {
      const h = harness(
        {
          '/real/ws/setu.workspace.json': X_MANIFEST,
          '/real/ws/apps/a/package.json': '{}',
          '/outside/x/package.json': '{}',
        },
        '/real/ws/apps/a',
        '/logical/ws/apps/a',
        { '/logical/ws': '/real/ws', '/real/ws/apps/x': '/outside/x' },
      );
      expect(await h.run([...argv, '--dir', '../x'])).toBe(1);
      expect(h.err.text()).toContain(
        '/real/ws/apps/x is a symlinked member of the workspace at /real/ws;',
      );
      expect(h.err.text()).toContain(`then run ${invocation} from /real/ws.`);
      expect(h.fs.projectWrites).toEqual([]);
    },
  );

  it.each(commands)(
    '%s does not refuse a member whose workspace sits below a linked ancestor',
    async (_command, _invocation, argv) => {
      const h = harness(
        {
          '/var/home/u/ws/setu.workspace.json': MANIFEST,
          '/var/home/u/ws/apps/a/package.json': '{}',
          '/home/u/ws/setu.workspace.json': MANIFEST,
        },
        '/var/home/u/ws/apps/a',
        '/home/u/ws/apps/a',
        { '/home': '/var/home' },
      );
      await h.run(argv);
      expect(h.err.text()).not.toContain('is a symlinked member');
    },
  );

  it('devtool enable from the root refuses a named member whose entry is a link', async () => {
    const h = harness(
      {
        '/work/setu.workspace.json': MANIFEST,
        // The refusal fires before the member's config or project files are read. (The writer would refuse
        // this link too, but only after planning; this fake follows links for
        // realPath alone, so without the refusal the run stops at the missing
        // config instead.)
      },
      '/work',
      '/work',
      { '/work/apps/a': '/work/shared/a' },
    );
    expect(await h.run(['devtool', 'enable', 'a'])).toBe(1);
    expect(h.err.text()).toContain('/work/apps/a is a symlinked member of the workspace at /work;');
    expect(h.err.text()).toContain('then run setu devtool enable a from /work.');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it.each([false, true])(
    'root sync (dry run: %s) keeps an existing linked create-only preload, as the writer does',
    async (dryRun) => {
      const fs = createFakeFs({
        '/work/setu.workspace.json': MANIFEST,
        '/work/apps/a/package.json': '{}',
        '/work/apps/a/instrumentation.mjs': '// shared preload\n',
      });
      const linked = {
        ...fs,
        realPath: (path: string) =>
          path === '/work/apps/a/instrumentation.mjs'
            ? Promise.resolve('/work/shared/instrumentation.mjs')
            : (fs.realPath?.(path) ?? Promise.resolve(path)),
      };
      const out = createRecorder();
      const err = createRecorder();
      await runCli(dryRun ? ['sync', '--dry-run'] : ['sync'], {
        fs: linked,
        cwd: '/work',
        now: () => 0,
        log: out.sink,
        error: err.sink,
      });
      expect(err.text()).not.toContain('Cannot sync /work:');
      expect(out.text()).toContain('/work/docker/');
      expect(linked.projectWrites).not.toContain('/work/apps/a/instrumentation.mjs');
    },
  );

  it.each([false, true])(
    'root sync (dry run: %s) refuses a linked member and every root-generated file',
    async (dryRun) => {
      const fs = createFakeFs({
        '/work/setu.workspace.json': JSON.stringify({
          version: 1,
          basePort: 3000,
          runtime: 'node',
          transport: 'http',
          members: [
            { name: 'a', port: 3000 },
            { name: 'b', port: 3001 },
          ],
        }),
        '/work/apps/a/package.json': '{}',
        '/work/apps/b/package.json': '{}',
      });
      const linked = {
        ...fs,
        realPath: (path: string) =>
          path === '/work/apps/a' || path.startsWith('/work/apps/a/')
            ? Promise.resolve(`/outside/a${path.slice('/work/apps/a'.length)}`)
            : (fs.realPath?.(path) ?? Promise.resolve(path)),
      };
      const out = createRecorder();
      const err = createRecorder();
      const code = await runCli(dryRun ? ['sync', '--dry-run'] : ['sync'], {
        fs: linked,
        cwd: '/work',
        now: () => 0,
        log: out.sink,
        error: err.sink,
      });
      expect(code).toBe(1);
      expect(err.text()).toContain('/work/apps/a is a symlinked member of the workspace at /work;');
      expect(err.text()).toContain('then run setu sync from /work.');
      // The root's generated files are one batch that holds every member's
      // discovery module and preload, the linked member's included, so the
      // writer refuses all of it with a second error, and the dry run says so too.
      expect(err.text()).toContain('Cannot sync /work:');
      expect(out.text()).not.toContain('/work/docker/');
      expect(
        linked.projectWrites.filter(
          (path) => path.startsWith('/work/apps/a') || !path.startsWith('/work/apps/'),
        ),
      ).toEqual([]);
      expect(linked.projectWrites.filter((path) => path.includes('/src/discovery/'))).toEqual([]);
    },
  );
});
