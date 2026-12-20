/**
 * `setu.E015` must not tell a pull request whether a path outside the project
 * exists. Each test builds the "outside target exists" and "outside target is
 * missing" variants of one leaking barrel import and asserts the two `check`
 * runs answer identically — both reporting the specifier — and that no probe
 * touched a path outside the project.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../../test/node-helpers.ts';
import { diagnoseProject } from '../../../src/diagnostics/diagnose.ts';

describe('E015 cannot leak which outside paths exist', () => {
  /**
   * Builds a project whose `src/modules/index.ts` barrel holds `barrel`, runs
   * the check over the real filesystem, and records every path the run asked
   * the filesystem to stat, list, read or resolve, so a variant can prove
   * nothing outside the project was probed. `guard` names project-relative
   * paths (a committed link, say) whose own names and everything below them
   * must see no `stat`, `readdir` or `readFile` — `realPath` on them is
   * allowed, since resolving a link is not reading behind it.
   */
  const checkVariant = async (
    prefix: string,
    barrel: string,
    build: (project: string, root: string) => Promise<void>,
    guard: readonly string[] = [],
  ) => {
    const root = await tempDir({ prefix });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/modules`, { recursive: true });
      // A member-less manifest at the project root: the CLI's workspace search
      // stops here instead of probing fixed manifest names up every ancestor
      // directory. That search is workspace detection, not E015, and without
      // it the no-outside-probe assertion below could not stay strict.
      await nodeFs.writeFile(
        `${project}/setu.workspace.json`,
        JSON.stringify({ version: 2, name: 'e015probe', basePort: 3000, members: [] }),
      );
      await build(project, root);
      await nodeFs.writeFile(`${project}/src/modules/index.ts`, barrel);
      const fs = createNodeRuntimeServices().fs!;
      const stat = vi.spyOn(fs, 'stat');
      const readdir = vi.spyOn(fs, 'readdir');
      const readFile = vi.spyOn(fs, 'readFile');
      const realPath = vi.spyOn(fs, 'realPath');

      const diagnosis = await diagnoseProject(fs, project, new Set());

      const findings = diagnosis.findings.filter((finding) => finding.kind === 'unresolved-import');
      const probed = [...stat.mock.calls, ...readdir.mock.calls, ...readFile.mock.calls].map(
        ([path]) => path,
      );
      // resolve() applies the dot segments a probe would, so a probe that
      // lexically sits under the project but lands outside it fails this
      // check; the project root itself counts as inside.
      const inside = (path: string): boolean => {
        const resolved = resolve(path);
        return resolved === project || resolved.startsWith(`${project}/`);
      };
      return {
        findings,
        probedOnGuard: guard.flatMap((relative) => {
          const guarded = `${project}/${relative}`;
          return probed.filter(
            (path) => resolve(path) === guarded || resolve(path).startsWith(`${guarded}/`),
          );
        }),
        outsideProbed: probed.filter((path) => !inside(path)),
        outsideReal: realPath.mock.calls.map(([path]) => path).filter((path) => !inside(path)),
      };
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  };

  it('answers an import climbing out of src/ with .. alike whether the outside file exists', async () => {
    const variants = [];
    for (const outsideExists of [true, false]) {
      variants.push(
        await checkVariant(
          'e015-escape-',
          // src/modules/../../../outside/x.ts normalizes to ../outside/x.ts,
          // which sits in the temp root — outside the project, one level above it.
          "export * from '../../../outside/x.ts';\n",
          async (_project, root) => {
            await nodeFs.mkdir(`${root}/outside`, { recursive: true });
            if (outsideExists)
              await nodeFs.writeFile(`${root}/outside/x.ts`, 'export const x = 1;\n');
          },
        ),
      );
    }
    const [existing, missing] = variants;
    // The specifier climbs out of src/, so both variants are reported without
    // any filesystem call: the answers cannot differ.
    expect(existing.findings).toEqual([
      {
        kind: 'unresolved-import',
        path: 'src/modules/index.ts',
        specifier: '../../../outside/x.ts',
      },
    ]);
    expect(missing.findings).toEqual(existing.findings);
    for (const { outsideProbed, outsideReal } of variants) {
      expect(outsideProbed).toEqual([]);
      expect(outsideReal).toEqual([]);
    }
  });

  it('answers an import through a committed directory link alike whether the file behind it exists', async () => {
    const variants = [];
    for (const targetExists of [true, false]) {
      variants.push(
        await checkVariant(
          'e015-dir-link-',
          "export * from './r/x.ts';\n",
          async (project, root) => {
            await nodeFs.mkdir(`${root}/outside`, { recursive: true });
            if (targetExists)
              await nodeFs.writeFile(`${root}/outside/x.ts`, 'export const x = 1;\n');
            await nodeFs.symlink(`${root}/outside`, `${project}/src/modules/r`);
          },
          ['src/modules/r'],
        ),
      );
    }
    const [existing, missing] = variants;
    // The walk refuses at the link itself — its real path leaves src/ — so it
    // never lists the outside directory or asks about the file behind it.
    expect(existing.findings).toEqual([
      { kind: 'unresolved-import', path: 'src/modules/index.ts', specifier: './r/x.ts' },
    ]);
    expect(missing.findings).toEqual(existing.findings);
    for (const { probedOnGuard, outsideProbed, outsideReal } of variants) {
      // No stat, listing or read may land on the link or below it; resolving
      // the link through realPath is allowed, reading behind it is not.
      expect(probedOnGuard).toEqual([]);
      expect(outsideProbed).toEqual([]);
      expect(outsideReal).toEqual([]);
    }
  });

  it('answers an import of a linked file alike whether its outside target exists', async () => {
    const variants = [];
    for (const targetExists of [true, false]) {
      variants.push(
        await checkVariant(
          'e015-file-link-',
          "export * from './y.ts';\n",
          async (project, root) => {
            await nodeFs.mkdir(`${root}/outside`, { recursive: true });
            if (targetExists)
              await nodeFs.writeFile(`${root}/outside/x.ts`, 'export const x = 1;\n');
            // The link is the final segment itself: one whose target exists
            // outside, one dangling.
            await nodeFs.symlink(`${root}/outside/x.ts`, `${project}/src/modules/y.ts`);
          },
          ['src/modules/y.ts'],
        ),
      );
    }
    const [existing, missing] = variants;
    // The listed name's real path leaves src/ (or cannot be resolved when the
    // target is missing): either way the specifier is reported identically.
    expect(existing.findings).toEqual([
      { kind: 'unresolved-import', path: 'src/modules/index.ts', specifier: './y.ts' },
    ]);
    expect(missing.findings).toEqual(existing.findings);
    for (const { probedOnGuard, outsideProbed, outsideReal } of variants) {
      // No stat, listing or read may land on the linked name; resolving it
      // through realPath is allowed, reading behind it is not.
      expect(probedOnGuard).toEqual([]);
      expect(outsideProbed).toEqual([]);
      expect(outsideReal).toEqual([]);
    }
  });

  it('reports no import at all on a filesystem without realPath, where no barrel can be read', async () => {
    const root = await tempDir({ prefix: 'e015-norealpath-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
      await nodeFs.writeFile(
        `${project}/src/modules/orders/index.ts`,
        'export function registerOrdersModule(): void {}\n',
      );
      await nodeFs.writeFile(
        `${project}/src/modules/index.ts`,
        "export * from './orders/index.ts';\nexport * from './gone/index.ts';\n",
      );
      const fs = { ...createNodeRuntimeServices().fs! };
      delete (fs as { realPath?: unknown }).realPath;
      const readFile = vi.spyOn(fs, 'readFile');

      const diagnosis = await diagnoseProject(fs, project, new Set());

      // The containment check inside readBarrel refuses every existing file
      // before it is opened on a filesystem that cannot resolve links, so no
      // barrel source reaches the specifier checks: the whole scan answers
      // nothing rather than half-answering from stat alone. The barrel is
      // never read — by the specifier scan or by anything beside it.
      expect(readFile.mock.calls.map(([path]) => path)).not.toContain(
        `${project}/src/modules/index.ts`,
      );
      expect(diagnosis.findings.some((finding) => finding.kind === 'unresolved-import')).toBe(
        false,
      );
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});
