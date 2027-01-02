import type { Context, RunningScriptInNewContextOptions } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import type { TargetRuntime } from '../../../src/constants.ts';
import {
  CONFIG_PARSER_OPTIONS,
  ConfigParseTimeoutError,
  createConfigParseBudget,
  loadConfigParser,
  parseConfigAst,
  parseFile,
  withConfigParseTimeBudget,
  type ConfigParser,
} from '../../../src/diagnostics/config-ast.ts';
import { detectMessagingHost } from '../../../src/diagnostics/messaging-host.ts';
import { moduleDeclarationFindings } from '../../../src/diagnostics/modules.ts';
import { compareManagedFiles } from '../../../src/diagnostics/managed-files.ts';
import { registrationFacts } from '../../../src/diagnostics/hand-registration.ts';
import { parsesCleanly } from '../../../src/utils/esbuild-guard.ts';
import { readImportSpecifiers } from '../../../src/utils/import-specifiers.ts';
import { importOrigins } from '../../../src/utils/import-origins.ts';
import { duplicateIdentifier } from '../../../src/utils/template-identifiers.ts';
import { projectFiles, resolveHost } from '../../../src/templates/project-files.ts';
import { CLASS_BASED_TEMPLATE } from '../../../src/templates/class-based.ts';
import { MICROSERVICE_TEMPLATE } from '../../../src/templates/microservice.ts';
import { REST_TEMPLATE } from '../../../src/templates/rest.ts';
import { readPluginReach } from '../../../src/workspace/config-graph.ts';
import { readWorkspaceManifest } from '../../../src/workspace/manifest.ts';
import { findUnwiredMember } from '../../../src/workspace/member-wiring.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

const { heldSource, clockShift, parseControl, vmCalls } = vi.hoisted(() => ({
  vmCalls: {
    sources: [] as string[],
    // Plain lists: the runner clears mocks between tests, and the context is made only once.
    contexts: [] as { parse?: unknown }[],
    run: vi.fn<(context: object, timeout: number | undefined) => void>(),
  },
  heldSource: '/* wait for the parser */',
  clockShift: { ms: 0, onNextHold: 0 },
  parseControl: { canHold: (): boolean => true, inDeclaration: false },
}));

vi.mock('node:vm', async (original) => {
  const vm = await original<typeof import('node:vm')>();
  return {
    ...vm,
    createContext(context: Context): Context {
      vmCalls.contexts.push(context);
      return vm.createContext(context);
    },
    Script: class extends vm.Script {
      constructor(source: string) {
        super(source);
        vmCalls.sources.push(source);
      }
      override runInContext(context: Context, options: RunningScriptInNewContextOptions): unknown {
        vmCalls.run({ ...context }, options.timeout);
        // The product's own timeout, uncapped: only a held source times out,
        // decided by the marker below, however slow the machine is.
        return super.runInContext(context, options);
      }
    },
  };
});

vi.mock('@babel/parser', async (original) => {
  const parser = await original<typeof import('@babel/parser')>();
  return {
    ...parser,
    parse: vi.fn<ConfigParser['parse']>((source, options) => {
      if (source.includes(heldSource) && parseControl.canHold()) {
        clockShift.ms += clockShift.onNextHold;
        clockShift.onNextHold = 0;
        // The VM-timeout error the product converts, raised for the held file
        // only: every other source parses under the product's own limit.
        throw Object.assign(new Error('mock parse timeout'), {
          code: 'ERR_SCRIPT_EXECUTION_TIMEOUT',
        });
      }
      return parser.parse(source, options);
    }),
  };
});

vi.mock('../../../src/diagnostics/env-declaration.ts', async (original) => {
  const reader = await original<typeof import('../../../src/diagnostics/env-declaration.ts')>();
  return {
    ...reader,
    async envFileDeclaration(
      ...args: Parameters<typeof reader.envFileDeclaration>
    ): ReturnType<typeof reader.envFileDeclaration> {
      parseControl.inDeclaration = true;
      try {
        return await reader.envFileDeclaration(...args);
      } finally {
        parseControl.inDeclaration = false;
      }
    },
  };
});

const DIR = '/work/svc';
const UNREADABLE = 'took longer than 5 seconds to parse';

const TEST_SECRET = 'generated-for-tests-'.repeat(3);

