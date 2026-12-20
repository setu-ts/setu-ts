import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { renderWorkspaceManifest } from '../../../src/workspace/manifest.ts';
import { findBriefWorkspace } from '../../../src/agents/workspace-walk.ts';

const workspace = (...members: string[]) =>
  renderWorkspaceManifest({
    version: 2,
    name: 'ws',
    basePort: 3000,
    runtime: 'deno',
    broker: 'memory',
    members: members.map((name, index) => ({ name, port: 3000 + index })),
  });

describe('findBriefWorkspace', () => {
  it('finds the workspace that lists a member, from the member directory', async () => {
    const fs = createFakeFs({ '/ws/setu.workspace.json': workspace('api') });
    expect((await findBriefWorkspace(fs, '/ws/apps/api', () => {}))?.root).toBe('/ws');
  });

  it('finds the workspace from a native Windows member path', async () => {
    const fs = createFakeFs({ 'C:\\ws/setu.workspace.json': workspace('api') });
    expect((await findBriefWorkspace(fs, 'C:\\ws\\apps\\api', () => {}))?.root).toBe('C:\\ws');
  });

  it('walks past a manifest that does not list the directory to one that does', async () => {
    const fs = createFakeFs({
      '/ws/apps/setu.workspace.json': workspace('web'),
      '/ws/setu.workspace.json': workspace('api'),
    });
    expect((await findBriefWorkspace(fs, '/ws/apps/api', () => {}))?.root).toBe('/ws');
  });

  it.each([
    { reason: 'EACCES', failure: Object.assign(new Error('denied'), { code: 'EACCES' }) },
    { reason: 'link', failure: new Error('is a symbolic link') },
    {
      reason: 'socket',
      failure: new Error('expected a regular file at most 1 MiB', {
        cause: Object.assign(new Error('no such device or address'), { code: 'ENXIO' }),
      }),
    },
    { reason: 'size or file type', failure: new Error('expected a regular file at most 1 MiB') },
    {
      reason: 'encoding',
      failure: Object.assign(new TypeError('invalid UTF-8'), {
        code: 'ERR_ENCODING_INVALID_ENCODED_DATA',
      }),
    },
  ])('continues to a listing after an ancestor refusal ($reason)', async ({ reason, failure }) => {
    const path = '/ws/apps/setu.workspace.json';
    const base = createFakeFs({ '/ws/setu.workspace.json': workspace('api') });
    const fs = {
      ...base,
      readRegularFile: (candidate: string) =>
        candidate === path ? Promise.reject(failure) : base.readFile(candidate),
    };
    const warnings: string[][] = [];
    const found = await findBriefWorkspace(fs, '/ws/apps/api', (...warning) =>
      warnings.push(warning),
    );
    expect(found?.root).toBe('/ws');
    expect(warnings).toEqual(
      reason === 'EACCES'
        ? [
            [
              path,
              `warning: passed over ${path} (EACCES): it cannot be read, so Setu cannot tell whether it lists this project.`,
            ],
          ]
        : [],
    );
  });

  it('stops at the root when no manifest lists the directory', async () => {
    const fs = createFakeFs({ '/ws/setu.workspace.json': workspace('web') });
    expect(await findBriefWorkspace(fs, '/ws/apps/api', () => {})).toBeUndefined();
    expect(await findBriefWorkspace(fs, 'C:\\ws\\apps\\api', () => {})).toBeUndefined();
  });

  it('accepts the workspace root itself', async () => {
    const fs = createFakeFs({ '/ws/setu.workspace.json': workspace('api') });
    expect((await findBriefWorkspace(fs, '/ws', () => {}))?.root).toBe('/ws');
  });
});
