/**
 * The setu.E005 module rule: a used value import of an artifact's registered
 * symbols, default or namespace, directly or through re-exports.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { scanArtifacts } from '../../../src/utils/artifact-scanner.ts';
import { scanModuleArtifacts } from '../../../src/utils/module-scanner.ts';
import { JOBS_SEAM } from '../../../src/seams/jobs.ts';
import { PLUGINS_SEAM } from '../../../src/seams/plugins.ts';
import { FUNCTIONAL_SERVICES_SEAM } from '../../../src/seams/services.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { SHAPES } from '../diagnostics/hand-registration-shapes.ts';

const S = 'SerializableCheckPlugin';
const DEFAULTS = 'SERIALIZABLE_DEFAULTS';
const ARTIFACT_PATH = 'src/plugins/serializable-check.plugin.ts';
const ARTIFACT_SPEC = `./${ARTIFACT_PATH}`;
const ARTIFACT_SOURCE = `export function ${S}() { return {}; }\nexport const ${DEFAULTS} = {};\n`;
const BARREL_SOURCE =
  `import { ${S} } from './serializable-check.plugin.ts';\n` +
  `export const GENERATED_PLUGINS = [${S}()];\n`;

interface ModuleRuleRow {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
  readonly config: string;
  readonly registered: boolean;
}

const ROWS: readonly ModuleRuleRow[] = [
  {
    name: 'M1 — namespace with a computed name',
    files: {},
    config:
      `import * as p from '${ARTIFACT_SPEC}';\n` +
      `app.register(p['Serializable' + 'CheckPlugin']());\n`,
    registered: true,
  },
  {
    name: 'M2 — namespace values iterated at run time',
    files: {},
    config:
      `import * as p from '${ARTIFACT_SPEC}';\n` +
      'for (const f of Object.values(p)) app.register(f());\n',
    registered: true,
  },
  {
    name: 'M3 — re-exported under another name and imported aliased',
    files: {
      'src/plugins/all.ts': `export { ${S} as Check } from './serializable-check.plugin.ts';\n`,
    },
    config: `import { Check as C } from './src/plugins/all.ts';\nC();\n`,
    registered: true,
  },
  {
    name: 'M4 — named import used',
    files: {},
    config: `import { ${S} } from '${ARTIFACT_SPEC}';\n${S}();\n`,
    registered: true,
  },
  {
    name: 'M5 — aliased named import used',
    files: {},
    config: `import { ${S} as Y } from '${ARTIFACT_SPEC}';\nY();\n`,
    registered: true,
  },
  {
    name: 'M6 — string-named import aliased and used',
    files: {},
    config: `import { "${S}" as Y } from '${ARTIFACT_SPEC}';\nY();\n`,
    registered: true,
  },
  {
    name: 'M7 — default import used',
    files: {},
    config: `import Check from '${ARTIFACT_SPEC}';\napp.register(Check());\n`,
    registered: true,
  },
  {
    name: 'M8 — namespace member used',
    files: {},
    config: `import * as p from '${ARTIFACT_SPEC}';\np.${S}();\n`,
    registered: true,
  },
  {
    name: 'M9 — namespace computed key used',
    files: {},
    config: `import * as p from '${ARTIFACT_SPEC}';\n` + 'const k = pick();\np[k]();\n',
    registered: true,
  },
  {
    name: 'M10 — namespace destructured under an alias',
    files: {},
    config: `import * as p from '${ARTIFACT_SPEC}';\n` + `const { ${S}: P } = p;\nP();\n`,
    registered: true,
  },
  {
    name: 'M11 — helper binding from the artifact file used',
    files: {},
    config: `import { ${DEFAULTS} as D } from '${ARTIFACT_SPEC}';\n` + 'use(D);\n',
    registered: false,
  },
  {
    name: 'M12 — type-only imports in type positions',
    files: {},
    config:
      `import type * as p from '${ARTIFACT_SPEC}';\n` +
      `import type { ${S} as Y } from '${ARTIFACT_SPEC}';\n` +
      `import { type ${S} as Z } from '${ARTIFACT_SPEC}';\n` +
      `let x: p.${S};\nlet y: Y;\nlet z: Z;\n`,
    registered: false,
  },
  {
    name: 'M13 — value imports never used',
    files: {},
    config:
      `import * as p from '${ARTIFACT_SPEC}';\n` +
      `import Check from '${ARTIFACT_SPEC}';\n` +
      `import { ${S} as Y } from '${ARTIFACT_SPEC}';\n`,
    registered: false,
  },
  {
    name: 'M14 — alias only in a comment and a type annotation',
    files: {},
    config:
      `import { ${S} as Y } from '${ARTIFACT_SPEC}';\n` + '// Y is the alias\nlet value: Y;\n',
    registered: false,
  },
  {
    name: 'M15 — .js specifier resolves to .ts',
    files: {},
    config: `import Check from './src/plugins/serializable-check.plugin.js';\n` + 'Check();\n',
    registered: true,
  },
  {
    name: 'M16 — extensionless specifier resolves to .ts',
    files: {},
    config: `import Check from './src/plugins/serializable-check.plugin';\n` + 'Check();\n',
    registered: true,
  },
  {
    name: 'M17 — specifier with . and .. segments normalized',
    files: {},
    config:
      `import Check from './src/other/../plugins/serializable-check.plugin.ts';\n` + 'Check();\n',
    registered: true,
  },
  {
    name: 'M18 — bare specifier is unresolved',
    files: {},
    config: `import Check from '@app/plugins/serializable-check.plugin.ts';\n` + 'Check();\n',
    registered: false,
  },
  {
    name: 'M19 — bare specifier still decided by the name rule',
    files: {},
    config: `import { ${S} } from '@app/plugins/serializable-check.plugin.ts';\n${S}();\n`,
    registered: true,
  },
  {
    name: 'M20 — specifier climbing above the root is unresolved',
    files: {},
    config: `import Check from '../x/src/plugins/serializable-check.plugin.ts';\n` + 'Check();\n',
    registered: false,
  },
  {
    name: 'M21 — directory index resolves and re-exports',
    files: {
      'src/plugins/bundle/index.ts': `export { ${S} as Check } from '../serializable-check.plugin.ts';\n`,
    },
    config: `import { Check as C } from './src/plugins/bundle';\nC();\n`,
    registered: true,
  },
  {
    name: 'M22 — export star re-exports the used name',
    files: {
      'src/plugins/all.ts': "export * from './serializable-check.plugin.ts';\n",
    },
    config: `import { ${S} as C } from './src/plugins/all.ts';\nC();\n`,
    registered: true,
  },
  {
    name: 'M23 — export star does not invent an unrelated name',
    files: {
      'src/plugins/all.ts':
        "export * from './serializable-check.plugin.ts';\n" +
        "export { Other } from './other.ts';\n",
      'src/plugins/other.ts': 'export const Other = 1;\n',
    },
    config: "import { Other as O } from './src/plugins/all.ts';\nO();\n",
    registered: false,
  },
  {
    name: 'M24 — two renamed re-export hops',
    files: {
      'src/plugins/b.ts': `export { ${S} as Mid } from './serializable-check.plugin.ts';\n`,
      'src/plugins/a.ts': "export { Mid as Last } from './b.ts';\n",
    },
    config: "import { Last as L } from './src/plugins/a.ts';\nL();\n",
    registered: true,
  },
  {
    name: 'M25 — local re-export of an imported binding',
    files: {
      'src/plugins/all.ts':
        `import { ${S} as X } from './serializable-check.plugin.ts';\n` +
        'export { X as Check };\n',
    },
    config: "import { Check as C } from './src/plugins/all.ts';\nC();\n",
    registered: true,
  },
  {
    name: 'M26 — default re-export of an imported default binding',
    files: {
      'src/plugins/all.ts': "import X from './serializable-check.plugin.ts';\nexport default X;\n",
    },
    config: "import D from './src/plugins/all.ts';\nD();\n",
    registered: true,
  },
  {
    name: 'M27 — namespace of a re-exporting module',
    files: {
      'src/plugins/all.ts': "export * from './serializable-check.plugin.ts';\n",
    },
    config: "import * as all from './src/plugins/all.ts';\n" + 'Object.values(all);\n',
    registered: true,
  },
  {
    name: 'M28 — export star as a namespace imported aliased',
    files: {
      'src/plugins/all.ts': "export * as ns from './serializable-check.plugin.ts';\n",
    },
    config: `import { ns as n } from './src/plugins/all.ts';\n` + `n.${S}();\n`,
    registered: true,
  },
  {
    name: 'M29 — type-only re-export does not count',
    files: {
      'src/plugins/all.ts': `export type { ${S} as Check } from './serializable-check.plugin.ts';\n`,
    },
    config: "import { Check as C } from './src/plugins/all.ts';\n" + 'let c: C;\n',
    registered: false,
  },
  {
    name: 'M30 — generated barrel imported as an aggregate',
    files: { 'src/plugins/index.ts': BARREL_SOURCE },
    config:
      "import { GENERATED_PLUGINS } from './src/plugins/index.ts';\n" +
      'export function createApp() {\n' +
      '  return { plugins: [...GENERATED_PLUGINS] };\n' +
      '}\n',
    registered: false,
  },
  {
    name: 'M31 — generated barrel imported as a namespace',
    files: { 'src/plugins/index.ts': BARREL_SOURCE },
    config:
      "import * as gen from './src/plugins/index.ts';\n" +
      'const plugins = gen.GENERATED_PLUGINS;\n',
    registered: false,
  },
  {
    name: 'M32 — listing-only seam re-export imported aliased',
    files: {
      'src/services/widget.service.ts': 'export function describeWidget(): string { return ""; }\n',
      'src/services/index.ts': "export { describeWidget } from './widget.service.ts';\n",
    },
    config:
      "import { describeWidget as describe } from './src/services/index.ts';\n" +
      'export const widget = describe();\n',
    registered: false,
  },
  {
    name: 'M33 — unparsable config has the module rule off',
    files: {},
    config: `import Check from '${ARTIFACT_SPEC}';\n` + 'Check();\nexport const = ;\n',
    registered: false,
  },
  {
    name: 'M34 — import() fallback counts a static value import',
    files: {},
    config:
      `import Check from '${ARTIFACT_SPEC}';\n` +
      "async function load() {\n  await import('./src/plugins/extra.ts');\n}\n",
    registered: true,
  },
  {
    name: 'M35 — helper only, plugin from the barrel',
    files: { 'src/plugins/index.ts': BARREL_SOURCE },
    config:
      "import { GENERATED_PLUGINS } from './src/plugins/index.ts';\n" +
      `import { ${DEFAULTS} } from '${ARTIFACT_SPEC}';\n` +
      'app.register(GENERATED_PLUGINS);\n' +
      `use(${DEFAULTS});\n`,
    registered: false,
  },
  {
    name: 'M37 — helper through a renamed re-export',
    files: {
      'src/plugins/all.ts': `export { ${DEFAULTS} as D } from './serializable-check.plugin.ts';\n`,
    },
    config: "import { D } from './src/plugins/all.ts';\nuse(D);\n",
    registered: false,
  },
  {
    name: 'M38 — namespace of the artifact file used only for a helper',
    files: {},
    config: `import * as p from '${ARTIFACT_SPEC}';\nuse(p.${DEFAULTS});\n`,
    registered: true,
  },
  {
    name: 'M39 — direct default import after a barrel that uses up the visit cap',
    files: {
      'src/lib/all.ts': Array.from(
        { length: 300 },
        (_, index) => `export { X${index} } from './leaf.ts';\n`,
      ).join(''),
      'src/lib/leaf.ts': Array.from(
        { length: 300 },
        (_, index) => `export const X${index} = ${index};\n`,
      ).join(''),
    },
    config:
      "import * as all from './src/lib/all.ts';\n" +
      `import Check from '${ARTIFACT_SPEC}';\n` +
      'use(Object.values(all));\n' +
      'app.register(Check());\n',
    registered: true,
  },
  {
    name: 'M40 — star re-export into an artifact that re-exports its own symbol',
    files: {
      [ARTIFACT_PATH]: `export { ${S} } from '../impl/check.ts';\nexport const ${DEFAULTS} = {};\n`,
      'src/impl/check.ts': `export function ${S}() { return {}; }\n`,
      'src/lib/all.ts': "export * from '../plugins/serializable-check.plugin.ts';\n",
      'src/lib/top.ts': `export { ${S} as Check } from './all.ts';\n`,
    },
    config: "import { Check as C } from './src/lib/top.ts';\napp.register(C());\n",
    registered: true,
  },
  {
    name: 'M41 — a star re-export hidden by the module declaring the name itself',
    files: {
      'src/all.ts': `export { ${S} as Check } from './plugins/serializable-check.plugin.ts';\n`,
      'src/lib.ts': "export function Check() { return {}; }\nexport * from './all.ts';\n",
    },
    config: "import { Check } from './src/lib.ts';\napp.register(Check());\n",
    registered: false,
  },
  {
    name: 'M42 — a star re-export hidden by a named re-export of the name',
    files: {
      'src/all.ts': `export { ${S} as Check } from './plugins/serializable-check.plugin.ts';\n`,
      'src/wrapper.ts': 'export function Check() { return {}; }\n',
      'src/lib.ts': "export { Check } from './wrapper.ts';\nexport * from './all.ts';\n",
    },
    config: "import { Check } from './src/lib.ts';\napp.register(Check());\n",
    registered: false,
  },
];

function seedFor(files: Readonly<Record<string, string>>, config: string) {
  const seed: Record<string, string> = {
    [`/app/${ARTIFACT_PATH}`]: ARTIFACT_SOURCE,
    '/app/setu.config.ts': config,
  };
  for (const [path, source] of Object.entries(files)) seed[`/app/${path}`] = source;
  return seed;
}

function scanPlugin(files: Readonly<Record<string, string>>, config: string) {
  return scanArtifacts(createFakeFs(seedFor(files, config)), '/app', [PLUGINS_SEAM]);
}

describe('setu.E005 module rule decision table', () => {
  it.each(ROWS)('$name', async ({ files, config, registered }) => {
    const scan = await scanPlugin(files, config);
    if (registered) {
      expect(scan.manual, config).toEqual([
        { path: ARTIFACT_PATH, symbol: S, wiredIn: 'setu.config.ts' },
      ]);
      expect(scan.artifacts['plugin'], config).toEqual([]);
    } else {
      expect(scan.manual, config).toEqual([]);
      expect(scan.artifacts['plugin'], config).toEqual(['serializable-check']);
    }
  });
});

describe('hand-registration mention shapes through scanArtifacts', () => {
  it.each(SHAPES)('$name', async ({ source, registered }) => {
    const scan = await scanPlugin({}, source);
    if (registered) {
      expect(scan.manual, source).toEqual([
        { path: ARTIFACT_PATH, symbol: S, wiredIn: 'setu.config.ts' },
      ]);
      expect(scan.artifacts['plugin'], source).toEqual([]);
    } else {
      expect(scan.manual, source).toEqual([]);
      expect(scan.artifacts['plugin'], source).toEqual(['serializable-check']);
    }
  });
});

describe('module rule on a listing-only seam', () => {
  it('lists a service the config imports aliased through its re-export barrel', async () => {
    const fs = createFakeFs({
      '/app/src/services/widget.service.ts':
        'export function describeWidget(): string { return ""; }\n',
      '/app/src/services/index.ts': "export { describeWidget } from './widget.service.ts';\n",
      '/app/setu.config.ts':
        "import { describeWidget as describe } from './src/services/index.ts';\n" +
        'export const widget = describe();\n',
    });
    const scan = await scanArtifacts(fs, '/app', [FUNCTIONAL_SERVICES_SEAM]);
    expect(scan.manual).toEqual([]);
    expect(scan.artifacts['service']).toEqual(['widget']);
  });
});

describe('module rule on the jobs seam', () => {
  it('M36 — keeps a job processor listed when the config imports only its job helpers', async () => {
    const jobPath = 'src/jobs/nightly.job.ts';
    const fs = createFakeFs({
      '/app/setu.config.ts':
        "import { NIGHTLY_JOB, runNightlyJob } from './src/jobs/nightly.job.ts';\n" +
        'export const schedule = {\n' +
        '  job: NIGHTLY_JOB,\n' +
        '  run: () => runNightlyJob({ id: "1" }),\n' +
        '};\n',
      [`/app/${jobPath}`]:
        "export const NIGHTLY_JOB = 'nightly';\n" +
        'export async function runNightlyJob(data: { id: string }): Promise<void> {\n' +
        '  await Promise.resolve(data);\n' +
        '}\n' +
        'export function createNightlyJobProcessor() { return {}; }\n',
    });
    const scan = await scanArtifacts(fs, '/app', [JOBS_SEAM]);
    expect(scan.manual).toEqual([]);
    expect(scan.artifacts['job']).toEqual(['nightly']);
  });
});

describe('module rule on the semantic-search app shape', () => {
  it('keeps the embeddings plugin listed when the config also imports a helper from its file', async () => {
    const fs = createFakeFs({
      '/app/setu.config.ts':
        "import { GENERATED_PLUGINS } from './src/plugins/index.ts';\n" +
        "import { embeddingDimensions } from './src/plugins/embeddings.plugin.ts';\n" +
        'export function createApp() {\n' +
        '  return { plugins: [...GENERATED_PLUGINS], dimensions: embeddingDimensions({}) };\n' +
        '}\n',
      '/app/src/plugins/index.ts':
        "import { EmbeddingsPlugin } from './embeddings.plugin.ts';\n" +
        'export const GENERATED_PLUGINS = [EmbeddingsPlugin()];\n',
      '/app/src/plugins/embeddings.plugin.ts':
        'export function embeddingDimensions(env: Record<string, string | undefined>): number {\n' +
        '  return Number(env.EMBED_DIMENSIONS ?? "1024");\n' +
        '}\n' +
        'export function EmbeddingsPlugin() { return {}; }\n',
    });
    const scan = await scanArtifacts(fs, '/app', [PLUGINS_SEAM]);
    expect(scan.manual).toEqual([]);
    expect(scan.artifacts['plugin']).toEqual(['embeddings']);
  });
});

describe('module scan module rule', () => {
  it('reports an aliased default import of a module controller as manual', async () => {
    const controllerPath = 'src/modules/orders/orders.controller.ts';
    const fs = createFakeFs({
      '/app/setu.config.ts': `import Register from './${controllerPath}';\nRegister();\n`,
      [`/app/${controllerPath}`]: 'export function registerOrdersRoutes() {}\n',
    });
    const scan = await scanModuleArtifacts(fs, '/app', 'orders');
    expect(scan.manual).toEqual([
      {
        path: controllerPath,
        symbol: 'registerOrdersRoutes',
        wiredIn: 'setu.config.ts',
      },
    ]);
    expect(scan.artifacts['controller']).toEqual([]);
  });
});