function project(
  files: Record<string, string>,
  template = REST_TEMPLATE,
  runtime: TargetRuntime = 'node',
) {
  const scaffold = projectFiles('svc', runtime, resolveHost(template, runtime));
  const fs = createFakeFs({
    ...Object.fromEntries(scaffold.map((file) => [`${DIR}/${file.path}`, file.contents])),
    ...Object.fromEntries(
      Object.entries(files).map(([path, source]) => [`${DIR}/${path}`, source]),
    ),
  });
  const output: string[] = [];
  return {
    fs,
    output,
    run: (argv: readonly string[], cwd = DIR) =>
      runCli(argv, {
        fs,
        cwd,
        now: () => 0,
        secret: () => TEST_SECRET,
        log: (line) => void output.push(line),
        error: (line) => void output.push(line),
      }),
  };
}

describe('config parser timeout', () => {
  it('keeps the project source and parser options in the closure', async () => {
    const source = 'export const message = "project text";';
    const result = (await import('@babel/parser')).parse(source, CONFIG_PARSER_OPTIONS);
    const parse = vi.fn<ConfigParser['parse']>(() => result);
    const parser = await loadConfigParser(() => Promise.resolve({ parse }), 50);
    expect(parser.parse(source, CONFIG_PARSER_OPTIONS)).toBe(result);
    expect(vmCalls.sources).toEqual(['parse()']);
    expect(vmCalls.run).toHaveBeenLastCalledWith({ parse: expect.any(Function) }, 50);
    expect(parse).toHaveBeenCalledExactlyOnceWith(source, CONFIG_PARSER_OPTIONS);
  });

  it('reuses one context after a timeout and after a parser that throws', async () => {
    const { parse } = await import('@babel/parser');
    const failure = new RangeError('too deep');
    const parser = await loadConfigParser(
      () =>
        Promise.resolve({
          parse: (input, options) => {
            if (input === 'throw') throw failure;
            return parse(input, options);
          },
        }),
      50,
    );
    const statements = (source: string): number => parser.parse(source).program.body.length;
    expect(statements('const first = 1;')).toBe(1);
    expect(() => parser.parse(heldSource)).toThrow(ConfigParseTimeoutError);
    expect(statements('const a = 1; const b = 2;')).toBe(2);
    expect(() => parser.parse('throw')).toThrow(failure);
    expect(statements('const a = 1; const b = 2; const c = 3;')).toBe(3);
    expect(vmCalls.contexts).toHaveLength(1);
    expect(vmCalls.sources).toHaveLength(1);
  });

  it('keeps nothing of a parse once it has ended, whatever its outcome', async () => {
    const { parse } = await import('@babel/parser');
    const parser = await loadConfigParser(
      () =>
        Promise.resolve({
          parse: (input, options) => {
            if (input === 'throw') throw new SyntaxError('cannot parse');
            return parse(input, options);
          },
        }),
      50,
    );
    parser.parse('const only = 1;');
    const [context] = vmCalls.contexts;
    expect(context).toEqual({ parse: undefined });
    expect(() => parser.parse('throw')).toThrow(SyntaxError);
    expect(context).toEqual({ parse: undefined });
    expect(() => parser.parse(heldSource)).toThrow(ConfigParseTimeoutError);
    expect(context).toEqual({ parse: undefined });
  });

  it('gives a parse that starts another one its own closure back', async () => {
    const { parse } = await import('@babel/parser');
    const inner = await loadConfigParser(() => Promise.resolve({ parse }), 50);
    const outer = await loadConfigParser(
      () =>
        Promise.resolve({
          parse: (input, options) => {
            const own = { ...context };
            expect(own).toEqual({ parse: expect.any(Function) });
            expect(inner.parse('const a = 1; const b = 2;').program.body).toHaveLength(2);
            expect(context).toHaveProperty('parse', own.parse);
            return parse(input, options);
          },
        }),
      50,
    );
    inner.parse('const only = 1;');
    const [context] = vmCalls.contexts;
    expect(outer.parse('const only = 1;').program.body).toHaveLength(1);
    expect(context).toEqual({ parse: undefined });
  });

  it.each([SyntaxError, RangeError])('preserves the original %s and its line', async (Kind) => {
    const original = Object.assign(new Kind('cannot parse'), { loc: { line: 4 } });
    const loader = (): Promise<ConfigParser> =>
      Promise.resolve({
        parse: () => {
          throw original;
        },
      });
    const parser = await loadConfigParser(loader, 50);
    try {
      parser.parse('source');
      expect.unreachable();
    } catch (error) {
      expect(error).toBe(original);
      expect(error).toBeInstanceOf(Kind);
      expect(error).toHaveProperty('loc.line', 4);
    }
    expect(parseFile(parser, 'source')).toBeUndefined();
    await expect(parseConfigAst('source', undefined, loader)).resolves.toMatchObject({
      undecidable: { line: 4 },
    });
  });

  it('only spends the allowance on timed-out parses and stops before trying more files', async () => {
    const { parse } = await import('@babel/parser');
    let tick = 0;
    const parser = await loadConfigParser(
      () =>
        Promise.resolve({
          parse: (input, options) => {
            tick += 30;
            return parse(input, options);
          },
        }),
      50,
    );
    withConfigParseTimeBudget(() => {
      // Normal parsing spends 60 ms of clock time and keeps the whole timeout allowance.
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => tick);
      try {
        expect(parser.parse('const first = true;').program.body).toHaveLength(1);
        expect(parser.parse('const second = true;').program.body).toHaveLength(1);
      } finally {
        clock.mockRestore();
      }
      expect(() => parser.parse(heldSource)).toThrow(ConfigParseTimeoutError);
      const attempts = vmCalls.run.mock.calls.length;
      expect(() => parser.parse('const third = true;')).toThrow(/budget was exhausted/);
      expect(vmCalls.run).toHaveBeenCalledTimes(attempts);
    }, 40);
    expect(parser.parse('const third = true;').program.body).toHaveLength(1);
  });

  it('names the config and reports the time in the existing check finding', async () => {
    const p = project({ 'setu.config.ts': heldSource });
    expect(await p.run(['check', '--json'])).toBe(1);
    const output = p.output.join('\n');
    expect(output).toContain('setu.E012');
    expect(output).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
    expect(output).not.toMatch(/syntax error/i);
  });

  it('names the source file that times out while its repository names are checked', async () => {
    const p = project({
      'setu.config.ts': [
        "import { DatabasePlugin } from '@setu-ts/database-plugin';",
        'export function createApp() {',
        '  const app = createApplication();',
        "  app.register(DatabasePlugin({ type: 'drizzle', options: { drizzleTables: { users } } }));",
        '  return app;',
        '}',
      ].join('\n'),
      'src/orders.service.ts': `${heldSource}\nexport const read = (db) => db.getRepository('user');\n`,
    });
    await p.run(['check']);
    const output = p.output.join('\n');
    expect(output).toContain('src/orders.service.ts');
    expect(output).toContain(UNREADABLE);
  });

  it('starts the timeout allowance again for a second CLI invocation', async () => {
    const first = project({ 'setu.config.ts': heldSource });
    const second = project({ 'setu.config.ts': heldSource });
    clockShift.onNextHold = 21_000;
    const actualNow = performance.now.bind(performance);
    const clock = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => actualNow() + clockShift.ms);
    try {
      expect(await first.run(['check'])).toBe(1);
      expect(first.output.join('\n')).toContain(UNREADABLE);
      expect(await second.run(['check'])).toBe(1);
      expect(second.output.join('\n')).toContain(UNREADABLE);
    } finally {
      clock.mockRestore();
      clockShift.ms = 0;
      clockShift.onNextHold = 0;
    }
  });

  it('refuses database setup when test support cannot be read', async () => {
    const path = 'test/support/app.ts';
    const support = `assertTestDatabase();\n${heldSource}`;
    const p = project({ [path]: support });
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read ${path}: ${UNREADABLE}.`);
    expect(p.output.join('\n')).not.toContain('was edited');
    expect(p.fs.read(`${DIR}/${path}`)).toBe(support);
    expect(p.fs.projectWrites).toEqual([]);
  });

  it('refuses a kept Drizzle configuration it cannot read even with a dialect flag', async () => {
    const p = project({ 'drizzle.config.ts': heldSource });
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite', '--yes']),
    ).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read drizzle.config.ts: ${UNREADABLE}.`);
    expect(p.fs.read(`${DIR}/drizzle.config.ts`)).toBe(heldSource);
    expect(p.fs.projectWrites).toEqual([]);
  });

  it('refuses to plan session settings from an unreadable configuration', async () => {
    const p = project({ 'setu.config.ts': heldSource });
    expect(await p.run(['add', 'session', '--yes'])).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
    expect(p.fs.projectWrites).toEqual([]);
  });

  it.each([[false], [true]])(
    'refuses to add mail with dry run %s when the config times out',
    async (dryRun) => {
      const p = project({ 'setu.config.ts': heldSource });
      expect(await p.run(['add', 'mail', '--yes', ...(dryRun ? ['--dry-run'] : [])])).toBe(1);
      expect(p.output.join('\n')).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
      expect(p.fs.projectWrites).toEqual([]);
    },
  );

  it('refuses before writing when mail cannot parse the dotenv declaration', async () => {
    const p = project({});
    const config = `${DIR}/setu.config.ts`;
    await p.fs.writeFile(config, new TextEncoder().encode(p.fs.read(config) + heldSource));
    const writes = p.fs.projectWrites.length;
    parseControl.canHold = () => parseControl.inDeclaration;
    try {
      expect(await p.run(['add', 'mail', '--yes'])).toBe(1);
      expect(p.fs.projectWrites).toHaveLength(writes);
      expect(p.output.join('\n')).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
    } finally {
      parseControl.canHold = () => true;
    }
  });

  it('reports what a batch added before a later config parse timed out', async () => {
    const p = project({});
    const manifest = `${DIR}/package.json`;
    const config = `${DIR}/setu.config.ts`;
    await p.fs.writeFile(config, new TextEncoder().encode(p.fs.read(config) + heldSource));
    const before = p.fs.read(manifest);
    parseControl.canHold = () =>
      p.fs.read(manifest) !== before && p.output.includes('@setu-ts/session-plugin:');
    try {
      expect(await p.run(['add', 'mail', 'session', 'vector-store', '--yes'])).toBe(1);
      const output = p.output.join('\n');
      const summary =
        'added mail-plugin; stopped at session-plugin; vector-store-plugin not attempted';
      expect(output).toContain(`${summary}\nCannot read setu.config.ts: ${UNREADABLE}.`);
      expect(p.fs.read(manifest)).not.toBe(before);
      expect(p.fs.read(manifest)).not.toContain('"@setu-ts/session-plugin"');
    } finally {
      parseControl.canHold = () => true;
    }
  });

  it('refuses to write an agent brief when the config times out', async () => {
    const p = project({ 'setu.config.ts': heldSource });
    expect(await p.run(['agents'])).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
    expect(p.fs.projectWrites).toEqual([]);
  });

  it.each(['check', 'build', 'add'])(
    'reports a config timeout without judging the existing brief in %s',
    async (command) => {
      const p = project({}, MICROSERVICE_TEMPLATE);
      expect(await p.run(['agents'])).toBe(0);
      await p.fs.writeFile(`${DIR}/setu.config.ts`, new TextEncoder().encode(heldSource));
      p.output.length = 0;
      expect(await p.run(command === 'add' ? ['add', 'mail', '--yes'] : [command])).toBe(1);
      const output = p.output.join('\n');
      if (command !== 'add') expect(output).toContain('setu.E012');
      expect(output).toContain(UNREADABLE);
      expect(output).not.toContain('setu.W008');
      expect(output).not.toContain('edited by hand');
    },
  );

  it('names the member config when it times out while planning a broker change', async () => {
    const p = project({});
    expect(await p.run(['adopt'])).toBe(0);
    await p.fs.writeFile(`${DIR}/apps/svc/setu.config.ts`, new TextEncoder().encode(heldSource));
    p.output.length = 0;
    expect(await p.run(['workspace', 'broker', 'nats'])).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read apps/svc/setu.config.ts: ${UNREADABLE}.`);
  });

  it('names the config relative to the member however late its parse times out', async () => {
    const p = project({});
    expect(await p.run(['adopt'])).toBe(0);
    const member = `${DIR}/apps/svc`;
    const config = `${member}/setu.config.ts`;
    await p.fs.writeFile(config, new TextEncoder().encode(p.fs.read(config) + heldSource));
    let timedOut = 0;
    try {
      for (let nth = 1; ; nth++) {
        let reads = 0;
        parseControl.canHold = () => ++reads === nth;
        p.output.length = 0;
        await p.run(['check'], member);
        if (reads < nth) break;
        timedOut++;
        const output = p.output.join('\n');
        expect(output, `parse ${nth}`).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
      }
    } finally {
      parseControl.canHold = () => true;
    }
    expect(timedOut).toBeGreaterThan(1);
  });

  it('refuses to judge a member whose config times out in the wiring check', async () => {
    const p = project({});
    expect(await p.run(['adopt'])).toBe(0);
    const member = `${DIR}/apps/svc`;
    await p.fs.writeFile(`${member}/setu.config.ts`, new TextEncoder().encode(heldSource));
    const read = await readWorkspaceManifest(p.fs, DIR);
    if (!read.ok) throw new Error('the manifest is unreadable');
    const entry = read.manifest.members.find(({ name }) => name === 'svc');
    await expect(findUnwiredMember(p.fs, member, DIR, read.manifest, entry!)).rejects.toMatchObject(
      { name: 'ConfigParseTimeoutError', path: 'setu.config.ts' },
    );
  });

  it('prints the credentials key when it cannot read the dotenv destination in time', async () => {
    const p = project({ 'setu.config.ts': heldSource });
    expect(await p.run(['credentials', 'init'])).toBe(0);
    expect(p.output.join('\n')).toContain(
      `${UNREADABLE}, so the CLI could not tell which dotenv file to use.`,
    );
    expect(p.output.join('\n')).toContain('Store this key as');
    expect(p.fs.projectWrites.some((path) => path.includes('credentials'))).toBe(true);
  });

  it('writes the credentials key where the first read of the config said', async () => {
    const p = project({});
    const config = `${DIR}/setu.config.ts`;
    await p.fs.writeFile(config, new TextEncoder().encode(p.fs.read(config) + heldSource));
    let reads = 0;
    parseControl.canHold = () => parseControl.inDeclaration && ++reads > 1;
    try {
      expect(await p.run(['credentials', 'init'])).toBe(0);
      expect(p.output.join('\n')).toContain('Wrote SETU_CREDENTIALS_KEY to .env');
      expect(p.fs.read(`${DIR}/.env`)).toMatch(/^SETU_CREDENTIALS_KEY=\S+$/m);
    } finally {
      parseControl.canHold = () => true;
    }
  });

  it('keeps the findings of a module whose other files parse in time', async () => {
    const folder = `${DIR}/src/modules/users`;
    const service = (name: string): string =>
      `import { Injectable } from '@setu-ts/decorator-plugin'; @Injectable() export class ${name} {}`;
    const fs = createFakeFs({
      [`${folder}/users.module.ts`]:
        "import { Module } from '@setu-ts/decorator-plugin'; @Module({ providers: [] }) export class UsersModule {}",
      [`${folder}/a.service.ts`]: service('First'),
      [`${folder}/b.service.ts`]: `${heldSource}\n${service('Second')}`,
      [`${folder}/c.service.ts`]: service('Third'),
    });
    const timedOut: (string | undefined)[] = [];
    const findings = await moduleDeclarationFindings(
      fs,
      DIR,
      'users',
      undefined,
      undefined,
      (cause) => void timedOut.push(cause.path),
    );
    expect(findings.map((finding) => 'className' in finding && finding.className)).toEqual([
      'First',
      'Third',
    ]);
    expect(timedOut).toEqual(['src/modules/users/b.service.ts']);
    await fs.writeFile(
      `${folder}/a.service.ts`,
      new TextEncoder().encode(`${heldSource}\n${service('First')}`),
    );
    timedOut.length = 0;
    await expect(
      moduleDeclarationFindings(
        fs,
        DIR,
        'users',
        undefined,
        undefined,
        (cause) => void timedOut.push(cause.path),
      ),
    ).resolves.toEqual([]);
    expect(timedOut).toEqual(['src/modules/users/a.service.ts', 'src/modules/users/b.service.ts']);
    await expect(moduleDeclarationFindings(fs, DIR, 'users')).rejects.toBeInstanceOf(
      ConfigParseTimeoutError,
    );
  });

  it('checks the other files of a module and names the slow one', async () => {
    const p = project({}, CLASS_BASED_TEMPLATE);
    expect(await p.run(['generate', 'module', 'users']), p.output.join('\n')).toBe(0);
    const folder = `${DIR}/src/modules/users`;
    const write = (name: string, text: string): Promise<void> =>
      p.fs.writeFile(`${folder}/${name}`, new TextEncoder().encode(text));
    const service = (name: string): string =>
      `import { Injectable } from '@setu-ts/decorator-plugin';\n@Injectable()\nexport class ${name} {}\n`;
    await write('a-first.service.ts', service('AFirst'));
    await write('b-second.service.ts', `${heldSource}\n${service('BSecond')}`);
    await write('z-last.service.ts', service('ZLast'));
    p.output.length = 0;
    expect(await p.run(['check'])).toBe(1);
    const output = p.output.join('\n');
    expect(output).toContain('AFirst');
    expect(output).toContain('ZLast');
    expect(output).toContain('b-second.service.ts');
    expect(output).toContain(UNREADABLE);
  });

  it('uses the Workers dotenv file without parsing the config for credentials', async () => {
    const p = project({ 'setu.config.ts': heldSource }, REST_TEMPLATE, 'cloudflare-workers');
    expect(await p.run(['credentials', 'init'])).toBe(0);
    expect(p.fs.read(`${DIR}/.dev.vars`)).toContain('SETU_CREDENTIALS_KEY=');
    expect(p.output.join('\n')).not.toContain('could not tell which dotenv file to use');
    expect(p.output.join('\n')).not.toContain('Store this key as');
  });

  it('uses an existing secret and names the ignore file that exposes it', async () => {
    const secret = 'already-configured-secret-'.repeat(2);
    const settings = `SESSION_SECRET=${secret}\n`;
    const p = project({
      'conf/.gitignore': '!app.env\n',
      'conf/app.env': settings,
    });
    const configPath = `${DIR}/setu.config.ts`;
    const config = p.fs
      .read(configPath)
      .replace("envFilePath: '.env'", "envFilePath: 'conf/app.env'");
    await p.fs.writeFile(configPath, new TextEncoder().encode(config));
    expect(await p.run(['add', 'session', '--yes'])).toBe(0);
    const output = p.output.join('\n');
    expect(output).toContain('conf/.gitignore exposes conf/app.env to Git');
    expect(output).not.toContain(secret);
    expect(p.fs.read(`${DIR}/setu.config.ts`)).toContain('SessionPlugin(');
    expect(p.fs.read(`${DIR}/conf/app.env`)).toBe(settings);
    expect(p.fs.projectWrites).not.toContain(`${DIR}/conf/app.env`);
    expect(p.fs.read(`${DIR}/conf/app.env.example`)).toContain('SESSION_SECRET=');
    expect(p.fs.read(`${DIR}/.env.test`)).toContain(`SESSION_SECRET=test-only-${TEST_SECRET}`);
    expect(p.fs.read(`${DIR}/.env.test`)).not.toContain(secret);
  });

  it('asks for a missing signing secret in the environment when Git can see the file', async () => {
    const settings = `JWT_SECRET=${'already-configured-secret-'.repeat(2)}\n`;
    const p = project({ 'conf/.gitignore': '!app.env\n', 'conf/app.env': settings });
    const configPath = `${DIR}/setu.config.ts`;
    const config = p.fs
      .read(configPath)
      .replace("envFilePath: '.env'", "envFilePath: 'conf/app.env'");
    await p.fs.writeFile(configPath, new TextEncoder().encode(config));
    expect(await p.run(['add', 'auth', '--signed-values', '--yes'])).toBe(0);
    const output = p.output.join('\n');
    expect(output).toContain('Set SIGNING_SECRET in the environment');
    expect(output).not.toContain('Set SIGNING_SECRET in conf/app.env');
    expect(output).toContain('add signedValues: {} to AuthPlugin yourself');
    expect(p.fs.read(`${DIR}/conf/app.env`)).toBe(settings);
  });

  it('says what is wrong with a signing secret that is assigned twice in a visible file', async () => {
    const settings =
      `JWT_SECRET=${'already-configured-secret-'.repeat(2)}\n` +
      `SIGNING_SECRET=${'one'.repeat(12)}\nSIGNING_SECRET=${'two'.repeat(12)}\n`;
    const p = project({ 'conf/.gitignore': '!app.env\n', 'conf/app.env': settings });
    const configPath = `${DIR}/setu.config.ts`;
    const config = p.fs
      .read(configPath)
      .replace("envFilePath: '.env'", "envFilePath: 'conf/app.env'");
    await p.fs.writeFile(configPath, new TextEncoder().encode(config));
    expect(await p.run(['add', 'auth', '--signed-values', '--yes'])).toBe(0);
    expect(p.output.join('\n')).toContain('SIGNING_SECRET is assigned more than once');
  });

  it('records a kept member secret and creates independent test and operator values', async () => {
    const secret = 'already-configured-secret-'.repeat(2);
    const settings = `JWT_SECRET=${secret}\n`;
    const member = `${DIR}/apps/svc`;
    const changedFiles = [
      'apps/svc/conf/app.env',
      'apps/svc/conf/app.env.example',
      'apps/svc/.env.test',
      'apps/svc/setu.config.ts',
      'setu.workspace.json',
      'docker/compose.yaml',
      'README.md',
      'k8s/secrets/svc/.env',
      '.dockerignore',
    ];
    const outputs: Record<string, string>[] = [];
    for (const exposed of [true, false]) {
      const p = project({});
      expect(await p.run(['adopt']), p.output.join('\n')).toBe(0);
      const write = (path: string, text: string): Promise<void> =>
        p.fs.writeFile(`${member}/${path}`, new TextEncoder().encode(text));
      await write('conf/.gitignore', exposed ? '!app.env\n' : '*.log\n');
      await write('conf/app.env', settings);
      await write(
        'setu.config.ts',
        p.fs
          .read(`${member}/setu.config.ts`)
          .replace("envFilePath: '.env'", "envFilePath: 'conf/app.env'"),
      );
      const writes = p.fs.projectWrites.length;
      p.output.length = 0;
      expect(await p.run(['add', 'auth', '--yes'], member), p.output.join('\n')).toBe(0);
      const output = p.output.join('\n');
      expect(output.includes('conf/.gitignore exposes conf/app.env to Git')).toBe(exposed);
      expect(output).not.toContain(secret);
      expect(p.fs.projectWrites.slice(writes)).not.toContain(`${member}/conf/app.env`);
      expect(p.fs.read(`${member}/conf/app.env`)).toBe(settings);
      expect(p.fs.read(`${member}/setu.config.ts`)).toContain('AuthPlugin(');
      expect(p.fs.read(`${DIR}/setu.workspace.json`)).toMatch(
        /"generatedSecrets":\s*\[\s*"JWT_SECRET"/,
      );
      expect(p.fs.read(`${DIR}/docker/compose.yaml`)).toContain('SVC_JWT_SECRET:?');
      expect(p.fs.read(`${DIR}/README.md`)).toContain('export SVC_JWT_SECRET=');
      const testEnv = p.fs.read(`${member}/.env.test`);
      const operatorEnv = p.fs.read(`${DIR}/k8s/secrets/svc/.env`);
      expect(testEnv).toContain(`JWT_SECRET=test-only-${TEST_SECRET}`);
      expect(operatorEnv).toContain(`JWT_SECRET=${TEST_SECRET}`);
      expect(testEnv + operatorEnv).not.toContain(secret);
      outputs.push(
        Object.fromEntries(changedFiles.map((path) => [path, p.fs.read(`${DIR}/${path}`)])),
      );
    }
    expect(outputs[0]).toEqual(outputs[1]);
  });

  it.each([
    ['the bus configuration', 'setu.config.ts'],
    ['the development entry', 'main.dev.ts'],
  ])('refuses adoption when it cannot read %s', async (_label, path) => {
    const p = project({ [path]: heldSource });
    expect(await p.run(['adopt'])).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read ${path}: ${UNREADABLE}.`);
    expect(p.fs.read(`${DIR}/${path}`)).toBe(heldSource);
    expect(p.fs.projectWrites).toEqual([]);
  });

  it('refuses adoption when the dotenv destination read times out after the bus read', async () => {
    const p = project({});
    const path = `${DIR}/setu.config.ts`;
    await p.fs.writeFile(path, new TextEncoder().encode(`${p.fs.read(path)}\n${heldSource}\n`));
    let reads = 0;
    parseControl.canHold = () => ++reads === 3;
    try {
      expect(await p.run(['adopt'])).toBe(1);
      expect(p.output.join('\n')).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
      expect(p.fs.has(`${DIR}/apps/svc/setu.config.ts`)).toBe(false);
    } finally {
      parseControl.canHold = () => true;
    }
  });

  it.each([
    ['the config', 'setu.config.ts', REST_TEMPLATE],
    ['a module declaration', 'src/modules/accounts/accounts.module.ts', CLASS_BASED_TEMPLATE],
  ] as const)(
    'refuses module generation when it cannot read %s',
    async (_label, path, template) => {
      const p = project({ [path]: heldSource }, template);
      expect(await p.run(['generate', 'module', 'orders'])).toBe(1);
      expect(p.output.join('\n')).toContain(`Cannot read ${path}: ${UNREADABLE}.`);
      expect(p.fs.projectWrites).toEqual([]);
    },
  );

  it('reports an unreadable config when it checks wiring after writing the first module', async () => {
    const p = project({});
    const path = `${DIR}/setu.config.ts`;
    await p.fs.writeFile(path, new TextEncoder().encode(`${p.fs.read(path)}\n${heldSource}\n`));
    const index = `${DIR}/src/modules/orders/index.ts`;
    parseControl.canHold = () => p.fs.has(index);
    try {
      expect(await p.run(['generate', 'module', 'orders'])).toBe(1);
      expect(p.fs.has(index)).toBe(true);
      expect(p.output.join('\n')).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
    } finally {
      parseControl.canHold = () => true;
    }
  });

  it('leaves the barrels alone when sync cannot read the configuration', async () => {
    const p = project({ 'setu.config.ts': heldSource });
    expect(await p.run(['sync'])).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read setu.config.ts: ${UNREADABLE}.`);
    expect(p.fs.projectWrites).toEqual([]);
  });

  it('names a page that cannot be parsed before inspecting its imports', async () => {
    const path = 'app/routes/held.tsx';
    const p = project({ [path]: heldSource });
    expect(await p.run(['check'])).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read ${path}: ${UNREADABLE}.`);
  });

  it.each(['src/controllers/held.controller.ts', 'src/controllers/index.ts'])(
    'reports an unreadable registrar source at %s',
    async (path) => {
      const p = project({ [path]: heldSource });
      expect(await p.run(['check', '--json'])).toBe(1);
      expect(p.output.join('\n')).toContain(`Cannot read ${path}: ${UNREADABLE}.`);
    },
  );

  it('reports a followed module instead of guessing which artifacts it registers', async () => {
    const path = 'src/plugins.ts';
    const p = project({
      'setu.config.ts': "import { plugin } from './src/plugins.ts'; plugin();",
      [path]: heldSource,
    });
    expect(await p.run(['check', '--json'])).toBe(1);
    expect(p.output.join('\n')).toContain(`Cannot read ${path}: ${UNREADABLE}.`);
  });

  it('cannot confirm the messaging host from an unreadable configuration', async () => {
    const p = project({ 'setu.config.ts': heldSource });
    await expect(
      detectMessagingHost(p.fs, DIR, new Set(['messaging-plugin'])),
    ).resolves.toMatchObject({
      state: 'unreadable',
    });
  });

  it('refuses to validate names in a file that times out', () => {
    expect(() => duplicateIdentifier({ path: 'rendered.ts', contents: heldSource })).toThrow(
      ConfigParseTimeoutError,
    );
  });

  it('reports the managed file whose contents cannot be compared', async () => {
    await expect(
      compareManagedFiles(
        heldSource,
        'export {};',
        createConfigParseBudget(),
        'src/services/index.ts',
      ),
    ).rejects.toThrow(`Cannot read src/services/index.ts: ${UNREADABLE}.`);
  });

  it('reports the unreadable source when following import origins', async () => {
    const source = "import { plugin } from './src/plugins.ts'; plugin();";
    const path = 'src/plugins.ts';
    const fs = createFakeFs({ [`${DIR}/${path}`]: heldSource });
    const parser = await loadConfigParser();
    const parsed = parseFile(parser, source);
    const facts = registrationFacts(source, parsed);
    await expect(importOrigins(fs, DIR, source, parsed, facts, parser)).rejects.toThrow(
      `Cannot read ${path}: ${UNREADABLE}.`,
    );
  });

  it('refuses to classify the imports of an unreadable file', async () => {
    await expect(readImportSpecifiers(new Map([['held.ts', heldSource]]))).resolves.toEqual({
      kind: 'unclassifiable',
      path: 'held.ts',
      reason: 'it does not parse',
    });
  });

  it('keeps the command allowance in callbacks from the esbuild service', async () => {
    const config = `${DIR}/setu.config.ts`;
    const read = (source: string) =>
      readPluginReach(
        createFakeFs({ [config]: source }),
        DIR,
        config,
        '@setu-ts/service-discovery-plugin',
        'ServiceDiscoveryPlugin',
      );
    expect((await read('export {};')).unresolved).toEqual([]);
    await withConfigParseTimeBudget(async () => {
      const unreadable = [`${config} (does not parse, not read)`];
      expect((await read(heldSource)).unresolved).toEqual(unreadable);
      const attempts = vmCalls.run.mock.calls.length;
      expect((await read('export {};')).unresolved).toEqual(unreadable);
      expect(vmCalls.run).toHaveBeenCalledTimes(attempts);
    }, 40);
  });

  it('keeps unreadable source out of esbuild', async () => {
    await expect(parsesCleanly('ok.ts', 'export const value = true;')).resolves.toBe(true);
    await expect(parsesCleanly('held.ts', heldSource)).resolves.toBe(false);
  });
});
