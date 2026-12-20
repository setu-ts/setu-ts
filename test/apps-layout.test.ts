/**
 * Keeps the example applications in the layout the CLI scaffolds.
 *
 * The expected layout is not written down here: it is read from projects the
 * real CLI generates from this tree's source. So when the generator changes
 * its layout, this test fails and names what moved, and the examples are
 * brought along instead of drifting.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ts from 'typescript';
import { run } from '../scripts/lib/run.ts';

const ROOT = resolve(import.meta.dirname, '..');
const APPS = join(ROOT, 'apps');
const CLI = join(ROOT, 'packages/cli');
const SOURCE_REGISTER = join(ROOT, 'scripts/lib/source-register.ts');

/** Every file of one project, keyed by its path relative to the project root. */
type Snapshot = ReadonlyMap<string, string>;

/** What a generated project looks like, read from the CLI's own output. */
interface Layout {
  /** The composition file, relative to the project root. */
  readonly configFile: string;
  /** The factory the composition file exports. */
  readonly factory: string;
  /** The signals the generated entry handles. */
  readonly signals: readonly string[];
  /** The module the generated tests import their runner from. */
  readonly testRunner: string;
  /** The symbol the module index exports, per generator style. */
  readonly moduleIndexSymbol: { readonly functional: string; readonly classBased: string };
  /** How the module index imports one feature, with `<feature>` as a placeholder. */
  readonly featureImport: { readonly functional: string; readonly classBased: string };
}

const GENERATED_FEATURE = 'widget';

// ---------------------------------------------------------------- scaffolding

async function cli(args: readonly string[]): Promise<void> {
  const { code, stderr } = await run(
    process.execPath,
    ['--import', 'tsx', '--import', SOURCE_REGISTER, 'src/bin.ts', ...args],
    { cwd: CLI, capture: 'file', timeoutMs: 120_000 },
  );
  if (code !== 0) throw new Error(`setu ${args.join(' ')} exited ${code}: ${stderr}`);
}

/** Scaffolds a `rest` project in the given style and generates one feature module into it. */
async function scaffold(parent: string, style: 'functional' | 'class-based'): Promise<string> {
  await cli(
    ['new', style, '--template', 'rest', '--style', style, '--runtime', 'node'].concat([
      '--dir',
      parent,
      '--yes',
    ]),
  );
  const project = join(parent, style);
  // The first module takes the scaffold's greeting example with it.
  await cli(['generate', 'module', GENERATED_FEATURE, '--dir', project, '--adopt-controllers']);
  return project;
}

async function snapshot(directory: string): Promise<Snapshot> {
  const files = new Map<string, string>();
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'build' || entry.name.startsWith('.')) {
        continue;
      }
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.set(relative(directory, path), await readFile(path, 'utf8'));
    }
  };
  await walk(directory);
  return files;
}

function required(project: Snapshot, path: string): string {
  const content = project.get(path);
  if (content === undefined) throw new Error(`the generated project has no ${path}`);
  return content;
}

function match(source: string, pattern: RegExp, what: string): string {
  const found = pattern.exec(source)?.[1];
  if (found === undefined) throw new Error(`could not read ${what} from the generated project`);
  return found;
}

/** A Setu workspace container holds `setu.workspace.json` at its root. */
async function isWorkspaceContainer(directory: string): Promise<boolean> {
  try {
    return (await stat(join(directory, 'setu.workspace.json'))).isFile();
  } catch {
    return false;
  }
}

/**
 * One snapshot per app under `appsRoot`, in directory order.
 *
 * A directory holding `setu.workspace.json` is a Setu workspace container
 * rather than an app: its root has no composition file or entry of its own,
 * so it is not snapshotted. Each of its `apps/*` members is snapshotted as
 * its own app, keyed `<container>/<member>`; its `libs/*` are not apps at
 * all. The caller checks each container for its root `smoke.ts`.
 */
