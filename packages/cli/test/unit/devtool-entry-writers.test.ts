import { describe, expect, it } from 'vitest';
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import type { IFileSystem } from '@setu-ts/common';
import { parseArgs } from '../../src/args.ts';
import { runNewCommand } from '../../src/commands/new.ts';
import { runAppCommand } from '../../src/commands/app.ts';
import { runWorkspaceCommand } from '../../src/commands/workspace.ts';
import { runDevtoolCommand } from '../../src/commands/devtool.ts';
import { devEntryPort, isDevEntry } from '../../src/devtool/dev-entry.ts';
import { tempDir } from '../../../../test/node-helpers.ts';

const runtime = createNodeRuntimeServices();
// The Node runtime always resolves `fs` on this platform.
const fs = runtime.fs! as IFileSystem;

interface Output {
  readonly log: string[];
  readonly error: string[];
  readonly sinks: { log: (message: string) => void; error: (message: string) => void };
  text(): string;
  errors(): string;
}

function recorder(): Output {
  const log: string[] = [];
  const error: string[] = [];
  return {
    log,
    error,
    sinks: {
      log: (message) => void log.push(message),
      error: (message) => void error.push(message),
    },
    text: () => log.join('\n'),
    errors: () => error.join('\n'),
  };
}

describe('the devtool writers under a project Prettier config', () => {
  // A project is free to pin its own .prettierrc.json. Whatever it says, every
  // writer must put the same recognized bytes on disk for the member's dev
  // entry, and a re-run of `devtool enable` must read the project as already
  // enabled rather than as a change.
  it('writes a recognized entry from generate app and reallocation, and enable reads as done', async () => {
    const parent = await tempDir({ prefix: 'devtool-entry-writers-' });
    const root = join(parent, 'ws');
    const out = recorder();
    const portAvailable = (): Promise<boolean> => Promise.resolve(true);
    try {
      expect(
        await runNewCommand(
          parseArgs(['ws', '--runtime', 'node', '--workspace', '--port', '3000']),
          {
            warnAboutAncestorManifest: () => {},
            fs,
            cwd: parent,
            ...out.sinks,
            secret: () => 'a'.repeat(64),
          },
        ),
        out.errors(),
      ).toBe(0);

      await nodeFs.writeFile(
        join(root, '.prettierrc.json'),
        JSON.stringify({ printWidth: 120 }),
        'utf8',
      );

      // The dry run classifies from the bytes the real run writes.
      expect(
        await runAppCommand(
          parseArgs(['app', 'orders', '--devtool', '--devtool-port', '4919', '--dry-run']),
          {
            fs,
            dir: root,
            ...out.sinks,
            portAvailable,
          },
        ),
        out.errors(),
      ).toBe(0);
      expect(out.text()).toContain('apps/orders/main.dev.ts');
      expect(out.text()).not.toContain('WOULD REFUSE');

      expect(
        await runAppCommand(parseArgs(['app', 'orders', '--devtool', '--devtool-port', '4919']), {
          fs,
          dir: root,
          ...out.sinks,
          portAvailable,
        }),
        out.errors(),
      ).toBe(0);
      const entryPath = join(root, 'apps', 'orders', 'main.dev.ts');
      const written = await nodeFs.readFile(entryPath, 'utf8');
      expect(isDevEntry(written, 4919, true)).toBe(true);

      // The member carries its own .prettierrc.json (the scaffold's options),
      // which SHADOWS the root config for every member file — so a root-level
      // edit alone never reaches the entry. The reachable customization is the
      // member's own config: a developer who re-styled their member to
      // printWidth 120 must still get a recognized entry back from a writer.
      await nodeFs.writeFile(
        join(root, 'apps', 'orders', '.prettierrc.json'),
        JSON.stringify({ printWidth: 120 }),
        'utf8',
      );

      // Reallocation moves the member's ports and rewrites the entry; the
      // entry must still be recognized at the port the manifest now records.
      expect(
        await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
          fs,
          cwd: root,
          ...out.sinks,
          portAvailable,
        }),
        out.errors(),
      ).toBe(0);
      const manifest = JSON.parse(
        await nodeFs.readFile(join(root, 'setu.workspace.json'), 'utf8'),
      ) as { members: { devtoolPort?: number }[] };
      const port = manifest.members[0]!.devtoolPort!;
      const reallocated = await nodeFs.readFile(entryPath, 'utf8');
      expect(isDevEntry(reallocated, port, true)).toBe(true);
      expect(devEntryPort(reallocated, true)).toBe(port);

      // A re-run of `devtool enable` reads as a change to make only through
      // the create-only preload: the project config formatted it differently
      // from the CLI's rendering, and a create-only file that exists is never
      // written. The first enable after reallocation may still normalize the
      // manifest's member ordering; it must not report the preload, and the
      // next run must read the project as already enabled, writing nothing.
      out.log.length = 0;
      out.error.length = 0;
      expect(
        await runDevtoolCommand(parseArgs(['enable', 'orders']), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: root,
          ...out.sinks,
          portAvailable,
        }),
        out.errors(),
      ).toBe(0);
      expect(out.text()).not.toContain('unchanged ');
      out.log.length = 0;
      out.error.length = 0;
      expect(
        await runDevtoolCommand(parseArgs(['enable', 'orders']), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: root,
          ...out.sinks,
          portAvailable,
        }),
        out.errors(),
      ).toBe(0);
      expect(out.text()).toContain('The devtool is already enabled for orders; nothing to change.');
      expect(out.text()).not.toContain('Enabled the devtool for orders');
      expect(out.text()).not.toContain('unchanged ');
      expect(out.text()).not.toContain('created ');
      expect(out.text()).not.toContain('updated ');
      expect(out.error).toEqual([]);
    } finally {
      await nodeFs.rm(parent, { recursive: true, force: true });
    }
  });
});
