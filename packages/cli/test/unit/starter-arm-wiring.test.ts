/**
 * `setu check` W006 on a starter-composed configuration: an installed package
 * whose gated starter arm is unset is reported; an always-on arm, `auth-plugin`,
 * an arm the check cannot read, and an inline registration are not.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { starterArmSet } from '../../src/commands/starter-options.ts';
import { renderCheckFindings } from '../../src/diagnostics/render.ts';
import { parseConfigAst } from '../../src/diagnostics/config-ast.ts';
import { unregisteredPluginFindings } from '../../src/diagnostics/wiring.ts';
import {
  GATED_STARTER_ARMS,
  STARTER_ARMS,
  STARTER_ARM_FACTORIES,
} from '../../src/utils/starter-arms.ts';

const FULL_STACK_IMPORT =
  "import { createFullStackAppFromConfig, type FullStackStarterOptions } from '@setu-ts/full-stack-starter';";

/** The generated full-stack shape: a typed callback returning the options object. */
function fullStack(returned: string, after = ''): string {
  return `${FULL_STACK_IMPORT}
export async function createApp() {
  const app = await createFullStackAppFromConfig(
    (config): FullStackStarterOptions => {
      return {
        ${returned}
      };
    },
    { env },
  );
  ${after}
  return app;
}
`;
}

async function findings(config: string, installed: ReadonlySet<string> | readonly string[]) {
  return unregisteredPluginFindings(await parseConfigAst(config), new Set(installed));
}

/** The packages a finding list names, in order. */
async function reported(config: string, installed: readonly string[]): Promise<readonly string[]> {
  return (await findings(config, installed)).map((finding) =>
    finding.kind === 'plugin-unregistered' ? finding.pkg : finding.kind,
  );
}

