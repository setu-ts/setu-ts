/**
 * The workspace planners of `setu add`: the path rule a database address goes
 * through, the member records that keep its files out of the image, and the
 * pending-edit rule that keeps one edit per path across a run.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { workspaceContainerFiles } from '../../src/workspace/compose.ts';
import {
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  type WorkspaceManifest,
  type WorkspaceMember,
} from '../../src/workspace/manifest.ts';
import { workspaceProfile } from '../../src/workspace/runtime-profile.ts';
import { brokerSpec } from '../../src/workspace/transport.ts';
import type { GeneratedFile } from '../../src/utils/file-writer.ts';
import {
  databaseFilePath,
  planMemberIgnores,
  planMemberEnvFileRecord,
  type IEnvPlanningDependencies,
  type IWorkspaceEnvFileMember,
} from '../../src/utils/env-planning.ts';
import { createFakeFs, type FakeFs } from '../fixtures/fake-fs.ts';

const ROOT = '/work/shop';
const MANIFEST_PATH = `${ROOT}/${WORKSPACE_MANIFEST}`;

const MEMBER: WorkspaceMember = { name: 'api', port: 3000 };

function manifestOf(members: readonly WorkspaceMember[]): WorkspaceManifest {
  return { version: 2, name: 'shop', runtime: 'node', basePort: 3000, broker: 'memory', members };
}

/** A member with no deploy settings yet, as `generate app` leaves it. */
const MANIFEST = manifestOf([MEMBER]);

/** Writes the container files a manifest renders, as `generate app` left them. */
async function seedContainerFiles(fs: FakeFs, manifest: WorkspaceManifest): Promise<void> {
  for (const file of workspaceContainerFiles(
    manifest,
    brokerSpec('memory'),
    workspaceProfile(manifest.runtime),
  )) {
    if (file.path !== 'docker/compose.yaml' && file.path !== '.dockerignore') continue;
    await fs.writeFile(`${ROOT}/${file.path}`, new TextEncoder().encode(file.contents));
  }
}

interface Planned {
  readonly fs: FakeFs;
  readonly workspace: IWorkspaceEnvFileMember;
  readonly edits: GeneratedFile[];
  readonly deps: IEnvPlanningDependencies;
  readonly logged: string[];
}

async function planned(
  manifest: WorkspaceManifest = MANIFEST,
  edits: GeneratedFile[] = [],
): Promise<Planned> {
  const fs = createFakeFs();
  await seedContainerFiles(fs, manifest);
  const logged: string[] = [];
  return {
    fs,
    edits,
    workspace: { root: ROOT, manifest, member: manifest.members[0]! },
    deps: {
      fs,
      log: (line) => void logged.push(line),
      error: (line) => void logged.push(line),
    },
    logged,
  };
}

describe('the path rule a database address goes through', () => {
  const project = '/home/me/shop';

  it.each([
    ['file:mine.db', 'mine.db'],
    ['file:./mine.db', 'mine.db'],
    ['file:./local.db', 'local.db'],
    ['file:./.data/mine.db', '.data/mine.db'],
    ['file:data/./mine.db', 'data/mine.db'],
    ['file:data/../mine.db', 'mine.db'],
    ['file:mine.db?mode=rwc', 'mine.db'],
    ['file:data/a.db?mode=rwc', 'data/a.db'],
    ['FILE:up.db', 'up.db'],
    ['file:../shop/back.db', 'back.db'],
    ['file:/home/me/shop/data/abs.db', 'data/abs.db'],
    ['file:///home/me/shop/data/abs.db', 'data/abs.db'],
    ['file://localhost/home/me/shop/data/abs.db', 'data/abs.db'],
  ] as const)('reads %s as the project file %s', (address, path) => {
    expect(databaseFilePath(address, project)).toEqual({ kind: 'inside', path });
  });

  it.each([
    'file:../shared.db',
    'file:data/../../shared.db',
    'file:/var/shared.db',
    'file:../other/x.db',
    'file:/home/me/shop-old/x.db',
    'file:/home/me/shop',
    './data/bare.db',
    'file://other/home/me/shop/db',
    'file://localhost',
    'file:///var/shared.db',
    'file:',
    ':memory:',
    'file::memory:',
    'file::memory:?cache=shared',
    'libsql://ws.example.dev/db',
    'postgresql://u:hidden@db/app',
    'postgres://localhost/app',
  ] as const)('reads %s as nothing to list', (address) => {
    expect(databaseFilePath(address, project)).toEqual({ kind: 'outside' });
  });

  it.each(['file:${DB}.db', '${DATABASE}'])('cannot tell what %s names', (address) => {
    expect(databaseFilePath(address, project)).toEqual({ kind: 'unresolved' });
  });

  it.each([
    ['holds a space', 'file:./shared.db copy'],
    ['holds an escape', 'file:./shared%20db'],
    ['is longer than a manifest rule may be', `file:${'x'.repeat(4096)}`],
  ])('reports a name that %s, without spelling it', (_reason, address) => {
    expect(databaseFilePath(address, project)).toEqual({ kind: 'unwritable' });
  });

  it.each([
    ['file:./data/test.db', { kind: 'inside', path: 'data/test.db' }],
    ['file:///C:/Shop/data/absolute.db', { kind: 'inside', path: 'data/absolute.db' }],
    ['file://localhost/c:/shop/data/absolute.db', { kind: 'inside', path: 'data/absolute.db' }],
    ['file:D:/Shop/data/absolute.db', { kind: 'outside' }],
    ['file:C:/Shop-old/data/absolute.db', { kind: 'outside' }],
  ] as const)('resolves %s in a Windows project', (address, expected) => {
    expect(databaseFilePath(address, 'C:/Shop')).toEqual(expected);
  });
});

