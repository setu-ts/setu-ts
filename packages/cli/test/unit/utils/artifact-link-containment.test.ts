/**
 * An artifact or module file reached through a committed link that leaves the
 * project is reported unreadable and never read: `setu check` never reads the
 * content of a file outside the project, a link a pull request committed
 * included. A link to a file INSIDE the project is still read.
 *
 * Every outside-link case runs twice — with outside content that exports the
 * symbol and without it — and the two results must be identical: the answer
 * may never depend on content the link places outside the project, and a
 * refused link renders one neutral wording whether it points at a file, a
 * directory or nothing. The spy asserts the LINK path is never opened, because
 * opening the link is exactly how a read would reach the outside target.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../../test/node-helpers.ts';
import { readArtifactNames } from '../../../src/utils/artifact-scanner.ts';
import { walkArtifactFiles } from '../../../src/utils/artifact-walk.ts';
import { FUNCTIONAL_CONTROLLERS_SEAM } from '../../../src/seams/http.ts';
import { createConfigParseBudget } from '../../../src/diagnostics/config-ast.ts';
import { findUnlistedRegistrars } from '../../../src/diagnostics/unlisted-registrars.ts';
import { diagnoseProject } from '../../../src/diagnostics/diagnose.ts';
import { renderCheckFindings } from '../../../src/diagnostics/render.ts';

const REGISTRAR = 'export function registerOrdersRoutes(): void {}\n';
const PLAIN = 'export const unrelated = true;\n';

/** The scan results an answer may depend on, for the content-pair comparison. */
function answerOf(scan: {
  readonly names: readonly string[];
  readonly skipped: readonly unknown[];
  readonly adopted: readonly unknown[];
  readonly manual: readonly unknown[];
  readonly unreadable: readonly unknown[];
}): unknown {
  return {
    names: scan.names,
    skipped: scan.skipped,
    adopted: scan.adopted,
    manual: scan.manual,
    unreadable: scan.unreadable,
  };
}