async function collectApps(appsRoot: string): Promise<{
  readonly apps: Map<string, Snapshot>;
  readonly containers: string[];
}> {
  const found = new Map<string, Snapshot>();
  const containers: string[] = [];
  for (const entry of await readdir(appsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(appsRoot, entry.name);
    if ((await stat(join(directory, 'package.json')).catch(() => null)) === null) continue;
    if (await isWorkspaceContainer(directory)) {
      containers.push(entry.name);
      const members = await readdir(join(directory, 'apps'), { withFileTypes: true }).catch(
        () => [],
      );
      for (const member of members) {
        if (!member.isDirectory()) continue;
        const memberDirectory = join(directory, 'apps', member.name);
        if ((await stat(join(memberDirectory, 'package.json')).catch(() => null)) === null)
          continue;
        found.set(`${entry.name}/${member.name}`, await snapshot(memberDirectory));
      }
      continue;
    }
    found.set(entry.name, await snapshot(directory));
  }
  return { apps: found, containers };
}

/** The exported declaration of `symbol`, up to the next blank line. */
function declarationOf(source: string, symbol: string): string {
  const start = source.search(new RegExp(`export (?:function|const) ${symbol}\\b`));
  if (start === -1) throw new Error(`the generated module index does not export ${symbol}`);
  const end = source.indexOf('\n\n', start);
  return source.slice(start, end === -1 ? undefined : end);
}

/** Whether `source` refers to the identifier `name`. */
function mentions(source: string, name: string): boolean {
  return new RegExp(`\\b${name}\\b`).test(source);
}

/** The feature folders under `src/modules/`. */
function featureFolders(app: Snapshot): Set<string> {
  return new Set(
    [...app.keys()]
      .map((path) => /^src\/modules\/([^/]+)\//.exec(path)?.[1])
      .filter((feature): feature is string => feature !== undefined),
  );
}

/** The source with its import statements removed, so an unused import counts as no use. */
function withoutImports(source: string): string {
  return source.replace(/^import[\s\S]*?from '[^']+';$/gm, '');
}

/** Reads the layout facts this gate holds the examples to. */
function readLayout(functional: Snapshot, classBased: Snapshot): Layout {
  const main = required(functional, 'main.ts');
  const configFile = match(main, /from '\.\/([\w.-]+\.ts)'/, "the entry's composition import");
  const factory = match(
    required(functional, configFile),
    /export (?:async )?function (\w+)/,
    'the factory',
  );
  const signals = match(main, /for \(const signal of \[([^\]]+)\]/, 'the handled signals')
    .split(',')
    .map((signal) => signal.trim().replace(/'/g, ''));
  const testRunner = match(
    required(functional, 'test/app.test.ts'),
    /from '(node:test|vitest|bun:test)'/,
    'the test runner',
  );
  const functionalIndex = required(functional, 'src/modules/index.ts');
  const classIndex = required(classBased, 'src/modules/index.ts');
  // The import the index's exported symbol actually uses: a class-based index
  // also imports controllers and services for deprecated compatibility arrays,
  // which say nothing about how a feature is activated.
  const featureImport = (index: string, symbol: string): string => {
    const declaration = declarationOf(index, symbol);
    for (const [, names = '', from = ''] of index.matchAll(/import \{([^}]+)\} from '([^']+)'/g)) {
      const usedByDeclaration = names.split(',').some((name) => mentions(declaration, name.trim()));
      if (usedByDeclaration && from.startsWith(`./${GENERATED_FEATURE}/`)) {
        return from.replaceAll(GENERATED_FEATURE, '<feature>');
      }
    }
    throw new Error(`could not read how the generated ${symbol} imports a feature`);
  };
  const functionalSymbol = match(functionalIndex, /export function (\w+)/, 'the module index');
  const classSymbol = match(classIndex, /export const (\w+)/, 'the class-based module index');
  return {
    configFile,
    factory,
    signals,
    testRunner,
    moduleIndexSymbol: { functional: functionalSymbol, classBased: classSymbol },
    featureImport: {
      functional: featureImport(functionalIndex, functionalSymbol),
      classBased: featureImport(classIndex, classSymbol),
    },
  };
}

// ---------------------------------------------------------------------- rules

/** A layout rule: an empty list means the app follows it. */
type Rule = (app: Snapshot, layout: Layout) => string[];

/** Finds router verbs without treating cache/map operations or quoted examples as routes. */
function registersRoutes(source: string): boolean {
  const file = ts.createSourceFile('routes.ts', source, ts.ScriptTarget.Latest, true);
  const routers = new Set(['router', 'routes']);
  const verbs = new Set(['get', 'post', 'put', 'patch', 'delete']);
  const isRouter = (node: ts.Expression): boolean =>
    (ts.isIdentifier(node) && routers.has(node.text)) ||
    (ts.isPropertyAccessExpression(node) && node.name.text === 'router');
  const bindings = (node: ts.Node): void => {
    if ((ts.isParameter(node) || ts.isVariableDeclaration(node)) && ts.isIdentifier(node.name)) {
      if (node.type !== undefined) {
        if (/\bIRouterApi\b/.test(node.type.getText(file))) routers.add(node.name.text);
        else routers.delete(node.name.text);
      }
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
        if (isRouter(node.initializer)) routers.add(node.name.text);
        else if (ts.isNewExpression(node.initializer)) routers.delete(node.name.text);
      }
    }
    ts.forEachChild(node, bindings);
  };
  bindings(file);
  let found = false;
  const calls = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      verbs.has(node.expression.name.text) &&
      isRouter(node.expression.expression)
    )
      found = true;
    ts.forEachChild(node, calls);
  };
  calls(file);
  return found;
}

