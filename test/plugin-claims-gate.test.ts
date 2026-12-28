/**
 * Drift gate for the CLI's health-indicator claim table (M70g — register row A1).
 *
 * `setu generate health-indicator database` refuses before writing, because
 * `DatabasePlugin` already claims that name and `HealthService.registerIndicator`
 * throws on a duplicate. The refusal reads a static table in
 * `packages/cli/src/utils/plugin-claims.ts`, because `generate` may not boot the target
 * project and a zero-dependency CLI cannot import a plugin to ask it.
 *
 * A static table drifts. This gate reads every `ctx.health.register(...)` site in the
 * package sources and fails when a name is missing from the table — and, so the gate
 * cannot pass vacuously, requires every site whose name is NOT a string literal to be
 * listed here with the default name it derives.
 *
 * The second half does the same for `setu generate plugin`: it reads every plugin name
 * and every registered capability, and compares them with the table both ways.
 *
 * @module
 */

import { readdir, stat, readFile } from 'node:fs/promises';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  APPLICATION_CLAIMS,
  PLUGIN_CLAIMS,
  PLUGIN_HEALTH_INDICATORS,
  PLUGIN_PAGE_SEGMENTS,
} from '../packages/cli/src/utils/plugin-claims.ts';
import { CAPABILITIES } from '../packages/common/src/tokens.ts';

/**
 * `packages/cli` is not a plugin and holds no `IPluginContext`, so nothing in it can
 * claim an indicator name. Two files there DO contain the call text — the schematic
 * emits it in a template string, and the claim table's own JSDoc quotes the pattern
 * this gate matches — and both are prose about the call rather than the call.
 */
const NON_PLUGIN_PACKAGES = new Set(['cli']);

/** One derived registration: the expression in source and the default name it yields. */
interface DerivedSite {
  readonly expression: string;
  readonly name: string;
}

/**
 * Sites whose indicator name is an expression rather than a literal.
 *
 * Each entry names the expression as it appears in source and the DEFAULT name it
 * evaluates to, so a plugin that starts deriving its name — or a new one that does —
 * fails this gate instead of quietly leaving a hole in the refusal. A package may
 * register several derived names (M107/M108: `messaging-plugin` registers the broker's
 * `token`, the outbox's `outboxToken` and the inbox's `inboxToken`), so each package maps to a LIST.
 */
const DERIVED_SITES: ReadonlyMap<string, readonly DerivedSite[]> = new Map([
  ['cache-plugin', [{ expression: '`${token}`', name: 'cache' }]],
  ['database-plugin', [{ expression: '`${token}`', name: 'database' }]],
  ['mail-plugin', [{ expression: 'CAPABILITIES.MAIL', name: 'mail' }]],
  [
    'messaging-plugin',
    [
      { expression: 'token', name: 'messaging' },
      { expression: 'outboxToken', name: 'outbox' },
      { expression: 'inboxToken', name: 'inbox' },
    ],
  ],
  ['queue-plugin', [{ expression: 'token', name: 'queue' }]],
  ['secrets-plugin', [{ expression: 'CAPABILITIES.SECRETS', name: 'secrets' }]],
  ['storage-plugin', [{ expression: 'CAPABILITIES.STORAGE', name: 'storage' }]],
]);

/** Recursively lists every `.ts` file under `dir`, workspace-relative. */
async function listTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.ts')) out.push(`${dir}/${entry.name}`);
    else if (entry.isDirectory()) out.push(...(await listTsFiles(`${dir}/${entry.name}`)));
  }
  return out;
}

/** One registration site: the package that owns it and the name it registers. */
interface Site {
  readonly pkg: string;
  readonly file: string;
  /** The literal name, or the raw expression when the name is derived. */
  readonly argument: string;
  readonly literal: boolean;
}

/** Reads every `ctx.health.register(` site, tolerating the argument on the next line. */
function sitesIn(pkg: string, file: string, source: string): Site[] {
  const found: Site[] = [];
  for (const match of source.matchAll(/ctx\.health\.register\(\s*([^,\n)]+)/g)) {
    const raw = match[1].trim();
    const literal = raw.startsWith("'");
    found.push({ pkg, file, argument: literal ? raw.slice(1, -1) : raw, literal });
  }
  return found;
}

