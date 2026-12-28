import * as nodeFs from 'node:fs/promises';
/** Source policies and conservative upgrades consume the actual exported option types. */
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { workspaceMembers } from '../../../../scripts/lib/workspace.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { DEVTOOL_SOURCES } from '../fixtures/devtool-source-shapes.ts';
import { FRAMEWORK_PACKAGES } from '../../src/framework-packages.ts';
import {
  callsIdentifier,
  factoryScope,
  frameworkImportsRetargeted,
  importMapRetargets,
  maskComments,
  maskImportDeclarations,
  maskSourceCode,
  maskSourceDiagnosis,
  packageSpecifierCount,
  parseImportItem,
  readDevtoolSourceNames,
  referencesIdentifier,
  renderDevtoolSources,
  withDevtoolSourceWiring,
  withSourceArgs,
} from '../../src/devtool/sources.ts';

describe('V11-8 source stop locations preserve the audited accept set', () => {
  it('V11-8 escapes terminal controls and bounds unsupported import labels', () => {
    const result = maskSourceDiagnosis("import x from '\u001b[31m" + 'x'.repeat(100) + "';");
    expect(result).toMatchObject({ stop: { reason: expect.stringContaining('\\u001b[31m') } });
    if ('stop' in result) {
      expect(result.stop.reason).not.toContain('\u001b');
      expect(result.stop.reason.length).toBeLessThanOrEqual(87);
    }
  });
  const prefix = '// safe comment\n';
  const cases: readonly (readonly [string, string, number])[] = [
    ['`text`', 'template literal', 0],
    ['a / b', '/', 2],
    ['#private', '#', 0],
    ['\\u0061', '\\', 0],
    ['café', 'non-ASCII code', 3],
    ["'open", 'unterminated string', 0],
    ["'open\n", 'unterminated string', 0],
    ["'a\\n'", '\\ in string', 2],
    ['/* open', 'unterminated comment', 0],
    ['<!-- comment', 'HTML comment', 0],
    ['--> comment', 'HTML comment', 0],
    ["import('x')", 'dynamic import(', 0],
    ["import process from 'node:process'", 'import node:process', 20],
    ["import 'foreign'", 'import foreign', 7],
    ['env[key]', 'computed member access', 3],
    ...[
      'Object',
      'Reflect',
      'Proxy',
      'constructor',
      'prototype',
      '__proto__',
      'setPrototypeOf',
      'defineProperty',
      'defineProperties',
      '__defineGetter__',
      '__defineSetter__',
      '__lookupGetter__',
      '__lookupSetter__',
      'globalThis',
      'self',
      'window',
      'eval',
      'Function',
      'require',
    ].map((word): readonly [string, string, number] => [`const x = ${word};`, word, 10]),
  ];
  for (const [source, reason, offset] of cases)
    it(`locates ${reason}: ${source}`, () => {
      expect(maskSourceDiagnosis(prefix + source)).toEqual({
        stop: { reason, offset: prefix.length + offset },
      });
      expect(maskSourceCode(prefix + source)).toBeUndefined();
      expect(maskComments(prefix + source)).toBeUndefined();
    });
  it('keeps the two mask projections on accepted source', () => {
    const source =
      "import { RuntimePlugin } from '@setu-ts/runtime';\nconst key = env['PORT']; // comment";
    expect(maskSourceDiagnosis(source)).toEqual({ code: maskSourceCode(source) });
    expect(maskSourceDiagnosis(source, false)).toEqual({ code: maskComments(source) });
  });
});

const packages = new Set([
  'cache-plugin',
  'storage-plugin',
  'websocket-plugin',
  'sse-plugin',
  'realtime-backplane-plugin',
  'events-plugin',
  'scheduler-plugin',
  'queue-plugin',
  'health-plugin',
  'config-plugin',
  'telemetry-plugin',
  'auth-plugin',
]);
const signature = `export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
): IKernelApplication {`;

