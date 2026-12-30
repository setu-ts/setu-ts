import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { findBriefWorkspace } from '../../src/agents/workspace-walk.ts';
import {
  installSearchDirs,
  unknownWorkspaceRedisClient,
  workspaceManifestRefusal,
  workspaceMemberOf,
} from '../../src/app-loader.ts';
import { runCli } from '../../src/cli.ts';
import { diagnoseProject } from '../../src/diagnostics/diagnose.ts';
import { nodeRuntime } from '../../src/main.ts';
import { readRegularFile } from '../../src/utils/node-regular-file.ts';
import { planWorkspacePeers } from '../../src/utils/peer-dependencies.ts';
import { runWithProjectLock } from '../../src/utils/project-lock.ts';
import { readBoundedManifest, refuseSymlinkedMember } from '../../src/utils/symlinked-member.ts';
import { VERSION } from '../../src/version.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

const root = '/ws';
const member = '/ws/apps/api';
const manifest = '/ws/setu.workspace.json';
const linkReason = 'is a symbolic link; Setu does not read through links';
const linkMessage = `Cannot read ${manifest}: ${linkReason}`;
const errnoMessage = (path: string, code = 'EACCES') => `Cannot read ${path} (${code}).`;
const ancestorWarning = (path: string, code = 'EACCES') =>
  `warning: passed over ${path} (${code}): it cannot be read, so Setu cannot tell whether it lists this project.`;
const deniedFile = (path: string) =>
  Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' });
const exampleFetch: typeof fetch = async (input) => {
  const path = String(input).split(`/v${VERSION}/`)[1];
  if (path === undefined) throw new Error('Expected a repository example file');
  return new Response(await readFile(new URL(`../../../../${path}`, import.meta.url)));
};

function harness(
  refusal: (manifestRead: number) => Error | undefined = () =>
    new Error(`${manifest}: ${linkReason}`),
  otherRefusal: (path: string) => Error | undefined = () => undefined,
) {
  const base = createFakeFs({
    [manifest]: JSON.stringify({
      version: 2,
      name: 'ws',
      runtime: 'node',
      basePort: 3000,
      members: [{ name: 'api', port: 3000 }],
    }),
    '/ws/package.json': '{"workspaces":["apps/*"]}',
    '/ws/apps/api/package.json': '{}',
  });
  const plainReads: string[] = [];
  const boundedReads: string[] = [];
  const error = createRecorder();
  const log = createRecorder();
  let manifestReads = 0;
  const fs = {
    ...base,
    readFile(path: string) {
      plainReads.push(path);
      return base.readFile(path);
    },
    async readRegularFile(path: string, maxBytes: number) {
      boundedReads.push(path);
      if (path === manifest) {
        const failure = refusal(++manifestReads);
        if (failure !== undefined) throw failure;
      }
      const failure = otherRefusal(path);
      if (failure !== undefined) throw failure;
      const bytes = await base.readFile(path);
      if (bytes.length > maxBytes)
        throw new Error(`${path}: expected a regular file at most 1 MiB`);
      return bytes;
    },
  };
  return {
    fs,
    plainReads,
    boundedReads,
    error,
    log,
    run: (argv: readonly string[], cwd = root, logicalCwd?: string) => {
      const deps = {
        fs,
        cwd,
        ...(logicalCwd === undefined ? {} : { logicalCwd }),
        log: log.sink,
        error: error.sink,
        now: () => 0,
        fetch: exampleFetch,
        runCommand: () => Promise.reject(new Error('must not start a child process')),
        importFromProject: (name: string) =>
          name === '@setu-ts/sdk'
            ? Promise.resolve({ generateOpenApiClient: () => 'export {};\n' })
            : Promise.resolve({
                resolveConfigFile: () => Promise.resolve(null),
                resolveConfig: () => Promise.resolve(null),
                format: (source: string) => Promise.resolve(source),
              }),
      };
      return runCli(argv, deps);
    },
  };
}