/**
 * The derived-site check, as a pure function of the sites and the two tables so the
 * gate's own failure path can be tested: every derived site's expression must be one
 * its package lists in `derived`, and every listed default name must be in `claims`.
 *
 * @param sites - Every registration site found
 * @param derived - Package → the derived expressions it may register
 * @param claims - The CLI claim table
 * @returns One line per problem; empty when the gate passes
 */
function checkDerivedSites(
  sites: readonly Site[],
  derived: ReadonlyMap<string, readonly DerivedSite[]>,
  claims: ReadonlyMap<string, readonly string[]>,
): string[] {
  const problems: string[] = [];
  for (const site of sites.filter((candidate) => !candidate.literal)) {
    const known = (derived.get(site.pkg) ?? []).find((d) => d.expression === site.argument);
    if (known === undefined) {
      problems.push(`${site.pkg} registers ${site.argument} (${site.file})`);
    } else if (!(claims.get(site.pkg) ?? []).includes(known.name)) {
      // Each derived site's default name must be in the table too, or the refusal
      // has a hole exactly where the most-reached-for names live (`cache`, `database`).
      problems.push(`${site.pkg} derives '${known.name}', which the claim table does not list`);
    }
  }
  return problems;
}

/** Collects every registration site across the package sources. */
async function collectSites(): Promise<Site[]> {
  const sites: Site[] = [];
  for await (const pkg of await readdir('packages', { withFileTypes: true })) {
    if (!pkg.isDirectory() || NON_PLUGIN_PACKAGES.has(pkg.name)) continue;
    const srcDir = `packages/${pkg.name}/src`;
    try {
      await stat(srcDir);
    } catch {
      continue;
    }
    for (const file of await listTsFiles(srcDir)) {
      sites.push(...sitesIn(pkg.name, file, await readFile(file, 'utf8')));
    }
  }
  return sites;
}

describe('CLI health-indicator claim table', () => {
  it('covers every literal indicator name a plugin registers', async () => {
    const missing = (await collectSites())
      .filter((site) => site.literal)
      .filter((site) => !(PLUGIN_HEALTH_INDICATORS.get(site.pkg) ?? []).includes(site.argument))
      .map((site) => `${site.pkg} registers '${site.argument}' (${site.file})`);

    expect(missing).toEqual([]);
  });

  it('accounts for every derived indicator name', async () => {
    expect(
      checkDerivedSites(await collectSites(), DERIVED_SITES, PLUGIN_HEALTH_INDICATORS),
    ).toEqual([]);
  });

  it('the derived-site check itself fails on an unaccounted name (self-test)', () => {
    // A synthetic site list, so the gate's own failure path is proven rather than
    // assumed: a package with TWO accounted derived sites passes, and a THIRD,
    // unaccounted derived name in the same package is reported.
    const claims = new Map([['demo-plugin', ['demo', 'demo-outbox']]]);
    const derived = new Map([
      [
        'demo-plugin',
        [
          { expression: 'token', name: 'demo' },
          { expression: 'outboxToken', name: 'demo-outbox' },
        ],
      ],
    ]);
    const site = (argument: string): Site => ({
      pkg: 'demo-plugin',
      file: 'packages/demo-plugin/src/plugin.ts',
      argument,
      literal: false,
    });
    expect(checkDerivedSites([site('token'), site('outboxToken')], derived, claims)).toEqual([]);
    expect(checkDerivedSites([site('token'), site('inboxToken')], derived, claims)).toEqual([
      'demo-plugin registers inboxToken (packages/demo-plugin/src/plugin.ts)',
    ]);
    // An accounted expression whose default name is missing from the claim table
    // is a hole in the refusal, reported too.
    const unclaimed = new Map([['demo-plugin', ['demo']]]);
    expect(checkDerivedSites([site('outboxToken')], derived, unclaimed)).toEqual([
      "demo-plugin derives 'demo-outbox', which the claim table does not list",
    ]);
  });

  it('lists no package that registers no indicator at all', async () => {
    const registering = new Set((await collectSites()).map((site) => site.pkg));
    const stale = [...PLUGIN_HEALTH_INDICATORS.keys()].filter((pkg) => !registering.has(pkg));

    expect(stale).toEqual([]);
  });
});

/**
 * What a registration's expression stands for when it is not a literal or a
 * `CAPABILITIES` member: its default spelling, or nothing for a token the
 * application supplies.
 */
