/**
 * `setu types` in generated projects, run with each project's own installed CLI and scripts.
 *
 * @module
 */
import * as fs from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../test/node-helpers.ts';
import { runCli } from '../../src/cli.ts';
import { createCommandRunner } from '../../src/utils/run-command.ts';
import {
  type CommandResult,
  type RegistryOverlay,
  runIn,
  startOverlay,
} from '../fixtures/node-project.ts';

const runtime = createNodeRuntimeServices();
let overlay: RegistryOverlay;
beforeAll(async () => {
  overlay = await startOverlay();
}, 900_000);
afterAll(async () => {
  await overlay?.close();
});

type Runtime = 'node' | 'bun' | 'deno' | 'cloudflare-workers';

/** Runs one of the project's own scripts with its own package manager. */
const script = (dir: string, target: Runtime, name: string): Promise<CommandResult> =>
  target === 'deno'
    ? runIn(dir, 'deno', ['task', name], overlay)
    : runIn(dir, target === 'bun' ? 'bun' : 'npm', ['run', name], overlay);

/** Scaffolds and installs a project, then registers one named route in its configuration. */
async function project(template: string, target: Runtime): Promise<string> {
  const root = await tempDir({ prefix: `setu-types-${template}-${target}-` });
  const output: string[] = [];
  const code = await runCli(['new', 'shop', '--template', template, '--runtime', target], {
    fs: runtime.fs!,
    cwd: root,
    now: () => runtime.now(),
    log: (line) => output.push(line),
    error: (line) => output.push(line),
    runCommand: createCommandRunner(),
  });
  expect(code, output.join('\n')).toBe(0);
  const dir = `${root}/shop`;
  const installed = await runIn(
    dir,
    target === 'deno' || target === 'bun' ? target : 'npm',
    ['install'],
    overlay,
  );
  expect(installed.code, installed.output).toBe(0);
  const configPath = `${dir}/setu.config.ts`;
  const config = await fs.readFile(configPath, 'utf8');
  expect(config).toContain('return app;');
  await fs.writeFile(
    configPath,
    config.replace(
      'return app;',
      "app.router.get('/todos/:id', {\n    name: 'todos.show',\n    handler: (ctx) => ctx.response.json({ id: ctx.params.id }),\n  });\n\n  return app;",
    ),
  );
  if (target === 'deno') {
    // Loading pino through the CLI is what once failed on Deno.
    expect(await fs.readFile(`${dir}/deno.json`, 'utf8')).toContain('"pino"');
    // `deno check` follows imports, and nothing else in the project imports the probe.
    const main = await fs.readFile(`${dir}/main.ts`, 'utf8');
    await fs.writeFile(`${dir}/main.ts`, `${main}import './src/links.ts';\n`);
  }
  return dir;
}

/** The project's own installed CLI; a Deno project runs it as its generated tasks do. */
const setu = (dir: string, target: Runtime, ...args: string[]): Promise<CommandResult> =>
  target === 'deno'
    ? runIn(dir, 'deno', ['run', '-A', '--no-lock', 'npm:@setu-ts/cli', ...args], overlay)
    : runIn(dir, 'setu', args);

async function passes(dir: string, target: Runtime, ...scripts: string[]): Promise<void> {
  for (const name of scripts) {
    const result = await script(dir, target, name);
    expect(result.code, `${name}\n${result.output}`).toBe(0);
  }
}

/** Every wrong call the generated names must refuse, one per line. */
const WRONG = [
  "urls.urlFor('todos.shwo', { id: '1' });",
  "urls.urlFor('todos.show');",
  "urls.urlFor('todos.show', { idd: '1' });",
  "urls.methodFor('todos.shwo');",
];
const probe = (lines: readonly string[]): string =>
  `import type { IRouteUrls } from '@setu-ts/common';\n\nexport function links(urls: IRouteUrls): void {\n  urls.urlFor('todos.show', { id: '1' });\n${lines.map((line) => `  ${line}\n`).join('')}}\n`;

for (const [template, target] of [
  ['rest', 'node'],
  ['full-stack', 'node'],
  ['rest', 'bun'],
  ['rest', 'deno'],
  ['rest', 'cloudflare-workers'],
] as const) {
  it(
    `${template} on ${target}: the names are generated, pass the project's gates, and refuse a wrong call`,
    { timeout: 900_000 },
    async () => {
      const dir = await project(template, target);
      // A full-stack configuration loads the built pages.
      if (template === 'full-stack') await passes(dir, target, 'build');
      await fs.writeFile(`${dir}/src/links.ts`, probe(WRONG));
      await passes(dir, target, 'check');

      const missing = await setu(dir, target, 'types', '--check');
      expect(missing.code, missing.output).toBe(1);
      expect(missing.output).toContain('does not exist; run `setu types`');
      const generated = await setu(dir, target, 'types');
      expect(generated.code, generated.output).toBe(0);
      expect(await fs.readFile(`${dir}/src/setu-types.ts`, 'utf8')).toMatch(
        /interface AppRoutes \{\s+['"]todos\.show['"]: ['"]\/todos\/:id['"];\s+\}/,
      );

      if (target === 'deno') {
        // Deno reads the file only when deno.json lists it, which the command asks for.
        const line = /"types": (\[.*\])/.exec(generated.output)?.[1];
        expect(line, generated.output).toBe('["./src/setu-types.ts"]');
        const unlisted = await setu(dir, target, 'types', '--check');
        expect(unlisted.code, unlisted.output).toBe(1);
        expect(unlisted.output).toContain(line!);
        await passes(dir, target, 'check');
        const manifest = JSON.parse(await fs.readFile(`${dir}/deno.json`, 'utf8'));
        manifest.compilerOptions = { ...manifest.compilerOptions, types: JSON.parse(line!) };
        await fs.writeFile(`${dir}/deno.json`, `${JSON.stringify(manifest, null, 2)}\n`);
      }

      const refused = await script(dir, target, 'check');
      expect(refused.code, refused.output).not.toBe(0);
      const errors = stripVTControlCharacters(refused.output);
      for (const [index] of WRONG.entries()) {
        // The probe's first call is on line 4, and it is right.
        expect(errors).toMatch(new RegExp(`src/links\\.ts[(:]${index + 5}[,:]`));
      }
      expect(errors).not.toMatch(/src\/links\.ts[(:]4[,:]/);

      await fs.writeFile(`${dir}/src/links.ts`, probe([]));
      await passes(dir, target, 'check');
      if (target === 'deno') {
        for (const args of [
          ['fmt', '--check', 'src/setu-types.ts'],
          ['lint', 'src'],
        ]) {
          const result = await runIn(dir, 'deno', args, overlay);
          expect(result.code, `${args[0]}\n${result.output}`).toBe(0);
        }
      } else {
        await passes(dir, target, 'lint', 'format:check');
      }
      const current = await setu(dir, target, 'types', '--check');
      expect(current.code, current.output).toBe(0);
    },
  );
}
