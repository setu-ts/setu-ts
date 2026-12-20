import { spawnProcess, tempDir } from '../../../../test/node-helpers.ts';
import * as nodeFs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderWorkspaceManifest } from '../../src/workspace/manifest.ts';
import type { WorkspaceManifest } from '../../src/workspace/manifest.ts';

/**
 * The fixture runs as the published `setu` binary does: on Node, its TypeScript
 * loaded through `tsx`, with `@setu-ts/*` mapped to this workspace's sources.
 */
function spawnFixture(root: string, env: Readonly<Record<string, string>>) {
  const tsx = createRequire(import.meta.url).resolve('tsx/esm');
  return spawnProcess(process.execPath, {
    args: [
      '--import',
      new URL('../../../../scripts/lib/source-register.ts', import.meta.url).href,
      '--import',
      pathToFileURL(tsx).href,
      fileURLToPath(new URL('../fixtures/workspace-build-sigint.ts', import.meta.url)),
      root,
    ],
    stdin: 'piped',
    stdout: 'piped',
    stderr: 'piped',
    env,
  });
}

/** A workspace root with two members and nothing on disk but the manifest. */
async function workspaceRoot(root: string): Promise<void> {
  const manifest: WorkspaceManifest = {
    version: 2,
    name: 'ws',
    runtime: 'node',
    basePort: 3000,
    broker: 'redis',
    members: [
      { name: 'orders', port: 3000 },
      { name: 'billing', port: 3001 },
    ],
  };
  await nodeFs.mkdir(`${root}/apps/orders`, { recursive: true });
  await nodeFs.mkdir(`${root}/apps/billing`, { recursive: true });
  await nodeFs.writeFile(`${root}/setu.workspace.json`, renderWorkspaceManifest(manifest));
  await nodeFs.writeFile(`${root}/package-lock.json`, '{}');
}

describe('real SIGINT during workspace build', { skip: process.platform === 'win32' }, () => {
  it('exits 130 with the interruption message and stops at the build that was running', async () => {
    await nodeFs.mkdir('.tmp', { recursive: true });
    const root = await tempDir({ dir: await nodeFs.realpath('.tmp'), prefix: 'sigint-ws-' });
    const marker = `${root}/docker-calls.log`;
    const binDir = `${root}/bin`;
    try {
      await workspaceRoot(root);
      // A fake `docker` that logs every call, announces itself, and sleeps: the
      // interruption is delivered while the build is running.
      await nodeFs.mkdir(binDir);
      await nodeFs.writeFile(
        `${binDir}/docker`,
        [
          '#!/bin/sh',
          // Exit promptly on SIGINT and kill the sleep with it, so no orphaned
          // sleep outlives the child and holds the terminal pipe open.
          'trap \'kill -TERM "$!" 2>/dev/null; exit 130\' INT',
          'echo "docker $@" >> "$DOCKER_MARKER"',
          'echo DOCKER_STARTED',
          'sleep 15 &',
          'wait',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const child = spawnFixture(root, {
        PATH: `${binDir}:${process.env.PATH}`,
        DOCKER_MARKER: marker,
      });
      const stderr = new Response(child.stderr!).text();
      const stdout = (async () => {
        let text = '';
        let interrupted = false;
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout!) {
          text += decoder.decode(chunk, { stream: true });
          // Once: a second interrupt could take the CLI down a different path.
          if (!interrupted && text.includes('DOCKER_STARTED')) {
            interrupted = true;
            child.kill('SIGINT');
          }
        }
        return text;
      })();
      const watchdog = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* Already exited. */
        }
      }, 10_000);
      try {
        const [text, errors, status] = await Promise.all([stdout, stderr, child.status]);
        expect(text).toContain('DOCKER_STARTED');
        expect(status.signal).toBeNull();
        expect(status.code).toBe(130);
        expect(errors).toContain('Interrupted while building; nothing was applied.');
        const calls = (await nodeFs.readFile(marker, 'utf8')).trim().split('\n');
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain('MEMBER=orders');
      } finally {
        clearTimeout(watchdog);
        await nodeFs.rm(root, { recursive: true });
      }
    } catch (error) {
      await nodeFs.rm(root, { recursive: true }).catch(() => {});
      throw error;
    }
  });
});
