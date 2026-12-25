/**
 * A Deno project's generated files go through its own `deno fmt`, and an edit of
 * a developer's file is formatted only when the file already matched.
 */
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli.ts';
import { formatDenoFiles } from '../../src/utils/deno-format.ts';
import type { GeneratedFile } from '../../src/utils/file-writer.ts';
import { formatForTarget } from '../../src/utils/prettier-format.ts';
import {
  COMMAND_NOT_FOUND,
  type CommandRunner,
  type RunCommandOptions,
} from '../../src/utils/run-command.ts';
import { createFakeFs, type FakeFs } from '../fixtures/fake-fs.ts';

interface Call {
  readonly args: readonly string[];
  readonly options: RunCommandOptions;
}

/** A `deno` that marks what it formatted, or answers what `respond` says. */
function fakeDeno(respond?: (input: string) => { code: number; stderr: string } | undefined): {
  readonly calls: Call[];
  readonly runCommand: CommandRunner;
} {
  const calls: Call[] = [];
  return {
    calls,
    runCommand: (command, args, options) => {
      expect(command).toBe('deno');
      calls.push({ args, options });
      const failed = respond?.(options.input!);
      return Promise.resolve(
        failed === undefined
          ? { code: 0, stdout: `fmt:${options.input}`, stderr: '' }
          : { ...failed, stdout: 'ignored' },
      );
    },
  };
}

const file = (path: string, contents = path): GeneratedFile => ({ path, contents });

describe('formatDenoFiles', () => {
  it('runs in a project with a deno.json, on the project settings', async () => {
    for (const manifest of ['deno.json', 'deno.jsonc']) {
      const deno = fakeDeno();
      const files = ['a.ts', 'b.tsx', 'c.json', 'README.md', 'k8s/a.yaml', '.env', 'main.dev.ts'];
      const out = await formatDenoFiles(
        files.map((path) => file(path)),
        '/work/app',
        { runCommand: deno.runCommand, fs: createFakeFs({ [`/work/app/${manifest}`]: '{}' }) },
        () => {},
      );
      expect(out.map(({ contents }) => contents)).toEqual([
        'fmt:a.ts',
        'fmt:b.tsx',
        'fmt:c.json',
        'fmt:README.md',
        // YAML is Prettier's, the rest has no formatter, and `devtool enable`
        // recognizes the development entry byte for byte.
        'k8s/a.yaml',
        '.env',
        'main.dev.ts',
      ]);
      expect(deno.calls.map(({ args }) => args)).toEqual(
        ['ts', 'tsx', 'json', 'md'].map((ext) => ['fmt', '--ext', ext, '-']),
      );
      expect(deno.calls.every(({ options }) => options.cwd === '/work/app')).toBe(true);
    }
  });

  it('uses the scaffold settings in the nearest folder before the project exists', async () => {
    const deno = fakeDeno();
    const fs = createFakeFs({ '/work/other.txt': '' });
    await formatDenoFiles(
      [file('/work/new/shop/a.ts')],
      undefined,
      { runCommand: deno.runCommand, fs, target: '/work/new/shop' },
      () => {},
    );
    expect(deno.calls[0]!.options.cwd).toBe('/work');
    expect(deno.calls[0]!.args).toEqual([
      'fmt',
      '--no-config',
      '--line-width=100',
      '--indent-width=2',
      '--single-quote=true',
      '--no-semicolons=false',
      '--prose-wrap=preserve',
      '--ext',
      'ts',
      '-',
    ]);
  });

  it('says once that deno is missing, and keeps every file', async () => {
    const deno = fakeDeno(() => ({ code: COMMAND_NOT_FOUND, stderr: 'deno: not found on PATH' }));
    const lines: string[] = [];
    const files = Array.from({ length: 40 }, (_, index) => file(`${index}.ts`));
    const out = await formatDenoFiles(
      files,
      '/work/app',
      { runCommand: deno.runCommand, fs: createFakeFs({ '/work/app/deno.json': '{}' }) },
      (line) => void lines.push(line),
    );
    expect(out).toEqual(files);
    expect(lines).toEqual([
      'Files are written as rendered: `deno` is not on PATH. Run `deno fmt` in the project.',
    ]);
    expect(deno.calls.length).toBeLessThan(files.length);
  });

  it('names one file deno cannot format and formats the others', async () => {
    const deno = fakeDeno((input) =>
      input === 'bad.ts' ? { code: 1, stderr: '\nerror: Expected ;\n  at 1\n' } : undefined,
    );
    const lines: string[] = [];
    const out = await formatDenoFiles(
      [file('bad.ts'), file('good.ts')],
      '/work/app',
      { runCommand: deno.runCommand, fs: createFakeFs({ '/work/app/deno.json': '{}' }) },
      (line) => void lines.push(line),
    );
    expect(out.map(({ contents }) => contents)).toEqual(['bad.ts', 'fmt:good.ts']);
    expect(lines).toEqual([
      'Left bad.ts as rendered: deno fmt could not format it (error: Expected ;).',
    ]);
  });

  it('starts nothing after an interrupt, and reports nothing', async () => {
    const abort = new AbortController();
    let started = 0;
    const lines: string[] = [];
    const files = Array.from({ length: 20 }, (_, index) => file(`${index}.ts`));
    const out = await formatDenoFiles(
      files,
      '/work/app',
      {
        fs: createFakeFs({ '/work/app/deno.json': '{}' }),
        interrupt: abort.signal,
        runCommand: (_command, _args, options) => {
          started++;
          abort.abort();
          expect(options.signal?.aborted).toBe(true);
          return Promise.resolve({ code: 1, stdout: '', stderr: 'The operation was aborted' });
        },
      },
      (line) => void lines.push(line),
    );
    expect(started).toBe(1);
    expect(out).toEqual(files);
    expect(lines).toEqual([]);
  });

  it('leaves the plan alone without a runner, a folder or a file to format', async () => {
    const deno = fakeDeno();
    const files = [file('a.ts')];
    const fs = createFakeFs();
    expect(await formatDenoFiles(files, '/work', {}, () => {})).toBe(files);
    expect(
      await formatDenoFiles(files, undefined, { runCommand: deno.runCommand, fs }, () => {}),
    ).toBe(files);
    const none = [file('.gitignore')];
    expect(
      await formatDenoFiles(none, '/work', { runCommand: deno.runCommand, fs }, () => {}),
    ).toBe(none);
    expect(deno.calls).toEqual([]);
  });
});

