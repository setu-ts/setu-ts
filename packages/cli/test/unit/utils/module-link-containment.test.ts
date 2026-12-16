/**
 * A module's activation file reached through a committed link that leaves the
 * project is refused without reading: whether `setu check` reports E009 or E007
 * for the module never depends on content the link places outside the project.
 * Each case runs twice — with outside content that exports the symbol and
 * without it — and the two results must be identical. A link to a file inside
 * the project still counts as exported.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type { IFileSystem } from '@setu-ts/common';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../../test/node-helpers.ts';
import { scanModules } from '../../../src/utils/module-scanner.ts';
import { diagnoseProject } from '../../../src/diagnostics/diagnose.ts';

const REGISTRAR = 'export function registerOrdersModule(): void {}\n';
const PLAIN = 'export const unrelated = true;\n';
const MODULE_CLASS = 'export class OrdersModule {}\n';

/**
 * A project whose module activation file is a link to an outside file.
 *
 * @param outside - The content the link's target holds
 * @param kind - Which activation file to link: the functional `index.ts` or
 *   the class-based `orders.module.ts`
 * @returns The temp root, project dir, filesystem and link path
 */
async function linkedModuleProject(
  outside: string,
  kind: 'index' | 'module',
): Promise<{
  root: string;
  project: string;
  fs: IFileSystem;
  link: string;
}> {
  const root = await tempDir({ prefix: 'module-link-' });
  const project = `${root}/project`;
  await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
  await nodeFs.mkdir(`${root}/outside`, { recursive: true });
  const target = `${root}/outside/${kind === 'index' ? 'index.ts' : 'orders.module.ts'}`;
  await nodeFs.writeFile(target, outside);
  const link =
    kind === 'index'
      ? `${project}/src/modules/orders/index.ts`
      : `${project}/src/modules/orders/orders.module.ts`;
  await nodeFs.symlink(target, link);
  return { root, project, fs: createNodeRuntimeServices().fs!, link };
}