const RULES = {
  /** The application is composed in the generated composition file, by the generated factory. */
  composition(app, layout) {
    const config = app.get(layout.configFile);
    if (config === undefined) return [`has no ${layout.configFile}`];
    return new RegExp(`export (?:async )?function ${layout.factory}\\b`).test(config)
      ? []
      : [`${layout.configFile} does not export ${layout.factory}()`];
  },

  /** The entry builds the app through the factory and handles the generated shutdown signals. */
  entry(app, layout) {
    const main = app.get('main.ts');
    if (main === undefined) return ['has no main.ts'];
    const problems: string[] = [];
    if (!main.includes(`from './${layout.configFile}'`)) {
      problems.push(`main.ts does not import from ./${layout.configFile}`);
    }
    for (const signal of layout.signals) {
      if (!main.includes(`'${signal}'`)) problems.push(`main.ts does not handle ${signal}`);
    }
    if (!main.includes('onSignal?.('))
      problems.push('main.ts does not register through runtime.onSignal');
    return problems;
  },

  /** The smoke check uses the test runner the generated tests use. */
  smoke(app, layout) {
    const smoke = app.get('smoke.ts');
    if (smoke === undefined) return ['has no smoke.ts'];
    return smoke.includes(`from '${layout.testRunner}'`)
      ? []
      : [`smoke.ts does not use ${layout.testRunner}`];
  },

  /** Routes are declared in controllers: no `src/**\/*.routes.ts` beside them. */
  controllers(app) {
    return [...app.keys()]
      .filter((path) => path.startsWith('src/') && path.endsWith('.routes.ts'))
      .map((path) => `${path} registers routes outside a controller (name it *.controller.ts)`);
  },

  /** Generated flat projects use src/controllers; feature projects use src/modules. */
  routeLocation(app) {
    return [...app.entries()]
      .filter(
        ([path, source]) =>
          path.startsWith('src/') &&
          !path.startsWith('src/modules/') &&
          !path.startsWith('src/controllers/') &&
          /\.[cm]?[jt]sx?$/.test(path) &&
          registersRoutes(source),
      )
      .map(([path]) => `${path} registers routes outside src/modules/ or src/controllers/`);
  },

  /** Feature helpers use the feature name; generated artifacts may have their own names. */
  featureFiles(app) {
    const problems: string[] = [];
    for (const path of app.keys()) {
      const parts = /^src\/modules\/([^/]+)\/([^/]+)$/.exec(path);
      if (parts === null) continue;
      const [, feature, file] = parts as unknown as [string, string, string];
      // `setu g service report --module notes` writes report.service.ts,
      // just as g controller and g schema can add independently named files.
      const generatedArtifact = /^[a-z][a-z0-9-]*\.(?:controller|service|schemas)\.ts$/.test(file);
      if (file !== 'index.ts' && !file.startsWith(`${feature}.`) && !generatedArtifact) {
        problems.push(`${path} is neither a generated artifact nor a feature-named helper`);
      }
    }
    return problems;
  },

  /** A module index exports the generated symbol, imports every feature the generated way, and is wired. */
  moduleIndex(app, layout) {
    const features = featureFolders(app);
    const index = app.get('src/modules/index.ts');
    if (index === undefined) {
      return features.size === 0 ? [] : ['has feature folders but no src/modules/index.ts'];
    }
    const style = index.includes(`export const ${layout.moduleIndexSymbol.classBased}`)
      ? 'classBased'
      : 'functional';
    const symbol = layout.moduleIndexSymbol[style];
    const problems: string[] = [];
    if (!new RegExp(`export (?:function|const) ${symbol}\\b`).test(index)) {
      problems.push(`src/modules/index.ts does not export ${symbol}`);
    }
    for (const feature of features) {
      const expected = layout.featureImport[style].replaceAll('<feature>', feature);
      if (!index.includes(`'${expected}'`)) {
        problems.push(`src/modules/index.ts does not import ${expected}`);
      }
    }
    // Used, not merely imported: a function index must be called, an array spread or passed.
    const config = withoutImports(app.get(layout.configFile) ?? '');
    const wired =
      style === 'functional'
        ? new RegExp(`\\b${symbol}\\s*\\(`).test(config)
        : mentions(config, symbol);
    if (!wired) {
      problems.push(`${layout.configFile} does not use ${symbol} from src/modules/index.ts`);
    }
    return problems;
  },
} satisfies Record<string, Rule>;

