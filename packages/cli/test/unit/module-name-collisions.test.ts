/**
 * Every ordinary name generates a module that compiles.
 *
 * The names are not a hand-written list. For each style the sweep renders one
 * neutral module, reads which identifiers are derived from its name
 * (`create<Name>`, `<Name>Params`, …) and which are the template's own, and
 * then uses as a module name every noun that would make the first equal the
 * second. A new import or constant in a template joins the sweep by itself.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { generateModule } from '../../src/schematics/module.ts';
import type { GeneratedFile } from '../../src/utils/file-writer.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { runCli } from '../../src/cli.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

interface IDiagnostic {
  readonly path: string;
  readonly code: number;
  readonly message: string;
}

type Generate = (name: string, modules?: readonly string[]) => readonly GeneratedFile[];

const generator =
  (plugins: readonly string[], page = false): Generate =>
  (name, modules = []) =>
    generateModule(deriveNames(name), {
      runtime: 'node',
      plugins: new Set(plugins),
      modules,
      ...(page ? { page: true, api: true } : {}),
    });

const REST = ['exceptions', 'openapi-plugin'];
const STYLES: Readonly<Record<string, Generate>> = {
  'functional with validation': generator([...REST, 'validation-plugin']),
  'functional without validation': generator([]),
  'class-based with validation': generator([...REST, 'validation-plugin', 'decorator-plugin']),
  'class-based without validation': generator(['decorator-plugin']),
  'full-stack page and API': generator([...REST, 'react-router-plugin'], true),
};

/** Nouns the findings and reviews reported, whatever the templates hold today. */
const REPORTED = [
  'form',
  'card',
  'card-content',
  'query',
  'body',
  'request',
  'params',
  'api',
  'validate',
  'partial',
  'promise',
  'map',
  'x',
  'v2',
  'order-lines',
];

const NEUTRAL = 'zqx';

/** Every identifier one file names, comments and strings left out. */
function identifiersOf(file: GeneratedFile): readonly string[] {
  const kind = file.path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file.path, file.contents, ts.ScriptTarget.ESNext, false, kind);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The module names that make a derived identifier equal one of the template's own. */
function collidingNames(generate: Generate): readonly string[] {
  const identifiers = new Set(
    generate(NEUTRAL)
      .filter((file) => file.path.startsWith('src/modules/') || file.path.startsWith('app/'))
      .flatMap(identifiersOf),
  );
  const derived = [...identifiers].flatMap((name) => {
    const at = name.toLowerCase().indexOf(NEUTRAL);
    return at < 0 ? [] : [{ before: name.slice(0, at), after: name.slice(at + NEUTRAL.length) }];
  });
  const own = [...identifiers].filter((name) => !name.toLowerCase().includes(NEUTRAL));
  const nouns = new Set<string>();
  for (const { before, after } of derived) {
    for (const name of own) {
      if (name.length <= before.length + after.length) continue;
      if (!name.startsWith(before) || !name.endsWith(after)) continue;
      const middle = name.slice(before.length, name.length - after.length);
      const noun = middle.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
      const names = deriveNames(noun);
      // Only a name that really derives to the template's identifier counts.
      if ([names.pascal, names.camel, names.screaming].includes(middle)) nouns.add(names.kebab);
    }
  }
  return [...nouns].sort();
}

/** Compiles every named module of one style as one project. */
function compile(generate: Generate, names: readonly string[]): readonly IDiagnostic[] {
  const files = new Map<string, GeneratedFile>();
  for (const name of names) for (const file of generate(name, names)) files.set(file.path, file);
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../fixtures/module-names-compiler.ts', import.meta.url))],
    {
      input: JSON.stringify([...files.values()]),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 170_000,
    },
  );
  expect(result.status, `${result.error?.message ?? ''}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as readonly IDiagnostic[];
}

describe('module names that meet a template identifier', () => {
  it('finds the reported names by itself', () => {
    const found = (style: string): readonly string[] => collidingNames(STYLES[style]!);
    expect(found('functional with validation')).toEqual(expect.arrayContaining(['body', 'query']));
    expect(found('class-based with validation')).toEqual(
      expect.arrayContaining(['api', 'validate']),
    );
    expect(found('full-stack page and API')).toEqual(
      expect.arrayContaining(['form', 'card', 'card-content', 'request', 'partial', 'promise']),
    );
  });

  for (const [style, generate] of Object.entries(STYLES)) {
    it(`compiles every such name: ${style}`, { timeout: 180_000 }, () => {
      const names = [...new Set([...REPORTED, ...collidingNames(generate)])];
      // test/support imports the project's own configuration, which is not here.
      const errors = compile(generate, names)
        .filter((item) => !item.path.startsWith('test/support/'))
        .map((item) => `${item.path} TS${item.code} ${item.message}`);
      expect(errors, names.join(' ')).toEqual([]);
    });
  }

  it('changes no constant of a module whose names only resemble the template', () => {
    const controller = (name: string): string =>
      STYLES['functional with validation']!(name).find((file) =>
        file.path.endsWith('.controller.ts'),
      )!.contents;
    expect(controller('body')).toContain('const createBodySchema = validateBody(CreateBodyBody);');
    expect(controller('body')).toContain('const listQuery = ');
    expect(controller('body-schema')).toContain('const createBody = ');
    expect(controller('body-schema')).not.toMatch(/const \w+Schema = /);
  });

  it('keeps `sync` and `check` clean for a module named request', async () => {
    const fs = createFakeFs({});
    const log = createRecorder();
    const error = createRecorder();
    const run = (cwd: string, ...args: string[]): Promise<number> =>
      runCli(args, { fs, cwd, now: () => 0, log: log.sink, error: error.sink });
    expect(await run('/', 'new', 'shop', '--template', 'full-stack'), error.text()).toBe(0);
    expect(await run('/shop', 'g', 'module', 'request'), error.text()).toBe(0);
    const index = fs.read('/shop/src/modules/request/index.ts');
    expect(index).toContain(
      "import { requestService as requestModuleService } from './request.service.ts';",
    );
    expect(index).toContain('services.register(REQUEST, requestService(requestModuleService));');
    expect(await run('/shop', 'sync'), error.text()).toBe(0);
    expect(log.lines, log.text()).toContain('unchanged /shop/src/modules/request/index.ts');
    expect(fs.read('/shop/src/modules/request/index.ts')).toBe(index);
    expect(await run('/shop', 'check'), log.text() + error.text()).toBe(0);
  });
});