describe('module activation files behind links that leave the project are never read', () => {
  it('answers a functional module index linked outside the project identically whatever it exports', async () => {
    const scans: unknown[] = [];
    for (const outside of [REGISTRAR, PLAIN]) {
      const { root, project, fs, link } = await linkedModuleProject(outside, 'index');
      try {
        const readFile = vi.spyOn(fs, 'readFile');

        const scan = await scanModules(fs, project, 'functional');

        // The linked index is refused without being read: the module stays
        // listed (its activation is unknown, not absent) and the index is
        // reported unreadable, whether or not the outside target exports the
        // registrar.
        expect(scan.names).toEqual(['orders']);
        expect(scan.indexMissing).toEqual([]);
        expect(scan.skipped).toEqual([]);
        expect(scan.unreadable).toEqual([
          { path: 'src/modules/orders/index.ts', reason: 'outside-link' },
        ]);
        expect(readFile.mock.calls.map(([path]) => path)).not.toContain(link);
        scans.push({
          names: scan.names,
          skipped: scan.skipped,
          indexMissing: scan.indexMissing,
          unreadable: scan.unreadable,
        });
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(scans[0]).toEqual(scans[1]);
  });

  it('answers a class-based module linked outside the project identically whatever it exports', async () => {
    const scans: unknown[] = [];
    for (const outside of [MODULE_CLASS, PLAIN]) {
      const { root, project, fs, link } = await linkedModuleProject(outside, 'module');
      try {
        const readFile = vi.spyOn(fs, 'readFile');

        const scan = await scanModules(fs, project, 'class-based');

        expect(scan.names).toEqual(['orders']);
        expect(scan.skipped).toEqual([]);
        expect(scan.unreadable).toEqual([
          { path: 'src/modules/orders/orders.module.ts', reason: 'outside-link' },
        ]);
        expect(readFile.mock.calls.map(([path]) => path)).not.toContain(link);
        scans.push({ names: scan.names, skipped: scan.skipped, unreadable: scan.unreadable });
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(scans[0]).toEqual(scans[1]);
  });

  it('gives a diagnosis for a linked module index that does not depend on outside content', async () => {
    const diagnoses: unknown[] = [];
    for (const outside of [REGISTRAR, PLAIN]) {
      const { root, project, fs } = await linkedModuleProject(outside, 'index');
      try {
        const diagnosis = await diagnoseProject(fs, project, new Set());
        diagnoses.push(diagnosis.findings);
        expect(diagnosis.findings.some((finding) => finding.kind === 'module-skipped')).toBe(false);
        expect(
          diagnosis.findings.filter(
            (finding) =>
              finding.kind === 'artifact-unreadable' &&
              finding.path === 'src/modules/orders/index.ts',
          ),
        ).toHaveLength(1);
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(diagnoses[0]).toEqual(diagnoses[1]);
  });

  it('still counts a module index linked to a file inside the project as exported', async () => {
    const root = await tempDir({ prefix: 'module-link-inside-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
      await nodeFs.mkdir(`${project}/src/modules/other`, { recursive: true });
      await nodeFs.writeFile(`${project}/src/modules/other/index.ts`, REGISTRAR);
      await nodeFs.symlink(`../other/index.ts`, `${project}/src/modules/orders/index.ts`);
      const fs = createNodeRuntimeServices().fs!;

      const scan = await scanModules(fs, project, 'functional');

      // Containment is the only property a read needs: the link's real path
      // stays inside the project, so the module is admitted as usual. (The
      // sibling `other` directory is an ordinary module candidate without its
      // own registrar — it is not the link under test.)
      expect(scan.names).toEqual(['orders']);
      expect(scan.skipped.map((skip) => skip.name)).toEqual(['other']);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * A project whose module activation file is a committed link, shaped three
 * ways: to an outside file, to an outside directory, or at nothing (dangling).
 * The module holds no controller or token of its own, so before the
 * containment-first rule such a link silently dropped it from the scan.
 *
 * @param mode - The project's generator style
 * @param shape - What the link points at
 * @returns The temp root, project dir, filesystem and link path
 */
async function shapedLinkProject(
  mode: 'functional' | 'class-based',
  shape: 'file' | 'directory' | 'dangling',
): Promise<{ root: string; project: string; fs: IFileSystem; link: string }> {
  const root = await tempDir({ prefix: `module-shape-${mode}-${shape}-` });
  const project = `${root}/project`;
  await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
  const file = mode === 'functional' ? 'index.ts' : 'orders.module.ts';
  const link = `${project}/src/modules/orders/${file}`;
  if (shape === 'file') {
    await nodeFs.mkdir(`${root}/outside`, { recursive: true });
    const target = `${root}/outside/${file}`;
    await nodeFs.writeFile(target, PLAIN);
    await nodeFs.symlink(target, link);
  } else if (shape === 'directory') {
    // The outside directory holds a module declaration: if the scan followed
    // the link or its answer said what the target is, this case would render
    // differently from the other two.
    await nodeFs.mkdir(`${root}/outside/nested`, { recursive: true });
    await nodeFs.writeFile(
      `${root}/outside/nested/${file}`,
      mode === 'functional' ? REGISTRAR : MODULE_CLASS,
    );
    await nodeFs.symlink(`${root}/outside/nested`, link);
  } else {
    await nodeFs.symlink(`${root}/nowhere`, link);
  }
  return { root, project, fs: createNodeRuntimeServices().fs!, link };
}

describe('a module stays listed whatever its activation link points at', () => {
  for (const mode of ['functional', 'class-based'] as const) {
    const file = mode === 'functional' ? 'index.ts' : 'orders.module.ts';
    it(`answers a ${mode} module with no controller identically whether its ${file} names an outside file, an outside directory or nothing`, async () => {
      const answers: unknown[] = [];
      for (const shape of ['file', 'directory', 'dangling'] as const) {
        const { root, project, fs, link } = await shapedLinkProject(mode, shape);
        try {
          const readFile = vi.spyOn(fs, 'readFile');

          const scan = await scanModules(fs, project, mode);

          // The link is refused without being read, whatever it points at:
          // the module stays listed (its activation is unknown, not absent)
          // and the linked file is one unreadable path (E013), never an
          // ordinary deletion (E007) or a silent drop.
          expect(scan.names, shape).toEqual(['orders']);
          expect(scan.indexMissing, shape).toEqual([]);
          expect(scan.skipped, shape).toEqual([]);
          expect(scan.unreadable, shape).toEqual([
            { path: `src/modules/orders/${file}`, reason: 'outside-link' },
          ]);
          // The LINK path is what an open would follow to the outside target,
          // so no read may name it.
          expect(
            readFile.mock.calls.map(([path]) => path),
            shape,
          ).not.toContain(link);

          const diagnosis = await diagnoseProject(
            fs,
            project,
            mode === 'class-based' ? new Set(['decorator-plugin']) : new Set(),
          );
          // One E013 for the path: the module scan's refusal and the family
          // walk's refusal of the same link are one fact.
          expect(
            diagnosis.findings.filter((finding) => finding.kind === 'artifact-unreadable'),
            shape,
          ).toEqual([
            {
              kind: 'artifact-unreadable',
              path: `src/modules/orders/${file}`,
              reason: 'outside-link',
            },
          ]);
          expect(
            diagnosis.findings.some((finding) => finding.kind === 'module-skipped'),
            shape,
          ).toBe(false);
          expect(diagnosis.modules, shape).toEqual(['orders']);
          // The activation barrel is held back from planning: setu sync never
          // rewrites src/modules/index.ts around an activation it cannot read.
          expect(diagnosis.managedRenders.has('src/modules/index.ts'), shape).toBe(false);
          await expectPlannedBarrelImportsResolve(diagnosis, fs, project);
          answers.push({
            modules: diagnosis.modules,
            findings: diagnosis.findings,
            managed: [...diagnosis.managedRenders.keys()].sort(),
          });
        } finally {
          await nodeFs.rm(root, { recursive: true, force: true });
        }
      }
      // The answer never depends on what the link points at: an outside file,
      // an outside directory and a dangling name read identically.
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[1]).toEqual(answers[2]);
    });
  }
});

/**
 * Every import a planned aggregate barrel carries must point at an activation
 * file that exists as a file inside the project or is planned in the same
 * run: a barrel importing anything else could not work, whatever held it.
 *
 * @param diagnosis - The diagnosis whose planned barrel is checked
 * @param fs - The filesystem the project sits on
 * @param project - The project directory (absolute)
 */
async function expectPlannedBarrelImportsResolve(
  diagnosis: Awaited<ReturnType<typeof diagnoseProject>>,
  fs: IFileSystem,
  project: string,
): Promise<void> {
  const barrel = diagnosis.managedRenders.get('src/modules/index.ts');
  if (barrel === undefined) return;
  const imports = [...barrel.matchAll(/from '\.\/([^']+)'/g)].map((match) => match[1] ?? '');
  expect(imports.length, barrel).toBeGreaterThan(0);
  for (const specifier of imports) {
    const path = `src/modules/${specifier}`;
    if (diagnosis.managedRenders.has(path)) continue;
    const stat = await fs.stat(`${project}/${path}`);
    expect(stat.isFile, `${path} is neither present nor planned`).toBe(true);
  }
}

describe('an activation link holds the activation barrel back from planning', () => {
  it('holds src/modules/index.ts back when a module with a controller has a dangling index link', async () => {
    const root = await tempDir({ prefix: 'module-hold-dangling-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
      await nodeFs.writeFile(
        `${project}/src/modules/orders/orders.controller.ts`,
        'export function registerOrdersRoutes(): void {}\n',
      );
      await nodeFs.symlink(`${root}/nowhere`, `${project}/src/modules/orders/index.ts`);
      const fs = createNodeRuntimeServices().fs!;

      const diagnosis = await diagnoseProject(fs, project, new Set());

      // The module stays listed on its controller, but its activation is
      // unknown: the aggregate barrel is held back rather than planned with an
      // import through the broken link.
      expect(diagnosis.modules).toEqual(['orders']);
      expect(diagnosis.managedRenders.has('src/modules/index.ts')).toBe(false);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('holds src/modules/index.ts back when the only refused link leaves a module index unplannable', async () => {
    const root = await tempDir({ prefix: 'module-hold-nested-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
      await nodeFs.writeFile(
        `${project}/src/modules/orders/orders.controller.ts`,
        'export function registerOrdersRoutes(): void {}\n',
      );
      await nodeFs.mkdir(`${root}/outside`, { recursive: true });
      await nodeFs.symlink(`${root}/outside`, `${project}/src/modules/orders/nested`);
      const fs = createNodeRuntimeServices().fs!;

      const diagnosis = await diagnoseProject(fs, project, new Set());

      // The controller FILE recognises the module, so the walk below it never
      // runs and the nested link cannot change recognition: the refused link
      // is one E013 and holds the module's own index back (its render is
      // unknown). The aggregate barrel may only import an index that exists or
      // is planned in the same run — neither is true here — so it holds too.
      expect(diagnosis.modules).toEqual(['orders']);
      expect(diagnosis.findings).toContainEqual({
        kind: 'artifact-unreadable',
        path: 'src/modules/orders/nested',
        reason: 'link-refused',
      });
      expect(diagnosis.findings).toContainEqual({
        kind: 'module-skipped',
        path: 'src/modules/orders',
        missing: 'index.ts',
        legacy: false,
        mode: 'functional',
        held: true,
      });
      expect(diagnosis.managedRenders.has('src/modules/index.ts')).toBe(false);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('holds src/modules/index.ts back when an index-less module has only refused evidence', async () => {
    const root = await tempDir({ prefix: 'module-hold-evidence-' });
    try {
      const project = `${root}/project`;
      // No index, no controller or token beside it — the walk below the module
      // is the module's only remaining recognition evidence, and it refuses:
      // the module stays listed (the link may name the file that admits it)
      // with its activation unknown, so the aggregate barrel is held back.
      await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
      await nodeFs.mkdir(`${root}/outside`, { recursive: true });
      await nodeFs.writeFile(`${root}/outside/tracking.controller.ts`, 'export {};\n');
      await nodeFs.symlink(`${root}/outside`, `${project}/src/modules/orders/controllers`);
      const fs = createNodeRuntimeServices().fs!;

      const diagnosis = await diagnoseProject(fs, project, new Set());

      expect(diagnosis.modules).toEqual(['orders']);
      expect(diagnosis.managedRenders.has('src/modules/index.ts')).toBe(false);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('gives a walk-recognised module its missing-index finding beside the walk refusal, and holds the barrel by the planning rule', async () => {
    const root = await tempDir({ prefix: 'module-hold-walkfound-' });
    try {
      const project = `${root}/project`;
      // A controller the walk finds below the module is a FILE that recognises
      // it, so an unrelated refusal in the same walk cannot make its
      // activation unknown: the module keeps its missing-index finding (E007),
      // the refusal reports on its own (E013), and whether the barrel holds is
      // decided by the planning rule alone — the index is neither present nor
      // planned (its restore is held by the unreadable path), so it holds.
      await nodeFs.mkdir(`${project}/src/modules/orders/http`, { recursive: true });
      await nodeFs.writeFile(
        `${project}/src/modules/orders/http/tracking.controller.ts`,
        'export function registerTrackingRoutes(): void {}\n',
      );
      await nodeFs.mkdir(`${root}/outside`, { recursive: true });
      await nodeFs.symlink(`${root}/outside`, `${project}/src/modules/orders/assets`);
      const fs = createNodeRuntimeServices().fs!;

      const scan = await scanModules(fs, project, 'functional');
      expect(scan.names).toEqual(['orders']);
      expect(scan.indexMissing).toEqual(['orders']);
      expect(scan.recognitionRefused).toBeUndefined();

      const diagnosis = await diagnoseProject(fs, project, new Set());
      expect(diagnosis.findings).toContainEqual({
        kind: 'artifact-unreadable',
        path: 'src/modules/orders/assets',
        reason: 'link-refused',
      });
      expect(diagnosis.findings).toContainEqual({
        kind: 'module-skipped',
        path: 'src/modules/orders',
        missing: 'index.ts',
        legacy: false,
        mode: 'functional',
        held: true,
      });
      expect(diagnosis.managedRenders.has('src/modules/index.ts')).toBe(false);
      await expectPlannedBarrelImportsResolve(diagnosis, fs, project);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * One piece of module recognition evidence, where it sits, and the finding its
 * refusal must carry. `controllers-dir` and `controllers-sub` are the walk
 * positions: a directory link inside the module, and a controller below a
 * linked subdirectory, each with no index beside it.
 */
const POSITIONS = {
  index: {
    mode: 'functional',
    link: 'index.ts',
    refused: { path: 'src/modules/orders/index.ts', reason: 'outside-link' },
    exported: 'export function registerOrdersModule(): void {}\n',
  },
  module: {
    mode: 'class-based',
    link: 'orders.module.ts',
    refused: { path: 'src/modules/orders/orders.module.ts', reason: 'outside-link' },
    exported: 'export class OrdersModule {}\n',
  },
  controller: {
    mode: 'functional',
    link: 'orders.controller.ts',
    refused: { path: 'src/modules/orders/orders.controller.ts', reason: 'link-refused' },
    exported: 'export function registerOrdersRoutes(): void {}\n',
  },
  token: {
    mode: 'functional',
    link: 'orders.token.ts',
    refused: { path: 'src/modules/orders/orders.token.ts', reason: 'link-refused' },
    exported: 'export const ORDERS = "orders";\n',
  },
  'controllers-dir': {
    mode: 'functional',
    link: 'controllers',
    refused: { path: 'src/modules/orders/controllers', reason: 'link-refused' },
    exported: 'export function registerTrackingRoutes(): void {}\n',
  },
  'controllers-sub': {
    mode: 'functional',
    link: 'controllers/sub',
    refused: { path: 'src/modules/orders/controllers/sub', reason: 'link-refused' },
    exported: 'export function registerTrackingRoutes(): void {}\n',
  },
} as const;

/**
 * Builds a project whose named evidence position is one committed link, shaped
 * four ways: to an outside file that exports the position's symbol, to an
 * outside file that exports nothing, to an outside directory holding that file,
 * or at nothing. The module holds no index of its own (the index row links the
 * index itself), so the linked position is the evidence the scan must consult.
 *
 * @param position - The evidence position under test
 * @param target - What the link points at
 * @returns The temp root, project dir, filesystem and link path
 */
async function evidenceRowProject(
  position: keyof typeof POSITIONS,
  target: 'file-exporting' | 'file-plain' | 'directory' | 'dangling',
): Promise<{ root: string; project: string; fs: IFileSystem; link: string }> {
  const spec = POSITIONS[position];
  const root = await tempDir({ prefix: `evidence-${position}-${target}-` });
  const project = `${root}/project`;
  const moduleDir = `${project}/src/modules/orders`;
  await nodeFs.mkdir(moduleDir, { recursive: true });
  if (position === 'controllers-sub')
    await nodeFs.mkdir(`${moduleDir}/controllers`, { recursive: true });
  const outside = `${root}/outside`;
  await nodeFs.mkdir(outside, { recursive: true });
  const leaf = spec.link.slice(spec.link.lastIndexOf('/') + 1);
  const link = `${moduleDir}/${spec.link}`;
  if (target === 'dangling') {
    await nodeFs.symlink(`${root}/nowhere`, link);
  } else if (target === 'directory') {
    // The outside directory holds the file the position names, exporting the
    // symbol: if the scan followed the link, its answer would differ from the
    // refused one.
    const targetDir = `${outside}/${leaf}`;
    await nodeFs.mkdir(targetDir, { recursive: true });
    await nodeFs.writeFile(`${targetDir}/tracking.controller.ts`, spec.exported);
    await nodeFs.symlink(targetDir, link);
  } else {
    const targetFile = `${outside}/${leaf}.ts`;
    await nodeFs.writeFile(targetFile, target === 'file-exporting' ? spec.exported : PLAIN);
    await nodeFs.symlink(targetFile, link);
  }
  return { root, project, fs: createNodeRuntimeServices().fs!, link };
}

describe('one refusal rule for every piece of module evidence', () => {
  for (const position of Object.keys(POSITIONS) as (keyof typeof POSITIONS)[]) {
    const spec = POSITIONS[position];
    it(`keeps a ${spec.mode} module listed with one E013 when its ${position} evidence is a refused link, identically whatever the link points at`, async () => {
      const answers: unknown[] = [];
      for (const target of ['file-exporting', 'file-plain', 'directory', 'dangling'] as const) {
        const { root, project, fs, link } = await evidenceRowProject(position, target);
        try {
          const readFile = vi.spyOn(fs, 'readFile');

          const scan = await scanModules(fs, project, spec.mode);

          // The link is refused without being read, whatever it points at:
          // the module stays listed (its activation is unknown, not absent),
          // the refused path is one unreadable entry (E013), and there is no
          // missing-index or missing-export finding (E007) for it.
          expect(scan.names, target).toEqual(['orders']);
          expect(scan.indexMissing, target).toEqual([]);
          expect(scan.skipped, target).toEqual([]);
          expect(scan.unreadable, target).toEqual([{ ...spec.refused }]);
          // The LINK path is what an open would follow to the outside target,
          // so no read may name it.
          expect(
            readFile.mock.calls.map(([path]) => path),
            target,
          ).not.toContain(link);

          const diagnosis = await diagnoseProject(
            fs,
            project,
            spec.mode === 'class-based' ? new Set(['decorator-plugin']) : new Set(),
          );
          // One E013 for the refused path: the module scan's refusal and the
          // family walk's refusal of the same link are one fact.
          expect(
            diagnosis.findings.filter((finding) => finding.kind === 'artifact-unreadable'),
            target,
          ).toEqual([{ kind: 'artifact-unreadable', ...spec.refused }]);
          expect(
            diagnosis.findings.some((finding) => finding.kind === 'module-skipped'),
            target,
          ).toBe(false);
          expect(diagnosis.modules, target).toEqual(['orders']);
          // Refused recognition evidence holds the aggregate barrel back from
          // planning and rewriting: setu sync never rewrites
          // src/modules/index.ts around an activation it cannot read.
          expect(diagnosis.managedRenders.has('src/modules/index.ts'), target).toBe(false);
          await expectPlannedBarrelImportsResolve(diagnosis, fs, project);
          answers.push({
            scan: {
              names: scan.names,
              indexMissing: scan.indexMissing,
              skipped: scan.skipped,
              unreadable: scan.unreadable,
              recognitionRefused: scan.recognitionRefused,
            },
            modules: diagnosis.modules,
            findings: diagnosis.findings,
            managed: [...diagnosis.managedRenders.keys()].sort(),
          });
        } finally {
          await nodeFs.rm(root, { recursive: true, force: true });
        }
      }
      // The answer never depends on what the link points at: an outside file
      // that exports the symbol, one that exports nothing, an outside
      // directory and a dangling name read identically.
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[1]).toEqual(answers[2]);
      expect(answers[2]).toEqual(answers[3]);
    });
  }
});

/**
 * The positive rows: the same evidence positions holding regular files, or
 * links to regular files INSIDE the project, recognise and admit the module
 * exactly as before, and the aggregate barrel is planned.
 */
describe('regular evidence at every module position still admits the module', () => {
  const PLAIN_MODULE_REGISTRAR = 'export function registerOrdersModule(): void {}\n';
  const TRACKING_REGISTRAR = 'export function registerTrackingRoutes(): void {}\n';

  /**
   * Builds a project whose named evidence position is a regular file, or a
   * link to a regular file inside the project.
   *
   * @param kind - Which positive case to build
   * @returns The temp root, project dir and filesystem
   */
  async function positiveProject(kind: string): Promise<{
    root: string;
    project: string;
    fs: IFileSystem;
    mode: 'functional' | 'class-based';
    listed: boolean;
  }> {
    const root = await tempDir({ prefix: `evidence-ok-${kind}-` });
    const project = `${root}/project`;
    const moduleDir = `${project}/src/modules/orders`;
    await nodeFs.mkdir(moduleDir, { recursive: true });
    const fs = createNodeRuntimeServices().fs!;
    switch (kind) {
      case 'index-file':
        await nodeFs.writeFile(`${moduleDir}/index.ts`, PLAIN_MODULE_REGISTRAR);
        return { root, project, fs, mode: 'functional', listed: false };
      case 'index-inside-link': {
        // The link's target sits inside the project but outside src/modules,
        // so `shared` is not itself a module candidate and the row isolates
        // the link.
        await nodeFs.mkdir(`${project}/shared`, { recursive: true });
        await nodeFs.writeFile(`${project}/shared/index.ts`, PLAIN_MODULE_REGISTRAR);
        await nodeFs.symlink('../../../shared/index.ts', `${moduleDir}/index.ts`);
        return { root, project, fs, mode: 'functional', listed: false };
      }
      case 'module-file':
        await nodeFs.writeFile(`${moduleDir}/orders.module.ts`, 'export class OrdersModule {}\n');
        return { root, project, fs, mode: 'class-based', listed: false };
      case 'controller-file':
        await nodeFs.writeFile(
          `${moduleDir}/orders.controller.ts`,
          'export function registerOrdersRoutes(): void {}\n',
        );
        return { root, project, fs, mode: 'functional', listed: true };
      case 'controller-inside-link': {
        await nodeFs.mkdir(`${project}/shared`, { recursive: true });
        await nodeFs.writeFile(
          `${project}/shared/orders.controller.ts`,
          'export function registerOrdersRoutes(): void {}\n',
        );
        await nodeFs.symlink(
          '../../../shared/orders.controller.ts',
          `${moduleDir}/orders.controller.ts`,
        );
        return { root, project, fs, mode: 'functional', listed: true };
      }
      case 'token-file':
        await nodeFs.writeFile(`${moduleDir}/orders.token.ts`, 'export const ORDERS = "orders";\n');
        return { root, project, fs, mode: 'functional', listed: true };
      case 'controllers-file':
        await nodeFs.mkdir(`${moduleDir}/controllers`, { recursive: true });
        await nodeFs.writeFile(
          `${moduleDir}/controllers/tracking.controller.ts`,
          TRACKING_REGISTRAR,
        );
        return { root, project, fs, mode: 'functional', listed: true };
      case 'controllers-sub-file':
        await nodeFs.mkdir(`${moduleDir}/controllers/sub`, { recursive: true });
        await nodeFs.writeFile(
          `${moduleDir}/controllers/sub/tracking.controller.ts`,
          TRACKING_REGISTRAR,
        );
        return { root, project, fs, mode: 'functional', listed: true };
      default:
        throw new Error(`unknown positive case ${kind}`);
    }
  }

  for (const kind of [
    'index-file',
    'index-inside-link',
    'module-file',
    'controller-file',
    'controller-inside-link',
    'token-file',
    'controllers-file',
    'controllers-sub-file',
  ]) {
    it(`admits the module and plans the aggregate barrel when ${kind} is ordinary evidence`, async () => {
      const { root, project, fs, mode, listed } = await positiveProject(kind);
      try {
        const scan = await scanModules(fs, project, mode);

        expect(scan.names).toEqual(['orders']);
        expect(scan.unreadable).toBeUndefined();
        expect(scan.recognitionRefused).toBeUndefined();
        // The genuinely missing index is the ordinary E007 candidate, as before.
        expect(scan.indexMissing, kind).toEqual(listed ? ['orders'] : []);

        const diagnosis = await diagnoseProject(
          fs,
          project,
          mode === 'class-based' ? new Set(['decorator-plugin']) : new Set(),
        );
        expect(
          diagnosis.findings.filter((finding) => finding.kind === 'artifact-unreadable'),
          kind,
        ).toEqual([]);
        // Nothing is refused, so the aggregate barrel is planned — and every
        // import it carries points at an index that exists or is planned.
        expect(diagnosis.managedRenders.has('src/modules/index.ts'), kind).toBe(true);
        await expectPlannedBarrelImportsResolve(diagnosis, fs, project);
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    });
  }
});
