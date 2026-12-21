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
  wiringFacts,
} from '../../../src/utils/artifact-scanner.ts';
import { loadConfigParser, parseFile } from '../../../src/diagnostics/config-ast.ts';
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
      await wiringFacts({
        path: 'setu.config.ts',
        source:
          "import { registerAdminRoutes } from './src/controllers/admin.controller.ts';\n" +
          'registerAdminRoutes(app.router);',
      }),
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
      await wiringFacts({
        path: 'setu.config.ts',
        source: "import { registerGeneratedRoutes } from './src/controllers/index.ts';",
      }),
    );

    expect(scan.names).toEqual(['admin']);
    expect(scan.manual).toEqual([]);
  });

  it('matches whole identifiers only', async () => {
    const scan = await readArtifactNames(
      fsWith(['admin.controller.ts'], { 'src/controllers/admin.controller.ts': adminModule }),
      '/app',
      ROUTES,
      await wiringFacts({
        path: 'setu.config.ts',
        source: 'registerAdminRoutesLegacy(app.router);',
      }),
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

  it('parses the same config once across scans and reparses a changed one', async () => {
    let parses = 0;
    const loader = async () => {
      parses++;
      return await loadConfigParser();
    };
    const files = {
      'src/controllers/admin.controller.ts': adminModule,
      'setu.config.ts': '// memo probe\nregisterAdminRoutes(app.router);',
    };
    await scanArtifacts(fsWith(['admin.controller.ts'], files), '/app', [ROUTES], loader);
    await scanArtifacts(fsWith(['admin.controller.ts'], files), '/app', [ROUTES], loader);
    expect(parses).toBe(1);

    const changed = await scanArtifacts(
      fsWith(['admin.controller.ts'], { ...files, 'setu.config.ts': '// memo probe\n' }),
      '/app',
      [ROUTES],
      loader,
    );
    expect(parses).toBe(2);
    expect(changed.manual).toEqual([]);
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
      await wiringFacts({
        path: 'setu.config.ts',
        source:
          "import { describeWidget } from './src/services/index.ts';\nconst x = describeWidget;",
      }),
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

describe('hand-registration shapes through scanArtifacts (setu.E005)', () => {
  const pluginModule = 'export function SerializableCheckPlugin(): unknown { return {}; }';
  const symbol = 'SerializableCheckPlugin';
  const pluginPath = 'src/plugins/serializable-check.plugin.ts';
  const pluginImport = `import { ${symbol} } from './${pluginPath}';`;
  const aliasImport = `import { ${symbol} as P } from './${pluginPath}';`;
  // Through scanArtifacts, the one path every command takes: it reads and parses
  // setu.config.ts once before any family asks whether the artifact is wired by hand.
  const scanPlugin = async (source: string) => {
    const all = await scanArtifacts(
      fsWith(['serializable-check.plugin.ts'], {
        [pluginPath]: pluginModule,
        'setu.config.ts': source,
      }),
      '/app',
      [PLUGINS_SEAM],
    );
    return { names: all.artifacts['plugin'], manual: all.manual };
  };
  const expectManual = async (source: string) => {
    const scan = await scanPlugin(source);
    expect(scan.names).toEqual([]);
    expect(scan.manual).toEqual([{ path: pluginPath, symbol, wiredIn: 'setu.config.ts' }]);
  };
  const expectKeptInBarrel = async (source: string) => {
    const scan = await scanPlugin(source);
    expect(scan.manual).toEqual([]);
    expect(scan.names).toEqual(['serializable-check']);
    expect(PLUGINS_SEAM.renderBarrel({ plugin: scan.names })).toContain(symbol);
  };

  it('reports plan row 5: an aliased import used in code', async () => {
    await expectManual(`${aliasImport}\nexport function createApp() { app.register(P()); }\n`);
  });

  it('reports plan row 8: a namespace import destructured under an alias', async () => {
    await expectManual(
      `import * as p from './${pluginPath}';\n` +
        `const { ${symbol}: P } = p;\n` +
        'app.register(P());\n',
    );
  });

  it('reports plan row 10: a dynamic import behind Object.freeze', async () => {
    await expectManual(
      'const options = Object.freeze({});\n' +
        'export async function createApp() {\n' +
        `  const { ${symbol}: P } = await import('./${pluginPath}');\n` +
        '  app.register(P());\n' +
        '}\n',
    );
  });

  it('keeps plan row 20: a plain import that is never used', async () => {
    await expectKeptInBarrel(`${pluginImport}\n`);
  });

  it('keeps plan row 21: declaration and specifier type-only imports', async () => {
    await expectKeptInBarrel(
      `import type { ${symbol} as Type } from './${pluginPath}';\n` +
        `import { type ${symbol} as Value } from './${pluginPath}';\n`,
    );
  });

  it('reports plan row 25: object keys and method keys (Object.keys reads them)', async () => {
    await expectManual(
      `const value = { ${symbol}: false };\n` + `const methods = { ${symbol}() {} };\n`,
    );
  });

  it('keeps plan row 19: a comment naming the artifact', async () => {
    await expectKeptInBarrel(
      `// ${symbol} is generated; do not register it by hand.\n` +
        'export function createApp() {}\n',
    );
  });

  it('reports plan row 1: a registration in real code', async () => {
    await expectManual(`export function createApp() { app.register(${symbol}()); }\n`);
  });

  it('falls back to plan row 11: raw text when the source does not parse', async () => {
    const source = `export const = ;\n// ${symbol}\n`;
    expect(parseFile(await loadConfigParser(), source)).toBeUndefined();
    await expectManual(source);
  });

  it('parses the same config once across scans and reparses a changed one', async () => {
    let parses = 0;
    const loader = async () => {
      parses++;
      return await loadConfigParser();
    };
    const files = {
      [pluginPath]: pluginModule,
      'setu.config.ts': `// memo probe\napp.register(${symbol}());`,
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
        'setu.config.ts': `// memo probe\nconst changed = 2;\n`,
      }),
      '/app',
      [PLUGINS_SEAM],
      loader,
    );
    expect(parses).toBe(2);
    expect(changed.artifacts['plugin']).toEqual(['serializable-check']);
    expect(changed.manual).toEqual([]);
  });
});
