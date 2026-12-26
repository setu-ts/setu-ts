import { describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import { reportAgentsHint, withRefreshedBriefs } from '../../../src/agents/refresh.ts';
import { VERSION } from '../../../src/constants.ts';
import type { ICliFileSystem } from '../../../src/utils/file-writer.ts';
import { createFakeFs, createRecorder } from '../../fixtures/fake-fs.ts';

const NOTES = '\n\nOur own notes.\n\n\n';
const REMINDER = 'to update AGENTS.md. Check freshness with';

/** One project tree, driven through the real command line. */
function harness() {
  const fs = createFakeFs();
  const run = async (argv: readonly string[], cwd = '/w', view: Partial<ICliFileSystem> = {}) => {
    const out = createRecorder();
    const err = createRecorder();
    const code = await runCli(argv, {
      fs: { ...fs, ...view },
      cwd,
      now: () => 0,
      log: out.sink,
      error: err.sink,
      secret: () => 'x'.repeat(64),
    });
    return { code, out: out.lines, err: err.text() };
  };
  const ok = async (...args: Parameters<typeof run>) => {
    const result = await run(...args);
    expect(result.code, `${args[0].join(' ')}\n${result.err}`).toBe(0);
    return result;
  };
  const edit = async (path: string, change: (text: string) => string) => {
    await fs.writeFile(path, new TextEncoder().encode(change(fs.read(path))));
  };
  return { fs, run, ok, edit };
}

/** A project with a fresh brief and the user's own text after it. */
async function solo(...flags: readonly string[]) {
  const h = harness();
  await h.ok(['new', 'solo', '--agents', ...flags]);
  await h.edit('/w/solo/AGENTS.md', (text) => text + NOTES);
  return h;
}

/** A workspace whose root and two members have fresh briefs. */
async function workspace() {
  const h = harness();
  await h.ok(['new', 'ws', '--workspace', '--broker', 'redis', '--agents']);
  await h.ok(['g', 'app', 'orders', '--template', 'rest'], '/w/ws');
  await h.ok(['g', 'app', 'billing', '--depends-on', 'orders'], '/w/ws');
  return h;
}

const briefLines = (lines: readonly string[]) => lines.filter((line) => line.includes('AGENTS.md'));

describe('the agent brief after a command that changes what it says', () => {
  it.each([
    [['add', 'cache']],
    [['add', 'view']],
    [['g', 'module', 'orders']],
    [['devtool', 'enable']],
  ])('is rewritten by %j, and its dry run says so', async (argv) => {
    const h = await solo('--template', 'rest');
    // The first module brings src/modules/ into the brief's directory list.
    if (argv[0] === 'g') await h.fs.rm('/w/solo/src/modules', { recursive: true });
    await h.ok(['agents'], '/w/solo');
    const before = h.fs.read('/w/solo/AGENTS.md');
    const planned = await h.ok([...argv, '--dry-run'], '/w/solo');
    expect(briefLines(planned.out)).toEqual(['would update /w/solo/AGENTS.md']);
    expect(h.fs.read('/w/solo/AGENTS.md')).toBe(before);
    const written = await h.ok(argv, '/w/solo');
    expect(briefLines(written.out)).toEqual(['updated /w/solo/AGENTS.md']);
    const after = h.fs.read('/w/solo/AGENTS.md');
    expect(after).not.toBe(before);
    expect(after.endsWith(NOTES)).toBe(true);
    await h.ok(['agents', '--check'], '/w/solo');
  });

  it('is rewritten once per package of a batch, and not at all by one that changes nothing', async () => {
    const h = await solo('--template', 'rest');
    await h.ok(['add', 'cache', 'events'], '/w/solo');
    expect(h.fs.read('/w/solo/AGENTS.md')).toContain('events-plugin/AGENT_CARD.md');
    await h.ok(['agents', '--check'], '/w/solo');
    for (const argv of [['add', 'cache'], ['g', 'controller', 'x'], ['sync']]) {
      const text = h.fs.read('/w/solo/AGENTS.md');
      expect(briefLines((await h.ok(argv, '/w/solo')).out)).toEqual([]);
      expect(h.fs.read('/w/solo/AGENTS.md')).toBe(text);
    }
  });

  it('is never added to a project that has none', async () => {
    const h = harness();
    await h.ok(['new', 'solo']);
    await h.ok(['add', 'cache'], '/w/solo');
    expect(h.fs.has('/w/solo/AGENTS.md')).toBe(false);
    await h.fs.writeFile('/w/solo/AGENTS.md', new TextEncoder().encode('# Mine\n'));
    const added = await h.ok(['add', 'events'], '/w/solo');
    expect(briefLines(added.out)).toEqual([]);
    expect(h.fs.read('/w/solo/AGENTS.md')).toBe('# Mine\n');
  });

  it('follows a version stamp only when the command changes more than the stamp', async () => {
    const h = await solo();
    await h.edit('/w/solo/AGENTS.md', (text) =>
      text.replace(`Setu-TS ${VERSION}`, 'Setu-TS 0.1.0'),
    );
    const stamped = h.fs.read('/w/solo/AGENTS.md');
    expect(stamped).toContain('Setu-TS 0.1.0');
    const quiet = await h.ok(['g', 'controller', 'x'], '/w/solo');
    expect(briefLines(quiet.out)).toEqual([]);
    expect(h.fs.read('/w/solo/AGENTS.md')).toBe(stamped);
    await h.ok(['add', 'cache'], '/w/solo');
    expect(h.fs.read('/w/solo/AGENTS.md')).toContain(`Setu-TS ${VERSION}`);
    await h.ok(['agents', '--check'], '/w/solo');
  });

  it('is left as it is, and named by the reminder, when its section was edited', async () => {
    const h = await solo();
    await h.edit('/w/solo/AGENTS.md', (text) => text.replace('## Commands', '## Our commands'));
    const edited = h.fs.read('/w/solo/AGENTS.md');
    const planned = await h.ok(['add', 'cache', '--dir', 'solo', '--dry-run']);
    expect(briefLines(planned.out)).toEqual([]);
    for (const argv of [
      ['add', 'cache'],
      ['add', 'events', 'queue'],
      ['devtool', 'enable'],
      ['g', 'controller', 'x'],
    ]) {
      const { out, err } = await h.ok([...argv, '--dir', 'solo']);
      expect(briefLines(out)).toEqual([
        'Left the agent brief as it is. /w/solo/AGENTS.md: its section was edited by hand or written for an earlier state of the project.',
        expect.stringMatching(/agents --dir=solo` to update .* agents --check --dir=solo`\.$/),
      ]);
      expect(err).not.toContain('AGENTS.md');
    }
    await h.fs.rm('/w/solo/src/controllers/index.ts');
    expect((await h.ok(['sync', '--dir', 'solo'])).out.join('\n')).toContain(
      'agents --dir=solo` to update',
    );
    expect(h.fs.read('/w/solo/AGENTS.md')).toBe(edited);
  });

  it('never fails the command it cannot be written by', async () => {
    const h = await solo();
    const brief = h.fs.read('/w/solo/AGENTS.md');
    const add = async (pkg: string, view: Partial<ICliFileSystem>, reason: string) => {
      const planned = await h.ok(['add', pkg, '--dry-run'], '/w/solo', view);
      expect(briefLines(planned.out)).toEqual([]);
      const { out } = await h.ok(['add', pkg], '/w/solo', view);
      expect(out).toContain(`Left the agent brief as it is. ${reason}.`);
      expect(out.at(-1)).toContain(REMINDER);
    };
    await add(
      'cache',
      { canWrite: (path) => Promise.resolve(!path.endsWith('AGENTS.md')) },
      '/w/solo/AGENTS.md: not writable by you',
    );
    expect(h.fs.read('/w/solo/AGENTS.md')).toBe(brief);
    await h.edit('/w/solo/AGENTS.md', (text) => `${text}<!-- setu-agents:begin -->\n`);
    const broken = h.fs.read('/w/solo/AGENTS.md');
    await add(
      'events',
      {},
      '/w/solo/AGENTS.md: expected exactly one begin marker and one end marker',
    );
    expect(h.fs.read('/w/solo/AGENTS.md')).toBe(broken);
  });
});

describe("a workspace's agent briefs", () => {
  it('are written for a new member when the root has one', async () => {
    const h = await workspace();
    const planned = await h.ok(['g', 'app', 'third', '--dry-run'], '/w/ws');
    expect(briefLines(planned.out)).toEqual([
      'would update /w/ws/AGENTS.md',
      'would create /w/ws/apps/third/AGENTS.md',
    ]);
    const written = await h.ok(['g', 'app', 'third'], '/w/ws');
    expect(briefLines(written.out)).toEqual([
      'updated /w/ws/AGENTS.md',
      'created /w/ws/apps/third/AGENTS.md',
    ]);
    await h.ok(['agents', '--check'], '/w/ws');
    for (const root of [undefined, '# Mine\n', '<!-- setu-agents:begin -->\n']) {
      const name = `m${root?.length ?? 0}`;
      await h.fs.rm('/w/ws/AGENTS.md');
      if (root !== undefined)
        await h.fs.writeFile('/w/ws/AGENTS.md', new TextEncoder().encode(root));
      await h.ok(['g', 'app', name], '/w/ws');
      expect(h.fs.has(`/w/ws/apps/${name}/AGENTS.md`)).toBe(false);
    }
  });

  it.each([
    [['workspace', 'rpc', 'orders', 'grpc'], '/w/ws', ['', 'apps/orders/', 'apps/billing/']],
    [['workspace', 'broker', 'nats'], '/w/ws', ['']],
    [['devtool', 'enable', 'billing'], '/w/ws', ['', 'apps/billing/']],
    [['add', 'cache'], '/w/ws/apps/billing', ['apps/billing/']],
    [['add', 'grpc'], '/w/ws/apps/orders', ['', 'apps/orders/', 'apps/billing/']],
  ] as const)('are all current after %j', async (argv, cwd, changed) => {
    const h = await workspace();
    const expected = (verb: string) => changed.map((at) => `${verb} /w/ws/${at}AGENTS.md`);
    expect(briefLines((await h.ok([...argv, '--dry-run'], cwd)).out)).toEqual(
      expected('would update'),
    );
    expect(briefLines((await h.ok(argv, cwd)).out)).toEqual(expected('updated'));
    await h.ok(['agents', '--check'], '/w/ws');
  });

  it('follow reallocated ports', async () => {
    const h = await workspace();
    const out = createRecorder();
    const run = (...flags: string[]) =>
      runCli(['workspace', 'ports', '--reallocate', ...flags], {
        fs: h.fs,
        cwd: '/w/ws',
        now: () => 0,
        log: out.sink,
        error: out.sink,
        portAvailable: (port) => Promise.resolve(port !== 3000),
      });
    expect(await run('--dry-run'), out.text()).toBe(0);
    expect(await run(), out.text()).toBe(0);
    expect(briefLines(out.lines)).toEqual([
      'would update /w/ws/AGENTS.md',
      'updated /w/ws/AGENTS.md',
    ]);
    expect(h.fs.read('/w/ws/AGENTS.md')).toContain('- orders — port: 3001;');
    await h.ok(['agents', '--check'], '/w/ws');
  });

  it('are decided one file at a time', async () => {
    const h = await workspace();
    await h.edit('/w/ws/apps/orders/AGENTS.md', (text) => text.replace('## Commands', '## Ours'));
    const edited = h.fs.read('/w/ws/apps/orders/AGENTS.md');
    const { out } = await h.ok(['workspace', 'rpc', 'orders', 'grpc'], '/w/ws');
    expect(briefLines(out)).toEqual([
      'updated /w/ws/AGENTS.md',
      'updated /w/ws/apps/billing/AGENTS.md',
    ]);
    expect(h.fs.read('/w/ws/apps/orders/AGENTS.md')).toBe(edited);
  });

  it('are left alone in a workspace another user owns', async () => {
    const h = await workspace();
    const before = h.fs.read('/w/ws/apps/orders/AGENTS.md');
    const { out } = await h.ok(['add', 'cache'], '/w/ws/apps/orders', {
      invokingUid: 1000,
      directoryOwnership: () =>
        Promise.resolve({ uid: 1001, isSymbolicLink: false, isDirectory: true }),
    });
    expect(out).toContainEqual(
      expect.stringMatching(/^Left the agent brief as it is\. .*not owned by you/),
    );
    expect(h.fs.read('/w/ws/apps/orders/AGENTS.md')).toBe(before);
  });

  it('add nothing to an empty plan or one whose workspace cannot be read', async () => {
    const h = await workspace();
    expect(await withRefreshedBriefs(h.fs, '/w/ws', [])).toEqual([]);
    await h.edit('/w/ws/setu.workspace.json', () => '{');
    const files = [{ path: '/w/ws/apps/orders/x.ts', contents: '' }];
    const fs: ICliFileSystem = {
      ...h.fs,
      stat: (path) =>
        path.endsWith('setu.workspace.json') ? Promise.reject('denied') : h.fs.stat(path),
    };
    expect(await withRefreshedBriefs(fs, '/w/ws', files)).toEqual(files);
    const out = createRecorder();
    expect(await reportAgentsHint({ fs, log: out.sink, error: out.sink }, '/w/ws', 'node')).toBe(
      true,
    );
    expect(out.lines).toHaveLength(2);
  });
});
