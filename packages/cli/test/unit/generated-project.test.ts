import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import {
  REPO_ROOT,
  useWorkspacePackages,
  workspaceEntrypoint,
  quoteTaskPath,
} from '../fixtures/generated-project.ts';

it('repoints the generated CLI executable pin and keeps project-local imports', async () => {
  const scratch = `${REPO_ROOT}/.tmp`;
  await mkdir(scratch, { recursive: true });
  const project = await mkdtemp(`${scratch}/generated-project-`);
  try {
    const manifestPath = `${project}/deno.json`;
    const pin = 'npm:@setu-ts/cli@0.0.1';
    const tasks = {
      check: 'deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check',
      build: `deno run -A --no-lock npm:@setu-ts/cli@^${pin.slice('npm:@setu-ts/cli@'.length)} workspace build`,
      deploy: `deno run -A --no-lock npm:@setu-ts/cli@^${pin.slice('npm:@setu-ts/cli@'.length)} workspace deploy`,
      custom: 'deno run -A tools/deploy.ts',
    };
    await writeFile(
      manifestPath,
      JSON.stringify({
        imports: { 'npm:@setu-ts/cli': pin, '@setu-ts/cli': pin, '~/': './app/' },
        tasks,
      }),
    );

    await useWorkspacePackages(project);

    const source = await readFile(manifestPath, 'utf8');
    expect(JSON.parse(source)).toMatchObject({
      imports: {
        'npm:@setu-ts/cli': `${REPO_ROOT}/packages/cli/src/bin.ts`,
        '@setu-ts/cli': workspaceEntrypoint('cli'),
        '~/': './app/',
      },
      tasks: {
        ...tasks,
        build: `deno run --config deno.json -A --no-lock '${REPO_ROOT}/packages/cli/src/bin.ts' workspace build`,
        deploy: `deno run --config deno.json -A --no-lock '${REPO_ROOT}/packages/cli/src/bin.ts' workspace deploy`,
      },
    });
    expect(source.endsWith('\n')).toBe(true);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

it('single-quotes a task path literally and refuses one with a single quote', () => {
  expect(quoteTaskPath('/work/setu ts/$HOME/bin.ts')).toBe("'/work/setu ts/$HOME/bin.ts'");
  expect(() => quoteTaskPath("/work/o'brien/bin.ts")).toThrow(
    "The task shell cannot quote a path containing a single quote: /work/o'brien/bin.ts",
  );
});