type RuleName = keyof typeof RULES;

/**
 * Where an example departs from the generated layout, and why.
 *
 * Each entry must still be needed: an exception whose rule now passes fails
 * this test, so the list only shrinks when an example comes into line.
 */
const EXCEPTIONS: Readonly<Record<string, Partial<Record<RuleName, string>>>> = {
  cloudflare: {
    entry: 'A Worker is started by workerd through worker.ts; main.ts only explains how to run it.',
  },
  cqrs: {
    entry: 'main.ts is a run-and-exit demonstration, not a server.',
  },
  'cqrs-decorators': {
    entry: 'main.ts is the same run-and-exit demonstration as cqrs, not a server.',
  },
  microservices: {
    composition:
      'It composes two services, one factory each under src/service-a/ and src/service-b/.',
    entry: 'main.ts is a run-and-exit demonstration of two services, not a server.',
    routeLocation:
      'Each independently composed service keeps its route in src/service-a/ or src/service-b/.',
  },
  'microservices-decorators': {
    composition:
      'Like microservices, it composes two services, one factory each under src/service-a/ and src/service-b/.',
    entry:
      'main.ts is the same run-and-exit demonstration of two services as microservices, not a server.',
  },
  'plugin-development': {
    routeLocation:
      'The greeting plugin demonstrates registering its contributed route in src/plugins/.',
  },
};

/**
 * Examples `setu check` still refuses, with the finding ids it reports and why.
 * An agent starting from an example runs `setu check` first (its brief says
 * so), so every example must pass it. An entry whose example now passes fails
 * the test, and so does one whose ids change, so the list only shrinks.
 */
const SETU_CHECK_EXCEPTIONS: Readonly<
  Record<string, { readonly ids: readonly string[]; readonly reason: string }>
> = {};

/**
 * Examples that silence a `setu check` finding in `.setu-ts/check.json`, and
 * why. A silence is an exception the CLI applies, so each `.setu-ts/check.json`
 * must equal its entry here, id and path; a bare id, which silences a finding
 * everywhere in the project, or any entry not listed fails the test. A workspace
 * member is keyed `<container>/<member>`; a container root lists none.
 */
const SETU_CHECK_SILENCES: Readonly<
  Record<
    string,
    {
      readonly silence: readonly { readonly id: string; readonly path: string }[];
      readonly reason: string;
    }
  >