describe('an edit of the developer’s own file', () => {
  const loose = 'export const a = {b:1}\n';
  const tidy = 'export const a = { b: 1 };\n';

  it('is formatted only when the original already matched its formatter', async () => {
    const out = await formatForTarget(
      [
        { path: 'loose.ts', contents: `import "x"\n${loose}`, original: loose },
        { path: 'tidy.ts', contents: `import "x"\n${tidy}`, original: tidy },
        { path: 'broken.ts', contents: 'const (', original: 'const (' },
        { path: 'new.ts', contents: loose },
      ],
      'node',
      undefined,
      () => {},
    );
    expect(out).toEqual([
      { path: 'loose.ts', contents: `import "x"\n${loose}` },
      { path: 'tidy.ts', contents: `import 'x';\n${tidy}` },
      { path: 'broken.ts', contents: 'const (' },
      { path: 'new.ts', contents: tidy },
    ]);
  });
});

describe('the commands that write into a project', () => {
  const encoder = new TextEncoder();
  const cli = (fs: FakeFs, cwd: string, argv: readonly string[], runCommand?: CommandRunner) => {
    const out: string[] = [];
    return runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      log: (line) => void out.push(line),
      error: (line) => void out.push(line),
      ...(runCommand === undefined ? {} : { runCommand }),
    }).then((code) => {
      expect(code, `${argv.join(' ')}\n${out.join('\n')}`).toBe(0);
    });
  };

  it('pass what they write on Deno through deno fmt', async () => {
    for (const commands of [
      [['new', 'app', '--template', 'rest', '--runtime', 'deno']],
      [
        ['new', 'app', '--template', 'rest', '--runtime', 'deno'],
        ['g', 'module', 'orders'],
        ['add', 'cache'],
        ['adopt'],
        ['g', 'app', 'billing'],
        ['g', 'library', 'shared'],
        ['workspace', 'broker', 'memory'],
      ],
    ]) {
      const fs = createFakeFs({ '/work/other.txt': '' });
      for (const [index, argv] of commands.entries()) {
        const deno = fakeDeno();
        // Identity, so the next command still reads valid sources.
        const identity: CommandRunner = async (command, args, options) => ({
          ...(await deno.runCommand(command, args, options)),
          stdout: options.input!,
        });
        await cli(fs, index === 0 ? '/work' : '/work/app', argv, identity);
        if (argv[0] !== 'workspace') expect(deno.calls.length, argv.join(' ')).toBeGreaterThan(0);
      }
    }
  });

  it('format a moved controller whose rewritten import passes the line width', async () => {
    const fs = createFakeFs();
    await cli(fs, '/work', ['new', 'shop', '--template', 'rest']);
    const names = 'firstSharedHelperName, secondSharedHelperName';
    const controller = `import type { IRouterApi } from '@setu-ts/common';

import { ${names} } from '../shared/order-helpers.ts';

export function registerOrdersRoutes(router: IRouterApi): void {
  void [router, ${names}];
}
`;
    // One line at 88 columns; the longer specifier takes it past 100.
    await fs.writeFile(
      '/work/shop/src/controllers/orders.controller.ts',
      encoder.encode(controller.replace('order-helpers', 'common-customer-order-helpers')),
    );
    await fs.writeFile(
      '/work/shop/src/controllers/refunds.controller.ts',
      encoder.encode(
        controller
          .replace('registerOrdersRoutes', 'registerRefundsRoutes')
          .replace('void [', 'void  ['),
      ),
    );
    await cli(fs, '/work/shop', ['g', 'module', 'sales', '--adopt-controllers']);
    const orders = fs.read('/work/shop/src/modules/sales/orders.controller.ts');
    expect(orders).toContain('import {\n  firstSharedHelperName,\n  secondSharedHelperName,\n}');
    const refunds = fs.read('/work/shop/src/modules/sales/refunds.controller.ts');
    expect(refunds).toContain('void  [');
    expect(refunds).toContain("from '../../shared/order-helpers.ts';");
  });

  it('leave a configuration the developer lays out by hand as it is', async () => {
    const fs = createFakeFs();
    await cli(fs, '/work', ['new', 'shop', '--template', 'rest']);
    const path = '/work/shop/setu.config.ts';
    const aligned = `${fs.read(path)}\nexport const table = {a:   1,   b: 22};\n`;
    await fs.writeFile(path, encoder.encode(aligned));
    await cli(fs, '/work/shop', ['add', 'cache']);
    expect(fs.read(path)).toContain('CachePlugin');
    expect(fs.read(path)).toContain('{a:   1,   b: 22}');
  });
});
