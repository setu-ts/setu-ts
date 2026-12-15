import { readFile, readdir } from 'node:fs/promises';
import ts from 'typescript';
import { expect, it } from 'vitest';
import {
  cliCheckCommand,
  cliCommand,
  cliInvocation,
  projectFiles,
  resolveHost,
} from '../../src/templates/project-files.ts';
import { DENO_CLI_IMPORTS } from '../../src/templates/root-settings.ts';
import { exactFrameworkSpecifier } from '../../src/templates/framework-specifier.ts';
import { PROTO_TASK_COMMAND, protoToolchainFiles } from '../../src/workspace/proto-toolchain.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { REST_TEMPLATE } from '../../src/templates/rest.ts';
import { planViewSetup } from '../../src/commands/add-view.ts';

it('M2 X87-4 matches every Deno npm command including arrays and checks emitted tools', async () => {
  const commands: string[] = [];
  const walk = async (dir: URL): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const source = ts.createSourceFile(
        path.pathname,
        await readFile(path, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      const inspect = (node: ts.Node): void => {
        if (
          ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)
        ) {
          commands.push(
            // The whole npm specifier, up to the next space or quote: a record
            // truncated at `npm:` would exempt ANY npm tool from the lock rule.
            ...[...node.text.matchAll(/deno run[^\n'"`]*?npm:[^\s'"`]*/g)].map((match) => match[0]),
          );
          commands.push(
            ...[
              ...node.text.matchAll(
                /\[\s*['"]deno['"]\s*,\s*['"]run['"][^\]]*['"]npm:[^'"]*['"][^\]]*\]/g,
              ),
            ].map((match) => match[0]),
          );
        }
        if (ts.isArrayLiteralExpression(node)) {
          const parts = node.elements.filter(ts.isStringLiteral).map((element) => element.text);
          if (
            parts[0] === 'deno' &&
            parts[1] === 'run' &&
            parts.some((part) => part.startsWith('npm:'))
          )
            commands.push(parts.join(' '));
        }
        ts.forEachChild(node, inspect);
      };
      inspect(source);
    }
  };
  await walk(new URL('../../src/', import.meta.url));
  // Floor is the number of commands this source walk found when this regression was added.
  expect(commands.length).toBeGreaterThanOrEqual(5);
  // D6 runs the check locked, on purpose: its CLI resolves through deno.json's
  // exact `npm:@setu-ts/cli` pin (asserted below), so a locked run cannot drift,
  // and the one-day cooldown covers it. The exemption is EXACT equality with
  // the check command, or that command followed by a space (the array-literal
  // walk records the trailing arguments): a locked run of any OTHER specifier —
  // a range like `npm:@setu-ts/cli@^0.13.0`, which bypasses the pin, or a
  // differently named package — stays a finding.
  const lockedCheckCommand =
    'deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli';
  const exempted = (command: string): boolean =>
    command === lockedCheckCommand || command.startsWith(`${lockedCheckCommand} `);
  expect(
    commands.filter((command) => !command.includes('--no-lock') && !exempted(command)),
  ).toEqual([]);
  expect(commands.some(exempted)).toBe(true);
  expect(cliCommand('deno', 'check')).toContain('--no-lock');
  expect(cliInvocation('deno')).toContain('--no-lock');
  expect(cliCheckCommand('deno')).toBe(
    'deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check',
  );
  // The locked check resolves the CLI through deno.json's exact pin, in both
  // key forms it is written, never a range.
  expect(DENO_CLI_IMPORTS).toEqual({
    '@setu-ts/cli': exactFrameworkSpecifier('cli'),
    'npm:@setu-ts/cli': exactFrameworkSpecifier('cli'),
  });
  expect(exactFrameworkSpecifier('cli')).toMatch(/^npm:@setu-ts\/cli@\d+\.\d+\.\d+$/);
  expect(PROTO_TASK_COMMAND).toMatch(/deno run .*--no-lock .*npm:@bufbuild\/buf/);
  const buf = protoToolchainFiles('shop').find((file) => file.path === 'buf.gen.yaml')!.contents;
  expect(buf).toContain(
    "local: ['deno', 'run', '-A', '--no-lock', 'npm:@bufbuild/protoc-gen-es@2.7.0']",
  );
  // The frontend build fetches nothing: it runs the bin of the project's installed copy, locked by
  // package.json and deno.lock, so it cannot add entries to the lock (M140c).
  expect(FULL_STACK_TEMPLATE.manifest!.npmBuild!.denoCommand).toBe('react-router build');
  const existing = new Map(
    projectFiles('shop', 'deno', resolveHost(REST_TEMPLATE, 'deno')).map((file) => [
      file.path,
      file.contents,
    ]),
  );
  const view = planViewSetup({
    runtime: 'deno',
    existing,
    viewPluginRegistered: true,
    wireStatic: (source) => source,
    controllerDir: 'src/controllers',
    registration: { path: 'src/controllers/index.ts', contents: '' },
  });
  const manifest = JSON.parse(
    view.manifestEdits.find((file) => file.path === 'deno.json')!.contents,
  );
  expect(manifest.tasks.css).toMatch(/deno run .*--no-lock .*npm:@tailwindcss\/cli/);
});