describe('starter arms in setu check', () => {
  it('reports an installed package whose gated arm the generated callback leaves out', async () => {
    const config = fullStack(
      "reactRouter: { build: './build' },\n        session: { secret: 's' },\n        logger: { requestLogging: true },",
    );
    const installed = [
      'react-router-plugin',
      'session-plugin',
      'graphql-plugin',
      'static-plugin',
      'auth-plugin',
      'logger-plugin',
      'cache-plugin',
    ];
    expect(await findings(config, new Set(installed))).toEqual([
      {
        kind: 'plugin-unregistered',
        pkg: 'graphql-plugin',
        symbol: 'GraphqlPlugin',
        starterArm: { arm: 'graphql', starter: 'createFullStackAppFromConfig' },
      },
      {
        kind: 'plugin-unregistered',
        pkg: 'static-plugin',
        symbol: 'StaticPlugin',
        starterArm: { arm: 'static', starter: 'createFullStackAppFromConfig' },
      },
    ]);
  });

  it('reads a realtime arm inside its parent literal', async () => {
    const installed = ['websocket-plugin', 'sse-plugin', 'realtime-backplane-plugin'];
    expect(await reported(fullStack('realtime: { sse: {} },'), installed)).toEqual([
      'websocket-plugin',
      'realtime-backplane-plugin',
    ]);
    expect(
      await reported(fullStack('realtime: { websocket: false, sse: {} },'), installed),
    ).toEqual(['websocket-plugin', 'realtime-backplane-plugin']);
    // A parent that is not a literal cannot be read, so nothing is reported for it.
    expect(await reported(fullStack('realtime,'), installed)).toEqual([]);
    expect(await reported(fullStack('realtime: realtimeOptions,'), installed)).toEqual([]);
  });

  it('treats undefined, null and false as unset, and any other value as set', async () => {
    for (const value of ['undefined', 'null', 'false']) {
      expect(await reported(fullStack(`graphql: ${value},`), ['graphql-plugin'])).toEqual([
        'graphql-plugin',
      ]);
    }
    expect(
      await reported(fullStack('graphql: graphqlOptions(config),'), ['graphql-plugin']),
    ).toEqual([]);
    expect(await reported(fullStack("'graphql': {},"), ['graphql-plugin'])).toEqual([]);
  });

  it('distinguishes a present disabled key from an active arm without changing check warnings', () => {
    for (const value of ['undefined', 'null', 'false']) {
      const source = fullStack(`'metrics': ${value}, realtime: { 'sse': ${value} },`);
      for (const arm of ['metrics', 'realtime.sse']) {
        expect(starterArmSet(source, arm)).toBe(false);
        expect(starterArmSet(source, arm, true)).toBe(true);
      }
      expect(starterArmSet(source, 'realtime.websocket', true)).toBe(false);
    }
  });

  it('reads an unset value through a trailing comment, top-level or nested', async () => {
    for (const comment of ['/* disabled */', '// off\n']) {
      for (const value of ['undefined', 'null', 'false']) {
        expect(
          await reported(fullStack(`graphql: ${value} ${comment},`), ['graphql-plugin']),
        ).toEqual(['graphql-plugin']);
        expect(
          await reported(fullStack(`realtime: { websocket: ${value} ${comment} },`), [
            'websocket-plugin',
          ]),
        ).toEqual(['websocket-plugin']);
      }
    }
  });

  it('stays quiet on a shape it cannot read', async () => {
    // Another `return` may hand back an object that does set the arm.
    const branched = fullStack('session: {},').replace(
      '      return {',
      "      if (config.get('GRAPHQL') === 'on') {\n        return { graphql: { schema } };\n      }\n      return {",
    );
    expect(branched).toContain("if (config.get('GRAPHQL')");
    expect(await reported(branched, ['graphql-plugin'])).toEqual([]);
    expect(await reported(fullStack('...base,'), ['graphql-plugin'])).toEqual([]);
    expect(await reported(fullStack('graphql() { return {}; },'), ['graphql-plugin'])).toEqual([]);
    const twoCalls = `import { createRestApp } from '@setu-ts/rest-starter';\ncreateRestApp({});\ncreateRestApp({});`;
    expect(await reported(twoCalls, ['database-plugin'])).toEqual([]);
    const passed = `import { createRestApp } from '@setu-ts/rest-starter';\ncreateRestApp(options);`;
    expect(await reported(passed, ['database-plugin'])).toEqual([]);
    expect(
      await reported(`${FULL_STACK_IMPORT}\nconst broken = 'unterminated`, ['graphql-plugin']),
    ).toEqual([]);
  });

  it('reads a hand-written starter call, and a call with no options sets nothing', async () => {
    const rest = `import { createRestApp } from '@setu-ts/rest-starter';\n`;
    expect(
      await reported(`${rest}const app = createRestApp();`, ['database-plugin', 'di-plugin']),
    ).toEqual(['database-plugin', 'di-plugin']);
    expect(
      await reported(`${rest}const app = createRestApp({ database: { type: 'memory' } });`, [
        'database-plugin',
        'di-plugin',
      ]),
    ).toEqual(['di-plugin']);
    // `react-router-plugin` is not a REST arm, so this starter leaves it to the inline check.
    expect(await reported(`${rest}createRestApp();`, ['metrics-plugin'])).toEqual([]);
  });

  it('counts a registration beside the starter, aliased or not', async () => {
    const register =
      "import { GraphqlPlugin as gql } from '@setu-ts/graphql-plugin';\n" +
      fullStack('', 'app.register(gql({ schema }));');
    expect(await reported(register, ['graphql-plugin'])).toEqual([]);
    expect(
      await reported(fullStack('', 'app.register(GraphqlPlugin({ schema }));'), ['graphql-plugin']),
    ).toEqual([]);
  });

  it('names the starter and the option to set', async () => {
    const printed: string[] = [];
    renderCheckFindings(await findings(fullStack(''), new Set(['static-plugin'])), (line) =>
      printed.push(line),
    );
    expect(printed).toEqual([
      'warning setu.W006: Installed @setu-ts/static-plugin is not composed: createFullStackAppFromConfig registers StaticPlugin only when its `static` option is set, and setu.config.ts does not set it.',
      "  Set `static` in the starter's options. If a package outside src/ registers it, silence setu.W006 in .setu-ts/check.json.",
    ]);
  });

  it('answers each arm reader outcome directly', () => {
    expect(starterArmSet('const app = 1;', 'graphql')).toBeUndefined();
    expect(starterArmSet(fullStack('graphql: {},'), 'graphql')).toBe(true);
    expect(starterArmSet(fullStack('realtime: { sse: {} },'), 'realtime.sse')).toBe(true);
    expect(starterArmSet(fullStack('realtime: { sse: null },'), 'realtime.sse')).toBe(false);
    expect(starterArmSet(fullStack('realtime: undefined,'), 'realtime.sse')).toBe(false);
  });

  it('gates exactly the arms the starters register conditionally', () => {
    const sources = ['rest-starter', 'full-stack-starter']
      .map((pkg) =>
        readFileSync(new URL(`../../../starters/${pkg}/src/app.ts`, import.meta.url), 'utf8'),
      )
      .join('\n');
    const gated = new Map(
      [...sources.matchAll(/\.\.\.\((?:options\.(?:(realtime)\?\.)?)?(\w+)\s+\?\s+\[(\w+)\(/g)].map(
        ([, parent, arm, symbol]) => [
          symbol!,
          // `static` is a reserved word, so the starter reads that arm under another name.
          parent === undefined ? arm!.replace(/^staticFiles$/, 'static') : `${parent}.${arm}`,
        ],
      ),
    );
    const fullStackArms = STARTER_ARMS.find(({ pkg }) => pkg === 'full-stack-starter')!.arms;
    expect(
      new Map([...GATED_STARTER_ARMS].map(([pkg, symbol]) => [symbol, fullStackArms.get(pkg)])),
    ).toEqual(gated);
  });

  it('maps every starter arm to a factory called by the starter sources', () => {
    const armPackages = new Set(STARTER_ARMS.flatMap((starter) => [...starter.arms.keys()]));
    expect([...STARTER_ARM_FACTORIES.keys()].sort()).toEqual([...armPackages].sort());
    const sources = STARTER_ARMS.flatMap(({ pkg }) => {
      const files = [`../../../starters/${pkg}/src/app.ts`];
      if (pkg === 'full-stack-starter')
        files.push('../../../starters/full-stack-starter/src/from-config.ts');
      return files.map((file) => readFileSync(new URL(file, import.meta.url), 'utf8'));
    }).join('\n');
    for (const factory of STARTER_ARM_FACTORIES.values())
      expect(sources).toMatch(new RegExp(`\\b${factory}\\(`));
  });
});
