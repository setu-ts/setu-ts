/**
 * Adoption reporting and the manual-wiring skip (M70g — register rows X4-4 and F2).
 *
 * The scanner admits any file matching a family's suffix and exports, so a
 * hand-written module in a seam directory becomes the CLI's on the next unrelated
 * `setu generate`. Since M68 refuses a duplicate `METHOD path`, an adopted file that
 * the project ALSO registers by hand stops the application booting — and the error
 * names the developer's file and `setu.config.ts`, neither of which they touched.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IFileSystem, StatResult } from '@setu-ts/common';

import {
  readArtifactNames,
  readProjectWiring,
  scanArtifacts,
  wiringRegisters,
} from '../../../src/utils/artifact-scanner.ts';
import { loadConfigParser, parseConfigAst } from '../../../src/diagnostics/config-ast.ts';
import { FUNCTIONAL_CONTROLLERS_SEAM } from '../../../src/seams/http.ts';
import { PLUGINS_SEAM } from '../../../src/seams/plugins.ts';
import { FUNCTIONAL_SERVICES_SEAM } from '../../../src/seams/services.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

const FILE_STAT: StatResult = { isFile: true, isDirectory: false, size: 12 };
const ROUTES = FUNCTIONAL_CONTROLLERS_SEAM;

/**
 * A filesystem double over an explicit path → contents map.
 *
 * Explicit rather than generated, because the two signals under test are the CONTENTS
 * of two specific files — the barrel and `setu.config.ts` — and a double that answers
 * every read with well-formed source cannot tell them apart.
 *
 * @param entries - What `readdir` returns for the seam directory
 * @param files - Path (relative to the project root) → source text
 * @returns The double, satisfying the required members of IFileSystem
 */