describe('artifact files behind links that leave the project are never read', () => {
  it('reports a controller file linked outside the project unreadable without reading it', async () => {
    const answers: unknown[] = [];
    for (const outside of [REGISTRAR, PLAIN]) {
      const root = await tempDir({ prefix: 'artifact-link-file-' });
      try {
        const project = `${root}/project`;
        await nodeFs.mkdir(`${project}/src/controllers`, { recursive: true });
        await nodeFs.mkdir(`${root}/outside`, { recursive: true });
        await nodeFs.writeFile(`${root}/outside/orders.controller.ts`, outside);
        const link = `${project}/src/controllers/orders.controller.ts`;
        await nodeFs.symlink(`${root}/outside/orders.controller.ts`, link);
        const fs = createNodeRuntimeServices().fs!;
        const readFile = vi.spyOn(fs, 'readFile');

        const scan = await readArtifactNames(fs, project, FUNCTIONAL_CONTROLLERS_SEAM);

        // The walk refuses the entry instead of handing it to the reader, so
        // the outside file's exports never reach the scan.
        expect(scan.names).toEqual([]);
        expect(scan.unreadable).toEqual([
          { path: 'src/controllers/orders.controller.ts', reason: 'link-refused' },
        ]);
        // The LINK path is what an open would follow to the outside target, so
        // no read may name it — nor may one name the target directly,
        // bypassing the link: every path the scan opens lives in the project.
        expect(readFile.mock.calls.map(([path]) => path)).not.toContain(link);
        expect(readFile.mock.calls.filter(([path]) => path.startsWith(`${root}/outside`))).toEqual(
          [],
        );
        answers.push(answerOf(scan));
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(answers[0]).toEqual(answers[1]);
  });

  it('answers a linked src/controllers/index.ts without reading its outside target', async () => {
    const answers: unknown[] = [];
    for (const outside of [REGISTRAR, PLAIN]) {
      const root = await tempDir({ prefix: 'artifact-link-barrel-' });
      try {
        const project = `${root}/project`;
        await nodeFs.mkdir(`${project}/src/controllers`, { recursive: true });
        await nodeFs.mkdir(`${root}/outside`, { recursive: true });
        await nodeFs.writeFile(`${root}/outside/index.ts`, outside);
        const link = `${project}/src/controllers/index.ts`;
        await nodeFs.symlink(`${root}/outside/index.ts`, link);
        const fs = createNodeRuntimeServices().fs!;
        const readFile = vi.spyOn(fs, 'readFile');

        const scan = await readArtifactNames(fs, project, FUNCTIONAL_CONTROLLERS_SEAM);

        // Both readers refuse: the walk reports the linked entry, and the
        // barrel's own read counts as no evidence — neither opens the target.
        expect(scan.names).toEqual([]);
        expect(scan.unreadable).toEqual([
          { path: 'src/controllers/index.ts', reason: 'link-refused' },
        ]);
        // The LINK path is what an open would follow to the outside target, so
        // no read may name it — nor may one name the target directly,
        // bypassing the link: every path the scan opens lives in the project.
        expect(readFile.mock.calls.map(([path]) => path)).not.toContain(link);
        expect(readFile.mock.calls.filter(([path]) => path.startsWith(`${root}/outside`))).toEqual(
          [],
        );
        answers.push(answerOf(scan));
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(answers[0]).toEqual(answers[1]);
  });

  it('still reads a controller file linked to a file inside the project', async () => {
    const root = await tempDir({ prefix: 'artifact-link-inside-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/controllers`, { recursive: true });
      await nodeFs.mkdir(`${project}/src/other`, { recursive: true });
      await nodeFs.writeFile(`${project}/src/other/orders.controller.ts`, REGISTRAR);
      await nodeFs.symlink(
        `../other/orders.controller.ts`,
        `${project}/src/controllers/orders.controller.ts`,
      );
      const fs = createNodeRuntimeServices().fs!;

      const scan = await readArtifactNames(fs, project, FUNCTIONAL_CONTROLLERS_SEAM);

      // Containment is the only property a read needs: the link's real path
      // stays inside the project, so the artifact is admitted as usual.
      expect(scan.names).toEqual(['orders']);
      expect(scan.unreadable).toEqual([]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('renders every refused link with one neutral wording, whatever the link points at', async () => {
    const root = await tempDir({ prefix: 'artifact-link-render-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/controllers`, { recursive: true });
      await nodeFs.mkdir(`${root}/outside`, { recursive: true });
      await nodeFs.writeFile(`${root}/outside/orders.controller.ts`, REGISTRAR);
      await nodeFs.symlink(
        `${root}/outside/orders.controller.ts`,
        `${project}/src/controllers/orders.controller.ts`,
      );
      const fs = createNodeRuntimeServices().fs!;

      const diagnosis = await diagnoseProject(fs, project, new Set());
      const lines: string[] = [];
      renderCheckFindings(diagnosis.findings, (line) => lines.push(line));
      const printed = lines.join('\n');

      expect(printed).toContain(
        'error setu.E013: Skipped src/controllers/orders.controller.ts: it is a link, so it is not read.',
      );
      expect(printed).toContain(
        'Replace the link with the file or directory it points at, or silence this finding in .setu-ts/check.json.',
      );
      expect(printed).not.toContain('a link places it outside the project');
      expect(printed).not.toContain('Skipped directory src/controllers/orders.controller.ts');
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('gives a backslash-named directory its own refusal, not the link wording', async () => {
    const root = await tempDir({ prefix: 'artifact-backslash-' });
    try {
      const project = `${root}/project`;
      // `\\` is an ordinary filename character on POSIX, so this directory is
      // really there — it is the name, not a link, that the walk refuses.
      const hostile = `${project}/src/controllers/ba\\ck`;
      await nodeFs.mkdir(hostile, { recursive: true });
      await nodeFs.writeFile(`${hostile}/orders.controller.ts`, REGISTRAR);
      const fs = createNodeRuntimeServices().fs!;

      const diagnosis = await diagnoseProject(fs, project, new Set());

      expect(diagnosis.findings).toContainEqual({
        kind: 'artifact-unreadable',
        path: 'src/controllers/ba\\ck',
        reason: 'unsafe-name',
      });
      const lines: string[] = [];
      renderCheckFindings(diagnosis.findings, (line) => lines.push(line));
      const printed = lines.join('\n');
      // The refusal names the hazard — a path that names a different file on
      // each platform — and names no command: `check`, `generate` and `sync`
      // all print this finding.
      expect(printed).toContain('names a different file on each platform');
      expect(printed).not.toContain('it is a link');
      expect(printed).not.toContain('check does not follow');
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a backslash-named entry before anything about it is probed, identically whatever it names', async () => {
    const answers: unknown[] = [];
    for (const shape of ['inside-file', 'outside-file', 'outside-directory', 'dangling'] as const) {
      const root = await tempDir({ prefix: `artifact-backslash-${shape}-` });
      try {
        const project = `${root}/project`;
        await nodeFs.mkdir(`${project}/src/controllers`, { recursive: true });
        const entry = `${project}/src/controllers/a\\b.controller.ts`;
        if (shape === 'inside-file') {
          // `\\` is an ordinary filename character on POSIX, so this file is
          // really there: the name alone is what the walk refuses.
          await nodeFs.writeFile(entry, REGISTRAR);
        } else if (shape === 'outside-file') {
          await nodeFs.mkdir(`${root}/outside`, { recursive: true });
          await nodeFs.writeFile(`${root}/outside/orders.controller.ts`, REGISTRAR);
          await nodeFs.symlink(`${root}/outside/orders.controller.ts`, entry);
        } else if (shape === 'outside-directory') {
          await nodeFs.mkdir(`${root}/outside/dir`, { recursive: true });
          await nodeFs.writeFile(`${root}/outside/dir/orders.controller.ts`, REGISTRAR);
          await nodeFs.symlink(`${root}/outside/dir`, entry);
        } else {
          await nodeFs.symlink(`${root}/nowhere`, entry);
        }
        const fs = createNodeRuntimeServices().fs!;
        const readFile = vi.spyOn(fs, 'readFile');
        const stat = vi.spyOn(fs, 'stat');
        const readdir = vi.spyOn(fs, 'readdir');
        const realPath = vi.spyOn(fs, 'realPath');

        const walk = await walkArtifactFiles(fs, project, 'src/controllers');

        // One answer in every branch — before the stat that would follow a
        // link — so what the name points at can never decide the output.
        expect(walk.files, shape).toEqual([]);
        expect(walk.unreadable, shape).toEqual([
          { path: 'src/controllers/a\\b.controller.ts', reason: 'unsafe-name' },
        ]);
        expect(
          readFile.mock.calls.map(([path]) => path),
          shape,
        ).not.toContain(entry);
        // The name rule fires before anything is probed, so no stat,
        // listing, read or resolution may name the entry or reach below it —
        // whatever it points at. Listing the containing directory is the walk
        // itself; its recorded argument names no such path.
        const probed = [
          ...stat.mock.calls,
          ...readdir.mock.calls,
          ...readFile.mock.calls,
          ...realPath.mock.calls,
        ].map(([path]) => path);
        expect(
          probed.filter((path) => path.includes('a\\b.controller.ts')),
          shape,
        ).toEqual([]);
        answers.push({ files: walk.files, unreadable: walk.unreadable });
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[1]).toEqual(answers[2]);
    expect(answers[2]).toEqual(answers[3]);
  });

  it('answers a link to an outside file, to an outside directory and a dangling one identically', async () => {
    const rendered: string[] = [];
    for (const shape of ['file', 'directory', 'dangling'] as const) {
      const root = await tempDir({ prefix: `artifact-link-shape-${shape}-` });
      try {
        const project = `${root}/project`;
        await nodeFs.mkdir(`${project}/src/controllers`, { recursive: true });
        const link = `${project}/src/controllers/orders.controller.ts`;
        if (shape === 'file') {
          await nodeFs.mkdir(`${root}/outside`, { recursive: true });
          await nodeFs.writeFile(`${root}/outside/orders.controller.ts`, REGISTRAR);
          await nodeFs.symlink(`${root}/outside/orders.controller.ts`, link);
        } else if (shape === 'directory') {
          // The outside directory holds a route file: if the walk followed the
          // link or its wording said what the target is, this case would
          // render differently from the other two.
          await nodeFs.mkdir(`${root}/outside/nested`, { recursive: true });
          await nodeFs.writeFile(`${root}/outside/nested/orders.controller.ts`, REGISTRAR);
          await nodeFs.symlink(`${root}/outside/nested`, link);
        } else {
          await nodeFs.symlink(`${root}/nowhere`, link);
        }
        const fs = createNodeRuntimeServices().fs!;
        const readFile = vi.spyOn(fs, 'readFile');

        const diagnosis = await diagnoseProject(fs, project, new Set());
        const lines: string[] = [];
        renderCheckFindings(diagnosis.findings, (line) => lines.push(line));
        const printed = lines.join('\n');
        expect(printed, shape).toContain('it is a link, so it is not read');
        // The link path is what an open would follow: no read may name it —
        // nor the target it points at, for any of the three shapes.
        expect(
          readFile.mock.calls.map(([path]) => path),
          shape,
        ).not.toContain(link);
        expect(
          readFile.mock.calls.filter(
            ([path]) => path.startsWith(`${root}/outside`) || path.startsWith(`${root}/nowhere`),
          ),
          shape,
        ).toEqual([]);
        rendered.push(printed);
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(rendered[0]).toEqual(rendered[1]);
    expect(rendered[1]).toEqual(rendered[2]);
  });

  it('answers a link at the scan-depth limit identically whatever it points at', async () => {
    const answers: unknown[] = [];
    for (const shape of ['file', 'directory', 'dangling'] as const) {
      const root = await tempDir({ prefix: `artifact-link-depth-${shape}-` });
      try {
        const project = `${root}/project`;
        // `h` sits at the walk's depth of eight, so `linked` below it is the
        // first level the depth limit refuses.
        const deep = `${project}/src/controllers/a/b/c/d/e/f/g/h`;
        await nodeFs.mkdir(deep, { recursive: true });
        const link = `${deep}/linked`;
        if (shape === 'file') {
          await nodeFs.mkdir(`${root}/outside`, { recursive: true });
          await nodeFs.writeFile(`${root}/outside/orders.controller.ts`, REGISTRAR);
          await nodeFs.symlink(`${root}/outside/orders.controller.ts`, link);
        } else if (shape === 'directory') {
          await nodeFs.mkdir(`${root}/outside/nested`, { recursive: true });
          await nodeFs.writeFile(`${root}/outside/nested/orders.controller.ts`, REGISTRAR);
          await nodeFs.symlink(`${root}/outside/nested`, link);
        } else {
          await nodeFs.symlink(`${root}/nowhere`, link);
        }
        const fs = createNodeRuntimeServices().fs!;

        const walk = await walkArtifactFiles(fs, project, 'src/controllers');

        // The link is decided before the depth limit: one neutral refusal for
        // every shape, never a depth answer for one target and a link answer
        // for another — that difference would say what the target is.
        expect(walk.files, shape).toEqual([]);
        expect(walk.unreadable, shape).toEqual([
          { path: 'src/controllers/a/b/c/d/e/f/g/h/linked', reason: 'link-refused' },
        ]);
        answers.push({ files: walk.files, unreadable: walk.unreadable });
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[1]).toEqual(answers[2]);
  });

  it('reports a linked CLI-owned barrel once, as setu.E004, not also as setu.E013', async () => {
    const root = await tempDir({ prefix: 'artifact-link-barrel-once-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/controllers`, { recursive: true });
      await nodeFs.mkdir(`${root}/outside`, { recursive: true });
      await nodeFs.writeFile(`${root}/outside/index.ts`, REGISTRAR);
      await nodeFs.symlink(`${root}/outside/index.ts`, `${project}/src/controllers/index.ts`);
      const fs = createNodeRuntimeServices().fs!;

      const diagnosis = await diagnoseProject(fs, project, new Set());

      // One finding names the path, and it is the E004: everything the
      // diagnosis says about `src/controllers/index.ts` — by artifact path or
      // by barrel — is exactly the barrel finding, with no E013 beside it.
      expect(
        diagnosis.findings.filter(
          (finding) =>
            (finding.kind === 'artifact-unreadable' || finding.kind === 'barrel-unreadable') &&
            (finding.kind === 'artifact-unreadable'
              ? finding.path === 'src/controllers/index.ts'
              : finding.barrel === 'src/controllers/index.ts'),
        ),
      ).toEqual([
        { kind: 'barrel-unreadable', barrel: 'src/controllers/index.ts', reason: 'symbolic-link' },
      ]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('W005 never learns what a directory a link places outside the project holds', () => {
  it('answers a linked src/controllers identically whether it is empty, holds a.txt, a route file or nothing', async () => {
    const rendered: string[] = [];
    for (const holds of ['empty', 'text', 'code', 'dangling'] as const) {
      const root = await tempDir({ prefix: `unlisted-link-${holds}-` });
      try {
        const project = `${root}/project`;
        await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
        await nodeFs.writeFile(
          `${project}/src/modules/orders/extra.ts`,
          'export function registerExtraRoutes(): void {}\n',
        );
        // `src/controllers` itself is the link, so the whole directory scan
        // starts outside the project.
        const link = `${project}/src/controllers`;
        if (holds === 'dangling') {
          await nodeFs.symlink(`${root}/nowhere`, link);
        } else {
          const outside = `${root}/outside`;
          await nodeFs.mkdir(outside, { recursive: true });
          // The `.ts` case is the dangerous one: a listed route file would
          // suppress W005 where an empty directory would not, so it must be
          // refused exactly like the others.
          if (holds === 'text') await nodeFs.writeFile(`${outside}/a.txt`, 'notes\n');
          if (holds === 'code')
            await nodeFs.writeFile(`${outside}/orders.controller.ts`, REGISTRAR);
          await nodeFs.symlink(outside, link);
        }
        const fs = createNodeRuntimeServices().fs!;
        const readdir = vi.spyOn(fs, 'readdir');

        const findings = await findUnlistedRegistrars(
          fs,
          project,
          ['orders'],
          [],
          createConfigParseBudget(),
          '',
        );

        // Refused before the listing, so no scenario can see the directory's
        // contents: the scan reports nothing at all, identically.
        expect(findings, holds).toEqual([]);
        // No listing may name the link — nor the directory it points at,
        // bypassing the link: every path the scan lists lives in the project.
        expect(
          readdir.mock.calls.map(([path]) => path),
          holds,
        ).not.toContain(link);
        expect(
          readdir.mock.calls.filter(
            ([path]) => path.startsWith(`${root}/outside`) || path.startsWith(`${root}/nowhere`),
          ),
          holds,
        ).toEqual([]);
        const lines: string[] = [];
        renderCheckFindings(findings, (line) => lines.push(line));
        rendered.push(lines.join('\n'));
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(rendered[0]).toEqual(rendered[1]);
    expect(rendered[1]).toEqual(rendered[2]);
    expect(rendered[2]).toEqual(rendered[3]);
    // The control: without the link the module's own registrar is still judged.
    const root = await tempDir({ prefix: 'unlisted-link-control-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
      await nodeFs.writeFile(
        `${project}/src/modules/orders/extra.ts`,
        'export function registerExtraRoutes(): void {}\n',
      );
      const fs = createNodeRuntimeServices().fs!;
      expect(
        await findUnlistedRegistrars(fs, project, ['orders'], [], createConfigParseBudget(), ''),
      ).toEqual([
        {
          kind: 'artifact-unlisted',
          path: 'src/modules/orders/extra.ts',
          missing: [],
          reason: 'unlisted-registrar',
          registrars: ['registerExtraRoutes'],
        },
      ]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('a module file a link places outside the project stays listed', () => {
  for (const mode of ['functional', 'class-based'] as const) {
    const file = mode === 'functional' ? 'index.ts' : 'orders.module.ts';
    it(`keeps a ${mode} module listed and reports one setu.E013 when its ${file} is linked outside`, async () => {
      const exports_ =
        mode === 'functional'
          ? 'export function registerOrdersModule(): void {}\n'
          : 'export class OrdersModule {}\n';
      const answers: unknown[] = [];
      for (const outside of [exports_, PLAIN]) {
        const root = await tempDir({ prefix: `module-link-${mode}-` });
        try {
          const project = `${root}/project`;
          await nodeFs.mkdir(`${project}/src/modules/orders`, { recursive: true });
          await nodeFs.mkdir(`${root}/outside`, { recursive: true });
          const target = `${root}/outside/${file}`;
          await nodeFs.writeFile(target, outside);
          await nodeFs.writeFile(
            `${project}/src/modules/orders/orders.controller.ts`,
            mode === 'functional'
              ? 'export function registerOrdersRoutes(): void {}\n'
              : 'export class OrdersController {}\n',
          );
          const link = `${project}/src/modules/orders/${file}`;
          await nodeFs.symlink(target, link);
          const fs = createNodeRuntimeServices().fs!;
          const readFile = vi.spyOn(fs, 'readFile');

          const diagnosis = await diagnoseProject(
            fs,
            project,
            mode === 'class-based' ? new Set(['decorator-plugin']) : new Set(),
          );
          const lines: string[] = [];
          renderCheckFindings(diagnosis.findings, (line) => lines.push(line));
          const printed = lines.join('\n');

          // Exactly one finding names the linked file, and it is this E013:
          // no E007, and no E004 beside it for the same path.
          expect(
            diagnosis.findings.filter(
              (finding) =>
                (finding.kind === 'artifact-unreadable' || finding.kind === 'barrel-unreadable') &&
                (finding.kind === 'artifact-unreadable'
                  ? finding.path === `src/modules/orders/${file}`
                  : finding.barrel === `src/modules/orders/${file}`),
            ),
            printed,
          ).toEqual([
            {
              kind: 'artifact-unreadable',
              path: `src/modules/orders/${file}`,
              reason: 'outside-link',
            },
          ]);
          expect(printed).not.toContain('setu.E007');
          expect(printed).toContain('does not resolve to a file inside the project');
          // Activation is unknown, not absent: the module stays listed.
          expect(diagnosis.modules, outside).toEqual(['orders']);
          // The aggregate barrel is held back from planning and rewriting.
          expect(diagnosis.managedRenders.has('src/modules/index.ts'), printed).toBe(false);
          // The LINK path is what an open would follow; no read may name it —
          // nor the target it points at, bypassing the link.
          expect(readFile.mock.calls.map(([path]) => path)).not.toContain(link);
          expect(
            readFile.mock.calls.filter(([path]) => path.startsWith(`${root}/outside`)),
          ).toEqual([]);
          answers.push({
            modules: diagnosis.modules,
            managed: [...diagnosis.managedRenders.keys()].sort(),
            findings: diagnosis.findings,
          });
        } finally {
          await nodeFs.rm(root, { recursive: true, force: true });
        }
      }
      // The answer never depends on what the outside file exports.
      expect(answers[0]).toEqual(answers[1]);
    });
  }
});