describe('workspace manifest reads across commands and shared call sites', () => {
  const commands = [
    { argv: ['generate', 'library', 'shared'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['generate', 'app', 'web'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['adopt', '--dry-run'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['devtool', 'enable', 'api'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['workspace', 'ports', '--reallocate'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['workspace', 'broker', 'memory'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['workspace', 'rpc', 'api', 'grpc'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['workspace', 'build', '--dry-run'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['workspace', 'deploy', '--dry-run'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['credentials', 'init', '--dry-run'], cwd: member, code: 1, diagnostic: linkReason },
    { argv: ['add', 'logger', '--dry-run'], cwd: member, code: 0, diagnostic: '' },
    { argv: ['sync', '--dry-run'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['sync', '--dry-run'], cwd: member, code: 0, diagnostic: '' },
    { argv: ['check'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['check'], cwd: member, code: 0, diagnostic: '' },
    { argv: ['agents', '--dry-run'], cwd: root, code: 1, diagnostic: linkReason },
    { argv: ['agents', '--dry-run'], cwd: member, code: 0, diagnostic: '' },
  ] as const;

  it.each(commands)('$argv at $cwd returns $code', async ({ argv, cwd, code, diagnostic }) => {
    const h = harness();
    const result = await h.run(argv, cwd);
    expect(h.plainReads).not.toContain(manifest);
    expect(h.boundedReads).toContain(manifest);
    expect(result, h.error.text()).toBe(code);
    if (diagnostic === '') expect(h.error.text()).toBe('');
    else {
      expect(h.error.text()).toContain(manifest);
      expect(h.error.text()).toContain(diagnostic);
      expect(h.error.text()).not.toContain('so this is not a Setu workspace');
      expect(h.error.text()).not.toContain('version unknown or invalid');
      if (argv[0] === 'devtool' || argv[0] === 'agents')
        expect(h.error.lines).toEqual([linkMessage]);
    }
  });

  type Harness = ReturnType<typeof harness>;
  const callSites = [
    {
      name: 'workspaceMemberOf treats the project as standalone',
      read: (h: Harness) => workspaceMemberOf(h.fs, member),
      expected: undefined,
    },
    {
      name: 'findBriefWorkspace treats the project as standalone',
      read: (h: Harness) => findBriefWorkspace(h.fs, member, () => {}),
      expected: undefined,
    },
    {
      name: 'installSearchDirs stays inside the standalone project',
      read: (h: Harness) => installSearchDirs(h.fs, member),
      expected: [member],
    },
    {
      name: 'unknownWorkspaceRedisClient reports no workspace setting',
      read: (h: Harness) => unknownWorkspaceRedisClient(h.fs, member),
      expected: undefined,
    },
    {
      name: 'workspaceManifestRefusal refuses writing a secret',
      read: (h: Harness) => workspaceManifestRefusal(h.fs, member),
      expected: expect.stringContaining(linkReason),
    },
    {
      name: 'planWorkspacePeers makes no root dependency edits',
      read: (h: Harness) =>
        planWorkspacePeers(h.fs, root, [{ name: 'sample', range: '^1.0.0' }], h.error.sink),
      expected: undefined,
    },
    {
      name: 'diagnoseProject renders no workspace transport module',
      read: async (h: Harness) =>
        (await diagnoseProject(h.fs, member, new Set())).managedRenders.has(
          'src/transport/index.ts',
        ),
      expected: false,
    },
    {
      name: 'runWithProjectLock locks the standalone project',
      read: (h: Harness) =>
        runWithProjectLock({ fs: h.fs, error: h.error.sink }, member, true, 'generate', () =>
          Promise.resolve(h.fs.has(`${member}/.setu-ts/write.lock/owner.json`) ? 0 : 1),
        ),
      expected: 0,
    },
  ];

  it.each(callSites)('$name', async ({ read, expected }) => {
    const h = harness();
    const result = await read(h);
    expect(h.plainReads).not.toContain(manifest);
    expect(h.boundedReads).toContain(manifest);
    expect(result).toEqual(expected);
  });

  it.each([
    { source: undefined, noWorkspace: true },
    { source: '{', noWorkspace: true },
    { source: '{"version":99}', noWorkspace: false },
  ])('describes an unusable workspace manifest ($source)', async ({ source, noWorkspace }) => {
    const h = harness(() => undefined);
    if (source === undefined) await h.fs.rm(manifest);
    else await h.fs.writeFile(manifest, new TextEncoder().encode(source));
    await expect(h.run(['workspace', 'broker', 'memory'])).resolves.toBe(1);
    expect(h.error.text().includes('so this is not a Setu workspace')).toBe(noWorkspace);
  });

  it('names a manifest once when refusing to write a secret', async () => {
    const h = harness(() => deniedFile(manifest));
    await expect(h.run(['credentials', 'init', '--dry-run'], member)).resolves.toBe(1);
    expect(h.error.lines).toEqual([`Cannot write a secret. ${errnoMessage(manifest)}`]);
  });
});

describe('workspace brief and member walks surface filesystem failures', () => {
  const denied = deniedFile(manifest);

  const commands = [
    { argv: ['add', 'logger'] },
    { argv: ['generate', 'service', 'sample'] },
    { argv: ['client'] },
    { argv: ['types'] },
    { argv: ['build'] },
    { argv: ['sync'] },
    { argv: ['devtool', 'enable'] },
    { argv: ['check'] },
    { argv: ['agents'] },
  ] as const;

  const standalone = '/ws/standalone';
  const ancestorCommands = [
    { argv: ['add', 'logger', '--dry-run'] },
    { argv: ['generate', 'service', 'sample', '--dry-run'] },
    { argv: ['client', '--input', 'openapi.json', '--dry-run'] },
    { argv: ['build', '--dry-run'] },
    { argv: ['sync', '--dry-run'] },
    { argv: ['devtool', 'enable', '--dry-run'] },
    { argv: ['check'] },
    { argv: ['agents', '--dry-run'] },
    { argv: ['new', 'sample', '--template', 'rest', '--runtime', 'node', '--agents', '--yes'] },
    { argv: ['new', 'sample', '--example', 'minimal', '--agents', '--yes'] },
  ] as const;

  it.each(ancestorCommands)(
    '$argv continues after one ancestor EACCES warning',
    async ({ argv }) => {
      const h = harness(() => denied);
      const encoder = new TextEncoder();
      await h.fs.writeFile(
        `${standalone}/package.json`,
        encoder.encode(
          '{"scripts":{"start":"node dist/main.js"},"devDependencies":{"tsx":"^4.20.0"}}',
        ),
      );
      await h.fs.writeFile(`${standalone}/main.ts`, encoder.encode('export {};'));
      await h.fs.writeFile(
        `${standalone}/openapi.json`,
        encoder.encode('{"openapi":"3.1.0","paths":{}}'),
      );
      if (argv[0] === 'devtool') {
        await h.fs.writeFile(
          `${standalone}/setu.config.ts`,
          encoder.encode(
            "import { createApplication } from '@setu-ts/kernel';\n" +
              "import type { IApplication, IPlugin } from '@setu-ts/common';\n" +
              'export function createApp(_env?: Readonly<Record<string, unknown>>, ' +
              'devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions }): IApplication {\n' +
              '  return createApplication({ plugins: [...(devtool?.plugins ?? [])], ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}) });\n' +
              '}\n',
          ),
        );
      }
      const code = await h.run(argv, standalone);
      expect(code, h.error.text()).toBe(0);
      if (argv[0] === 'new') {
        expect(h.fs.read(`${standalone}/sample/AGENTS.md`)).toContain('<!-- setu-agents:begin -->');
        // The existing install hint for a newly scaffolded brief is also on stderr.
        expect(h.error.lines.filter((line) => line.startsWith('warning:'))).toEqual([
          ancestorWarning(manifest),
        ]);
      } else {
        expect(h.error.lines).toEqual([ancestorWarning(manifest)]);
      }
    },
  );

  it('reports a shared ancestor once across both kinds of walk for each command run', async () => {
    const h = harness(() => denied);
    await h.fs.writeFile(`${standalone}/package.json`, new TextEncoder().encode('{}'));
    const argv = ['agents', '--dry-run'];
    for (let run = 0; run < 2; run++) {
      const reads = h.boundedReads.length;
      await expect(h.run(argv, standalone, '/ws/logical/project')).resolves.toBe(0);
      expect(h.boundedReads.slice(reads).filter((path) => path === manifest)).toHaveLength(3);
      expect(h.error.lines).toHaveLength(run + 1);
      expect(h.error.lines[run]).toBe(ancestorWarning(manifest));
    }
  });

  it.each(commands)(
    '$argv returns one diagnostic for EACCES on the target manifest',
    async ({ argv }) => {
      const memberManifest = `${member}/setu.workspace.json`;
      const h = harness(
        () => undefined,
        (path) => (path === memberManifest ? deniedFile(path) : undefined),
      );
      const checksMembers = argv[0] === 'check';
      await expect(h.run(argv, checksMembers ? root : member)).resolves.toBe(1);
      expect(h.error.lines).toEqual([
        checksMembers ? `api: ${errnoMessage(memberManifest)}` : errnoMessage(memberManifest),
      ]);
    },
  );

  it('reports EACCES on a standalone check target without an agent brief', async () => {
    const path = `${member}/setu.workspace.json`;
    const h = harness(
      () => undefined,
      (candidate) => (candidate === path ? deniedFile(path) : undefined),
    );
    await expect(h.run(['check'], member)).resolves.toBe(1);
    expect(h.error.lines).toEqual([errnoMessage(path)]);
  });

  it.each([
    { label: 'missing entry', failure: Object.assign(new Error('not found'), { code: 'ENOENT' }) },
    { label: 'access refusal', failure: deniedFile(member) },
    { label: 'uncoded error', failure: new Error('could not stat the directory') },
    { label: 'non-Error rejection', failure: 'stat failed' },
  ])(
    'leaves project detection to the command after a stat failure ($label)',
    async ({ failure }) => {
      const h = harness(() => undefined);
      const fs = {
        ...h.fs,
        stat: (path: string) => (path === member ? Promise.reject(failure) : h.fs.stat(path)),
      };
      await expect(
        runCli(['check', '--dir', member], {
          fs,
          cwd: root,
          now: () => 0,
          error: h.error.sink,
          log: () => {},
        }),
      ).resolves.toBe(0);
      expect(h.error.lines).toEqual([]);
    },
  );

  it.each([
    ...commands.map(({ argv }) => ({ argv, target: 'package.json', memberFile: false })),
    { argv: ['build'], target: 'package.json/child', memberFile: false },
    { argv: ['check'], target: 'apps/api', memberFile: true },
  ])(
    '$argv refuses a non-directory target ($target, member: $memberFile)',
    async ({ argv, target, memberFile }) => {
      await mkdir('.tmp', { recursive: true });
      const dir = await mkdtemp(resolve('.tmp/manifest-file-dir-'));
      try {
        await writeFile(resolve(dir, 'package.json'), '{}');
        if (memberFile) {
          await mkdir(resolve(dir, 'apps'));
          await writeFile(resolve(dir, 'apps/api'), '');
          await writeFile(
            resolve(dir, 'setu.workspace.json'),
            '{"version":2,"runtime":"node","basePort":3000,"members":[{"name":"api","port":3000}]}',
          );
        }
        const error = createRecorder();
        const log = createRecorder();
        const runtime = nodeRuntime();
        if (runtime.fs === undefined) throw new Error('Expected the executable filesystem');
        await expect(
          runCli(memberFile ? argv : [...argv, '--dir', target], {
            cwd: dir,
            fs: runtime.fs,
            now: runtime.now,
            error: error.sink,
            log: log.sink,
          }),
        ).resolves.toBe(1);
        expect(error.lines).toEqual([
          `${memberFile ? 'api: ' : ''}\`${dir}/${target}\` is not a directory.`,
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('reports an EACCES from the named devtool member', async () => {
    const path = `${member}/setu.workspace.json`;
    const h = harness(
      () => undefined,
      (candidate) => (candidate === path ? deniedFile(path) : undefined),
    );
    await expect(h.run(['devtool', 'enable', 'api'])).resolves.toBe(1);
    expect(h.error.lines).toEqual([errnoMessage(path)]);
  });

  it('reports an EACCES in the agents logical member refusal', async () => {
    const path = '/logical/api/setu.workspace.json';
    const h = harness(
      () => undefined,
      (candidate) => (candidate === path ? deniedFile(path) : undefined),
    );
    await expect(h.run(['agents'], '/physical/api', '/logical/api')).resolves.toBe(1);
    expect(h.error.lines).toEqual([errnoMessage(path)]);
  });

  it('reports EACCES in the agents workspace walk at the target', async () => {
    const h = harness(() => denied);
    await expect(findBriefWorkspace(h.fs, root, () => {})).rejects.toMatchObject({ cause: denied });
    expect(await h.run(['agents', '--dry-run'], root)).toBe(1);
    expect(h.error.lines).toEqual([errnoMessage(manifest)]);
  });

  it.each([[['check']], [['check', '--json']]])(
    'reports EACCES during the root brief pass of %j once, and --json still writes its document',
    async (argv) => {
      const h = harness((read) => (read === 2 ? denied : undefined));
      // With no members, the second open of the manifest is the root brief pass.
      await h.fs.writeFile(
        manifest,
        new TextEncoder().encode('{"version":2,"runtime":"node","basePort":3000,"members":[]}'),
      );
      await expect(h.run(argv)).resolves.toBe(1);
      expect(h.error.lines).toEqual([errnoMessage(manifest)]);
      if (argv.includes('--json'))
        expect(JSON.parse(h.log.lines.at(-1)!)).toEqual({ version: 1, projects: [] });
    },
  );

  it('reports a root brief pass that finds the manifest refused for any other reason', async () => {
    // The manifest reads for the members, then is refused as a link: the run
    // fails with the refusal forEachProject would print, never silently passes.
    const h = harness((read) => (read === 2 ? new Error(`${manifest}: ${linkReason}`) : undefined));
    await h.fs.writeFile(
      manifest,
      new TextEncoder().encode('{"version":2,"runtime":"node","basePort":3000,"members":[]}'),
    );
    await expect(h.run(['check'])).resolves.toBe(1);
    expect(h.error.lines).toEqual([linkMessage]);
  });

  it.each([[['check']], [['check', '--json']]])(
    'fails %j when the manifest is deleted after the members were read, in a root with no workspaces key',
    async (argv) => {
      const h = harness(() => undefined);
      // Without the manifest this root no longer classifies as a workspace, so
      // the root pass must keep the first pass's classification, not re-detect.
      await h.fs.writeFile('/ws/package.json', new TextEncoder().encode('{}'));
      await h.fs.writeFile(
        manifest,
        new TextEncoder().encode('{"version":2,"runtime":"node","basePort":3000,"members":[]}'),
      );
      const read = h.fs.readRegularFile;
      h.fs.readRegularFile = async (path, maxBytes) => {
        const bytes = await read(path, maxBytes);
        if (path === manifest) await h.fs.rm(manifest);
        return bytes;
      };
      await expect(h.run(argv)).resolves.toBe(1);
      expect(h.error.lines).toEqual([`Cannot read ${manifest}: absent`]);
      if (argv.includes('--json'))
        expect(JSON.parse(h.log.lines.at(-1)!)).toEqual({ version: 1, projects: [] });
    },
  );

  it.each([[['sync']], [['sync', '--dry-run']]])(
    'fails %j when the manifest is deleted after the members were read, in a root with no workspaces key',
    async (argv) => {
      // As for check: the root pass keeps the member pass's classification, so
      // the root's managed files are never skipped by a silent exit 0. sync
      // reads the manifest before the member pass too (its link check), so the
      // deletion follows the second-to-last read, the member pass's.
      const empty = new TextEncoder().encode(
        '{"version":2,"runtime":"node","basePort":3000,"members":[]}',
      );
      let reads = 0;
      const clean = harness((read) => {
        reads = read;
        return undefined;
      });
      await clean.fs.writeFile('/ws/package.json', new TextEncoder().encode('{}'));
      await clean.fs.writeFile(manifest, empty);
      await expect(clean.run(argv)).resolves.toBe(0);
      expect(reads).toBeGreaterThan(1);
      let seen = 0;
      const h = harness(() => undefined);
      await h.fs.writeFile('/ws/package.json', new TextEncoder().encode('{}'));
      await h.fs.writeFile(manifest, empty);
      const read = h.fs.readRegularFile;
      h.fs.readRegularFile = async (path, maxBytes) => {
        const bytes = await read(path, maxBytes);
        if (path === manifest && ++seen === reads - 1) await h.fs.rm(manifest);
        return bytes;
      };
      await expect(h.run(argv)).resolves.toBe(1);
      expect(h.error.lines).toEqual([`Cannot read ${manifest}: absent`]);
    },
  );

  it.each([[['sync']], [['sync', '--dry-run']]])(
    'names the refusal when %j finds the manifest refused after the members were read',
    async (argv) => {
      // Every earlier read (the link check, the member pass) succeeds, so
      // nothing reported the manifest yet: the root pass, the last read, must
      // name the refusal rather than exit 1 without a word.
      const empty = new TextEncoder().encode(
        '{"version":2,"runtime":"node","basePort":3000,"members":[]}',
      );
      let reads = 0;
      const clean = harness((read) => {
        reads = read;
        return undefined;
      });
      await clean.fs.writeFile(manifest, empty);
      await expect(clean.run(argv)).resolves.toBe(0);
      expect(reads).toBeGreaterThan(1);
      const h = harness((read) =>
        read === reads ? new Error(`${manifest}: ${linkReason}`) : undefined,
      );
      await h.fs.writeFile(manifest, empty);
      await expect(h.run(argv)).resolves.toBe(1);
      expect(h.error.lines).toEqual([linkMessage]);
    },
  );

  it.each([[['sync']], [['sync', '--dry-run']]])(
    'reports a manifest %j refuses in the member pass once, as check does',
    async (argv) => {
      // Malformed JSON passes the link check and is refused by the member pass;
      // the root pass must not read and report it a second time.
      const malformed = new TextEncoder().encode('{ not json');
      const checked = harness(() => undefined);
      await checked.fs.writeFile(manifest, malformed);
      await expect(checked.run(['check'])).resolves.toBe(1);
      expect(checked.error.lines.length).toBeGreaterThan(0);
      const h = harness(() => undefined);
      await h.fs.writeFile(manifest, malformed);
      await expect(h.run(argv)).resolves.toBe(1);
      expect(h.error.lines).toEqual(checked.error.lines);
    },
  );

  it('reports a workspace root EACCES once when the first check pass cannot read it', async () => {
    const h = harness(() => denied);
    await expect(h.run(['check'])).resolves.toBe(1);
    expect(h.error.lines).toEqual([errnoMessage(manifest)]);
  });

  it('warns about ancestor EACCES while checking a member brief', async () => {
    const h = harness((read) => (read === 1 ? undefined : denied));
    await h.fs.writeFile(
      `${member}/AGENTS.md`,
      new TextEncoder().encode('<!-- setu-agents:begin -->\nold\n<!-- setu-agents:end -->\n'),
    );
    await expect(h.run(['check'], member)).resolves.toBe(0);
    expect(h.error.lines.filter((line) => line === ancestorWarning(manifest))).toHaveLength(1);
  });

  it('returns the EACCES diagnostic from the shared symlinked-member refusal', async () => {
    const h = harness(() => denied);
    await expect(
      refuseSymlinkedMember(h.fs, undefined, undefined, root, 'setu sync', () => {}),
    ).resolves.toBe(errnoMessage(manifest));
  });

  it('warns about ancestor ENOTDIR and keeps walking', async () => {
    const notDirectory = Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
    const h = harness(() => notDirectory);
    await expect(h.run(['agents', '--dry-run'], member)).resolves.toBe(0);
    expect(h.error.lines).toEqual([ancestorWarning(manifest, 'ENOTDIR')]);
  });

  it('keeps missing and malformed manifests unavailable to brief and member walks', async () => {
    const h = harness(() => undefined);
    expect(await readBoundedManifest(h.fs, member)).toBeUndefined();
    await h.fs.writeFile(manifest, new TextEncoder().encode('{'));
    expect(await readBoundedManifest(h.fs, root)).toBeUndefined();
  });
});

describe('special files at the workspace manifest path', () => {
  const filename = 'setu.workspace.json';
  const placements = [{ placement: 'ancestor' }, { placement: 'target' }] as const;
  const specialFileReason = 'expected a regular file at most 1 MiB';
  async function expectManifestResult(
    project: string,
    path: string,
    placement: (typeof placements)[number]['placement'],
  ): Promise<void> {
    const runtime = nodeRuntime();
    if (runtime.fs === undefined) throw new Error('Expected the executable filesystem');
    const error = createRecorder();
    await expect(
      runCli(['agents', '--dry-run'], {
        cwd: resolve(project),
        fs: runtime.fs,
        now: runtime.now,
        log: () => {},
        error: error.sink,
      }),
    ).resolves.toBe(placement === 'ancestor' ? 0 : 1);
    expect(error.lines).toEqual(
      placement === 'ancestor' ? [] : [`Cannot read ${resolve(path)}: ${specialFileReason}`],
    );
  }

  it.skipIf(process.platform === 'win32').each(placements)(
    'handles a Unix socket at the $placement manifest',
    async ({ placement }) => {
      await mkdir('.tmp', { recursive: true });
      // Keep the bind address short enough for sockaddr_un even in deep worktrees.
      const directory = await mkdtemp('.tmp/manifest-socket-');
      const project = `${directory}/project`;
      const socket = createServer();
      try {
        await mkdir(project);
        await writeFile(`${project}/package.json`, '{}');
        const path = `${placement === 'ancestor' ? directory : project}/${filename}`;
        const listening = once(socket, 'listening');
        socket.listen(path);
        await listening;

        await expectManifestResult(project, path, placement);
      } finally {
        if (socket.listening) {
          const closed = once(socket, 'close');
          socket.close();
          await closed;
        }
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32').for(placements)(
    'handles a FIFO at the $placement manifest without a writer',
    { timeout: 2_000 },
    async ({ placement }, context) => {
      await mkdir('.tmp', { recursive: true });
      const directory = await mkdtemp('.tmp/manifest-fifo-');
      try {
        const project = resolve(directory, 'project');
        await mkdir(project);
        await writeFile(resolve(project, 'package.json'), '{}');
        const path = resolve(placement === 'ancestor' ? directory : project, filename);
        try {
          execFileSync('mkfifo', [path], { timeout: 1_000 });
        } catch (cause) {
          if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')
            context.skip('mkfifo is unavailable');
          throw cause;
        }
        await expectManifestResult(project, path, placement);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

describe('manifest reader open failures', () => {
  const path = '/project/setu.workspace.json';

  describe.each(['ENXIO', 'EOPNOTSUPP'])('%s', (code) => {
    const cause = Object.assign(new Error('open failed'), { code });

    it.each([
      { kind: 'a regular file', lstat: () => Promise.resolve({ isFile: () => true }) },
      { kind: 'an unavailable file type', lstat: () => Promise.reject(new Error('lstat failed')) },
    ])('preserves the original open error for $kind', async ({ lstat }) => {
      const inspect = vi.fn(lstat);
      await expect(
        readRegularFile(path, 10, { open: () => Promise.reject(cause), lstat: inspect }),
      ).rejects.toBe(cause);
      expect(inspect).toHaveBeenCalledExactlyOnceWith(path);
    });

    it('refuses a confirmed special file without an errno code', async () => {
      const lstat = vi.fn(() => Promise.resolve({ isFile: () => false }));
      const failure: unknown = await readRegularFile(path, 10, {
        open: () => Promise.reject(cause),
        lstat,
      }).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        message: `${path}: expected a regular file at most 1 MiB`,
        cause,
      });
      expect(failure).not.toHaveProperty('code');
      expect(lstat).toHaveBeenCalledExactlyOnceWith(path);
    });
  });
});