describe('development source policies', () => {
  it('emits every supported option against its exported type', async () => {
    const emitted = renderDevtoolSources(packages, { project: 'shop', authorization: true });
    const fixture = await nodeFs.readFile(
      new URL('../fixtures/devtool-source-shapes.ts', import.meta.url),
      'utf8',
    );
    const normalized = (text: string) => text.replace(/,\s*}/g, '}').replace(/\s/g, '');
    expect(normalized(emitted.contents)).toBe(normalized(fixture));
    for (const key of Object.keys(DEVTOOL_SOURCES)) {
      expect(emitted.contents).toContain(`  ${key}: {`);
    }
    expect(Object.keys(DEVTOOL_SOURCES)).toHaveLength(12);
    expect(emitted.managed).toBe(true);
    expect(emitted.contents).toContain('SDK createObservedFetch');
  });

  it('approves known names and excludes unsafe, duplicate and excessive aliases', () => {
    const emitted = renderDevtoolSources(packages, {
      project: "hostile'\nproject",
      authorization: true,
      artifacts: {
        'health-indicator': ['external-api'],
        'event-handler': ['created', 'created', "evil'\n", '__proto__'],
        job: Array.from({ length: 70 }, (_, i) => `job-${i}`),
      },
      envKeys: ['PUBLIC_PORT', 'TOKEN\u202e', 'x'.repeat(65)],
    });
    expect(emitted.contents).toContain("serviceAlias: 'app'");
    expect(emitted.contents).toContain("'external-api': 'external-api'");
    expect(emitted.contents).toContain("'created': 'created'");
    expect(emitted.contents).toContain("'PUBLIC_PORT': 'PUBLIC_PORT'");
    expect(emitted.contents).not.toContain('evil');
    expect(emitted.contents).not.toContain('__proto__');
    expect(emitted.contents).not.toContain('TOKEN');
    expect(emitted.contents.match(/'job-\d+':/g)).toHaveLength(64);
  });

  it('omits unsupported auth and custom backplane sources', () => {
    const emitted = renderDevtoolSources(packages, { project: 'shop', customBackplane: true });
    expect(emitted.contents).not.toContain('authorizationDiagnostics');
    expect(emitted.contents).not.toContain('  backplane:');
    expect(renderDevtoolSources(new Set(), { project: 'app' }).contents).toContain(
      'ROWS_SOURCES = {};',
    );
    expect(withSourceArgs('runtime', '', packages, { project: 'app' })).toBe('');
  });

  it('gates known zero-option and object-option calls on the devtool argument', () => {
    const source =
      "import { CachePlugin as AppCache } from '@setu-ts/cache-plugin';\n" +
      "import { HealthPlugin } from '@setu-ts/health-plugin';\n" +
      signature +
      '\n return createApplication({ plugins: [\n  AppCache(),\n  HealthPlugin({ indicators: [] }),\n] });\n}';
    const wired = withDevtoolSourceWiring(source, new Set(['cache-plugin', 'health-plugin']));
    expect(wired.manual).toEqual([]);
    expect(wired.source).toContain('devtool === undefined ? {} : DEVTOOL_SOURCES');
    expect(wired.source).toContain('...sources.cache');
    expect(wired.source).toContain('...{ indicators: [] }, ...sources.health');
    expect(
      withDevtoolSourceWiring(wired.source, new Set(['cache-plugin', 'health-plugin'])).source,
    ).toBe(wired.source);
  });

  // M138 §3.4: a workspace member's QueuePlugin spreads its transport module's
  // options; exactly one zero-argument call spread is still auto-wired.
  it('wires a queue call that spreads one transport-module call', () => {
    const imports = "import { QueuePlugin } from '@setu-ts/queue-plugin';\n";
    const wired = withDevtoolSourceWiring(
      imports +
        signature +
        '\n return createApplication({ plugins: [\n  QueuePlugin({ processors: [...QUEUE_PROCESSORS], ...queueOptions() }),\n] });\n}',
      new Set(['queue-plugin']),
    );
    expect(wired.manual).toEqual([]);
    expect(wired.source).toContain(
      'QueuePlugin({ ...{ processors: [...QUEUE_PROCESSORS], ...queueOptions() }, ...sources.queue })',
    );
    for (const call of [
      'QueuePlugin({ ...queueOptions(), ...other() }),',
      'QueuePlugin({ ...queueOptions(config) }),',
      'QueuePlugin(queueOptions()),',
    ]) {
      const source =
        imports + signature + `\n return createApplication({ plugins: [\n  ${call}\n] });\n}`;
      const result = withDevtoolSourceWiring(source, new Set(['queue-plugin']));
      expect(result.source).toBe(source);
      expect(result.manual).toEqual(['QueuePlugin({ ...options, ...sources.queue })']);
    }
  });

  // A Deno project is never formatted by the CLI, so the splice renders the
  // rewritten call the way `deno fmt` keeps it — one property per line once
  // the one-line form overflows the width the project formats at (this exact
  // shape checked against the real `deno fmt`). A re-run recognizes the
  // laid-out call and leaves it alone.
  it('lays the sources spread of a long call out one property per line', () => {
    const source =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      signature +
      "\n return createApplication({ plugins: [\n  CachePlugin({ store: 'redis', url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' }),\n] });\n}";
    const wired = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
    expect(wired.manual).toEqual([]);
    expect(wired.source).toContain(
      '  CachePlugin({\n' +
        "    ...{ store: 'redis', url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' },\n" +
        '    ...sources.cache,\n' +
        '  }),',
    );
    expect(withDevtoolSourceWiring(wired.source, new Set(['cache-plugin'])).source).toBe(
      wired.source,
    );
  });

  // The renderer's lexer was built for CLI-generated text: it keeps `// comment`
  // as plain text, so re-laying a call the DEVELOPER wrote across lines would
  // join the comment onto the call's own tail and swallow the closing brackets
  // with it — the edited configuration then fails the scope scan and the wiring
  // throws. A multi-line or commented call is therefore spliced raw, keeping
  // every character the developer wrote. The same wiring runs under
  // `devtool enable` on Deno and Node projects alike — the crash reproduced
  // identically on both — and under `setu add` on a devtool project; this pins
  // the shared function.
  it('splices a multi-line call carrying a comment raw and keeps the scope readable', () => {
    const source =
      "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
      signature +
      "\n return createApplication({ plugins: [\n  ConfigPlugin({\n    envFilePath: '.env',\n    envFileOptional: true, // dev only\n  }),\n] });\n}";
    const wired = withDevtoolSourceWiring(source, new Set(['config-plugin']));
    expect(wired.manual).toEqual([]);
    expect(wired.source).toContain('// dev only');
    expect(wired.source).toContain('...sources.config');
    // The edited configuration still reads as one scope: the comment did not
    // swallow the call's closing brackets.
    expect(factoryScope(wired.source)).toBeDefined();
    expect(maskSourceCode(wired.source)).toBeDefined();
    // A re-run recognizes the spliced call and leaves it alone.
    expect(withDevtoolSourceWiring(wired.source, new Set(['config-plugin'])).source).toBe(
      wired.source,
    );
  });

  // The splice keeps the line's own indentation characters instead of counting
  // them: a tab-indented call keeps its tab, rather than one column counted per
  // tab character turning it into a single space.
  it('keeps the indentation characters of a tab-indented call', () => {
    const source =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      signature +
      "\n return createApplication({ plugins: [\n\tCachePlugin({ store: 'redis' }),\n] });\n}";
    const wired = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
    expect(wired.manual).toEqual([]);
    expect(wired.source).toContain("\tCachePlugin({ ...{ store: 'redis' }, ...sources.cache }),");
  });

  // The re-laid call keeps the line's own indentation characters on EVERY line:
  // a tab-indented call's inner lines take that line's whitespace plus one tab,
  // never spaces counted from the characters — a count indents an inner line
  // with a fraction of the tab it sits under (five spaces for three tabs). An
  // all-space call is unchanged: the renderer's own spaces are that file's unit.
  it("re-indents a tab-indented call's inner lines with the file's own unit", () => {
    const call =
      "\t\t\tCachePlugin({ store: 'redis', options: { url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' } }),";
    const source =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      signature +
      `\n return createApplication({ plugins: [\n${call}\n] });\n}`;
    const wired = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
    expect(wired.manual).toEqual([]);
    expect(wired.source).toContain(
      '\t\t\tCachePlugin({\n' +
        "\t\t\t\t...{ store: 'redis', options: { url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' } },\n" +
        '\t\t\t\t...sources.cache,\n' +
        '\t\t\t}),',
    );
    // The all-space form of the same call keeps the renderer's own spaces.
    const spaced = source.replace(call, `      ${call.slice(3)}`);
    const relaid = withDevtoolSourceWiring(spaced, new Set(['cache-plugin']));
    expect(relaid.source).toContain(
      '      CachePlugin({\n' +
        "        ...{ store: 'redis', options: { url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' } },\n" +
        '        ...sources.cache,\n' +
        '      }),',
    );
  });

  // A config with no `createApp` factory has no scope to wire into: nothing is
  // edited, the source comes back exactly as it was, and every installed row is
  // named as a manual line.
  it('returns the source unchanged with manual guidance when the config has no createApp', () => {
    const source =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\nCachePlugin({ store: 'redis' }),\n";
    const wired = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
    expect(wired.source).toBe(source);
    expect(wired.manual).toContain('CachePlugin({ ...options, ...sources.cache })');
  });

  it('never rewrites plugin examples inside comments, literals or unfamiliar calls', () => {
    const imports = "import { CachePlugin as $Cache } from '@setu-ts/cache-plugin';\n";
    for (const fake of ['// $Cache(),', '/*\n$Cache(),\n*/', "const text = '$Cache(),';"]) {
      const source = imports + signature + '\n' + fake + '\n $Cache(customOptions),\n}';
      const result = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
      expect(result.source).toBe(source);
      expect(result.manual).toEqual(['$Cache({ ...options, ...sources.cache })']);
    }
    // An escape or a template literal in code is outside the language the lexer
    // classifies exactly, so the whole configuration is refused rather than edited.
    for (const fake of ["const text = '\\n$Cache(),';", 'const text = `\n$Cache(),\n`;']) {
      const source = imports + signature + '\n' + fake + '\n $Cache(),\n}';
      const result = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
      expect(result.source).toBe(source);
      expect(result.manual).toEqual(['CachePlugin({ ...options, ...sources.cache })']);
    }
    const source =
      imports +
      '// ): IKernelApplication {\n' +
      signature +
      '\n // ...sources.cache\n $Cache(),\n}';
    const result = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
    expect(result.source).toContain('// ): IKernelApplication {\n');
    expect(result.source).toContain('$Cache({ ...sources.cache })');
  });

  it('preserves source positions while refusing incomplete literals and comments', () => {
    for (const source of [
      "'unterminated",
      '"unterminated',
      '`unterminated',
      '/* unterminated',
      "'trailing\\",
      // Outside the exactly-classified language: escapes, templates, a backslash
      // in code, a raw line break inside a string.
      "const a = 'it\\'s';",
      'const b = `template`;',
      'const c = \\u0061;',
      "const d = 'line\nbreak';",
    ]) {
      expect(maskSourceCode(source)).toBeUndefined();
      expect(maskComments(source)).toBeUndefined();
    }
    const source =
      'const a = \'its\'; /* block\r\ncomment `x` \\ */ const b = "double"; // tail `y`\r\nconst c = 1; // eof';
    const masked = maskSourceCode(source)!;
    expect(masked.length).toBe(source.length);
    expect(masked.match(/[\r\n]/g)).toEqual(source.match(/[\r\n]/g));
    expect(masked).toContain('const a =');
    expect(masked).not.toContain('unterminated');
    const commentedImport =
      "/*\nimport { CachePlugin } from '@setu-ts/cache-plugin';\n*/\n" +
      signature +
      '\n CachePlugin(),\n}';
    expect(withDevtoolSourceWiring(commentedImport, new Set(['cache-plugin'])).source).toBe(
      commentedImport,
    );
  });

  it('preserves module-scope calls and selects only the complete createApp body', () => {
    const outside = 'const reusedCache = [\n  CachePlugin(),\n];\n';
    const source =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      outside +
      signature +
      '\n CachePlugin(customOptions),\n}\n' +
      outside;
    const result = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
    expect(result.source).toBe(source);
    expect(result.manual).toEqual(['CachePlugin({ ...options, ...sources.cache })']);
    for (const incomplete of [
      "'broken",
      'export function createApp(',
      'export function createApp(): Promise<IKernelApplication> {',
      'export function createApp() {',
    ]) {
      expect(factoryScope(incomplete)).toBeUndefined();
    }
    const nested =
      "export function createApp(env = read(() => ({ value: ')' }))) { return { literal: '}' }; }";
    expect(
      factoryScope(nested)?.code.slice(factoryScope(nested)!.start, factoryScope(nested)!.end),
    ).toContain('return { literal:');
  });

  it('prints the import and declaration a pasted manual line needs, and only then', () => {
    const declaration =
      'const sources: Partial<typeof DEVTOOL_SOURCES> = devtool === undefined ? {} : DEVTOOL_SOURCES;';
    const importLine = "import { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';";
    const unclassified = withDevtoolSourceWiring('handwritten()', new Set(['cache-plugin']));
    expect(unclassified.setup).toEqual([
      `Add the import: ${importLine}`,
      'Add as the first statement of createApp, whose second parameter must be the devtool ' +
        `composition: ${declaration}`,
    ]);
    // A commented-out copy of the import is not an import (PR #415 review).
    const commented = withDevtoolSourceWiring(
      `/*\n${importLine}\n*/\nhandwritten()`,
      new Set(['cache-plugin']),
    );
    expect(commented.setup[0]).toBe(`Add the import: ${importLine}`);
    const imported = withDevtoolSourceWiring(
      `${importLine}\nhandwritten()`,
      new Set(['cache-plugin']),
    );
    expect(imported.setup).toHaveLength(1);
    expect(imported.setup[0]).toContain(declaration);
    // One call wired automatically leaves the declaration in place for the other's manual line.
    const mixed =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      "import { HealthPlugin } from '@setu-ts/health-plugin';\n" +
      signature +
      '\n return createApplication({ plugins: [\n  CachePlugin(),\n  HealthPlugin(options),\n] });\n}';
    const partial = withDevtoolSourceWiring(mixed, new Set(['cache-plugin', 'health-plugin']));
    // An automatic edit neither trusts a commented copy nor duplicates a live import.
    const withComment = withDevtoolSourceWiring(
      `/*\n${importLine}\n*/\n${importLine}\n${mixed}`,
      new Set(['cache-plugin', 'health-plugin']),
    );
    expect(withComment.source.split(importLine).length - 1).toBe(2);
    expect(withComment.setup).toEqual([]);
    expect(partial.manual).toHaveLength(1);
    expect(partial.source).toContain(declaration);
    expect(partial.setup).toEqual([]);
    const wired = withDevtoolSourceWiring(partial.source, new Set(['cache-plugin']));
    expect(wired.manual).toEqual([]);
    expect(wired.setup).toEqual([]);
  });

  it('leaves unclassified factories and calls untouched and names the manual option', () => {
    const unclassified = withDevtoolSourceWiring('handwritten()', packages);
    expect(unclassified.source).toBe('handwritten()');
    expect(unclassified.manual).toContain('CachePlugin({ ...options, ...sources.cache })');
    const source =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      signature +
      '\n CachePlugin(options),\n}';
    expect(withDevtoolSourceWiring(source, new Set(['cache-plugin'])).source).toContain(
      'CachePlugin(options)',
    );
    expect(withDevtoolSourceWiring(source, new Set(['cache-plugin'])).manual).toHaveLength(1);
    expect(
      withDevtoolSourceWiring(signature + '\n}', new Set(['cache-plugin'])).manual,
    ).toHaveLength(1);
    const dollarAlias =
      "import { CachePlugin as $Cache } from '@setu-ts/cache-plugin';\n" +
      signature +
      '\n $Cache(),\n}';
    expect(withDevtoolSourceWiring(dollarAlias, new Set(['cache-plugin'])).source).toContain(
      '$Cache({ ...sources.cache })',
    );
    const hostileAlias =
      "import { CachePlugin as Evil\u202e } from '@setu-ts/cache-plugin';\n" +
      signature +
      '\n Evil(),\n}';
    const refused = withDevtoolSourceWiring(hostileAlias, new Set(['cache-plugin']));
    expect(refused.source).toBe(hostileAlias);
    expect(refused.manual.join('\n')).not.toContain('\u202e');
  });

  it('refuses slash expressions rather than extending scope through regex braces', () => {
    const imports = "import { CachePlugin as $Cache } from '@setu-ts/cache-plugin';\n";
    for (const expression of ['/ { /', '/{/', '/}/', '/[{}]/', '8 / 2', '8 /= 2']) {
      const source =
        imports +
        signature +
        '\n const expression = ' +
        expression +
        ';\n return createApplication({ plugins: [$Cache(customOptions)] });\n}\n' +
        'const reused = [\n $Cache(),\n];\nconst closing = /}/;';
      const result = withDevtoolSourceWiring(source, new Set(['cache-plugin']));
      expect(result.source).toBe(source);
      expect(result.manual).toEqual(['CachePlugin({ ...options, ...sources.cache })']);
      expect(factoryScope(source)).toBeUndefined();
      expect(maskSourceCode(source)).toBeUndefined();
    }
  });

  it('reads artifact, job and env names without executing the project', async () => {
    const fs = createFakeFs({
      '/shop/.env.example': '# credentials never copied\nPORT=3000\nSECRET=secret-value\n',
      '/shop/src/jobs/billing.job.ts': 'export async function runBillingJob() {}',
      '/shop/src/jobs/readme.md': 'ignored',
    });
    const names = await readDevtoolSourceNames(fs, '/shop', packages, 'rbac: {}');
    expect(names.envKeys).toEqual(['PORT', 'SECRET']);
    expect(names.artifacts?.['job']).toEqual(['billing']);
    expect(names.authorization).toBe(true);
    expect(renderDevtoolSources(packages, names).contents).not.toContain('secret-value');
    const absent = await readDevtoolSourceNames(createFakeFs(), '/shop', new Set(), '');
    expect(absent.envKeys).toEqual([]);
    const decorated = await readDevtoolSourceNames(fs, '/shop', new Set(['decorator-plugin']), '');
    expect(decorated.artifacts?.['job']).toBeUndefined();
    const custom = await readDevtoolSourceNames(
      createFakeFs({ '/shop/config/local.env.example': 'CUSTOM_KEY=canary-env-value\n' }),
      '/shop',
      packages,
      "import { createApplication } from '@setu-ts/kernel';\n" +
        "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
        "export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: 'config/local.env' })] }); }",
    );
    expect(custom.envKeys).toEqual(['CUSTOM_KEY']);
    expect(renderDevtoolSources(packages, custom).contents).not.toContain('canary-env-value');
    const escaped = await readDevtoolSourceNames(
      fs,
      '/shop',
      packages,
      "import { createApplication } from '@setu-ts/kernel';\n" +
        "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
        "export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '../other' })] }); }",
    );
    expect(escaped.envKeys).toEqual(['PORT', 'SECRET']);
    const customTransport = await readDevtoolSourceNames(
      fs,
      '/shop',
      packages,
      'transport: "custom"',
    );
    expect(customTransport.customBackplane).toBe(true);
    for (const expression of ['8 / 2', '/{/', "'unterminated"]) {
      const unknown = await readDevtoolSourceNames(
        fs,
        '/shop',
        packages,
        "rbac: {}, transport: 'custom'; const expression = " + expression,
      );
      expect(unknown.customBackplane).toBe(true);
      expect(unknown.authorization).toBe(false);
      const policy = renderDevtoolSources(packages, unknown).contents;
      expect(policy).not.toContain('  backplane:');
      expect(policy).not.toContain('authorizationDiagnostics');
      expect(policy).toContain('  cache:');
    }
    // Commented examples are not configuration: a real, confirmed backplane call
    // beside a commented custom one still emits the policy.
    const examples = await readDevtoolSourceNames(
      fs,
      '/shop',
      packages,
      "import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';\n" +
        '// rbac: {}\n// RealtimeBackplanePlugin({ transport: "custom" })\n' +
        'const plugins = [RealtimeBackplanePlugin()];',
    );
    expect(examples.authorization).toBe(false);
    expect(examples.customBackplane).toBe(false);
  });

  it('masks import declarations by grammar, never across unrelated code', () => {
    // The scanner itself, on raw text: none of these specifiers mentions the name.
    const uses = (src: string) => referencesIdentifier(maskImportDeclarations(src), 'CachePlugin');
    expect(uses("import { CachePlugin } from 'x';\n")).toBe(false);
    expect(uses("import {\n  CachePlugin,\n  Other,\n} from 'x';\n")).toBe(false);
    expect(uses("import type { CachePlugin } from 'x';\nimport D, * as ns from 'y';\n")).toBe(
      false,
    );
    // A lazy match to the next `from` would swallow this reference.
    expect(uses("import './x.ts'\nconst c = CachePlugin;\nconst a = Array.from([]);\n")).toBe(true);
    expect(uses("import { CachePlugin } from 'x';\nconst c = CachePlugin();\n")).toBe(true);
    expect(uses("const m = await import('x');\nm.CachePlugin();\n")).toBe(false);
    expect(uses('const RedisCachePlugin = 1;\nconst y = CachePluginX;\n')).toBe(false);
    expect(uses('const spread = [...CachePlugin()];\n')).toBe(true);
  });

  it('keeps literals in the comment-only mask and classifies like the full mask', () => {
    const source = "const a = 'CachePlugin'; // note `x`\nconst b = f(1);\n";
    expect(maskComments(source)).toBe(
      "const a = 'CachePlugin'; " + ' '.repeat('// note `x`'.length) + '\nconst b = f(1);\n',
    );
    expect(maskSourceCode(source)).not.toContain('CachePlugin');
    expect(maskComments("const a = 'unterminated")).toBeUndefined();
    expect(maskComments('const a = 8 / 2;')).toBeUndefined();
    expect(maskComments('const b = `${f(CachePlugin())}`;')).toBeUndefined();
  });

  it('counts a package by every specifier spelling and nothing longer', () => {
    const count = (text: string) => packageSpecifierCount(text, 'cache-plugin');
    expect(count("import { A } from '@setu-ts/cache-plugin';")).toBe(1);
    expect(count('import * as a from "@setu-ts/cache-plugin";')).toBe(1);
    expect(count("import * as a from 'npm:@setu-ts/cache-plugin@^0.8.0';")).toBe(1);
    expect(count("import * as a from 'npm:@jsr/setu-ts__cache-plugin@0.8.0';")).toBe(1);
    expect(count("import * as a from '@setu-ts/cache-plugin/sub';")).toBe(1);
    expect(count("import x from '@setu-ts/cache-plugin-x';")).toBe(0);
    expect(count("import x from '@setu-ts/cache-plugins';")).toBe(0);
    // Callers pass comment-masked text, so a comment never counts.
    expect(count(maskComments('// @setu-ts/cache-plugin is installed\n')!)).toBe(0);
  });

  it('scans import clauses in linear time and refuses non-import text', () => {
    // A regex here backtracked cubically: 10,000 spaces took 104 s (audit round 3).
    const hostile =
      'import X' + ' '.repeat(100_000) + '\n' + ('import ' + ' '.repeat(50) + '\n').repeat(2000);
    const started = performance.now();
    maskImportDeclarations(hostile);
    expect(performance.now() - started).toBeLessThan(5000);
    // Past the scan bound, or not import syntax: left visible (fail closed).
    expect(maskImportDeclarations('import X' + ' '.repeat(5000) + 'from x')).toContain('import X');
    expect(maskImportDeclarations('import X = require("y");')).toContain('import X');
    expect(maskImportDeclarations('import from;')).toContain('import from');
    expect(maskImportDeclarations("import('x');")).toContain('import');
    expect(maskImportDeclarations("import { a } from 'x';").trim()).toBe("'x';");
  });

  // Audit round 5: the lexer must be exact for everything it classifies, and the
  // configuration's meaning must be decidable from its own text. Each row below is
  // outside that language and must be refused, not parsed.
  it('lists exactly the workspace packages as framework packages', async () => {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const members = (await workspaceMembers(root)).map((path) => path.split('/').at(-1)!).sort();
    expect([...FRAMEWORK_PACKAGES].sort()).toEqual(members);
  });

  // Audit round 6 (L1-R5/L2-R5): an unknown `@setu-ts/` name is an import-map
  // alias, and computed member access reaches a property no identifier names.
  it('refuses aliases and computed member access, keeps array literals', () => {
    for (const source of [
      "import * as ns from '@setu-ts/cachealias';",
      "import { RealtimeBackplanePlugin } from '@setu-ts/bpalias';",
      "const o = ({} as never)['constructor'];",
      "const o = x['proto' + 'type'];",
      'const o = f()[k];',
      'const o = a?.[k];',
      'const o = list[0][k];',
      // Audit round 7: a non-null assertion and computed keys, destructuring included.
      "const p = o!['constructor']!['prototype']!;",
      "const { ['constructor']: C } = {} as R;",
      "const o = { a: 1, ['k']: v };",
      "const o = { ['k']: v };",
    ]) {
      expect(maskSourceCode(source), source).toBeUndefined();
    }
    for (const source of [
      "import { CachePlugin } from '@setu-ts/cache-plugin';",
      "import { defineWorkerTask } from '@setu-ts/runtime/worker';",
      'const plugins: readonly IPlugin[] = [a, b];',
      'function f() { return [a]; }',
      'for (const x of [a]) g(x);',
      'const t = { plugins: [...GENERATED_PLUGINS] };',
      'const n = [a, [b]];',
      'f(a, [b]);',
      'const v = c ? [a] : [b];',
      'const w = ![a];',
      'type T = Map<[A, B], C>;',
    ]) {
      expect(maskSourceCode(source), source).toBeDefined();
    }
  });

  // `env['X']` reaches exactly what `env.X` reaches, so a single plain string naming
  // a decidable property is accepted; every shape that could spell or smuggle an
  // undecidable name keeps the round 6 and 7 refusal.
  it('accepts member access by one plain decidable name, refuses every other shape', () => {
    for (const source of [
      "const s = env['JWT_SECRET'] ?? 'd';",
      "const s = env['X'];",
      'const s = env["X"];',
      "const s = env[ 'X' ];",
      "const s = o!['k'];",
      "const s = o?.['k'];",
      "const s = f()['k'];",
      "const s = a['b']['c'];",
      // After a modifier word a computed key names the same property as the plain key.
      "const o = { get ['k']() { return 1; } };",
      "class C { static ['k'] = 1; }",
      // After a keyword the bracket is an array of one string, which reaches nothing.
      "function f() { return ['k']; }",
    ]) {
      expect(maskSourceCode(source), source).toBeDefined();
    }
    for (const source of [
      "const o = x['constructor'];",
      "const o = x['__proto__'];",
      'const o = x["prototype"];',
      "const o = x['globalThis'];",
      "const o = x['k', 'constructor'];",
      "const o = x['k' + y];",
      "const o = x['k']['constructor'];",
      'const o = x[k];',
      "const o = x['a-b'];",
      "const o = x[''];",
      "const o = x['cоnstructor'];",
      "const o = { ['JWT']: v };",
      "const o = x.['k'];",
      "const o = x[/* c */ 'constructor'];",
      "const o = { get ['__proto__']() { return 1; } };",
      "class C { static ['prototype'] = 1; }",
      // Legacy accessor methods reach a prototype through a blanked string argument.
      "const g = ({}).__lookupGetter__('__proto__');",
      "x.__defineGetter__('k', f);",
      "x.__defineSetter__('k', f);",
      "x.__lookupSetter__('k');",
      "const g = x['__lookupGetter__'];",
      "const g = x['__defineGetter__'];",
      "const g = x['__defineSetter__'];",
      "const g = x['__lookupSetter__'];",
      "const o = { a: 1, ['JWT']: v };",
    ]) {
      expect(maskSourceCode(source), source).toBeUndefined();
    }
  });

  it('detects an import map that points a framework name elsewhere', async () => {
    const map = (imports: Record<string, string>) => ({ imports });
    for (const same of [
      { '@setu-ts/cache-plugin': 'npm:@setu-ts/cache-plugin@^0.8.0' },
      { '@setu-ts/runtime/': 'npm:@setu-ts/runtime@^0.8.0/' },
      { '@setu-ts/cache-plugin': 'npm:@jsr/setu-ts__cache-plugin@^0.8.0' },
      { '@setu-ts/rest-starter': '../../packages/starters/rest-starter/src/index.ts' },
      { '@setu-ts/kernel': '/repo/packages/kernel/src/index.ts' },
    ])
      expect(importMapRetargets(map(same)), JSON.stringify(same)).toBe(false);
    for (const other of [
      { '@setu-ts/cachealias': 'npm:@setu-ts/cache-plugin@^0.8.0' },
      { '@setu-ts/health-plugin': 'npm:@setu-ts/cache-plugin@^1' },
      { '@setu-ts/cache-plugin': 'npm:@setu-ts/cache-plugin-evil@^1' },
      // Audit round 7: a path that merely passes through `<pkg>/`.
      { '@setu-ts/storage-plugin': '../storage-plugin/../packages/cache-plugin/src/index.ts' },
      { '@setu-ts/storage-plugin': './vendor/storage-plugin/x.ts' },
      { '@setu-ts/cache-plugin': 'https://example.test/cache.ts' },
    ])
      expect(importMapRetargets(map(other)), JSON.stringify(other)).toBe(true);
    // Keys are compared AFTER JSON decoding: an escaped key is the same key.
    expect(
      importMapRetargets(
        JSON.parse('{"imports":{"@setu-ts\\/storage-plugin":"npm:@setu-ts/cache-plugin@^1"}}'),
      ),
    ).toBe(true);
    expect(
      importMapRetargets({
        scopes: { './x/': { '@setu-ts/health-plugin': 'npm:@setu-ts/cache-plugin@^1' } },
      }),
    ).toBe(true);
    expect(importMapRetargets({ scopes: 'nope' })).toBe(true);
    expect(importMapRetargets({ imports: { '@setu-ts/kernel': 1 } })).toBe(true);
    // An npm dependency map installs the KEY's own package from a version, range,
    // tag or the workspace protocol — the form the CLI writes since 0.9. Anything
    // else installs something the key does not name.
    for (const value of ['^1', '~1.2.0', '0.9.0', 'latest', 'workspace:^', 'workspace:*']) {
      expect(importMapRetargets({ dependencies: { '@setu-ts/kernel': value } }), value).toBe(false);
    }
    for (const value of [
      'npm:evil@1',
      'file:../kernel',
      'git+https://example.test/x.git',
      'https://example.test/kernel.tgz',
      'user/repo',
      './vendor/kernel',
      'workspace:npm:evil@1',
      '',
    ]) {
      expect(importMapRetargets({ devDependencies: { '@setu-ts/kernel': value } }), value).toBe(
        true,
      );
    }
    // In an IMPORT map a bare range is not a specifier at all: still a retarget.
    expect(importMapRetargets({ imports: { '@setu-ts/kernel': '^1' } })).toBe(true);
    expect(importMapRetargets('text')).toBe(false);

    const retarget = JSON.stringify(
      map({ '@setu-ts/health-plugin': 'npm:@setu-ts/cache-plugin@^1' }),
    );
    const clean = JSON.stringify(map({ '@setu-ts/kernel': 'npm:@setu-ts/kernel@^1' }));
    // A workspace root's maps are inherited; an unrelated ancestor's are not.
    expect(
      await frameworkImportsRetargeted(
        createFakeFs({
          '/ws/deno.json': JSON.stringify({
            workspace: ['./apps/*'],
            ...map({ '@setu-ts/health-plugin': 'npm:@setu-ts/cache-plugin@^1' }),
          }),
          '/ws/apps/a/deno.json': clean,
        }),
        '/ws/apps/a',
      ),
    ).toBe(true);
    expect(
      await frameworkImportsRetargeted(
        createFakeFs({ '/up/deno.json': retarget, '/up/a/deno.json': clean }),
        '/up/a',
      ),
    ).toBe(false);
    expect(
      await frameworkImportsRetargeted(
        createFakeFs({
          '/a/deno.json': JSON.stringify({ importMap: './map.json' }),
          '/a/map.json': retarget,
        }),
        '/a',
      ),
    ).toBe(true);
    expect(
      await frameworkImportsRetargeted(
        createFakeFs({ '/a/deno.json': JSON.stringify({ importMap: 'https://x.test/m.json' }) }),
        '/a',
      ),
    ).toBe(true);
    expect(
      await frameworkImportsRetargeted(
        createFakeFs({ '/a/deno.jsonc': '{ // c\n "imports": {}, }', '/a/package.json': '{' }),
        '/a',
      ),
    ).toBe(true);
    expect(await frameworkImportsRetargeted(createFakeFs({ '/a/deno.json': clean }), '/a')).toBe(
      false,
    );
  });

  it('parses import items without backtracking', () => {
    expect(parseImportItem(' CachePlugin ')).toEqual({
      symbol: 'CachePlugin',
      local: 'CachePlugin',
    });
    expect(parseImportItem('CachePlugin  as\tAppCache')).toEqual({
      symbol: 'CachePlugin',
      local: 'AppCache',
    });
    expect(parseImportItem('type CachePluginOptions')).toBeUndefined();
    expect(parseImportItem('a as')).toBeUndefined();
    const started = performance.now();
    expect(parseImportItem(`type${' '.repeat(150_000)}X`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  // Audit round 6 (G-R6): the shape `name(…)` is a call only when no body, return
  // type or arrow follows it and no `function` keyword precedes it.
  it('tells a call from a declaration', () => {
    expect(callsIdentifier('x = [CachePlugin()];', 'CachePlugin')).toBe(true);
    expect(callsIdentifier('CachePlugin(\n  opts,\n),', 'CachePlugin')).toBe(true);
    for (const declaration of [
      '{ CachePlugin() { } }',
      'CachePlugin(): string',
      'CachePlugin() => 1',
      'function CachePlugin() {}',
      'function\n  CachePlugin(a) {}',
      'function CachePlugin(a: string);',
      'CachePlugin',
    ]) {
      expect(callsIdentifier(declaration, 'CachePlugin'), declaration).toBe(false);
    }
  });

  // Audit round 6 (T-R6): the shapes withSourceArgs emits keep their meaning.
  // Audit round 7 (S-R7): only the CLI's own declaration of `sources` is trusted;
  // any other binding of that name is not the managed module and may carry anything.
  it('trusts `sources` only as the CLI declares it', async () => {
    const imported =
      "import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';\n";
    const declaration =
      '\n  const sources: Partial<typeof DEVTOOL_SOURCES> = devtool === undefined ? {} : DEVTOOL_SOURCES;';
    const call = '\n  const p = [RealtimeBackplanePlugin({ ...sources.backplane })];\n}';
    const custom = async (config: string) =>
      (
        await readDevtoolSourceNames(
          createFakeFs({}),
          '/app',
          new Set(['realtime-backplane-plugin']),
          config,
        )
      ).customBackplane;
    expect(await custom(imported + signature + declaration + call)).toBe(false);
    for (const config of [
      "export const sources = { backplane: { transport: 'custom' } };\n" +
        imported +
        signature +
        call,
      imported + signature + declaration + '\n  { const sources = other; }' + call,
      imported + signature + declaration + '\n  const f = (sources: R) => sources;' + call,
      imported + signature + '\n  const x = 1;' + declaration + call,
      imported + 'const y = sources.backplane;\n' + signature + declaration + call,
    ])
      expect(await custom(config), config).toBe(true);

    const cache = "import { CachePlugin } from '@setu-ts/cache-plugin';\n";
    const shadowed =
      'export const sources = { cache: {} };\n' +
      cache +
      signature +
      '\n  return createApplication({ plugins: [\n  CachePlugin(),\n] });\n}';
    const result = withDevtoolSourceWiring(shadowed, new Set(['cache-plugin']));
    expect(result.source).toBe(shadowed);
    expect(result.manual).toEqual(['CachePlugin({ ...options, ...sources.cache })']);
  });

  // Observation O5 (round 7): the caller's override withholds the backplane wiring
  // even when the configuration alone would confirm it.
  it('honours the custom-backplane override', () => {
    const source =
      "import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';\n" +
      signature +
      '\n return createApplication({ plugins: [\n  RealtimeBackplanePlugin(),\n] });\n}';
    const installed = new Set(['realtime-backplane-plugin']);
    expect(withDevtoolSourceWiring(source, installed).source).toContain('...sources.backplane');
    expect(withDevtoolSourceWiring(source, installed, true).source).toBe(source);
  });

  // Audit round 7 (R-R7): closing parentheses are found in one pass, not per reference.
  it('tests many unclosed references in linear time', () => {
    const body = 'CachePlugin(\n'.repeat(20_000);
    const started = performance.now();
    expect(callsIdentifier(body, 'CachePlugin')).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('keeps the committed absent-row fixture in step with the renderer', async () => {
    const fixture = await nodeFs.readFile(
      new URL('../fixtures/devtool-sources-absent.ts', import.meta.url),
      'utf8',
    );
    expect(fixture).toBe(
      renderDevtoolSources(new Set(['cache-plugin']), { project: 'shop' }).contents,
    );
    expect(fixture).not.toContain('  backplane: {');
  });

  it('reads the backplane shapes the CLI itself writes', async () => {
    const imported =
      "import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';\n";
    const names = (call: string) =>
      readDevtoolSourceNames(
        createFakeFs({}),
        '/app',
        new Set(['realtime-backplane-plugin']),
        imported +
          signature +
          '\n  const sources: Partial<typeof DEVTOOL_SOURCES> = devtool === undefined ? {} : DEVTOOL_SOURCES;' +
          `\n  const p = [${call}];\n}`,
      );
    for (const call of [
      'RealtimeBackplanePlugin({ ...sources.backplane })',
      "RealtimeBackplanePlugin({ ...{ transport: 'redis' }, ...sources.backplane })",
      withSourceArgs('realtime-backplane-plugin', '', packages, { project: 'app' }).replace(
        /^/,
        'RealtimeBackplanePlugin(',
      ) + ')',
    ]) {
      expect((await names(call)).customBackplane, call).toBe(false);
    }
    for (const call of [
      "RealtimeBackplanePlugin({ ...{ transport: 'custom' }, ...sources.backplane })",
      'RealtimeBackplanePlugin({ ...other, ...sources.backplane })',
      'RealtimeBackplanePlugin({ ...sources.backplane, ...other })',
      'RealtimeBackplanePlugin({ ...sources.backplanex })',
    ]) {
      expect((await names(call)).customBackplane, call).toBe(true);
    }
    const retargeted = await readDevtoolSourceNames(
      createFakeFs({
        '/app/deno.json': JSON.stringify({
          imports: { '@setu-ts/realtime-backplane-plugin': 'npm:@setu-ts/cache-plugin@^1' },
        }),
      }),
      '/app',
      new Set(['realtime-backplane-plugin']),
      imported + signature + '\n  const p = [RealtimeBackplanePlugin()];\n}',
    );
    expect(retargeted.customBackplane).toBe(true);
  });

  it('refuses every construct outside the decidable language', () => {
    const refused: readonly string[] = [
      "const s = 'a\u2028b';",
      '#!/usr/bin/env deno\nconst a = 1;',
      'class A { #x = 1; }',
      '<!-- x\nconst a = 1;',
      'const a = 1;\n--> x',
      'const éa = 1;',
      "const ns = await import('@setu-ts/' + 'cache-plugin');",
      "import * as cp from 'cachealias';",
      "import * as cp from /* note */ 'cachealias';",
      "import 'side-effect';",
      "export { a } from 'bare';",
      ...[
        'Object',
        'Reflect',
        'Proxy',
        'constructor',
        'prototype',
        '__proto__',
        'setPrototypeOf',
        'defineProperty',
        'defineProperties',
        'globalThis',
        'self',
        'window',
        'eval',
        'Function',
        'require',
      ].map((name) => `const v = ${name};`),
    ];
    for (const source of refused) {
      expect(maskSourceCode(source), source).toBeUndefined();
      expect(maskComments(source), source).toBeUndefined();
    }
    const classified: readonly string[] = [
      "import { A } from '@setu-ts/cache-plugin';",
      "import { A } from './local.ts';",
      "import { A } from '../up.ts';",
      'const meta = import.meta.url;',
      '// comment with — non-ASCII, `ticks`, \\ and #!\nconst a = 1;',
      '/* Object.assign(globalThis) */ const a = 1;',
    ];
    for (const source of classified) expect(maskSourceCode(source), source).toBeDefined();
    // U+2028/U+2029 end a line comment exactly as a newline does: what follows is code.
    for (const separator of ['\u2028', '\u2029']) {
      expect(maskSourceCode(`// note${separator}const c = f();`)).toContain('const c = f();');
    }
  });

  it('scans the factory signature in linear time', () => {
    const source =
      'export function createApp()' + ' '.repeat(150_000) + ': IKernelApplication & object {\n}';
    const started = performance.now();
    expect(factoryScope(source)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(5000);
    expect(
      factoryScope('export function createApp()   :   IKernelApplication   {\n}'),
    ).toBeUndefined();
    expect(factoryScope('export function createApp() : IKernelApplication {\n}')).toBeDefined();
    expect(factoryScope('export function createApp()\n  : IApplication\n  {\n}')).toBeDefined();
  });

  it('never rescans text an import scan already passed', () => {
    // Without the resume index, each of these lines rescans the next 4 KiB: ~12 s.
    const lines = ('import {' + ' '.repeat(40) + '\n').repeat(40_000);
    const started = performance.now();
    maskImportDeclarations(lines);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('withholds the backplane policy for call shapes it cannot classify', async () => {
    const fs = createFakeFs({});
    const custom = async (config: string) =>
      (await readDevtoolSourceNames(fs, '/shop', packages, config)).customBackplane === true;
    const head = "import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';\n";
    for (const tail of [
      'const p = RealtimeBackplanePlugin(',
      'const p = RealtimeBackplanePlugin(]',
      "const p = RealtimeBackplanePlugin('memory');",
      'const p = RealtimeBackplanePlugin({}, extra);',
      "const p = RealtimeBackplanePlugin({ transport: 'redis' } as Options);",
      'type T = typeof RealtimeBackplanePlugin;',
    ])
      expect(await custom(head + tail), tail).toBe(true);
    for (const declaration of [
      "import { RealtimeBackplanePlugin as 1x } from '@setu-ts/realtime-backplane-plugin';\n",
      "import { Other } from '@setu-ts/realtime-backplane-plugin';\n",
      "// import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';\n",
    ]) {
      expect(await custom(`${declaration}const p = RealtimeBackplanePlugin();`), declaration).toBe(
        true,
      );
    }
    // An alias that is a valid identifier is followed through.
    expect(
      await custom(
        "import { RealtimeBackplanePlugin as Rb } from '@setu-ts/realtime-backplane-plugin';\n" +
          'const p = Rb();',
      ),
    ).toBe(false);
  });

  // Security audit L2 (rounds 1 and 2): the policy is emitted only when the
  // configuration CONFIRMS a supported transport. Each spelling below was a real
  // bypass of a narrower recognizer, so the table is the specification.
  it('emits the backplane policy only for a confirmed supported transport', async () => {
    const fs = createFakeFs({});
    const imported =
      "import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';\n";
    const custom = async (config: string) =>
      (await readDevtoolSourceNames(fs, '/shop', packages, config)).customBackplane === true;
    const confirmed: readonly string[] = [
      'RealtimeBackplanePlugin()',
      "RealtimeBackplanePlugin({ transport: 'redis', url: 'redis://127.0.0.1:6379' })",
      'RealtimeBackplanePlugin({ transport: "memory" })',
    ];
    for (const call of confirmed) {
      expect(await custom(`${imported}const p = [${call}];`), call).toBe(false);
    }
    const withheld: readonly string[] = [
      // Audit round 7: a literal naming no transport reads it from the prototype.
      'RealtimeBackplanePlugin({})',
      "RealtimeBackplanePlugin({ url: 'redis://127.0.0.1:6379' })",
      "RealtimeBackplanePlugin({ transport: 'custom', backplane })",
      "RealtimeBackplanePlugin({ 'transport': 'custom' })",
      'RealtimeBackplanePlugin({ "transport": "custom" })',
      "RealtimeBackplanePlugin({ ['transport']: 'custom' })",
      'RealtimeBackplanePlugin({ transport })',
      'RealtimeBackplanePlugin({ ...opts })',
      "RealtimeBackplanePlugin({ transport: '\\x63ustom' })",
      "RealtimeBackplanePlugin({ transport: '' as string || 'custom' })",
      'RealtimeBackplanePlugin({ transport: `custom` })',
      'RealtimeBackplanePlugin(opts)',
      "RealtimeBackplanePlugin({ get transport() { return 'custom'; } })",
      "RealtimeBackplanePlugin({ tr\\u0061nsport: 'custom' })",
      'RealtimeBackplanePlugin({ transport: kind })',
    ];
    for (const call of withheld) {
      expect(await custom(`${imported}const p = [${call}];`), call).toBe(true);
    }
    // Audit round 3: a custom call hidden in a template substitution, a second
    // import form, a prototype carrying the transport, or a non-call reference
    // BESIDE a confirmed call each withholds the policy.
    for (const config of [
      `${imported}const p = [RealtimeBackplanePlugin()];\n` +
        "const t = `${RealtimeBackplanePlugin({ transport: 'custom', backplane })}`;",
      `${imported}import { RealtimeBackplanePlugin as X } from "@setu-ts/realtime-backplane-plugin";\n` +
        "const p = [RealtimeBackplanePlugin(), X({ transport: 'custom' })];",
      `${imported}const p = [RealtimeBackplanePlugin({ __proto__: proto })];`,
      `${imported}const make = RealtimeBackplanePlugin;\n` +
        "const p = [RealtimeBackplanePlugin(), make({ transport: 'custom' })];",
      `${imported}type T = typeof RealtimeBackplanePlugin;\nconst p = [RealtimeBackplanePlugin()];`,
      // A reference followed directly by a balanced `{…}` is the one shape only
      // the call guard refuses: without it this reads as a call with no argument.
      `${imported}class X extends RealtimeBackplanePlugin {}\nconst p = [RealtimeBackplanePlugin()];`,
      // Audit round 4: an escaped alias, a `jsr:` second import, or a template
      // hiding a custom call — each beside a dead plain call.
      `${imported}const p = [RealtimeBackplanePlugin(), R\\u0065altimeBackplanePlugin({ transport: 'custom', backplane })];`,
      `${imported}import { RealtimeBackplanePlugin as X } from 'npm:@setu-ts/realtime-backplane-plugin@^0.8.0';\n` +
        "const p = [RealtimeBackplanePlugin(), X({ transport: 'custom', backplane })];",
      `${imported}const o = \`\${\`/*\`}\`;\nconst c = RealtimeBackplanePlugin({ transport: 'custom', backplane });\n// */\n` +
        'const p = [RealtimeBackplanePlugin()];',
    ])
      expect(await custom(config), config).toBe(true);
    // Audit round 5: prototype or global mutation, an import-map alias, and a call
    // hidden behind a U+2028-terminated comment each withhold the policy.
    for (const config of [
      `${imported}Object.assign(Object.prototype, { transport: 'custom', backplane: x });\n` +
        'const p = [RealtimeBackplanePlugin({})];',
      `${imported}({}).constructor.prototype.transport = 'custom';\n` +
        'const p = [RealtimeBackplanePlugin({})];',
      `${imported}import { RealtimeBackplanePlugin as X } from 'rbalias';\n` +
        "const p = [RealtimeBackplanePlugin(), X({ transport: 'custom', backplane })];",
      `${imported}// note\u2028const c = RealtimeBackplanePlugin({ transport: 'custom', backplane });\n` +
        'const p = [RealtimeBackplanePlugin()];',
    ])
      expect(await custom(config), config).toBe(true);
    // An alias, a second import form, or no import at all confirms nothing.
    expect(await custom(`${imported}const make = RealtimeBackplanePlugin;\nmake({});`)).toBe(true);
    expect(
      await custom(
        `${imported}import * as rb from '@setu-ts/realtime-backplane-plugin';\n` +
          'const p = [RealtimeBackplanePlugin()];',
      ),
    ).toBe(true);
    expect(await custom('const p = [RealtimeBackplanePlugin()];')).toBe(true);
    expect(await custom(`${imported}const unused = 1;`)).toBe(true);
    const policy = renderDevtoolSources(packages, {
      project: 'shop',
      customBackplane: true,
    }).contents;
    expect(policy).not.toContain('  backplane:');
  });
});