const DERIVED_CLAIMS: ReadonlyMap<string, Readonly<Record<string, readonly string[]>>> = new Map([
  ['cache-plugin', { pluginName: ['cache-plugin'], token: ['cache'] }],
  [
    'cloudflare-plugin',
    {
      'cacheArm.token': ['cache'],
      'storageArm.token': ['storage'],
      'queueArm.token': ['queue'],
      'messagingArm.token': ['messaging'],
      'durableObjectArm.token': ['realtime-backplane'],
    },
  ],
  [
    'database-plugin',
    {
      pluginName: ['database-plugin'],
      token: ['database'],
      dataChangesToken: ['data-changes'],
      transactionScopeToken: ['transaction-scope'],
    },
  ],
  // The token of an application class, not one of the plugin's own.
  ['decorator-plugin', { provide: [], token: [] }],
  [
    'messaging-plugin',
    {
      pluginName: ['messaging-plugin'],
      token: ['messaging'],
      outboxToken: ['outbox'],
      inboxToken: ['inbox'],
    },
  ],
  ['queue-plugin', { pluginName: ['queue-plugin'], token: ['queue'] }],
]);

/** The value an expression names, or its source text when only the table can tell. */
function claimOf(
  expression: ts.Expression,
  file: ts.SourceFile,
): { value: string } | { text: string } {
  if (ts.isStringLiteral(expression)) return { value: expression.text };
  if (ts.isPropertyAccessExpression(expression)) {
    const token = (CAPABILITIES as Readonly<Record<string, string>>)[expression.name.text];
    if (/^CAP(ABILITIES)?$/.test(expression.expression.getText(file)) && token !== undefined)
      return { value: token };
  }
  if (ts.isIdentifier(expression)) {
    for (const statement of file.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const { name, initializer } of statement.declarationList.declarations)
        if (
          name.getText(file) === expression.text &&
          initializer !== undefined &&
          ts.isStringLiteral(initializer)
        )
          return { value: initializer.text };
    }
  }
  return { text: expression.getText(file) };
}

