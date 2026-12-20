/**
 * `realPath` answers in native form — `C:\proj\src` on Windows — while the
 * CLI's own paths are `/`-separated, so every containment comparison that
 * decides an import resolves normalizes its real-path side first. The
 * filesystem here wraps the real one to answer `realPath` in that Windows form
 * (the temp project appears as `C:\proj`) and to accept it back in every call,
 * the way Windows accepts native paths throughout.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { IFileSystem } from '@setu-ts/common';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { memberPath } from '../../../src/utils/member-path.ts';
import { tempDir } from '../../../../../test/node-helpers.ts';
import { diagnoseProject } from '../../../src/diagnostics/diagnose.ts';

/** The fictional Windows root the wrapped `realPath` reports the project at. */
const WINDOWS_ROOT = 'C:\\proj';

describe('containment comparisons survive native real-path answers', () => {
  it('resolves a valid barrel import and a valid shared import over Windows-shaped paths', async () => {
    const root = await tempDir({ prefix: 'windows-real-path-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/controllers/users`, { recursive: true });
      await nodeFs.mkdir(`${project}/src/shared`, { recursive: true });
      await nodeFs.mkdir(`${project}/app/routes`, { recursive: true });
      // A member-less manifest at the project root, like the E015 probe tests:
      // the workspace search stops here instead of reading up the ancestors.
      await nodeFs.writeFile(
        `${project}/setu.workspace.json`,
        JSON.stringify({ version: 2, name: 'winpath', basePort: 3000, members: [] }),
      );
      await nodeFs.writeFile(
        `${project}/src/controllers/users/index.ts`,
        'export function registerUsersRoutes(): void {}\n',
      );
      await nodeFs.writeFile(
        `${project}/src/controllers/index.ts`,
        "export * from './users/index.ts';\nexport * from './missing/index.ts';\n",
      );
      await nodeFs.writeFile(
        `${project}/src/shared/data.ts`,
        'export const data = { greeting: "hello" } as const;\n',
      );
      await nodeFs.writeFile(
        `${project}/app/routes/home.ts`,
        "import { data } from '../../src/shared/data.ts';\n" +
          "import { nope } from '../../src/shared/nope.ts';\n" +
          'export const loader = () => data;\n',
      );

      const base = createNodeRuntimeServices().fs!;
      // Answers `realPath` as Windows does and accepts the native form back,
      // so every fs method sees the paths the code actually passes it.
      const toWindows = (real: string): string => {
        const normalized = memberPath(real);
        if (normalized === project) return WINDOWS_ROOT;
        if (normalized.startsWith(`${project}/`))
          return `${WINDOWS_ROOT}\\${normalized.slice(project.length + 1).replaceAll('/', '\\')}`;
        return real;
      };
      const toReal = (path: string): string => {
        const normalized = memberPath(path);
        if (normalized === 'C:/proj') return project;
        if (normalized.startsWith('C:/proj/'))
          return `${project}/${normalized.slice('C:/proj/'.length)}`;
        return path;
      };
      const fs: IFileSystem = {
        ...base,
        stat: (path) => base.stat(toReal(path)),
        readdir: (path) => base.readdir(toReal(path)),
        readFile: (path) => base.readFile(toReal(path)),
        realPath: async (path) => toWindows(await base.realPath!(toReal(path))),
      };

      const diagnosis = await diagnoseProject(fs, project, new Set());

      // The valid imports resolve through the verified directories; the one
      // specifier whose file is missing is reported — exactly one E015, never
      // a blanket refusal of the Windows-shaped paths.
      expect(diagnosis.findings.filter((finding) => finding.kind === 'unresolved-import')).toEqual([
        {
          kind: 'unresolved-import',
          path: 'src/controllers/index.ts',
          specifier: './missing/index.ts',
        },
      ]);
      // The page's import of src/shared/data.ts resolves; the missing
      // src/shared/nope.ts is the one unresolved shared import, found at its
      // own line — and no page or shared module is reported unreadable.
      expect(
        diagnosis.findings.filter(
          (finding) =>
            (finding.kind === 'page-kernel-value-import' && finding.reason === 'unresolved') ||
            finding.kind === 'page-unreadable',
        ),
      ).toEqual([
        {
          kind: 'page-kernel-value-import',
          path: 'app/routes/home.ts',
          line: 2,
          specifier: '../../src/shared/nope.ts',
          reason: 'unresolved',
          via: 'app/routes/home.ts',
        },
      ]);
      // The paths resolve, so nothing is refused as unreadable: no artifact or
      // barrel finding rides along with the two answers above.
      expect(
        diagnosis.findings.filter(
          (finding) =>
            finding.kind === 'artifact-unreadable' || finding.kind === 'barrel-unreadable',
        ),
      ).toEqual([]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});