const SQLITE = 'it is the local SQLite database';

describe('planMemberIgnores', () => {
  it('records the files and regenerates the root .dockerignore', async () => {
    const p = await planned();
    expect(
      await planMemberIgnores(
        p.deps,
        p.workspace,
        ['local.db', 'local.db-*', 'test.db', 'test.db-*'],
        SQLITE,
        false,
        p.edits,
      ),
    ).toBe(true);
    expect(p.edits.map((edit) => edit.path)).toEqual([MANIFEST_PATH, `${ROOT}/.dockerignore`]);
    const saved = JSON.parse(p.edits[0]!.contents) as typeof MANIFEST;
    expect(saved.members[0]?.deploy?.dockerignore).toEqual([
      'local.db',
      'local.db-*',
      'test.db',
      'test.db-*',
    ]);
    for (const entry of saved.members[0]?.deploy?.dockerignore ?? [])
      expect(p.edits[1]!.contents).toContain(`apps/api/${entry}`);
    // The Compose file the same render produces is already current.
    expect(p.edits.some((edit) => edit.path === `${ROOT}/docker/compose.yaml`)).toBe(false);
    expect(p.logged.join('\n')).toContain(
      'Added local.db, local.db-*, test.db, test.db-* to deploy.dockerignore in setu.workspace.json: it is the local SQLite database.',
    );
  });

  it('plans the same edits for a dry run and says nothing was added', async () => {
    const p = await planned();
    expect(
      await planMemberIgnores(
        p.deps,
        p.workspace,
        ['local.db', 'local.db-*'],
        SQLITE,
        true,
        p.edits,
      ),
    ).toBe(true);
    expect(p.edits.map((edit) => edit.path)).toEqual([MANIFEST_PATH, `${ROOT}/.dockerignore`]);
    expect(p.logged).toEqual([]);
  });

  it('records nothing for a re-run over a manifest that already lists the files', async () => {
    const recorded = manifestOf([
      {
        ...MEMBER,
        deploy: { dockerignore: ['local.db', 'local.db-*', 'test.db', 'test.db-*'] },
      },
    ]);
    const fs = createFakeFs();
    await seedContainerFiles(fs, recorded);
    const edits: GeneratedFile[] = [];
    const logged: string[] = [];
    expect(
      await planMemberIgnores(
        { fs, log: (line) => void logged.push(line), error: (line) => void logged.push(line) },
        { root: ROOT, manifest: recorded, member: recorded.members[0]! },
        ['local.db', 'local.db-*', 'test.db', 'test.db-*'],
        SQLITE,
        false,
        edits,
      ),
    ).toBe(true);
    expect(edits).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('extends a manifest edit the run already holds instead of adding a second one', async () => {
    const withSecret = manifestOf([{ ...MEMBER, generatedSecrets: ['JWT_SECRET'] }]);
    const p = await planned(MANIFEST, [
      { path: MANIFEST_PATH, contents: renderWorkspaceManifest(withSecret) },
    ]);
    expect(
      await planMemberIgnores(
        p.deps,
        p.workspace,
        ['local.db', 'local.db-*'],
        SQLITE,
        false,
        p.edits,
      ),
    ).toBe(true);
    const manifestEdits = p.edits.filter((edit) => edit.path === MANIFEST_PATH);
    expect(manifestEdits).toHaveLength(1);
    const saved = JSON.parse(manifestEdits[0]!.contents) as typeof MANIFEST;
    expect(saved.members[0]?.generatedSecrets).toEqual(['JWT_SECRET']);
    expect(saved.members[0]?.deploy?.dockerignore).toEqual(['local.db', 'local.db-*']);
  });

  it('replaces a container-file edit the run already holds instead of adding a second one', async () => {
    const p = await planned(MANIFEST, [{ path: `${ROOT}/.dockerignore`, contents: '# stale\n' }]);
    expect(
      await planMemberIgnores(
        p.deps,
        p.workspace,
        ['local.db', 'local.db-*'],
        SQLITE,
        false,
        p.edits,
      ),
    ).toBe(true);
    const ignoreEdits = p.edits.filter((edit) => edit.path === `${ROOT}/.dockerignore`);
    expect(ignoreEdits).toHaveLength(1);
    expect(ignoreEdits[0]!.contents).toContain('apps/api/local.db');
  });

  it('stops before anything is written when a root container file cannot be read', async () => {
    const p = await planned();
    const base = p.fs;
    const failing: FakeFs = {
      ...base,
      readFile: (path) =>
        path === `${ROOT}/.dockerignore`
          ? Promise.reject(Object.assign(new Error('EACCES: refused'), { code: 'EACCES' }))
          : base.readFile(path),
    };
    const logged: string[] = [];
    expect(
      await planMemberIgnores(
        { fs: failing, log: () => {}, error: (line) => void logged.push(line) },
        p.workspace,
        ['local.db', 'local.db-*'],
        SQLITE,
        false,
        [],
      ),
    ).toBe(false);
    expect(logged.join('\n')).toContain('Cannot read .dockerignore');
  });

  it.each([
    ['is not valid JSON', 'not json'],
    ['is not a workspace manifest', '{"version":2}'],
  ] as const)('stops when the pending manifest edit %s', async (message, contents) => {
    const p = await planned(MANIFEST, [{ path: MANIFEST_PATH, contents }]);
    const ok = await planMemberIgnores(
      p.deps,
      p.workspace,
      ['local.db', 'local.db-*'],
      SQLITE,
      false,
      [{ path: MANIFEST_PATH, contents }],
    );
    expect(ok).toBe(false);
    expect(p.logged.join('\n')).toContain(
      `Cannot record the ignored files: the planned ${WORKSPACE_MANIFEST}`,
    );
    expect(p.logged.join('\n')).toContain(message);
  });

  it('records nothing for a member the manifest does not list', async () => {
    const p = await planned();
    const workspace: IWorkspaceEnvFileMember = {
      root: ROOT,
      manifest: MANIFEST,
      member: { name: 'ghost', port: 3001 },
    };
    expect(
      await planMemberIgnores(
        p.deps,
        workspace,
        ['local.db', 'local.db-*'],
        SQLITE,
        false,
        p.edits,
      ),
    ).toBe(true);
    expect(p.edits).toEqual([]);
  });
});

describe('planMemberEnvFileRecord', () => {
  it('records a custom dotenv path and returns the root files that changed', async () => {
    const p = await planned();
    const plan = await planMemberEnvFileRecord(p.deps, p.workspace, 'local.vars');
    expect(plan.ok).toBe(true);
    expect(plan.recorded).toBe(true);
    expect(plan.manifestEdit).toBeDefined();
    const saved = JSON.parse(plan.manifestEdit!.contents) as typeof MANIFEST;
    expect(saved.members[0]?.envFilePaths).toEqual(['local.vars']);
    expect(plan.files.map((file) => file.path)).toEqual([`${ROOT}/.dockerignore`]);
    expect(plan.files[0]!.contents).toContain('apps/api/local.vars');
  });

  it('regenerates stale container files without recording anything for a covered dotenv name', async () => {
    const p = await planned();
    // A container file that drifted from the manifest is refreshed either way,
    // and the generated `.env` rules are exactly why nothing is recorded.
    await p.fs.writeFile(`${ROOT}/.dockerignore`, new TextEncoder().encode('# stale\n'));
    const plan = await planMemberEnvFileRecord(p.deps, p.workspace, undefined);
    expect(plan.ok).toBe(true);
    expect(plan.recorded).toBe(false);
    expect(plan.manifestEdit).toBeUndefined();
    expect(plan.files.map((file) => file.path)).toEqual([`${ROOT}/.dockerignore`]);
    expect(plan.files[0]!.contents).toContain('.git');
  });
});