/** Every plugin name and registered capability one source file declares. */
function claimsIn(
  pkg: string,
  path: string,
  source: string,
  problems: string[],
): readonly string[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const add = (expression: ts.Expression): void => {
    const claim = claimOf(expression, file);
    const values = 'value' in claim ? [claim.value] : DERIVED_CLAIMS.get(pkg)?.[claim.text];
    if (values === undefined) problems.push(`${pkg} claims ${expression.getText(file)} (${path})`);
    else found.push(...values);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const property = (key: string): ts.ObjectLiteralElementLike | undefined =>
        node.properties.find((member) => member.name?.getText(file) === key);
      const name = property('name');
      if (name !== undefined && property('version') !== undefined && property('register')) {
        if (ts.isPropertyAssignment(name)) add(name.initializer);
        else problems.push(`${pkg} names a plugin another way (${path})`);
      }
    }
    if (
      ts.isCallExpression(node) &&
      /\b(services|registry)\.register(Factory)?$/.test(node.expression.getText(file)) &&
      node.arguments[0] !== undefined
    )
      add(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Every claim in the package at `packages/<pkg>`. */
async function claimsOf(pkg: string, problems: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const file of await listTsFiles(`packages/${pkg}/src`))
    found.push(...claimsIn(pkg, file, await readFile(file, 'utf8'), problems));
  return [...new Set(found)].sort();
}

/** The packages that publish an application plugin. */
async function pluginPackages(): Promise<string[]> {
  return (await readdir('packages')).filter((name) => name.endsWith('-plugin')).sort();
}

/** The first segment of a default path literal, as the page table spells it. */
function firstSegment(literal: string): string {
  return literal.slice(1).split('/')[0]!;
}

/** Reads one default path out of a plugin source, failing when it moved. */
function defaultPath(source: string, pattern: RegExp, file: string): string {
  const match = pattern.exec(source);
  if (match === null || match[1] === undefined)
    throw new Error(`${file}: default path pattern ${pattern} no longer matches`);
  return match[1];
}

describe('CLI page-segment claim table', () => {
  it('matches the default paths in the plugins’ sources', async () => {
    const health = await readFile('packages/health-plugin/src/plugin/health-plugin.ts', 'utf8');
    const metrics = await readFile('packages/metrics-plugin/src/plugin/metrics-plugin.ts', 'utf8');
    const openapi = await readFile('packages/openapi-plugin/src/plugin/openapi-plugin.ts', 'utf8');
    const graphql = await readFile('packages/graphql-plugin/src/plugin/graphql-plugin.ts', 'utf8');
    const mcp = await readFile('packages/mcp-plugin/src/options.ts', 'utf8');
    const staticAssets = await readFile(
      'packages/react-router-plugin/src/assets/static-assets.ts',
      'utf8',
    );
    const manifest = await readFile(
      'packages/react-router-plugin/src/policies/page-route-matcher.ts',
      'utf8',
    );
    const devEntry = await readFile('packages/cli/src/templates/full-stack-build-files.ts', 'utf8');
    const moduleBase = await readFile('packages/cli/src/schematics/module-route-base.ts', 'utf8');
    const derived: Record<string, readonly string[]> = {
      'health-plugin': ['health', 'live', 'ready'].map((key) =>
        firstSegment(
          defaultPath(
            health,
            new RegExp(`^\\s*${key}:\\s[^:]*\\? '([^']+)'`, 'm'),
            'health-plugin.ts',
          ),
        ),
      ),
      'metrics-plugin': [
        firstSegment(
          defaultPath(metrics, /config\?\.endpoint\) \?\? '([^']+)'/, 'metrics-plugin.ts'),
        ),
      ],
      'openapi-plugin': [
        firstSegment(defaultPath(openapi, /endpoint = '([^']+)'/, 'openapi-plugin.ts')),
        firstSegment(defaultPath(openapi, /specEndpoint = '([^']+)'/, 'openapi-plugin.ts')),
      ],
      'graphql-plugin': [
        firstSegment(defaultPath(graphql, /path: endpoint = '([^']+)'/, 'graphql-plugin.ts')),
      ],
      'mcp-plugin': [
        firstSegment(
          defaultPath(mcp, /options\.path === undefined \? '([^']+)'/, 'mcp options.ts'),
        ),
      ],
      'react-router-plugin': [
        firstSegment(
          defaultPath(staticAssets, /'assetUrlPrefix', value\) \?\? '([^']+)'/, 'static-assets.ts'),
        ),
        firstSegment(defaultPath(manifest, /manifestPath \|\| '([^']+)'/, 'page-route-matcher.ts')),
        firstSegment(
          defaultPath(devEntry, /^const BASE = '([^']+)'/m, 'full-stack-build-files.ts'),
        ),
        firstSegment(defaultPath(moduleBase, /\? '([^']+)' : ''/, 'module-route-base.ts')),
      ],
    };
    const listed = Object.fromEntries(
      [...PLUGIN_PAGE_SEGMENTS].map(([pkg, segments]) => [pkg, [...segments].sort()]),
    );
    const expected = Object.fromEntries(
      Object.entries(derived).map(([pkg, segments]) => [pkg, [...segments].sort()]),
    );
    expect(listed).toEqual(expected);
  });
});

describe('CLI plugin-name claim table', () => {
  it('lists exactly the names and capabilities each plugin package claims', async () => {
    const problems: string[] = [];
    const actual: Record<string, readonly string[]> = {};
    for (const pkg of await pluginPackages()) actual[pkg] = await claimsOf(pkg, problems);
    const listed = Object.fromEntries(
      [...PLUGIN_CLAIMS].map(([pkg, { names, optional }]) => [
        pkg,
        [...names, ...(optional ?? [])].sort(),
      ]),
    );
    expect(problems).toEqual([]);
    expect(listed).toEqual(actual);
  });

  it('lists exactly what the kernel and RuntimePlugin claim in every application', async () => {
    const problems: string[] = [];
    const actual = [
      ...new Set([
        ...(await claimsOf('kernel', problems)),
        ...(await claimsOf('runtime', problems)),
      ]),
    ];
    expect(problems).toEqual([]);
    expect([...APPLICATION_CLAIMS].sort()).toEqual(actual.sort());
  });

  it('reports a claim it cannot resolve (self-test)', () => {
    const problems: string[] = [];
    const source = `const NAME = 'demo-plugin';
export const plugin = {
  name: NAME, version: '1', register(ctx) {
    ctx.services.register(CAPABILITIES.MAIL, 1);
    ctx.services.register(pick(), 2);
  },
};`;
    expect(claimsIn('demo-plugin', 'plugin.ts', source, problems)).toEqual(['demo-plugin', 'mail']);
    expect(problems).toEqual(['demo-plugin claims pick() (plugin.ts)']);
  });
});
