/**
 * Unit tests for the pre-E8 layout notice.
 *
 * Found by review, not by a gate. E8 is a breaking layout change, and the case
 * that matters is not a fresh scaffold but a project that already has
 * `src/routes/` — which every other check here is blind to, because the artifact
 * scanner reads `src/controllers/` and never looks at the old directory.
 *
 * @module
 */

import * as nodeFs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { tempDir } from '../../../../../test/node-helpers.ts';
import { diagnoseProject } from '../../../src/diagnostics/diagnose.ts';
import {
  LEGACY_HTTP_DIR,
  legacyLayoutNotice,
  legacyRegistrarNotice,
  readLegacyHttpFiles,
} from '../../../src/utils/legacy-layout.ts';

describe('readLegacyHttpFiles', () => {
  it('lists the TypeScript files an un-migrated project left behind', async () => {
    const fs = createFakeFs({
      '/app/src/routes/index.ts': 'export {};',
      '/app/src/routes/orders.routes.ts': 'export {};',
    });

    expect(await readLegacyHttpFiles(fs, '/app')).toEqual(['index.ts', 'orders.routes.ts']);
  });

  it('lists the same files on a filesystem without realPath, with no containment to verify', async () => {
    const fs = createFakeFs({
      '/app/src/routes/index.ts': 'export {};',
      '/app/src/routes/orders.routes.ts': 'export {};',
    });
    delete (fs as { realPath?: unknown }).realPath;

    expect(await readLegacyHttpFiles(fs, '/app')).toEqual(['index.ts', 'orders.routes.ts']);
  });

  it('reports nothing when the directory is absent', async () => {
    // The normal case: every project scaffolded since E8. A notice here would
    // fire on every generate in every healthy project.
    expect(await readLegacyHttpFiles(createFakeFs({}), '/app')).toEqual([]);
  });

  it('ignores non-TypeScript files', async () => {
    // A stray `.md` or an editor backup is not an unmigrated route module, and
    // reporting one would send the developer looking for work that is not there.
    const fs = createFakeFs({
      '/app/src/routes/NOTES.md': '#',
      '/app/src/routes/orders.routes.ts': 'export {};',
    });

    expect(await readLegacyHttpFiles(fs, '/app')).toEqual(['orders.routes.ts']);
  });

  it('sorts, so the notice does not reorder between runs', async () => {
    const fs = createFakeFs({
      '/app/src/routes/zeta.routes.ts': 'export {};',
      '/app/src/routes/alpha.routes.ts': 'export {};',
    });

    expect(await readLegacyHttpFiles(fs, '/app')).toEqual(['alpha.routes.ts', 'zeta.routes.ts']);
  });
});

describe('readLegacyHttpFiles through links', () => {
  it('lists nothing when src/routes is a link to an outside directory, whatever it holds', async () => {
    const seen: string[][] = [];
    const printed: string[] = [];
    for (const files of [['a.ts'], []]) {
      const root = await tempDir({ prefix: 'legacy-link-' });
      try {
        const project = `${root}/project`;
        await nodeFs.mkdir(`${project}/src`, { recursive: true });
        await nodeFs.mkdir(`${root}/outside/routes`, { recursive: true });
        for (const file of files)
          await nodeFs.writeFile(`${root}/outside/routes/${file}`, 'export {};\n');
        await nodeFs.symlink(`${root}/outside/routes`, `${project}/src/routes`);
        const fs = createNodeRuntimeServices().fs!;

        const listed = await readLegacyHttpFiles(fs, project);

        // An outside directory is refused before the listing, so a link that
        // resolves to a directory holding files and an empty one answer the
        // same, and no outside name can reach the E010 notice.
        expect(listed).toEqual([]);
        seen.push([...listed]);
        const diagnosis = await diagnoseProject(fs, project, new Set());
        expect(diagnosis.findings.some((finding) => finding.kind === 'legacy-layout')).toBe(false);
        printed.push(JSON.stringify(diagnosis.findings));
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(printed[0]).toEqual(printed[1]);
  });

  it('still lists an ordinary src/routes directory on a real filesystem', async () => {
    const root = await tempDir({ prefix: 'legacy-real-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/src/routes`, { recursive: true });
      await nodeFs.writeFile(`${project}/src/routes/orders.routes.ts`, 'export {};\n');
      const fs = createNodeRuntimeServices().fs!;

      // The containment check passes for a real directory inside the project,
      // so the un-migrated layout is still reported.
      expect(await readLegacyHttpFiles(fs, project)).toEqual(['orders.routes.ts']);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('legacyLayoutNotice', () => {
  it('says nothing when there is nothing to migrate', () => {
    expect(legacyLayoutNotice([])).toEqual([]);
  });

  it('names the files, the consequence, and the three steps that fix it', () => {
    // The consequence is the part that matters. Measured against a real scaffold:
    // `setu g route billing` printed two `created` lines and exited 0, leaving a
    // new `src/controllers/index.ts` that nothing imports beside the developer's
    // still-wired `src/routes/index.ts` — so the route was generated, reported as
    // created, and unreachable. A notice naming only the directory would not tell
    // the developer their new code does nothing.
    const lines = legacyLayoutNotice(['index.ts', 'orders.routes.ts']).join('\n');

    expect(lines).toContain(LEGACY_HTTP_DIR);
    expect(lines).toContain('orders.routes.ts');
    expect(lines).toContain('unreachable');
    expect(lines).toContain('src/controllers/index.ts');
    expect(lines).toContain('setu.config.ts');
  });

  it('reports the count so a large directory is not truncated silently', () => {
    expect(legacyLayoutNotice(['a.ts', 'b.ts', 'c.ts'])[0]).toContain('3 file(s)');
  });
});

describe('legacyRegistrarNotice', () => {
  it('reports a config that still calls the registrar with only a router', () => {
    // The parameter is optional so such a project keeps COMPILING, which is
    // exactly why nothing else reports it — a generated SSE controller resolves
    // its capability from that registry and throws at startup instead.
    const notice = legacyRegistrarNotice('registerGeneratedRoutes(app.router);');
    expect(notice.length).toBeGreaterThan(0);
    expect(notice[0]).toContain('without the service registry');
    expect(notice.join('\n')).toContain('registerGeneratedRoutes(app.router, app.services)');
  });

  it('says nothing about a config already passing the registry', () => {
    expect(legacyRegistrarNotice('registerGeneratedRoutes(app.router, app.services);')).toEqual([]);
  });

  it('says nothing when the project does not call the registrar at all', () => {
    expect(legacyRegistrarNotice('export function createApp() {}')).toEqual([]);
  });
});