> = {
  'durable-agent': {
    silence: [{ id: 'setu.W006', path: 'setu.config.ts' }],
    reason: 'Its DatabasePlugin is spread in from a support file, which setu check cannot see.',
  },
  webhooks: {
    silence: [{ id: 'setu.E005', path: 'src/plugins/webhooks-fetch.plugin.ts' }],
    reason: 'The plugin is registered by hand, because tests pass it a fake fetch.',
  },
  'webhooks-decorators': {
    silence: [{ id: 'setu.E005', path: 'src/plugins/webhooks-fetch.plugin.ts' }],
    reason: 'The same hand-registered plugin as webhooks, for the same fake-fetch reason.',
  },
  teams: {
    silence: [{ id: 'setu.W006', path: 'setu.config.ts' }],
    reason:
      'Its AuditPlugin is built by teamsAuditPlugin in src/audit/recording.ts, which setu check cannot see.',
  },
  'teams-class-based': {
    silence: [{ id: 'setu.W006', path: 'setu.config.ts' }],
    reason: 'The same teamsAuditPlugin wrapper as teams.',
  },
};

/**
 * Examples with no CLI-owned seam, for which `setu check` reports "nothing to
 * check": their pass proves nothing, so they are listed rather than counted.
 */
const NO_SEAM_EXAMPLES: Readonly<Record<string, string>> = {
  'compiled-binary': 'A single-executable build of one route; no module or plugin barrel.',
  minimal: 'One route composed by hand; no module or plugin barrel.',
  'static-site': 'Static file serving only; no module or plugin barrel.',
  'worker-pool': 'Worker tasks only; no module or plugin barrel.',
};

interface SetuCheckResult {
  readonly code: number;
  readonly errors: number;
  readonly warnings: number;
  readonly silenced: number;
  /** The sorted, distinct finding ids, such as `setu.E003`. */
  readonly ids: readonly string[];
  readonly nothingToCheck: boolean;
  readonly output: string;
}

/** The folder of a collected app: a workspace member `<container>/<member>` lives under the container's apps/. */
function appDirectory(name: string): string {
  const [container, member] = name.split('/');
  return member === undefined ? join(APPS, name) : join(APPS, container ?? '', 'apps', member);
}

/** Runs the CLI's `setu check` from source on one example folder. */
async function setuCheck(directory: string): Promise<SetuCheckResult> {
  const { code, stdout, stderr } = await run(
    process.execPath,
    ['--import', 'tsx', '--import', SOURCE_REGISTER, 'src/bin.ts', 'check', '--dir', directory],
    { cwd: CLI, capture: 'file', timeoutMs: 60_000 },
  );
  const output = `${stdout}${stderr}`;
  const summary = /setu check: (\d+) error\(s\), (\d+) warning\(s\), (\d+) silenced/.exec(output);
  if (summary === null)
    throw new Error(`setu check printed no summary for ${directory}:\n${output}`);
  const ids = [
    ...new Set([...output.matchAll(/^(?:error|warning) (setu\.[EW]\d+)/gm)].map((m) => m[1] ?? '')),
  ].sort();
  return {
    code,
    errors: Number(summary[1]),
    warnings: Number(summary[2]),
    silenced: Number(summary[3]),
    ids,
    nothingToCheck: output.includes('nothing to check'),
    output,
  };
}

// ---------------------------------------------------------------------- tests