function fsWith(entries: readonly string[], files: Readonly<Record<string, string>>): IFileSystem {
  const relative = (path: string): string => path.replace(/^\/app\//, '');
  return {
    realPath: (path) => Promise.resolve(path),
    readdir: () => Promise.resolve(entries),
    stat: () => Promise.resolve(FILE_STAT),
    readFile: (path: string) => {
      const source = files[relative(path)];
      if (source === undefined) return Promise.reject(new Error('NotFound'));
      return Promise.resolve(new TextEncoder().encode(source));
    },
    writeFile: () => Promise.reject(new Error('unused')),
    mkdir: () => Promise.reject(new Error('unused')),
    rm: () => Promise.reject(new Error('unused')),
  };
}

async function wiringOf(source: string) {
  return { path: 'setu.config.ts', source, ast: await parseConfigAst(source) };
}

/** A module exporting exactly what the routes barrel imports from it. */
const adminModule = 'export function registerAdminRoutes(): void {}';
const reportModule = 'export function registerReportRoutes(): void {}';

/** A barrel already naming one artifact — what an earlier `generate` wrote. */
const barrelNaming = (symbols: readonly string[]): string =>
  symbols.map((s) => `import { ${s} } from './x.controller.ts';`).join('\n');

describe('artifact adoption', () => {
  it('reports a file the existing barrel does not already name', async () => {
    const scan = await readArtifactNames(
      fsWith(['admin.controller.ts'], {
        'src/controllers/admin.controller.ts': adminModule,
        'src/controllers/index.ts': barrelNaming(['registerReportRoutes']),
      }),
      '/app',
      ROUTES,
    );

    expect(scan.names).toEqual(['admin']);
    expect(scan.adopted).toEqual([
      { path: 'src/controllers/admin.controller.ts', barrel: 'src/controllers/index.ts' },
    ]);
  });

  it('stays quiet about a file the barrel already names', async () => {
    // The claim happened on some earlier run. Reporting it again on every generate
    // would make the diagnostic noise rather than news.
    const scan = await readArtifactNames(
      fsWith(['admin.controller.ts'], {
        'src/controllers/admin.controller.ts': adminModule,
        'src/controllers/index.ts': barrelNaming(['registerAdminRoutes']),
      }),
      '/app',
      ROUTES,
    );

    expect(scan.names).toEqual(['admin']);
    expect(scan.adopted).toEqual([]);
  });

  it('reports every artifact when no barrel exists yet', async () => {
    const scan = await readArtifactNames(
      fsWith(['admin.controller.ts'], { 'src/controllers/admin.controller.ts': adminModule }),
      '/app',
      ROUTES,
    );

    expect(scan.adopted.map((a) => a.path)).toEqual(['src/controllers/admin.controller.ts']);
  });
});

describe('manual-wiring skip', () => {
  it('reads the wiring module on a filesystem without realPath, where there is no containment to verify', async () => {
    const fs = createFakeFs({
      '/app/setu.config.ts': 'registerAdminRoutes(app.router);',
    });
    delete (fs as { realPath?: unknown }).realPath;

    expect(await readProjectWiring(fs, '/app')).toEqual({
      path: 'setu.config.ts',
      source: 'registerAdminRoutes(app.router);',
    });
  });

  it('leaves a hand-registered artifact out of the barrel and says why', async () => {
    // X4-4 exactly: `registerAdminRoutes(router)` called from `setu.config.ts`, then
    // an unrelated `setu generate route report` adopts the file and the app stops
    // booting with `Route 'GET /login' is already registered`.
    const scan = await readArtifactNames(
      fsWith(['admin.controller.ts', 'report.controller.ts'], {
        'src/controllers/admin.controller.ts': adminModule,
        'src/controllers/report.controller.ts': reportModule,
      }),
      '/app',
      ROUTES,
      await wiringOf(
        "import { registerAdminRoutes } from './src/controllers/admin.controller.ts';\n" +
          'registerAdminRoutes(app.router);',
      ),
    );

    expect(scan.names).toEqual(['report']);
    expect(scan.manual).toEqual([
      {
        path: 'src/controllers/admin.controller.ts',
        symbol: 'registerAdminRoutes',
        wiredIn: 'setu.config.ts',
      },
    ]);
  });

  it('does not fire on the aggregate export a generated project imports', async () => {
    // A scaffolded config imports `registerGeneratedRoutes`, never a per-artifact
    // symbol — which is exactly why the per-artifact symbol is a reliable signal.
    const scan = await readArtifactNames(
      fsWith(['admin.controller.ts'], { 'src/controllers/admin.controller.ts': adminModule }),
      '/app',
      ROUTES,
      await wiringOf("import { registerGeneratedRoutes } from './src/controllers/index.ts';"),
    );

    expect(scan.names).toEqual(['admin']);
    expect(scan.manual).toEqual([]);
  });

  it('matches whole identifiers only', async () => {
    const scan = await readArtifactNames(
      fsWith(['admin.controller.ts'], { 'src/controllers/admin.controller.ts': adminModule }),
      '/app',
      ROUTES,
      await wiringOf('registerAdminRoutesLegacy(app.router);'),
    );

    expect(scan.names).toEqual(['admin']);
    expect(scan.manual).toEqual([]);
  });
});

describe('scanArtifacts aggregation', () => {
  it('reads the wiring module once and aggregates both new lists', async () => {
    let configReads = 0;
    const base = fsWith(['admin.controller.ts'], {
      'src/controllers/admin.controller.ts': adminModule,
      'setu.config.ts': 'registerAdminRoutes(app.router);',
    });
    const fs: IFileSystem = {
      ...base,
      readFile: (path: string) => {
        if (path.endsWith('setu.config.ts')) configReads++;
        return base.readFile(path);
      },
    };

    const scan = await scanArtifacts(fs, '/app', [ROUTES, ROUTES]);

    expect(configReads).toBe(1);
    expect(scan.manual).toHaveLength(2);
    expect(scan.adopted).toEqual([]);
  });
});

describe('a barrel that registers nothing', () => {
  // The functional services barrel is the one seam whose `exports` is empty, because
  // it is a convenience re-export rather than a registration site — its own header
  // tells the developer to `import { describeThing } from './src/services/index.ts'`.
  // Taking that symbol's presence in `setu.config.ts` as a hand REGISTRATION drops the
  // artifact from the barrel, which breaks the very import the CLI documented: the
  // project stops compiling (TS2305) from a command that reported success.
  it('never treats a re-exported symbol as a hand registration', async () => {
    const fs = fsWith(['widget.service.ts'], {
      'src/services/widget.service.ts': 'export function describeWidget(): string { return ""; }',
      'src/services/index.ts': "export { describeWidget } from './widget.service.ts';",
    });

    const scan = await readArtifactNames(
      fs,
      '/app',
      FUNCTIONAL_SERVICES_SEAM,
      await wiringOf(
        "import { describeWidget } from './src/services/index.ts';\nconst x = describeWidget;",
      ),
    );

    expect(scan.manual).toEqual([]);
    expect(scan.names).toEqual(['widget']);
  });

  // The adoption report exists because a newly claimed artifact that is ALSO wired by
  // hand is registered twice. A re-export barrel registers nothing, so claiming a file
  // into it carries no such risk, and its "now registered by the generated barrel"
  // wording would be false. A fresh functional scaffold ships a service the CLI wrote
  // and never scaffolds this barrel, so reporting it put the claim on every generate.
  it('reports no adoption into a re-export barrel, which registers nothing', async () => {
    const fs = fsWith(['greeting.service.ts'], {
      'src/services/greeting.service.ts':
        'export function describeGreeting(): string { return ""; }',
    });

    const scan = await readArtifactNames(fs, '/app', FUNCTIONAL_SERVICES_SEAM);

    expect(scan.names).toEqual(['greeting']);
    expect(scan.adopted).toEqual([]);
  });

  it('still reports a hand registration for a barrel that IS a registration site', () => {
    // The distinction is the seam's own `exports`: a registration barrel exports an
    // AGGREGATE, so a per-artifact symbol in the config can only be a direct import
    // from the artifact module.
    expect(FUNCTIONAL_SERVICES_SEAM.exports).toEqual([]);
    expect(ROUTES.exports.length).toBeGreaterThan(0);
  });
});

describe('manual registration detection (setu.E005)', () => {
  const pluginModule = 'export function SerializableCheckPlugin(): unknown { return {}; }';
  // Through scanArtifacts, the one path every command takes: it reads setu.config.ts
  // and parses its references before any family looks for a hand registration.
  const scanPlugin = async (source: string) => {
    const all = await scanArtifacts(
      fsWith(['serializable-check.plugin.ts'], {
        'src/plugins/serializable-check.plugin.ts': pluginModule,
        'setu.config.ts': source,
      }),
      '/app',
      [PLUGINS_SEAM],
    );
    return { names: all.artifacts['plugin'], manual: all.manual };
  };
  const expectKeptInBarrel = async (source: string) => {
    const scan = await scanPlugin(source);
    expect(scan.manual).toEqual([]);
    expect(scan.names).toEqual(['serializable-check']);
    expect(PLUGINS_SEAM.renderBarrel({ plugin: scan.names })).toContain('SerializableCheckPlugin');
  };

  it('ignores a symbol that appears only in a line comment and keeps it in the barrel', async () => {
    await expectKeptInBarrel(
      '// SerializableCheckPlugin is generated; do not register it by hand.\n' +
        'export function createApp() {}\n',
    );
  });

  it('ignores a symbol that appears only in a block comment and keeps it in the barrel', async () => {
    await expectKeptInBarrel(
      '/* SerializableCheckPlugin is generated; do not register it by hand. */\n' +
        'export function createApp() {}\n',
    );
  });

  it('ignores a leftover import beside a commented-out registration and keeps it in the barrel', async () => {
    await expectKeptInBarrel(
      "import { SerializableCheckPlugin } from './src/plugins/serializable-check.plugin.ts';\n" +
        '// app.register(SerializableCheckPlugin());\n' +
        'export function createApp() {}\n',
    );
  });

  it('ignores a type-only import of the plugin and keeps it in the barrel', async () => {
    await expectKeptInBarrel(
      "import type { SerializableCheckPlugin } from './src/plugins/serializable-check.plugin.ts';\n" +
        'export function createApp() {}\n',
    );
  });

  it('ignores the plugin name used only as an object key and keeps it in the barrel', async () => {
    await expectKeptInBarrel('export const options = { SerializableCheckPlugin: false };\n');
  });

  it('reports an aliased import used in code as hand-registered', async () => {
    const scan = await scanPlugin(
      "import { SerializableCheckPlugin as Check } from './src/plugins/serializable-check.plugin.ts';\n" +
        'export function createApp() { app.register(Check()); }\n',
    );

    expect(scan.names).toEqual([]);
    expect(scan.manual).toEqual([
      {
        path: 'src/plugins/serializable-check.plugin.ts',
        symbol: 'SerializableCheckPlugin',
        wiredIn: 'setu.config.ts',
      },
    ]);
  });

  it('keeps an aliased import that is never used in the barrel', async () => {
    await expectKeptInBarrel(
      "import { SerializableCheckPlugin as Check } from './src/plugins/serializable-check.plugin.ts';\n" +
        'export function createApp() {}\n',
    );
  });

  it('keeps a type-only aliased import in the barrel', async () => {
    await expectKeptInBarrel(
      "import type { SerializableCheckPlugin as Check } from './src/plugins/serializable-check.plugin.ts';\n" +
        'export function createApp() {}\n',
    );
  });

  it('reports a dynamic import with a renamed destructure as hand-registered', async () => {
    const scan = await scanPlugin(
      'export async function createApp() {\n' +
        "  const { SerializableCheckPlugin: P } = await import('./src/plugins/serializable-check.plugin.ts');\n" +
        '  app.register(P());\n' +
        '}\n',
    );

    expect(scan.names).toEqual([]);
    expect(scan.manual).toEqual([
      {
        path: 'src/plugins/serializable-check.plugin.ts',
        symbol: 'SerializableCheckPlugin',
        wiredIn: 'setu.config.ts',
      },
    ]);
  });

  it('reports a symbol registered in real code as hand-registered', async () => {
    const scan = await scanPlugin(
      'export function createApp() { app.register(SerializableCheckPlugin()); }\n',
    );

    expect(scan.names).toEqual([]);
    expect(scan.manual).toEqual([
      {
        path: 'src/plugins/serializable-check.plugin.ts',
        symbol: 'SerializableCheckPlugin',
        wiredIn: 'setu.config.ts',
      },
    ]);
  });

  it('does not report a symbol inside a string literal and keeps it in the barrel', async () => {
    await expectKeptInBarrel("export const label = 'SerializableCheckPlugin';\n");
  });

  it('ignores a comment beside a template literal and keeps the plugin in the barrel', async () => {
    await expectKeptInBarrel(
      'const label = `generated`;\n' +
        '// SerializableCheckPlugin is generated; do not register it by hand.\n' +
        'export function createApp() {}\n',
    );
  });

  it('ignores a comment beside a division and keeps the plugin in the barrel', async () => {
    await expectKeptInBarrel(
      'const ratio = width / height;\n' +
        '// SerializableCheckPlugin is generated; do not register it by hand.\n' +
        'export function createApp() {}\n',
    );
  });

  it('ignores a comment beside a string escape and keeps the plugin in the barrel', async () => {
    await expectKeptInBarrel(
      "const label = 'line\\nnext';\n" +
        '// SerializableCheckPlugin is generated; do not register it by hand.\n' +
        'export function createApp() {}\n',
    );
  });

  it('ignores a comment beside Object.freeze and globalThis and keeps the plugin in the barrel', async () => {
    await expectKeptInBarrel(
      'const options = Object.freeze({ plugins: [] });\n' +
        'const scope = globalThis;\n' +
        '// SerializableCheckPlugin is generated; do not register it by hand.\n' +
        'export function createApp() {}\n',
    );
  });

  it('falls back to raw text when the source does not parse', async () => {
    // The raw text still names the symbol in a comment, and the fail-safe side
    // is "registered".
    const source = 'export const = ;\n// SerializableCheckPlugin\n';
    expect((await parseConfigAst(source)).undecidable?.reason).toMatch(/^could not parse/);
    const scan = await scanPlugin(source);

    expect(scan.names).toEqual([]);
    expect(scan.manual).toEqual([
      {
        path: 'src/plugins/serializable-check.plugin.ts',
        symbol: 'SerializableCheckPlugin',
        wiredIn: 'setu.config.ts',
      },
    ]);
  });

  it('parses the same source once across scans and reparses a changed source', async () => {
    let parses = 0;
    const loader = async () => {
      parses++;
      return await loadConfigParser();
    };
    const pluginPath = 'src/plugins/serializable-check.plugin.ts';
    const files = {
      [pluginPath]: pluginModule,
      'setu.config.ts': 'const memoProbe = 1;\n',
    };
    await scanArtifacts(
      fsWith(['serializable-check.plugin.ts'], files),
      '/app',
      [PLUGINS_SEAM],
      loader,
    );
    await scanArtifacts(
      fsWith(['serializable-check.plugin.ts'], files),
      '/app',
      [PLUGINS_SEAM],
      loader,
    );
    expect(parses).toBe(1);

    const changed = await scanArtifacts(
      fsWith(['serializable-check.plugin.ts'], {
        ...files,
        'setu.config.ts': 'const memoProbe = 1;\nconst changed = 2;\n',
      }),
      '/app',
      [PLUGINS_SEAM],
      loader,
    );
    expect(parses).toBe(2);
    expect(changed.artifacts['plugin']).toEqual(['serializable-check']);
  });
});

describe('wiring registration rule', () => {
  it('decides a parsed config from references and value-import aliases', async () => {
    const imported = await wiringOf(
      "import { SerializableCheckPlugin } from './src/plugins/serializable-check.plugin.ts';\n" +
        'export const options = { SerializableCheckPlugin: false };\n',
    );
    expect(wiringRegisters(imported, 'SerializableCheckPlugin')).toBe(false);

    const used = await wiringOf('const plugins = [SerializableCheckPlugin];\n');
    expect(wiringRegisters(used, 'SerializableCheckPlugin')).toBe(true);

    const aliasedUsed = await wiringOf(
      "import { SerializableCheckPlugin as Check } from './src/plugins/serializable-check.plugin.ts';\n" +
        'const plugin = Check;\n',
    );
    expect(wiringRegisters(aliasedUsed, 'SerializableCheckPlugin')).toBe(true);
    const aliasedUnused = await wiringOf(
      "import { SerializableCheckPlugin as Check } from './src/plugins/serializable-check.plugin.ts';\n",
    );
    expect(wiringRegisters(aliasedUnused, 'SerializableCheckPlugin')).toBe(false);

    const stopped = await wiringOf('const scope = globalThis; // SerializableCheckPlugin\n');
    expect(stopped.ast.undecidable?.reason).toBe('globalThis');
    expect(wiringRegisters(stopped, 'SerializableCheckPlugin')).toBe(false);
    const stoppedUsed = await wiringOf(
      'const scope = globalThis; const plugin = SerializableCheckPlugin;\n',
    );
    expect(wiringRegisters(stoppedUsed, 'SerializableCheckPlugin')).toBe(true);
  });

  it('falls back to raw text for failed parses, budget refusals and dynamic imports', async () => {
    const syntax = await wiringOf('export const = ;\n// SerializableCheckPlugin\n');
    expect(syntax.ast.undecidable?.reason).toMatch(/^could not parse/);
    expect(wiringRegisters(syntax, 'SerializableCheckPlugin')).toBe(true);

    const source = 'const SerializableCheckPlugin = true;';
    const tooLarge = {
      path: 'setu.config.ts',
      source,
      ast: await parseConfigAst(source, { usedBytes: 0, limitBytes: 1 }),
    };
    expect(tooLarge.ast.undecidable?.reason).toBe('too-large');
    expect(wiringRegisters(tooLarge, 'SerializableCheckPlugin')).toBe(true);

    const dynamic = await wiringOf(
      "const { SerializableCheckPlugin: P } = await import('./src/plugins/serializable-check.plugin.ts');\n" +
        'app.register(P());\n',
    );
    expect(dynamic.ast.undecidable?.reason).toBe('dynamic import(');
    expect(wiringRegisters(dynamic, 'SerializableCheckPlugin')).toBe(true);
  });
});