describe('example applications follow the generated layout', () => {
  let scratch: string;
  let layout: Layout;
  const apps = new Map<string, Snapshot>();
  const containers: string[] = [];

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'setu-apps-layout-'));
    const [functional, classBased] = await Promise.all([
      scaffold(scratch, 'functional').then(snapshot),
      scaffold(scratch, 'class-based').then(snapshot),
    ]);
    layout = readLayout(functional, classBased);

    const collected = await collectApps(APPS);
    for (const [name, app] of collected.apps) apps.set(name, app);
    containers.push(...collected.containers);
  }, 300_000);

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it('reads a layout from the generated projects', () => {
    // Pinned so a reader sees what the examples are held to. A change here
    // means the generator moved: update the examples, then this expectation.
    expect(layout).toEqual({
      configFile: 'setu.config.ts',
      factory: 'createApp',
      signals: ['SIGTERM', 'SIGINT', 'SIGHUP'],
      testRunner: 'node:test',
      moduleIndexSymbol: { functional: 'registerModules', classBased: 'MODULES' },
      featureImport: {
        functional: './<feature>/index.ts',
        classBased: './<feature>/<feature>.module.ts',
      },
    });
  });

  it('finds every example', () => {
    expect(apps.size).toBeGreaterThanOrEqual(17);
    for (const name of Object.keys(EXCEPTIONS)) expect(apps.has(name), name).toBe(true);
  });

  it('treats a setu.workspace.json directory as a workspace container, not an app', () => {
    // The container's root has no composition file or entry of its own: its
    // apps/* members are the apps, snapshotted under `<container>/<member>`.
    for (const container of containers) {
      expect(apps.has(container), container).toBe(false);
    }
    expect(apps.has('grpc-workspace/billing')).toBe(true);
    expect(apps.has('grpc-workspace/orders')).toBe(true);
  });

  it('requires every workspace container to carry a root smoke.ts on the test runner', async () => {
    // The generator writes no smoke for a member, so the container's root smoke
    // is the members' proof: it stands in for the smoke rule they skip.
    const problems: string[] = [];
    for (const container of containers) {
      const smoke = await readFile(join(APPS, container, 'smoke.ts'), 'utf8').catch(() => null);
      problems.push(
        ...RULES.smoke(new Map(smoke === null ? [] : [['smoke.ts', smoke]]), layout).map(
          (problem) => `apps/${container}: ${problem}`,
        ),
      );
    }
    expect(problems).toEqual([]);
  });

  it('collects a container member as an app and not the container itself', async () => {
    const root = await mkdtemp(join(tmpdir(), 'setu-apps-layout-collect-'));
    try {
      await mkdir(join(root, 'apps', 'plain'), { recursive: true });
      await writeFile(join(root, 'apps', 'plain', 'package.json'), '{}');
      await mkdir(join(root, 'apps', 'outer', 'apps', 'member'), { recursive: true });
      await mkdir(join(root, 'apps', 'outer', 'libs', 'library'), { recursive: true });
      await writeFile(join(root, 'apps', 'outer', 'package.json'), '{}');
      await writeFile(join(root, 'apps', 'outer', 'setu.workspace.json'), '{}');
      await writeFile(join(root, 'apps', 'outer', 'apps', 'member', 'package.json'), '{}');
      await writeFile(join(root, 'apps', 'outer', 'libs', 'library', 'package.json'), '{}');
      const { apps: collected } = await collectApps(join(root, 'apps'));
      // `plain` has no setu.workspace.json, so it is an app as before; the
      // container's member is an app, the container is not, and the library
      // is not an app at all.
      expect([...collected.keys()].sort()).toEqual(['outer/member', 'plain']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('every workspace container passes setu check from its root', async () => {
    // A root run checks what no member run does (the root brief and manifest),
    // and prints one `<member>: setu check: …` summary per member.
    expect(containers.length).toBeGreaterThan(0);
    for (const container of containers) {
      const { code, stdout, stderr } = await run(
        process.execPath,
        [
          '--import',
          'tsx',
          '--import',
          SOURCE_REGISTER,
          'src/bin.ts',
          'check',
          '--dir',
          join(APPS, container),
        ],
        { cwd: CLI, capture: 'file', timeoutMs: 60_000 },
      );
      const output = `${stdout}${stderr}`;
      const summaries = [...output.matchAll(/setu check: (\d+) error\(s\), (\d+) warning\(s\)/g)];
      expect(summaries.length, `apps/${container}:\n${output}`).toBeGreaterThan(0);
      for (const summary of summaries) {
        expect([summary[1], summary[2]], `apps/${container}:\n${output}`).toEqual(['0', '0']);
      }
      expect(code, `apps/${container}:\n${output}`).toBe(0);
      // A member's silences are compared in the per-example test; the root
      // lists none, since a root `.setu-ts/check.json` would hide root findings.
      const rootSilences = await stat(join(APPS, container, '.setu-ts', 'check.json')).catch(
        () => null,
      );
      expect(rootSilences, `apps/${container}/.setu-ts/check.json`).toBeNull();
    }
  }, 120_000);

  it('every example passes setu check, or is excepted with a reason', async () => {
    for (const name of Object.keys(SETU_CHECK_EXCEPTIONS)) expect(apps.has(name), name).toBe(true);
    const violations: string[] = [];
    const noSeams: string[] = [];
    const silencing: string[] = [];
    let checked = 0;
    for (const [name, app] of apps) {
      // Only a project with a composition file is something `setu check` reads.
      if (!app.has(layout.configFile)) continue;
      const directory = appDirectory(name);
      const result = await setuCheck(directory);
      if (result.silenced > 0) silencing.push(name);
      if (result.nothingToCheck) {
        noSeams.push(name);
        continue;
      }
      checked += 1;
      const clean = result.code === 0 && result.errors === 0 && result.warnings === 0;
      const exception = SETU_CHECK_EXCEPTIONS[name];
      if (exception === undefined) {
        if (!clean)
          violations.push(
            `apps/${name}: setu check failed (exit ${result.code}):\n${result.output}`,
          );
      } else if (clean) {
        violations.push(`apps/${name}: the setu check exception is no longer needed; remove it`);
      } else if (result.ids.join(',') !== [...exception.ids].sort().join(',')) {
        violations.push(
          `apps/${name}: setu check now reports ${result.ids.join(', ')}, not the excepted ${exception.ids.join(', ')}`,
        );
      }
    }
    expect(violations).toEqual([]);
    expect(noSeams.sort()).toEqual(Object.keys(NO_SEAM_EXAMPLES).sort());
    expect(silencing.sort()).toEqual(Object.keys(SETU_CHECK_SILENCES).sort());
    for (const [name, expected] of Object.entries(SETU_CHECK_SILENCES)) {
      const file = await readFile(join(appDirectory(name), '.setu-ts', 'check.json'), 'utf8');
      expect(JSON.parse(file), name).toEqual({ silence: expected.silence });
    }
    // The examples with a seam to check, so this test cannot pass having read none.
    expect(checked).toBeGreaterThanOrEqual(20);
  }, 300_000);

  for (const rule of Object.keys(RULES) as RuleName[]) {
    it(`every example follows the ${rule} rule, or is excepted with a reason`, () => {
      const violations: string[] = [];
      for (const [name, app] of apps) {
        // A workspace member has no smoke of its own: the generator writes none,
        // and its container's cross-process smoke is the proof (checked above).
        if (rule === 'smoke' && name.includes('/')) continue;
        const problems = RULES[rule](app, layout);
        const exception = EXCEPTIONS[name]?.[rule];
        if (exception === undefined) {
          violations.push(...problems.map((problem) => `apps/${name}: ${problem}`));
        } else if (problems.length === 0) {
          violations.push(`apps/${name}: the ${rule} exception is no longer needed; remove it`);
        }
      }
      expect(violations).toEqual([]);
    });
  }
});

describe('each layout rule can fail', () => {
  // Synthetic apps, so a rule that silently accepts everything is caught here
  // rather than discovered when an example drifts past it.
  const layout: Layout = {
    configFile: 'setu.config.ts',
    factory: 'createApp',
    signals: ['SIGTERM', 'SIGINT'],
    testRunner: 'node:test',
    moduleIndexSymbol: { functional: 'registerModules', classBased: 'MODULES' },
    featureImport: {
      functional: './<feature>/index.ts',
      classBased: './<feature>/<feature>.module.ts',
    },
  };
  const app = (files: Record<string, string>): Snapshot => new Map(Object.entries(files));

  it('composition: refuses a differently named factory', () => {
    expect(
      RULES.composition(app({ 'setu.config.ts': 'export function createExampleApp() {}' }), layout),
    ).toHaveLength(1);
  });

  it('entry: refuses an entry with no shutdown handling', () => {
    const main = "import { createApp } from './setu.config.ts';\nawait createApp().start();";
    expect(RULES.entry(app({ 'main.ts': main }), layout)).toHaveLength(3);
  });

  it('smoke: refuses a smoke check with hand-written assertions', () => {
    expect(RULES.smoke(app({ 'smoke.ts': "if (x) throw new Error('no');" }), layout)).toHaveLength(
      1,
    );
  });

  it('controllers: refuses a routes file beside the controllers', () => {
    expect(
      RULES.controllers(app({ 'src/modules/news/news.routes.ts': '', 'app/routes.ts': '' })),
    ).toEqual([
      'src/modules/news/news.routes.ts registers routes outside a controller (name it *.controller.ts)',
    ]);
  });

  it.each(['get', 'post', 'put', 'patch', 'delete'])(
    'routeLocation: refuses a flat router.%s call',
    (verb) => {
      expect(
        RULES.routeLocation(app({ 'src/chat.ts': `router.${verb}('/chat', handler);` })),
      ).toEqual(['src/chat.ts registers routes outside src/modules/ or src/controllers/']);
    },
  );

  it('routeLocation: finds nested, property and typed/aliased router calls', () => {
    for (const source of [
      "app.router.post('/chat', handler);",
      "plugin.router.get('/chat', handler);",
      "function register(api: IRouterApi) { api.patch('/chat', handler); }",
      "const endpoints = app.router; endpoints.delete('/chat', handler);",
    ]) {
      expect(RULES.routeLocation(app({ 'src/features/chat.ts': source }))).toHaveLength(1);
    }
  });

  it('routeLocation: accepts generated controllers and feature modules', () => {
    expect(
      RULES.routeLocation(
        app({
          'src/controllers/chat.controller.ts': "router.get('/chat', handler);",
          'src/modules/chat/chat.controller.ts': "router.post('/chat', handler);",
          'setu.config.ts': "app.router.get('/health', handler);",
        }),
      ),
    ).toEqual([]);
  });

  it('routeLocation: ignores maps, headers, cache calls, comments and strings', () => {
    expect(
      RULES.routeLocation(
        app({
          'src/store.ts': `
      const router = new Map(); router.get('key');
      const headers = new Headers(); headers.delete('key');
      cache.get('key'); bindings.kv('x').put('key', value);
      // router.post('/quoted', handler);
      const text = "app.router.get('/quoted', handler)";
    `,
        }),
      ),
    ).toEqual([]);
  });

  it('featureFiles: refuses a file not named after its feature', () => {
    expect(RULES.featureFiles(app({ 'src/modules/news/platform.ts': '' }))).toHaveLength(1);
  });

  it('featureFiles: accepts independently named generated artifacts inside a module', () => {
    expect(
      RULES.featureFiles(
        app({
          'src/modules/lifetimes/scoped-report.service.ts': '',
          'src/modules/news/platform.controller.ts': '',
          'src/modules/news/create.schemas.ts': '',
        }),
      ),
    ).toEqual([]);
  });

  it('moduleIndex: refuses a feature the index does not import the generated way', () => {
    const files = {
      'setu.config.ts': 'registerModules(app.router, app.services);',
      'src/modules/index.ts':
        "import { registerNewsRoutes } from './news/news.controller.ts';\nexport function registerModules() {}",
      'src/modules/news/news.controller.ts': '',
    };
    expect(RULES.moduleIndex(app(files), layout)).toEqual([
      'src/modules/index.ts does not import ./news/index.ts',
    ]);
  });

  it('moduleIndex: refuses feature folders with no module index', () => {
    expect(RULES.moduleIndex(app({ 'src/modules/news/news.controller.ts': '' }), layout)).toEqual([
      'has feature folders but no src/modules/index.ts',
    ]);
  });

  it('moduleIndex: refuses a module index that is imported but never called', () => {
    const files = {
      'setu.config.ts':
        "import { registerModules } from './src/modules/index.ts';\nexport function createApp() {}",
      'src/modules/index.ts':
        "import {} from './news/index.ts';\nexport function registerModules() {}",
      'src/modules/news/index.ts': '',
    };
    expect(RULES.moduleIndex(app(files), layout)).toEqual([
      'setu.config.ts does not use registerModules from src/modules/index.ts',
    ]);
  });

  it('moduleIndex: refuses a module index the composition never uses', () => {
    const files = {
      'setu.config.ts': 'export function createApp() {}',
      'src/modules/index.ts':
        "import {} from './news/index.ts';\nexport function registerModules() {}",
      'src/modules/news/index.ts': '',
    };
    expect(RULES.moduleIndex(app(files), layout)).toEqual([
      'setu.config.ts does not use registerModules from src/modules/index.ts',
    ]);
  });
});
